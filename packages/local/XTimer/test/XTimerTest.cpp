#include "XTimerTest.hpp"

#include <psibase/dispatch.hpp>
#include <services/local/XTimer.hpp>

using namespace psibase;
using namespace TestService;
using namespace LocalService;

namespace
{
   // Always in the past
   constexpr MonotonicTimePointUSec due{};
}  // namespace

std::optional<HttpReply> XTimerTest::serveSys(HttpRequest request)
{
   auto path = request.path();
   if (path == "/start")
   {
      PSIBASE_SUBJECTIVE_TX
      {
         open<TimerCountTable>().put({.limit = 3});
         to<XTimer>().runAt(due, MethodNumber{"onTimer"});
      }
      return HttpReply{};
   }
   else if (path == "/state")
   {
      TimerCountRow row;
      PSIBASE_SUBJECTIVE_TX
      {
         row = open<TimerCountTable>().get({}).value_or(TimerCountRow{});
      }
      auto body = std::format("{} {}", row.count, row.cancelled);
      return HttpReply{.contentType = "text/plain", .body = {body.begin(), body.end()}};
   }
   return {};
}

void XTimerTest::onTimer(std::uint64_t id)
{
   check(getSender() == XTimer::service, "Wrong sender");
   auto later = to<XTimer>().runAt(MonotonicTimePointUSec::max(), MethodNumber{"onTimer"});
   auto row   = TimerCountRow{};
   PSIBASE_SUBJECTIVE_TX
   {
      auto table = open<TimerCountTable>();
      row        = table.get({}).value_or(TimerCountRow{});
      ++row.count;
      row.cancelled = to<XTimer>().cancel(later);
      if (row.count < row.limit)
         to<XTimer>().runAt(due, MethodNumber{"onTimer"});
      table.put(row);
   }
}

PSIBASE_DISPATCH(XTimerTest)
