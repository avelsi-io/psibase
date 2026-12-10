#include <services/user/EventIndex.hpp>
#include <services/user/Events.hpp>
#include <services/user/REvents.hpp>

#include <iomanip>
#include <services/system/HttpServer.hpp>
#include <services/system/Transact.hpp>
#include <services/user/Packages.hpp>
#include "TestService.hpp"

#include <catch2/catch_all.hpp>
#include <psibase/DefaultTestChain.hpp>
#include <psibase/testerApi.hpp>

using namespace psibase;
using namespace SystemService;
using namespace UserService;
using namespace psio::schema_types;

HttpRequest makeQuery(std::string_view s)
{
   return {.host        = "events.psibase.io",
           .method      = "POST",
           .target      = "/sql",
           .contentType = "application/sql",
           .body        = std::vector(s.begin(), s.end())};
}

template <typename R>
std::vector<R> query(TestChain& chain, std::string_view s)
{
   auto response = chain.http(makeQuery(s));
   INFO(static_cast<unsigned>(response.status)
        << " " << std::string(response.body.begin(), response.body.end()));
   CHECK(response.status == HttpStatus::ok);
   CHECK(response.contentType == "application/json");
   response.body.push_back('\0');
   psio::json_token_stream stream(response.body.data());
   return psio::from_json<std::vector<R>>(stream);
}

struct ExplainQueryPlan
{
   std::int64_t id;
   std::int64_t parent;
   std::string  detail;
};
PSIO_REFLECT(ExplainQueryPlan, id, parent, detail)

void explain(TestChain& chain, std::string_view s)
{
   auto plan = query<ExplainQueryPlan>(chain, std::string("EXPLAIN QUERY PLAN ") + std::string(s));
   std::vector<std::int64_t> stack;
   for (const auto& row : plan)
   {
      while (!stack.empty() && stack.back() != row.parent)
         stack.pop_back();
      std::cout << std::setw(stack.size() * 2) << "";
      std::cout << row.detail << std::endl;
      stack.push_back(row.id);
   }
}

template <typename T>
   requires requires { typename T::json_stream_operator; }
std::ostream& operator<<(std::ostream& os, const T& value)
{
   os << psio::convert_to_json(value) << std::endl;
   return os;
}

#define REFLECT_EVENT(name, ...)                               \
   using json_stream_operator                       = void;    \
   friend bool operator==(const name&, const name&) = default; \
   PSIO_REFLECT(name, __VA_ARGS__)

struct TestEvent
{
   int                       i = 0;
   double                    d = 0;
   std::vector<std::int32_t> v;
   std::string               s;
   REFLECT_EVENT(TestEvent, i, d, v, s)
};

struct Opt
{
   std::optional<std::int32_t> opt;
   REFLECT_EVENT(Opt, opt)
};

struct Str
{
   std::string s;
   REFLECT_EVENT(Str, s)
};

struct Acct
{
   AccountNumber a;
   REFLECT_EVENT(Acct, a)
};

struct Time
{
   TimePointSec t;
   REFLECT_EVENT(Time, t)
};

