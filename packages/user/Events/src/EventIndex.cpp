#include <services/user/EventIndex.hpp>

#include <map>
#include <optional>
#include <psibase/Table.hpp>
#include <psibase/dispatch.hpp>
#include <psibase/nativeTables.hpp>
#include <services/user/Events.hpp>

#include "eventKeys.hpp"

using namespace psibase;
using namespace UserService;

void EventIndex::update(EventDb db, psibase::AccountNumber service, psibase::MethodNumber event)
{
   // mark the table as dirty
   auto dirtyTable = EventIndex{}.open<IndexDirtyTable>();
   dirtyTable.put(IndexDirtyRecord{db, service, event});
}

namespace
{
   std::uint16_t eventLogTableNum(EventDb db)
   {
      switch (db)
      {
         case EventDb::historyEvent:
            return 0;
         case EventDb::merkleEvent:
            return 1;
         default:
            abortMessage("Invalid event db");
      }
   }

   UniqueKvHandle openSelfRoot()
   {
      return psibase::proxyKvOpen(DbId::writeOnly, psio::convert_to_key(EventIndex::service),
                                  KvMode::readWrite);
   }

   UniqueKvHandle openEventsRoot()
   {
      return psibase::proxyKvOpen(DbId::writeOnly, psio::convert_to_key(EventConfig::service),
                                  KvMode::read);
   }

   std::uint64_t getNextEventNumber(const EventNumberTable& numTab, EventDb db)
   {
      if (auto row = numTab.get(db))
         return row->nextEventNumber;
      return 1;
   }

   std::vector<SecondaryIndexInfo> lookupIndexes(const SecondaryIndexTable& table, auto&& key)
   {
      if (auto row = table.getIndex<0>().get(key))
         return std::move(row->indexes);
      return {SecondaryIndexInfo{}};
   }

   SecondaryIndexRecord lookupIndexRecord(const SecondaryIndexTable& table, auto&& key)
   {
      if (auto row = table.getIndex<0>().get(key))
         return std::move(*row);
      auto [db, service, event] = key;
      return {db, service, event, {SecondaryIndexInfo{}}};
   }

   // Appends the indexed fields and the event number. Returns false if the
   // event is malformed.
   bool appendIndexKey(std::vector<char>&        key,
                       const EventKeyReader&     reader,
                       const SecondaryIndexInfo& index,
                       std::uint64_t             eventNum)
   {
      for (const auto& field : index.keys())
      {
         if (!reader.append(field, key))
            return false;
      }
      psio::vector_stream stream{key};
      to_key(eventNum, stream);
      return true;
   }

   class IndexWriter
   {
     public:
      explicit IndexWriter(KvHandle selfRoot)
          : secondary(selfRoot, psio::convert_to_key(secondaryIndexTableNum), KvMode::read),
            handle(selfRoot, KvMode::write)
      {
      }

      bool operator()(EventTable& events, EventDb db, std::uint64_t eventNum)
      {
         auto row = events.getView(eventNum);
         if (!row)
            return false;

         const auto&    entry = getEntry(db, row->service().unpack(), row->type().unpack());
         EventKeyReader reader{row->rawData()};
         for (const auto& index : entry.indexes)
         {
            key.assign(entry.keyPrefix.begin(), entry.keyPrefix.end());
            psio::vector_stream stream{key};
            to_key(index.indexNum, stream);
            if (appendIndexKey(key, reader, index, eventNum))
               psibase::raw::kvPut(handle, key.data(), key.size(), nullptr, 0);
         }
         return true;
      }

     private:
      using EventKey = std::tuple<EventDb, AccountNumber, MethodNumber>;

      struct EventEntry
      {
         std::vector<SecondaryIndexInfo> indexes;
         std::vector<char>               keyPrefix;
      };

      const EventEntry& getEntry(EventDb db, AccountNumber svc, MethodNumber ev)
      {
         EventKey k{db, svc, ev};
         if (lastEntry && lastKey == k)
            return *lastEntry;

         auto [it, inserted] = entries.try_emplace(k);
         if (inserted)
         {
            auto& e   = it->second;
            e.indexes = lookupIndexes(secondary, k);
            psio::vector_stream stream{e.keyPrefix};
            to_key(EventIndexTable{db, svc, ev}, stream);
         }
         lastKey   = k;
         lastEntry = &it->second;
         return *lastEntry;
      }

      std::vector<char>              key;
      SecondaryIndexTable            secondary;
      EventIndexHandle               handle;
      std::map<EventKey, EventEntry> entries;
      EventKey                       lastKey{};
      const EventEntry*              lastEntry = nullptr;
   };

