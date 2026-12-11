#pragma once

#include <psibase/Rpc.hpp>
#include <psibase/Service.hpp>
#include <psibase/Table.hpp>

namespace TestService
{
   struct TimerCountRow
   {
      std::uint32_t count     = 0;
      std::uint32_t limit     = 0;
      bool          cancelled = false;
      PSIO_REFLECT(TimerCountRow, count, limit, cancelled)
   };
   using TimerCountTable = psibase::Table<TimerCountRow, psibase::SingletonKey{}>;
   PSIO_REFLECT_TYPENAME(TimerCountTable)

   /// Its timer callback schedules the next run, up to a limit
   struct XTimerTest : psibase::Service
   {
      static constexpr auto service = psibase::AccountNumber{"x-ticker"};
      using Subjective              = psibase::SubjectiveTables<TimerCountTable>;

      std::optional<psibase::HttpReply> serveSys(psibase::HttpRequest request);
      void                              onTimer(std::uint64_t id);
   };
   PSIO_REFLECT(XTimerTest, method(serveSys, request), method(onTimer, id))
   PSIBASE_REFLECT_TABLES(XTimerTest, XTimerTest::Subjective)
}  // namespace TestService
