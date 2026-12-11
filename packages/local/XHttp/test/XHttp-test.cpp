#include <services/local/XHttp.hpp>

#include <catch2/catch_test_macros.hpp>
#include <psibase/DefaultTestChain.hpp>
#include <psibase/fileUtil.hpp>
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
}  // namespace

TEST_CASE("session hooks")
{
   DefaultTestChain t;

   t.put(XAdmin::service, "/services/" + XHookTest::service.str(),
         WasmFileBody{"XHookTest.wasm"});
   t.post(XHttp::service, "/register_server",
          JsonBody{RegisteredServiceRow{XHookTest::service, XHookTest::service}});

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
