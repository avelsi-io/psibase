#include "eventKeys.hpp"

#include <cstring>
#include <psibase/check.hpp>
#include <ranges>
#include <services/user/EventIndex.hpp>
#include <string>
#include <string_view>

using namespace psibase;
using namespace psio::schema_types;

namespace UserService
{
   namespace
   {
      // \pre pos + 4 <= data.size()
      std::uint32_t readU32(std::span<const char> data, std::uint64_t pos)
      {
         std::uint32_t result;
         std::memcpy(&result, data.data() + pos, sizeof(result));
         return result;
      }
   }  // namespace

   std::uint64_t keyToEventId(const std::vector<char>& key, std::size_t prefixLen)
   {
      std::uint64_t result = 0;
      // The last 8 bytes of the key are the row id (big endian)
      if (key.size() < sizeof(result) + prefixLen)
         abortMessage("Key too small");
      for (std::uint8_t digit : std::ranges::subrange(key.end() - sizeof(result), key.end()))
      {
         result = (result << 8) | digit;
      }
      return result;
   }

   EventIndexHandle::EventIndexHandle(psibase::KvMode mode)
       : value(psibase::proxyKvOpen(DbId::writeOnly,
                                    psio::composite_key(EventIndex::service, eventIndexesNum),
                                    mode))
   {
   }

   EventIndexHandle::EventIndexHandle(psibase::KvHandle root, psibase::KvMode mode)
       : value(psibase::kvOpen(root, psio::convert_to_key(eventIndexesNum), mode))
   {
   }

   std::optional<KeyInfo> makeKeyInfo(const CustomTypes&  builtins,
                                      const CompiledType* event,
                                      std::uint8_t        column)
   {
      if (event->kind != CompiledType::object || column >= event->children.size())
         return std::nullopt;
      const CompiledMember& member   = event->children[column];
      const CompiledType*   type     = member.type;
      auto                  isCustom = [&](const std::string& name)
      {
         const std::size_t* id = builtins.find(name);
         return id && type->custom_id >= 0 && static_cast<std::size_t>(type->custom_id) == *id;
      };
      auto make = [&](KeyInfo::Kind kind, std::uint32_t size)
      {
         auto flags = member.is_optional ? KeyInfo::optional : std::uint8_t{0};
         return KeyInfo{.fixedOffset = member.fixed_offset,
                        .type        = static_cast<std::uint8_t>(flags | kind),
                        .size        = static_cast<std::uint8_t>(size)};
      };
      // REvents reads other custom scalars (e.g. TimePointSec) as text or blobs,
      // which can't be compared with their integer keys
      if (type->kind == CompiledType::scalar && (type->custom_id < 0 || isCustom("bool")))
      {
         auto size = type->fixed_size;
         if (const auto* intType = std::get_if<Int>(&type->original_type->value))
         {
            bool isBool = intType->bits == 1 && !intType->isSigned && size == 1;
            if (isBool ||
                ((size == 1 || size == 2 || size == 4 || size == 8) && intType->bits == 8 * size))
               return make(intType->isSigned ? KeyInfo::signedInt : KeyInfo::unsignedInt, size);
         }
         else if (const auto* floatType = std::get_if<Float>(&type->original_type->value))
         {
            if (*floatType == Float{.exp = 8, .mantissa = 24} ||
                *floatType == Float{.exp = 11, .mantissa = 53})
               return make(KeyInfo::floatingPoint, size);
         }
      }
      else if (isCustom("AccountNumber"))
      {
         if (!type->is_variable_size && type->fixed_size == 8)
            return make(KeyInfo::unsignedInt, 8);
      }
      else if (isCustom("string") || isCustom("hex"))
      {
         if (type->kind == CompiledType::container)
            return make(KeyInfo::bytes, 0);
         if (type->kind == CompiledType::array && type->fixed_size >= 1 && type->fixed_size <= 0xff)
            return make(KeyInfo::fixedBytes, type->fixed_size);
      }
      return std::nullopt;
   }

   EventKeyReader::EventKeyReader(std::span<const char> event) : data(event)
   {
      std::uint16_t fixedSize;
      if (data.size() >= sizeof(fixedSize))
      {
         std::memcpy(&fixedSize, data.data(), sizeof(fixedSize));
         if (sizeof(fixedSize) + fixedSize <= data.size())
            fixedEnd = sizeof(fixedSize) + fixedSize;
      }
   }

   bool EventKeyReader::readValue(const KeyInfo&                        key,
                                  std::optional<std::span<const char>>& value) const
   {
      if (fixedEnd == 0)
         return false;
      std::uint32_t pos     = sizeof(std::uint16_t) + key.fixedOffset;
      bool          isBytes = key.kind() == KeyInfo::bytes;
      if (!key.isOptional() && !isBytes)
      {
         if (pos + key.size > fixedEnd)
            return false;
         value = data.subspan(pos, key.size);
         return true;
      }

      // Trailing empty optionals may be omitted from the fixed data
      std::uint32_t offset = 1;
      if (!key.isOptional() || pos < fixedEnd)
      {
         if (pos + 4 > fixedEnd)
            return false;
         offset = readU32(data, pos);
      }
      if (key.isOptional() && offset == 1)
      {
         value = std::nullopt;
         return true;
      }
      if (isBytes && offset == 0)
      {
         value = std::span<const char>{};
         return true;
      }

      std::uint64_t heapPos = std::uint64_t{pos} + offset;
      std::uint64_t size    = key.size;
      if (isBytes)
      {
         if (heapPos < fixedEnd || heapPos + 4 > data.size())
            return false;
         size = readU32(data, heapPos);
         // An empty byte string must be stored as offset 0
         if (size == 0)
            return false;
         heapPos += 4;
      }
      if (heapPos < fixedEnd || heapPos + size > data.size())
         return false;
      value = data.subspan(heapPos, size);
      return true;
   }

   bool EventKeyReader::append(const KeyInfo& key, std::vector<char>& out) const
   {
      std::optional<std::span<const char>> value;
      if (!readValue(key, value))
         return false;

      // Must match sql_to_key in REvents.cpp. Optional octets have no prefix byte.
      bool isOptionalOctet =
          key.isOptional() && key.size == 1 &&
          (key.kind() == KeyInfo::unsignedInt || key.kind() == KeyInfo::signedInt);
      psio::vector_stream stream{out};
      if (!value)
      {
         if (isOptionalOctet)
            stream.write('\0');
         stream.write('\0');
         return true;
      }
      if (key.isOptional() && !isOptionalOctet)
         stream.write('\1');
      switch (key.kind())
      {
         case KeyInfo::unsignedInt:
         case KeyInfo::signedInt:
            scalar_to_key(Int{.bits = 8u * key.size, .isSigned = key.kind() == KeyInfo::signedInt},
                          *value, stream);
            break;
         case KeyInfo::floatingPoint:
            scalar_to_key(Float{}, *value, stream);
            break;
         case KeyInfo::fixedBytes:
         case KeyInfo::bytes:
            psio::to_key(std::string_view{value->data(), value->size()}, stream);
            break;
      }
      if (isOptionalOctet && out.back() == '\0')
         stream.write('\1');
      return true;
   }
}  // namespace UserService
