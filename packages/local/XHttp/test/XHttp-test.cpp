#include <services/local/XHttp.hpp>

#include <catch2/catch_test_macros.hpp>
#include <format>
#include <psibase/DefaultTestChain.hpp>
#include <psibase/fileUtil.hpp>
#include <psibase/nativeTables.hpp>
#include <psibase/testerApi.hpp>
#include <services/local/XAdmin.hpp>
#include "XHookTest.hpp"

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

   TransactionTrace startSession(TestChain& t)
   {
      transactor<XHttp> xhttp{AccountNumber{}, XHttp::service};
      return tester::runAction(t.nativeHandle(), RunMode::rpc, true, xhttp.startSession());
   }

   std::string hookCount(TestChain& t)
   {
      return t.get<TextBody>(XHookTest::service, "/count").value;
   }

   void installHookTest(TestChain& t)
   {
      t.put(XAdmin::service, "/services/" + XHookTest::service.str(),
            WasmFileBody{"XHookTest.wasm"});
      t.post(XHttp::service, "/register_server",
             JsonBody{RegisteredServiceRow{XHookTest::service, XHookTest::service}});
   }

   std::string endpointFor(TestChain& t, std::string_view listen)
   {
      HostConfigRow row{"psitest",
                        std::format(R"({{"host":{{"hosts":["psibase.io"],"listen":{}}}}})", listen)};
      tester::raw::checkoutSubjective(t.nativeHandle());
      t.kvPut(row.db, row.key(), row);
      check(tester::raw::commitSubjective(t.nativeHandle()), "Failed to commit changes");
      return t.get<TextBody>(XHookTest::service, "/endpoint").value;
   }
}  // namespace

TEST_CASE("session hooks")
{
   DefaultTestChain t;
   installHookTest(t);

   expect(startSession(t));
   CHECK(hookCount(t) == "0");

   t.post(XHookTest::service, "/register", EmptyBody{});
   expect(startSession(t));
   CHECK(hookCount(t) == "1");
   expect(startSession(t));
   CHECK(hookCount(t) == "2");

   t.post(XHookTest::service, "/clear", EmptyBody{});
   expect(startSession(t));
   CHECK(hookCount(t) == "2");
}

TEST_CASE("only local services register session hooks")
{
   DefaultTestChain  t;
   transactor<XHttp> xhttp{AccountNumber{"alice"}, XHttp::service};
   expect(tester::runAction(t.nativeHandle(), RunMode::rpc, true,
                            xhttp.setSessionHook(MethodNumber{"onSession"})),
          "Only local services can register a session hook");
}

TEST_CASE("node endpoint")
{
   DefaultTestChain t;
   installHookTest(t);

   CHECK(endpointFor(t, "[]") == "none");
   CHECK(endpointFor(t, R"([{"protocol":"https","address":"0.0.0.0","port":443}])") == "none");
   CHECK(endpointFor(t, R"([{"protocol":"http","address":"0.0.0.0","port":8080}])") ==
         "127.0.0.1:8080");
   CHECK(endpointFor(t, R"([{"protocol":"http","address":"10.1.2.3","port":8080}])") ==
         "10.1.2.3:8080");
   CHECK(endpointFor(t, R"([{"protocol":"http","address":"::","port":8080}])") == "[::1]:8080");
   CHECK(endpointFor(t, R"([{"protocol":"http","address":"0.0.0.0","port":8080},
                            {"protocol":"local","path":"/run/psinode.sock"}])") ==
         "/run/psinode.sock");
}

TEST_CASE("only local services get the node endpoint")
{
   DefaultTestChain  t;
   transactor<XHttp> xhttp{AccountNumber{"alice"}, XHttp::service};
   expect(tester::runAction(t.nativeHandle(), RunMode::rpc, true, xhttp.nodeEndpoint()),
          "Only local services can use nodeEndpoint");
}