TEST_CASE("events")
{
   DefaultTestChain chain;
   auto testService = chain.from(chain.addService<TestService>("Events-TestService.wasm"));
   auto mallory     = chain.from(chain.addAccount("mallory"));

   auto schema = ServiceSchema::make<TestService>();
   std::cout << psio::format_json(schema) << std::endl;
   expect(testService.to<Packages>().setSchema(schema).trace());
   expect(testService.to<TestService>().send(42, 1.414, std::vector{1}, "a").trace());
   expect(testService.to<TestService>().send(72, 3.14159, std::vector{2}, "b").trace());
   expect(testService.to<Events>()
              .addIndex(EventDb::historyEvent, TestService::service, MethodNumber{"testevent"}, 0)
              .trace());
   expect(testService.to<Events>()
              .addIndex(EventDb::historyEvent, TestService::service, MethodNumber{"testevent"}, 1)
              .trace());
   expect(testService.to<TestService>().send(42, 2.718, std::vector{3}, "c").trace());
   expect(testService.to<TestService>().send(91, 1.618, std::vector{4}, "d").trace());

   expect(testService.to<Events>()
              .addIndex(EventDb::historyEvent, TestService::service, MethodNumber{"opt"}, 0)
              .trace());

   CHECK(mallory.to<Events>()
             .addIndex(EventDb::historyEvent, TestService::service, MethodNumber{"opt"}, 0)
             .failed("Wrong sender"));
   CHECK(testService.to<Events>()
             .addIndex(EventDb::historyEvent, TestService::service, MethodNumber{"missing"}, 0)
             .failed("Unknown event"));
   CHECK(testService.to<Events>()
             .addIndex(EventDb::historyEvent, TestService::service, MethodNumber{"testevent"}, 42)
             .failed("Unknown column"));

   explain(
       chain,
       R"""(SELECT * FROM "history.test-svc.opt" WHERE opt > 10 AND OPT < 100 ORDER BY ROWID)""");

   CHECK(query<TestEvent>(
             chain,
             R"""(SELECT i,d,v,s FROM "history.test-svc.testevent" WHERE d > 2 ORDER BY d)""") ==
         std::vector<TestEvent>{{42, 2.718, {3}, "c"}, {72, 3.14159, {2}, "b"}});

   CHECK(query<TestEvent>(
             chain, R"""(SELECT i,d FROM "history.test-svc.testevent" WHERE d > 2 ORDER BY d)""") ==
         std::vector<TestEvent>{{42, 2.718}, {72, 3.14159}});

   CHECK(query<TestEvent>(chain,
                          R"""(SELECT i FROM "history.test-svc.testevent" ORDER BY ROWID)""") ==
         std::vector<TestEvent>{{42}, {72}, {42}, {91}});

   constexpr std::string_view descendingSql =
       R"""(SELECT i FROM "history.test-svc.testevent" ORDER BY ROWID DESC)""";
   CHECK(query<TestEvent>(chain, descendingSql) == std::vector<TestEvent>{{91}, {42}, {72}, {42}});

   {
      std::string plan;
      for (const auto& row : query<ExplainQueryPlan>(
               chain, std::string("EXPLAIN QUERY PLAN ") + std::string(descendingSql)))
      {
         if (!plan.empty())
            plan += '\n';
         plan += row.detail;
      }
      INFO(plan);
      CHECK(plan.find("VIRTUAL TABLE INDEX -1:-") != std::string::npos);
      CHECK(plan.find("USE TEMP B-TREE FOR ORDER BY") == std::string::npos);
   }

   CHECK(
       query<TestEvent>(
           chain,
           R"""(SELECT i FROM "history.test-svc.testevent" WHERE i = '"history.unknown.unknown"')""") ==
       std::vector<TestEvent>{});

   // optional
   expect(testService.to<TestService>().sendOptional(std::nullopt).trace());
   expect(testService.to<TestService>().sendOptional(42).trace());
   CHECK(query<Opt>(chain, R"""(SELECT * FROM "history.test-svc.opt" ORDER BY ROWID)""") ==
         std::vector<Opt>{{}, {42}});
   CHECK(
       query<Opt>(
           chain,
           R"""(SELECT * FROM "history.test-svc.opt" WHERE opt > 10 AND opt < 100 ORDER BY ROWID)""") ==
       std::vector<Opt>{{42}});

   // optional with 8-bit value
   expect(testService.to<Events>()
              .addIndex(EventDb::historyEvent, TestService::service, MethodNumber{"optb"}, 0)
              .trace());
   expect(testService.to<TestService>().sendOptional8(std::nullopt).trace());
   expect(testService.to<TestService>().sendOptional8(42).trace());

   explain(
       chain,
       R"""(SELECT * FROM "history.test-svc.optb" WHERE opt > 10 AND opt < 100 ORDER BY ROWID)""");
   CHECK(query<Opt>(chain, R"""(SELECT * FROM "history.test-svc.optb" ORDER BY ROWID)""") ==
         std::vector<Opt>{{}, {42}});
   CHECK(
       query<Opt>(
           chain,
           R"""(SELECT * FROM "history.test-svc.optb" WHERE opt > 10 AND opt < 100 ORDER BY ROWID)""") ==
       std::vector<Opt>{{42}});

   // string keys
   expect(testService.to<Events>()
              .addIndex(EventDb::historyEvent, TestService::service, MethodNumber{"str"}, 0)
              .trace());
   expect(testService.to<TestService>().sendString("").trace());
   expect(testService.to<TestService>().sendString("a").trace());
   expect(testService.to<TestService>().sendString("b").trace());
   CHECK(query<Str>(chain, R"""(SELECT * FROM "history.test-svc.str" ORDER BY ROWID)""") ==
         std::vector<Str>{{""}, {"a"}, {"b"}});
   CHECK(query<Str>(chain,
                    R"""(SELECT * FROM "history.test-svc.str" WHERE s >= 'a' ORDER BY ROWID)""") ==
         std::vector<Str>{{"a"}, {"b"}});

   // account number keys
   expect(testService.to<TestService>().sendAccount(AccountNumber{"tkucanun"}).trace());
   expect(testService.to<TestService>().sendAccount(AccountNumber{"t1201"}).trace());
   expect(testService.to<TestService>().sendAccount(AccountNumber{"s"}).trace());
   CHECK(query<Acct>(chain, R"""(SELECT * FROM "history.test-svc.account" ORDER BY ROWID)""") ==
         std::vector<Acct>{
             {AccountNumber{"tkucanun"}}, {AccountNumber{"t1201"}}, {AccountNumber{"s"}}});
   CHECK(query<Acct>(
             chain,
             R"""(SELECT * FROM "history.test-svc.account" WHERE a >= 't1201' ORDER BY ROWID)""") ==
         std::vector<Acct>{{AccountNumber{"tkucanun"}}, {AccountNumber{"t1201"}}});
   // repeat the query using an index
   expect(testService.to<Events>()
              .addIndex(EventDb::historyEvent, TestService::service, MethodNumber{"account"}, 0)
              .trace());
   CHECK(query<Acct>(
             chain,
             R"""(SELECT * FROM "history.test-svc.account" WHERE a >= 't1201' ORDER BY ROWID)""") ==
         std::vector<Acct>{{AccountNumber{"tkucanun"}}, {AccountNumber{"t1201"}}});
   // Verify that an explicit collate on the comparison works
   CHECK(
       query<Acct>(
           chain,
           R"""(SELECT * FROM "history.test-svc.account" WHERE a >= 't1201' COLLATE BINARY ORDER BY ROWID)""") ==
       std::vector<Acct>{{AccountNumber{"tkucanun"}}, {AccountNumber{"t1201"}}});

   // time
   expect(testService.to<TestService>().sendTime(TimePointSec{}).trace());
   CHECK(query<Time>(chain, R"""(SELECT * FROM "history.test-svc.time")""") ==
         std::vector<Time>{{TimePointSec{}}});
}

