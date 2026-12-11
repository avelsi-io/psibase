#include "XHookTest.hpp"

#include <psibase/dispatch.hpp>
#include <services/local/XHttp.hpp>

using namespace psibase;
using namespace TestService;
using namespace LocalService;

std::optional<HttpReply> XHookTest::serveSys(HttpRequest request)
{
   auto path = request.path();
   if (path == "/register")
   {
      to<XHttp>().setSessionHook(MethodNumber{"onSession"});
      return HttpReply{};
   }
   else if (path == "/clear")
   {
      to<XHttp>().clearSessionHook();
      return HttpReply{};
   }
   else if (path == "/count")
   {
      std::uint32_t count = 0;
      PSIBASE_SUBJECTIVE_TX
      {
         count = open<HookCountTable>().get({}).value_or(HookCountRow{}).count;
      }
      auto body = std::to_string(count);
      return HttpReply{.contentType = "text/plain", .body = {body.begin(), body.end()}};
   }
   else if (path == "/endpoint")
   {
      auto endpoint = to<XHttp>().nodeEndpoint();
      auto body     = endpoint ? to_string(*endpoint) : std::string("none");
      return HttpReply{.contentType = "text/plain", .body = {body.begin(), body.end()}};
   }
   return {};
}

void XHookTest::onSession()
{
   check(getSender() == XHttp::service, "Wrong sender");
   PSIBASE_SUBJECTIVE_TX
   {
      auto table = open<HookCountTable>();
      auto row   = table.get({}).value_or(HookCountRow{});
      ++row.count;
      table.put(row);
   }
}

PSIBASE_DISPATCH(XHookTest)
