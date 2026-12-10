#include "EventSchemaCache.hpp"

#include <algorithm>
#include <services/user/EventIndex.hpp>
#include <services/user/Packages.hpp>

using namespace psibase;
using namespace psio::schema_types;

namespace UserService
{
   namespace
   {
      bool hasNonHeapCycle(const std::vector<CompiledType>& ctypes)
      {
         const std::size_t n = ctypes.size();
         // 0 = unvisited, 1 = on stack, 2 = done
         std::vector<std::uint8_t>              state(n, 0);
         std::vector<std::pair<std::size_t, std::size_t>> stack;
         const CompiledType*                    base = ctypes.data();

         auto follows = [](CompiledType::Kind k)
         {
            return k == CompiledType::struct_ || k == CompiledType::object ||
                   k == CompiledType::array || k == CompiledType::nested;
         };

         for (std::size_t start = 0; start < n; ++start)
         {
            if (state[start] != 0 || !follows(ctypes[start].kind))
               continue;
            state[start] = 1;
            stack.emplace_back(start, 0);
            while (!stack.empty())
            {
               auto& [u, next] = stack.back();
               const auto& kids = ctypes[u].children;
               if (next == kids.size())
               {
                  state[u] = 2;
                  stack.pop_back();
                  continue;
               }
               const auto& m = kids[next++];
               if (m.is_optional)
                  continue;
               auto v = static_cast<std::size_t>(m.type - base);
               if (!follows(ctypes[v].kind))
                  continue;
               if (state[v] == 1)
                  return true;
               if (state[v] == 0)
               {
                  state[v] = 1;
                  stack.emplace_back(v, 0);
               }
            }
         }
         return false;
      }

      bool validateLayout(const std::vector<CompiledType>& ctypes)
      {
         if (hasNonHeapCycle(ctypes))
            return false;

         for (const auto& ct : ctypes)
         {
            switch (ct.kind)
            {
               case CompiledType::scalar:
                  if (ct.is_variable_size)
                     return false;
                  break;
               case CompiledType::container:
               {
                  if (!ct.is_variable_size || ct.fixed_size != 0)
                     return false;
                  const auto& m = ct.children[0];
                  if (m.fixed_offset != 0)
                     return false;
                  if (!m.is_optional && !m.type->is_variable_size && m.type->fixed_size == 0)
                     return false;
                  break;
               }
               case CompiledType::array:
               {
                  const auto& m = ct.children[0];
                  if (m.fixed_offset != 0)
                     return false;
                  bool elemVar = m.is_optional || m.type->is_variable_size;
                  if (ct.is_variable_size != elemVar)
                     return false;
                  std::uint32_t elemSize = elemVar ? 4u : m.type->fixed_size;
                  if (elemSize == 0 || ct.fixed_size % elemSize != 0)
                     return false;
                  break;
               }
               case CompiledType::object:
               case CompiledType::struct_:
               {
                  if (ct.kind == CompiledType::object && !ct.is_variable_size)
                     return false;
                  std::uint32_t off = 0;
                  bool          var = false;
                  for (const auto& m : ct.children)
                  {
                     bool mVar = m.is_optional || m.type->is_variable_size;
                     var |= mVar;
                     if (m.fixed_offset != off)
                        return false;
                     std::uint32_t step = mVar ? 4u : m.type->fixed_size;
                     if (!mVar && step == 0 && m.type->kind != CompiledType::array)
                        return false;
                     if (step > 0xffffu - off)
                        return false;
                     off += step;
                  }
                  if (ct.fixed_size != off)
                     return false;
                  if (ct.kind == CompiledType::struct_ && ct.is_variable_size != var)
                     return false;
                  break;
               }
               case CompiledType::variant:
               case CompiledType::optional:
               case CompiledType::nested:
                  if (!ct.is_variable_size || ct.fixed_size != 0)
                     return false;
                  for (const auto& m : ct.children)
                     if (m.fixed_offset != 0 || m.is_optional)
                        return false;
                  break;
               default:
                  return false;
            }
         }
         return true;
      }

