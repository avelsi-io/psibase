#pragma once

#include <cstddef>
#include <cstdint>
#include <optional>
#include <psibase/AccountNumber.hpp>
#include <psibase/MethodNumber.hpp>
#include <psibase/db.hpp>
#include <psio/schema.hpp>
#include <psio/to_key.hpp>
#include <services/user/EventsTables.hpp>
#include <span>
#include <vector>

namespace UserService
{

   struct EventIndexTable
   {
      EventDb                db;
      psibase::AccountNumber service;
      psibase::MethodNumber  event;
   };

   void to_key(const EventIndexTable& obj, auto& stream)
   {
      psio::to_key(obj.db, stream);
      psio::to_key(obj.service, stream);
      psio::to_key(obj.event, stream);
   }

   std::uint64_t keyToEventId(const std::vector<char>& key, std::size_t prefixLen = 0);

   struct EventIndexHandle
   {
      explicit EventIndexHandle(psibase::KvMode mode);
      EventIndexHandle(psibase::KvHandle root, psibase::KvMode mode);
                              operator psibase::KvHandle() const { return value; }
      psibase::UniqueKvHandle value;
   };

   // Returns nullopt unless REvents can look up the field by key: an integer, a
   // bool, a float, an AccountNumber, a string, or a hex blob, possibly optional.
   // builtins must be the custom types that event was compiled with.
   std::optional<KeyInfo> makeKeyInfo(const psio::schema_types::CustomTypes&  builtins,
                                      const psio::schema_types::CompiledType* event,
                                      std::uint8_t                            column);

   // Reads indexed fields directly from a packed event, without its schema.
   class EventKeyReader
   {
     public:
      explicit EventKeyReader(std::span<const char> event);

      // Appends the key encoding of the field to out. Returns false if
      // the event is malformed.
      bool append(const KeyInfo& key, std::vector<char>& out) const;

     private:
      // Returns false if the event is malformed. Sets value to nullopt for an
      // empty optional.
      bool readValue(const KeyInfo& key, std::optional<std::span<const char>>& value) const;

      std::span<const char> data;
      // End of the fixed data, or 0 if the event is not an object
      std::uint32_t fixedEnd = 0;
   };

}  // namespace UserService
