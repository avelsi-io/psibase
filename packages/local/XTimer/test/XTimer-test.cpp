#include <services/local/XTimer.hpp>

#include <catch2/catch_test_macros.hpp>
#include <psibase/DefaultTestChain.hpp>
#include <psibase/fileUtil.hpp>
#include <psibase/testerApi.hpp>
#include <services/local/XAdmin.hpp>
#include <services/local/XHttp.hpp>
#include "XTimerTest.hpp"

using namespace psibase;
using namespace LocalService;
using namespace TestService;

namespace
{
   struct WasmFileBody
   {
      std::string       contentType() const { return "application/wasm"; }
      std::vector<char> body() const { return readWholeFile(filename); }
      std::string       filename;
   };

   struct TextBody
   {
      static std::string contentType() { return "text/plain"; }
      static TextBody    unpack(std::vector<char>&& data) { return {{data.begin(), data.end()}}; }
      std::string        value;
   };

   // What the host does when the node's timer expires
   TransactionTrace runOne(TestChain& t)
   {
      transactor<XTimer> xtimer{AccountNumber{}, XTimer::service};
      return tester::runAction(t.nativeHandle(), RunMode::rpc, true, xtimer.runOne());
   }

   std::string state(TestChain& t)
   {
      return t.get<TextBody>(XTimerTest::service, "/state").value;
   }
}  // namespace

TEST_CASE("a timer callback schedules and cancels timers")
{
   DefaultTestChain t;

   t.put(XAdmin::service, "/services/" + XTimerTest::service.str(),
         WasmFileBody{"XTimerTest.wasm"});
   t.post(XHttp::service, "/register_server",
          JsonBody{RegisteredServiceRow{XTimerTest::service, XTimerTest::service}});

   t.post(XTimerTest::service, "/start", EmptyBody{});
   CHECK(state(t) == "0 false");

   expect(runOne(t));
   CHECK(state(t) == "1 true");
   expect(runOne(t));
   CHECK(state(t) == "2 true");
   expect(runOne(t));
   CHECK(state(t) == "3 true");

   // The last callback did not schedule another, and the cancelled ones do not run
   expect(runOne(t));
   CHECK(state(t) == "3 true");
}

TEST_CASE("only the host runs timers")
{
   DefaultTestChain   t;
   transactor<XTimer> xtimer{AccountNumber{"alice"}, XTimer::service};
   expect(tester::runAction(t.nativeHandle(), RunMode::rpc, true, xtimer.runOne()),
          "runOne should be called by the host");
}