   bool processInit(EventDb db, std::uint32_t& max_steps, std::uint64_t& end)
   {
      auto        selfRoot = openSelfRoot();
      auto        evRoot   = openEventsRoot();
      IndexWriter writer{selfRoot};
      EventTable  events{evRoot, psio::convert_to_key(eventLogTableNum(db)), KvMode::read};
      for (; max_steps; --max_steps)
      {
         if (--end == 0)
            return false;
         if (!writer(events, db, end))
            return false;
      }
      return true;
   }

   bool processIndex(std::uint32_t& maxSteps, PendingIndexRecord& item)
   {
      EventIndexTable  id{item.db, item.service, item.event};
      auto             selfRoot = openSelfRoot();
      EventIndexHandle handle{selfRoot, KvMode::readWrite};
      auto             key = psio::convert_to_key(id);
      if (item.endKey != 0)
      {
         key.push_back(0xff);
      }
      else
      {
         key.push_back(item.info.indexNum);
      }
      auto prefixLen = key.size();
      key.insert(key.end(), item.nextKey.begin(), item.nextKey.end());
      auto processRows = [&](auto&& f)
      {
         while (maxSteps)
         {
            if (!f())
               return false;
            --maxSteps;
            key.push_back(0);
            std::uint32_t size =
                psibase::raw::kvGreaterEqual(handle, key.data(), key.size(), prefixLen);
            if (size == -1)
            {
               return false;
            }
            auto keySize = psibase::raw::getKey(nullptr, 0);
            key.resize(keySize);
            psibase::raw::getKey(key.data(), key.size());
         }
         item.nextKey.assign(key.begin() + prefixLen, key.end());
         return true;
      };
      if (item.endKey != 0)
      {
         auto       evRoot = openEventsRoot();
         EventTable events{evRoot, psio::convert_to_key(eventLogTableNum(item.db)), KvMode::read};
         std::vector<char> subkey{key.begin(), key.begin() + prefixLen};
         subkey.back() = item.info.indexNum;
         bool more     = processRows(
             [&]
             {
                auto eventNum = keyToEventId(key, prefixLen);
                if (eventNum >= item.endKey)
                   return false;
                auto event = events.getView(eventNum);
                if (!event)
                   return true;
                if (appendIndexKey(subkey, EventKeyReader{event->rawData()}, item.info, eventNum))
                   psibase::raw::kvPut(handle, subkey.data(), subkey.size(), nullptr, 0);
                subkey.resize(prefixLen);
                return true;
             });
         if (!more)
         {
            // mark index as ready
            SecondaryIndexTable secondary{selfRoot,
                                          psio::convert_to_key(secondaryIndexReadyTableNum),
                                          KvMode::readWrite};
            auto row = lookupIndexRecord(secondary, std::tuple(item.db, item.service, item.event));
            row.indexes.push_back(item.info);
            secondary.put(row);
         }
         return more;
      }
      else
      {
         return processRows(
             [&]
             {
                psibase::kvRemoveRaw(handle, key);
                return true;
             });
      }
   }

   bool processQueue(std::uint32_t maxSteps)
   {
      auto queue = EventIndex{}.open<PendingIndexTable>();

      for (auto item : queue.getIndex<0>())
      {
         bool more = (item.endKey != 0 && item.nextKey.empty())
                         ? processInit(item.db, maxSteps, item.endKey)
                         : processIndex(maxSteps, item);
         if (more)
         {
            queue.put(item);
            return true;
         }
         else
         {
            queue.remove(item);
         }
      }
      return false;
   }

   DbIndexStatus initStatus(DbIndexStatusTable& table, const EventNumberTable& numTab, EventDb db)
   {
      if (auto result = table.get(db))
         return *result;

      auto queue = EventIndex{}.open<PendingIndexTable>();

      auto queueRow =
          PendingIndexRecord{.seq = 0, .db = db, .endKey = getNextEventNumber(numTab, db)};
      // Find the first available sequence number
      {
         if (auto last = queue.getIndex<0>().last())
            queueRow.seq = (*last).seq + 1;
      }
      queue.put(queueRow);
      DbIndexStatus result{.db = db, .nextEventNumber = queueRow.endKey};
      table.put(result);
      return result;
   }
}  // namespace

