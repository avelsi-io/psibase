#pragma once

#include <cstdint>
#include <optional>
#include <psibase/AccountNumber.hpp>
#include <psibase/MethodNumber.hpp>
#include <psibase/Table.hpp>
#include <psibase/crypto.hpp>
#include <psibase/db.hpp>
#include <psibase/schema.hpp>
#include <psio/reflect.hpp>
#include <span>
#include <vector>

namespace UserService
{
   using psibase::EventDb;
   using psibase::ServiceSchema;

   struct EventNumberRecord
   {
      EventDb              type;
      psibase::EventNumber nextEventNumber;
      PSIO_REFLECT(EventNumberRecord, type, nextEventNumber)
   };
   using EventNumberTable = psibase::Table<EventNumberRecord, &EventNumberRecord::type>;
   PSIO_REFLECT_TYPENAME(EventNumberTable)

   struct EventRecord
   {
      psibase::EventNumber   id;
      psibase::AccountNumber service;
      psibase::MethodNumber  type;
      std::vector<char>      rawData;
      PSIO_REFLECT(EventRecord, id, service, type, rawData);
   };
   using EventTable = psibase::Table<EventRecord, &EventRecord::id>;
   PSIO_REFLECT_TYPENAME(EventTable)

   struct EventMerkleRecord
   {
      psibase::Merkle merkle;
      PSIO_REFLECT(EventMerkleRecord, merkle)
   };
   using EventMerkleTable = psibase::Table<EventMerkleRecord, psibase::SingletonKey{}>;
   PSIO_REFLECT_TYPENAME(EventMerkleTable)

   // The location and key encoding of an indexed top-level event field
   struct KeyInfo
   {
      enum Kind : std::uint8_t
      {
         unsignedInt,
         signedInt,
         floatingPoint,
         fixedBytes,
         bytes,
      };
      static constexpr std::uint8_t optional = 0x80;

      std::uint16_t fixedOffset;
      // A Kind, possibly combined with optional
      std::uint8_t type;
      // The size of a fixed-size value. 0 for bytes.
      std::uint8_t size;

      Kind        kind() const { return static_cast<Kind>(type & ~optional); }
      bool        isOptional() const { return type & optional; }
      friend auto operator<=>(const KeyInfo&, const KeyInfo&) = default;
   };
   PSIO_REFLECT(KeyInfo, definitionWillNotChange(), fixedOffset, type, size)

   struct SecondaryIndexInfo
   {
      std::uint8_t indexNum = 0xff;
      // Set iff indexNum != 0xff
      std::optional<KeyInfo> key;
      // TODO: allow indexes over multiple columns
      std::span<const KeyInfo> keys() const
      {
         if (key)
            return {&*key, 1};
         else
            return {};
      }
      int getPos() const
      {
         if (indexNum == 0xff)
            return 0;
         else
            return indexNum + 1;
      }
      friend auto operator<=>(const SecondaryIndexInfo&, const SecondaryIndexInfo&) = default;
   };
   PSIO_REFLECT(SecondaryIndexInfo, indexNum, key)

   struct SecondaryIndexRecord
   {
      EventDb                         db;
      psibase::AccountNumber          service;
      psibase::MethodNumber           event;
      std::vector<SecondaryIndexInfo> indexes;
      using PrimaryKey = psibase::CompositeKey<&SecondaryIndexRecord::db,
                                               &SecondaryIndexRecord::service,
                                               &SecondaryIndexRecord::event>;
   };
   PSIO_REFLECT(SecondaryIndexRecord, db, service, event, indexes);

   // The queue of indexes being added or removed
   struct PendingIndexRecord
   {
      std::uint64_t          seq;
      EventDb                db;
      psibase::AccountNumber service;
      psibase::MethodNumber  event;
      SecondaryIndexInfo     info;
      // There are three different operations that might be queued:
      // Init: nextKey.size() == 0, endKey > 0, operates in reverse order
      // Add: nextKey.size() == 8, endKey > 0
      // Remove: endKey == 0
      std::vector<char> nextKey;
      std::uint64_t     endKey;
      using ByIndex = psibase::CompositeKey<&PendingIndexRecord::db,
                                            &PendingIndexRecord::service,
                                            &PendingIndexRecord::event,
                                            &PendingIndexRecord::info>;
      auto byIndex() const { return ByIndex{}(*this); }
   };
   PSIO_REFLECT(PendingIndexRecord, seq, db, service, event, info, nextKey, endKey)

   // For each db, tracks the lowest event number that has not been indexed.
   struct DbIndexStatus
   {
      EventDb       db;
      std::uint64_t nextEventNumber;
   };
   PSIO_REFLECT(DbIndexStatus, db, nextEventNumber);

   // Used to pass information about index changes from objective to subjective.
   //
   // Whenever an index is added or removed, a row in this table is created.
   // onBlock will clear entries as it processes them.
   struct IndexDirtyRecord
   {
      EventDb                db;
      psibase::AccountNumber service;
      psibase::MethodNumber  event;
      using PrimaryKey = psibase::
          CompositeKey<&IndexDirtyRecord::db, &IndexDirtyRecord::service, &IndexDirtyRecord::event>;
      auto primaryKey() const { return PrimaryKey{}(*this); }
   };
   PSIO_REFLECT(IndexDirtyRecord, db, service, event)

   using ServiceSchemaTable = psibase::Table<ServiceSchema, &ServiceSchema::service>;
   using DbIndexStatusTable = psibase::Table<DbIndexStatus, &DbIndexStatus::db>;
   PSIO_REFLECT_TYPENAME(DbIndexStatusTable)
   using SecondaryIndexTable =
       psibase::Table<SecondaryIndexRecord, SecondaryIndexRecord::PrimaryKey{}>;
   PSIO_REFLECT_TYPENAME(SecondaryIndexTable)
   using PendingIndexTable =
       psibase::Table<PendingIndexRecord, &PendingIndexRecord::seq, PendingIndexRecord::ByIndex{}>;
   PSIO_REFLECT_TYPENAME(PendingIndexTable)
   using IndexDirtyTable = psibase::Table<IndexDirtyRecord, IndexDirtyRecord::PrimaryKey{}>;
   PSIO_REFLECT_TYPENAME(IndexDirtyTable)

   using EventsTables =
       psibase::WriteOnlyTables<DbIndexStatusTable,
                                void,  // The actual indexes are not a regular table
                                SecondaryIndexTable,
                                PendingIndexTable,
                                IndexDirtyTable,
                                void,  // objective
                                ServiceSchemaTable,
                                SecondaryIndexTable>;

   constexpr std::uint16_t dbIndexStatusTableNum{0};
   constexpr std::uint16_t eventIndexesNum{1};
   // There are three copies of the list of secondary indexes:
   // - spec: The indexes requested by services
   // - all: Derived from spec by applying subjective rules
   // - ready: A subset of all containing only indexes that are fully synced
   constexpr std::uint16_t secondaryIndexTableNum{2};
   //constexpr std::uint16_t secondaryIndexSpecTableNum{5};
   constexpr std::uint16_t secondaryIndexReadyTableNum{7};

}  // namespace UserService

namespace psibase
{
   PSIO_REFLECT_TYPENAME(UserService::ServiceSchemaTable)
}
