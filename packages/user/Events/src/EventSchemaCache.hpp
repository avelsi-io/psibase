#pragma once

#include <map>
#include <optional>
#include <psibase/AccountNumber.hpp>
#include <psibase/MethodNumber.hpp>
#include <psibase/db.hpp>
#include <psibase/schema.hpp>
#include <psio/schema.hpp>
#include <services/user/EventsTables.hpp>
#include <utility>
#include <vector>

namespace UserService
{
   class MaterializedType
   {
     public:
      MaterializedType()                                   = default;
      MaterializedType(const MaterializedType&)            = delete;
      MaterializedType(MaterializedType&&)                 = default;
      MaterializedType& operator=(const MaterializedType&) = delete;
      MaterializedType& operator=(MaterializedType&&)      = default;

      const psio::schema_types::CompiledType* root() const { return ctypes.data(); }

      static std::optional<MaterializedType> fromView(psio::view<const CachedEventSchema> rec);

     private:
      std::vector<psio::schema_types::CompiledType> ctypes;
      std::vector<psio::schema_types::AnyType>      scalars;
   };

   class EventSchemaCache
   {
     public:
      explicit EventSchemaCache(psibase::KvHandle selfRoot);

      std::pair<std::optional<MaterializedType>, bool> load(EventDb                db,
                                                            psibase::AccountNumber svc,
                                                            psibase::MethodNumber  ev);

      std::optional<MaterializedType> refresh(EventDb                db,
                                              psibase::AccountNumber svc,
                                              psibase::MethodNumber  ev,
                                              bool                   hadRow);

      static void clear(psibase::AccountNumber svc);

     private:
      struct ColdSchema
      {
         ColdSchema(const ColdSchema&)            = delete;
         ColdSchema& operator=(const ColdSchema&) = delete;
         explicit ColdSchema(psibase::ServiceSchema&& s);

         psibase::ServiceSchema             schema;
         psio::schema_types::CompiledSchema cschema;
      };

      EventSchemaCacheTable                                       table;
      std::map<psibase::AccountNumber, std::optional<ColdSchema>> cold;
   };
}  // namespace UserService