void clearDb(DbId db)
{
   auto key    = std::vector<char>();
   auto handle = kvOpen(db, key, KvMode::readWrite);
   while (raw::kvGreaterEqual(handle, key.data(), key.size(), 0) != -1)
   {
      key = getKey();
      kvRemoveRaw(handle, key);
   }
   kvClose(handle);
}

TEST_CASE("events snapshot")
{
   DefaultTestChain chain;
   auto testService = chain.from(chain.addService<TestService>("Events-TestService.wasm"));
   auto schema      = ServiceSchema::make<TestService>();
   expect(testService.to<Packages>().setSchema(schema).trace());

   expect(testService.to<TestService>().send(42, 1.414, std::vector{1}, "a").trace());
   expect(testService.to<TestService>().send(72, 3.14159, std::vector{2}, "b").trace());
   expect(testService.to<Events>()
              .addIndex(EventDb::historyEvent, TestService::service, MethodNumber{"testevent"}, 0)
              .trace());

   chain.finishBlock();

   // Wipe writeOnly and event databases to simulate the state after loading a snapshot
   clearDb(DbId::writeOnly);
   tester::raw::commitState(chain.nativeHandle());

   chain.startBlock();

   expect(testService.to<TestService>().send(42, 2.718, std::vector{3}, "c").trace());
   expect(testService.to<Events>()
              .addIndex(EventDb::historyEvent, TestService::service, MethodNumber{"testevent"}, 1)
              .trace());
   expect(testService.to<TestService>().send(91, 1.618, std::vector{4}, "d").trace());

   CHECK(query<TestEvent>(
             chain,
             R"""(SELECT i,d,v,s FROM "history.test-svc.testevent" WHERE d > 2 ORDER BY d)""") ==
         std::vector<TestEvent>{{42, 2.718, {3}, "c"}});
}