      CachedEventSchema flattenType(EventDb             db,
                                    AccountNumber       svc,
                                    MethodNumber        ev,
                                    const CompiledType* root)
      {
         CachedEventSchema rec{.formatVersion = eventSchemaCacheVersion,
                               .service       = svc,
                               .db            = db,
                               .event         = ev};
         std::map<const CompiledType*, std::uint32_t> seen;
         std::vector<const CompiledType*>             queue;

         auto intern = [&](const CompiledType* ct) -> std::uint32_t
         {
            if (auto it = seen.find(ct); it != seen.end())
               return it->second;
            auto idx = static_cast<std::uint32_t>(rec.types.size());
            seen.emplace(ct, idx);
            rec.types.emplace_back();
            queue.push_back(ct);
            return idx;
         };

         intern(root);
         for (std::size_t q = 0; q < queue.size(); ++q)
         {
            const CompiledType* ct = queue[q];
            FlatType            ft{
                           .kind       = static_cast<std::uint8_t>(ct->kind),
                           .isVarSize  = ct->is_variable_size,
                           .fixedSize  = ct->fixed_size,
                           .scalarKind = 0,
                           .scalarA    = 0,
                           .scalarB    = 0,
            };
            if (ct->kind == CompiledType::scalar && ct->original_type)
            {
               if (const auto* it = std::get_if<Int>(&ct->original_type->value))
               {
                  ft.scalarKind = 1;
                  ft.scalarA    = it->bits;
                  ft.scalarB    = it->isSigned ? 1u : 0u;
               }
               else if (const auto* fl = std::get_if<Float>(&ct->original_type->value))
               {
                  ft.scalarKind = 2;
                  ft.scalarA    = fl->exp;
                  ft.scalarB    = fl->mantissa;
               }
            }
            ft.children.reserve(ct->children.size());
            for (const auto& m : ct->children)
            {
               ft.children.push_back(FlatMember{
                   .fixedOffset = m.fixed_offset,
                   .isOptional  = m.is_optional,
                   .typeIdx     = intern(m.type),
               });
            }
            rec.types[q] = std::move(ft);
         }
         return rec;
      }
   }  // namespace

   std::optional<MaterializedType> MaterializedType::fromView(
       psio::view<const CachedEventSchema> rec)
   {
      static const AnyType nonScalar{Object{}};
      auto                 types = rec.types();
      std::size_t          n     = types.size();
      if (n == 0)
         return std::nullopt;

      MaterializedType res;
      res.ctypes.resize(n);
      res.scalars.reserve(n);

      for (std::size_t i = 0; i < n; ++i)
      {
         auto         ft   = types[i];
         std::uint8_t kind = ft.kind();
         if (kind > static_cast<std::uint8_t>(CompiledType::nested))
            return std::nullopt;

         auto        ckind = static_cast<CompiledType::Kind>(kind);
         auto        kids  = ft.children();
         std::size_t nKids = kids.size();
         switch (ckind)
         {
            case CompiledType::container:
            case CompiledType::array:
            case CompiledType::optional:
            case CompiledType::nested:
               if (nKids != 1)
                  return std::nullopt;
               break;
            case CompiledType::struct_:
               if (nKids == 0)
                  return std::nullopt;
               break;
            case CompiledType::scalar:
               if (nKids != 0)
                  return std::nullopt;
               break;
            default:
               break;
         }

         std::uint8_t  sk  = ft.scalarKind();
         std::uint32_t sa  = ft.scalarA();
         std::uint32_t sb  = ft.scalarB();
         std::uint32_t fsz = ft.fixedSize();

         auto& ct            = res.ctypes[i];
         ct.kind             = ckind;
         ct.is_variable_size = ft.isVarSize();
         ct.custom_id        = -1;
         ct.fixed_size       = fsz;

         if (ckind == CompiledType::scalar)
         {
            if (sk == 1)
            {
               if (sa == 0 || sb > 1 || fsz == 0 || fsz != (sa + 7) / 8)
                  return std::nullopt;
               res.scalars.emplace_back(Int{.bits = sa, .isSigned = sb != 0});
               ct.original_type = &res.scalars.back();
            }
            else if (sk == 2)
            {
               if (sa == 0 || sb == 0 || sa + sb < sa || fsz == 0 || fsz != (sa + sb + 7) / 8)
                  return std::nullopt;
               res.scalars.emplace_back(Float{.exp = sa, .mantissa = sb});
               ct.original_type = &res.scalars.back();
            }
            else
            {
               return std::nullopt;
            }
         }
         else
         {
            if (sk != 0)
               return std::nullopt;
            ct.original_type = &nonScalar;
         }

         ct.children.reserve(nKids);
         for (std::size_t j = 0; j < nKids; ++j)
         {
            auto          fm   = kids[j];
            std::uint32_t tidx = fm.typeIdx();
            if (tidx >= n)
               return std::nullopt;
            ct.children.push_back(CompiledMember{
                .fixed_offset = fm.fixedOffset(),
                .is_optional  = fm.isOptional(),
                .type         = &res.ctypes[tidx],
            });
         }
      }
      if (!validateLayout(res.ctypes))
         return std::nullopt;
      return res;
   }