// Checks event tables that have been marked as dirty and
// queues any required index updates.
void queueIndexChanges()
{
   auto status          = EventIndex{}.open<DbIndexStatusTable>().getIndex<0>();
   auto getNextEventNum = [&](EventDb db)
   {
      if (auto result = status.get(db))
         return result->nextEventNumber;
      return static_cast<std::uint64_t>(1);
   };

   auto objective  = EventConfig{}.open<SecondaryIndexTable>();
   auto subjective = EventIndex{}.open<DbId::writeOnly, secondaryIndexTableNum>();
   auto ready      = EventIndex{}.open<DbId::writeOnly, secondaryIndexReadyTableNum>();
   auto dirtyTable = EventIndex{}.open<IndexDirtyTable>();
   auto queue      = EventIndex{}.open<PendingIndexTable>();

   auto handle = EventIndexHandle{KvMode::read};

   std::uint64_t nextSeq;
   {
      if (auto last = queue.getIndex<0>().last())
         nextSeq = last->seq + 1;
      else
         nextSeq = 0;
   }
   for (auto dirty : dirtyTable.getIndex<0>())
   {
      auto requestRecord = lookupIndexRecord(objective, dirty.primaryKey());
      subjective.put(requestRecord);
      auto requested      = requestRecord.indexes;
      auto existingRecord = lookupIndexRecord(ready, dirty.primaryKey());
      auto existing       = existingRecord.indexes;
      for (const auto& pending : queue.getIndex<1>().subindex(dirty.primaryKey()))
      {
         if (pending.endKey != 0)
         {
            existing.push_back(pending.info);
         }
      }
      // TODO: apply subjective filters
      std::vector<SecondaryIndexInfo> added;
      std::vector<SecondaryIndexInfo> removed;
      std::ranges::sort(requested);
      std::ranges::sort(existing);
      std::ranges::set_difference(existing, requested, std::back_inserter(removed));
      std::ranges::set_difference(requested, existing, std::back_inserter(added));
      bool completedSome      = false;
      auto processDifferences = [&](const auto& items, bool add)
      {
         for (const auto& info : items)
         {
            PendingIndexRecord queueItem{nextSeq, dirty.db, dirty.service, dirty.event, info};
            if (add)
            {
               queueItem.endKey = getNextEventNum(dirty.db);
            }
            auto existing = queue.getIndex<1>().get(queueItem.byIndex());
            if (existing && (existing->endKey != 0) != add)
            {
               // cancel pending opposite operation on the same index
               queue.remove(*existing);
               existing.reset();
            }
            if (!existing)
            {
               auto key =
                   psio::convert_to_key(EventIndexTable{dirty.db, dirty.service, dirty.event});
               if (add)
               {
                  key.push_back(0xFF);
               }
               else
               {
                  key.push_back(info.indexNum);
               }
               std::uint32_t size =
                   psibase::raw::kvGreaterEqual(handle, key.data(), key.size(), key.size());
               if (!add)
               {
                  std::erase(existingRecord.indexes, info);
                  completedSome = true;
               }
               if (size == -1)
               {
                  if (add)
                  {
                     existingRecord.indexes.push_back(info);
                     completedSome = true;
                  }
               }
               else
               {
                  queueItem.nextKey = psibase::getKey();
                  queueItem.nextKey.erase(queueItem.nextKey.begin(),
                                          queueItem.nextKey.begin() + key.size());
                  queue.put(queueItem);
                  ++nextSeq;
               }
            }
         }
      };
      processDifferences(added, true);
      processDifferences(removed, false);
      if (completedSome)
      {
         std::ranges::sort(existingRecord.indexes);
         ready.put(existingRecord);
      }
      dirtyTable.remove(dirty);
   }
}

void EventIndex::sync()
{
   auto                          selfRoot = openSelfRoot();
   DbIndexStatusTable            table{selfRoot, psio::convert_to_key(dbIndexStatusTableNum),
                             KvMode::readWrite};
   auto                          numTab = EventConfig{}.open<EventNumberTable>(KvMode::read);
   std::optional<UniqueKvHandle> evRoot;
   std::optional<IndexWriter>    writer;
   for (auto db : {EventDb::historyEvent, EventDb::merkleEvent})
   {
      auto status   = initStatus(table, numTab, db);
      auto eventNum = status.nextEventNumber;
      auto eventEnd = getNextEventNumber(numTab, db);
      if (eventNum == eventEnd)
         continue;
      if (!writer)
      {
         evRoot.emplace(openEventsRoot());
         writer.emplace(selfRoot);
      }
      EventTable events{*evRoot, psio::convert_to_key(eventLogTableNum(db)), KvMode::read};
      for (; eventNum != eventEnd; ++eventNum)
      {
         if (!(*writer)(events, db, eventNum))
            abortMessage(std::format("Missing event {}", eventNum));
      }
      status.nextEventNumber = eventNum;
      table.put(status);
   }
}

void EventIndex::onBlock()
{
   queueIndexChanges();
   processQueue(1000);
}

PSIBASE_DISPATCH(UserService::EventIndex)