TEST_CASE("events schema cache invalidation and recovery")
{
   DefaultTestChain chain;
   auto testService = chain.from(chain.addService<TestService>("Events-TestService.wasm"));
   auto schema      = ServiceSchema::make<TestService>();
   expect(testService.to<Packages>().setSchema(schema).trace());

   SECTION("key-encoding schema upgrade invalidates persistent cache")
   {
      // Warm cache with u8 optb schema
      expect(testService.to<TestService>().sendOptional8(10).trace());

      // Upgrade optb's element type from u8 to i8 (same wire bytes, different key sign bit)
      auto& optbType = schema.history.at("optb").type;
      auto& obj      = std::get<Object>(optbType.value);
      obj.members[0].type = Option{.type = Int{.bits = 8, .isSigned = true}};
      expect(testService.to<Packages>().setSchema(schema).trace());

      expect(testService.to<Events>()
                 .addIndex(EventDb::historyEvent, TestService::service, MethodNumber{"optb"}, 0)
                 .trace());
      expect(testService.to<TestService>().sendOptional8(200).trace());  // -56 as i8
      expect(testService.to<TestService>().sendOptional8(15).trace());

      CHECK(query<Opt>(chain,
                       R"""(SELECT opt FROM "history.test-svc.optb" WHERE opt < 0 ORDER BY opt)""") ==
            std::vector<Opt>{{-56}});
   }

   SECTION("corrupted writeOnly cache rows fall back cleanly")
   {
      expect(testService.to<TestService>().send(1, 1.0, std::vector<std::int32_t>{}, "a").trace());
      chain.finishBlock();

      auto writeCacheRow = [&](std::span<const char> val)
      {
         auto key = psio::composite_key(EventIndex::service, eventSchemaCacheTableNum,
                                        std::uint8_t{0}, eventSchemaCacheVersion,
                                        TestService::service, EventDb::historyEvent,
                                        MethodNumber{"testevent"});
         auto h   = kvOpen(DbId::writeOnly, {}, KvMode::readWrite);
         raw::kvPut(h, key.data(), key.size(), val.data(), val.size());
         kvClose(h);
         tester::raw::commitState(chain.nativeHandle());
      };

      auto makeBad = [&](std::vector<FlatType> types)
      {
         return psio::convert_to_frac(CachedEventSchema{
             .formatVersion = eventSchemaCacheVersion,
             .service       = TestService::service,
             .db            = EventDb::historyEvent,
             .event         = MethodNumber{"testevent"},
             .types         = std::move(types),
         });
      };

      // 1) Invalid fracpack bytes
      std::vector<char> garbage{'\xde', '\xad', '\xbe', '\xef'};
      writeCacheRow(garbage);
      chain.startBlock();
      expect(testService.to<TestService>().send(2, 2.0, std::vector<std::int32_t>{}, "b").trace());
      chain.finishBlock();

      // 2) Zero-size scalar
      writeCacheRow(makeBad({FlatType{.kind       = static_cast<std::uint8_t>(CompiledType::scalar),
                                      .isVarSize  = false,
                                      .fixedSize  = 0,
                                      .scalarKind = 1,
                                      .scalarA    = 0,
                                      .scalarB    = 0}}));
      chain.startBlock();
      expect(testService.to<TestService>().send(3, 3.0, std::vector<std::int32_t>{}, "c").trace());
      chain.finishBlock();

      // 3) Out-of-bounds typeIdx
      writeCacheRow(makeBad({FlatType{.kind      = static_cast<std::uint8_t>(CompiledType::object),
                                      .isVarSize = true,
                                      .fixedSize = 4,
                                      .children  = {FlatMember{0, false, 99}}}}));
      chain.startBlock();
      expect(testService.to<TestService>().send(4, 4.0, std::vector<std::int32_t>{}, "d").trace());
      chain.finishBlock();

      // 4) Self-referential fixed-size struct cycle
      writeCacheRow(makeBad({FlatType{.kind      = static_cast<std::uint8_t>(CompiledType::struct_),
                                      .isVarSize = false,
                                      .fixedSize = 4,
                                      .children  = {FlatMember{0, false, 0}}}}));
      chain.startBlock();
      expect(testService.to<TestService>().send(5, 5.0, std::vector<std::int32_t>{}, "e").trace());
      chain.finishBlock();

      // 5) Stale-but-valid cache row (1 column instead of 4) triggers refresh in processIndex
      auto stale1Col = makeBad({
          FlatType{.kind      = static_cast<std::uint8_t>(CompiledType::object),
                   .isVarSize = true,
                   .fixedSize = 4,
                   .children  = {FlatMember{0, false, 1}}},
          FlatType{.kind       = static_cast<std::uint8_t>(CompiledType::scalar),
                   .isVarSize  = false,
                   .fixedSize  = 4,
                   .scalarKind = 1,
                   .scalarA    = 32,
                   .scalarB    = 1},
      });
      writeCacheRow(stale1Col);
      chain.startBlock();
      expect(testService.to<Events>()
                 .addIndex(EventDb::historyEvent, TestService::service, MethodNumber{"testevent"}, 1)
                 .trace());
      chain.finishBlock();
      chain.startBlock();
      chain.finishBlock();

      // 6) Stale-but-valid cache row triggers ensureColBounds refresh in IndexWriter
      writeCacheRow(stale1Col);
      chain.startBlock();
      expect(testService.to<TestService>().send(6, 6.0, std::vector<std::int32_t>{}, "f").trace());

      CHECK(query<TestEvent>(
                chain,
                R"""(SELECT i,d,v,s FROM "history.test-svc.testevent" WHERE d >= 3 ORDER BY d)""") ==
            std::vector<TestEvent>{
                {3, 3.0, {}, "c"}, {4, 4.0, {}, "d"}, {5, 5.0, {}, "e"}, {6, 6.0, {}, "f"}});
   }
}