   EventSchemaCache::ColdSchema::ColdSchema(ServiceSchema&& s)
       : schema(std::move(s)), cschema(schema.types, CustomTypes{}, schema.eventTypes())
   {
   }

   EventSchemaCache::EventSchemaCache(KvHandle selfRoot)
       : table(selfRoot, psio::convert_to_key(eventSchemaCacheTableNum), KvMode::readWrite)
   {
   }

   std::pair<std::optional<MaterializedType>, bool> EventSchemaCache::load(EventDb       db,
                                                                           AccountNumber svc,
                                                                           MethodNumber  ev)
   {
      auto key  = std::tuple(eventSchemaCacheVersion, svc, db, ev);
      auto view = table.getIndex<0>().getView(key);
      if (view && view.validate())
      {
         if (auto mat = MaterializedType::fromView(*view))
            return {std::move(mat), true};
      }
      return {refresh(db, svc, ev, static_cast<bool>(view)), false};
   }

   std::optional<MaterializedType> EventSchemaCache::refresh(EventDb       db,
                                                             AccountNumber svc,
                                                             MethodNumber  ev,
                                                             bool          hadRow)
   {
      auto [it, inserted] = cold.try_emplace(svc);
      if (inserted)
      {
         if (auto s = to<Packages>().getSchema(svc))
            it->second.emplace(std::move(*s));
      }
      auto key = std::tuple(eventSchemaCacheVersion, svc, db, ev);
      if (!it->second)
      {
         if (hadRow)
            table.erase(key);
         return std::nullopt;
      }
      const AnyType* type = it->second->schema.getType(true, db, ev);
      if (!type)
      {
         if (hadRow)
            table.erase(key);
         return std::nullopt;
      }
      const CompiledType* ctype = it->second->cschema.get(type);
      if (!ctype)
      {
         if (hadRow)
            table.erase(key);
         return std::nullopt;
      }
      auto flat  = flattenType(db, svc, ev, ctype);
      auto bytes = psio::convert_to_frac(flat);
      bool write = true;
      if (hadRow)
      {
         if (auto prev = table.getIndex<0>().getView(key);
             prev && std::ranges::equal(prev.data_without_size_prefix(), bytes))
         {
            write = false;
         }
      }
      if (write)
         table.put(flat);
      return MaterializedType::fromView(
          psio::view<const CachedEventSchema>(psio::prevalidated{bytes}));
   }

   void EventSchemaCache::clear(AccountNumber svc)
   {
      auto handle = psibase::proxyKvOpen(
          DbId::writeOnly, psio::composite_key(EventIndex::service, eventSchemaCacheTableNum),
          KvMode::readWrite);
      auto              prefix = psio::composite_key(std::uint8_t{0}, eventSchemaCacheVersion, svc);
      std::vector<char> key    = prefix;
      while (psibase::raw::kvGreaterEqual(handle, key.data(), key.size(), prefix.size()) != -1)
      {
         key = psibase::getKey();
         psibase::kvRemoveRaw(handle, key);
      }
   }
}  // namespace UserService
