#pragma once

#include <psibase/Rpc.hpp>
#include <psibase/Service.hpp>
#include <psibase/Table.hpp>

namespace TestService
{
   struct HookCountRow
   {
      std::uint32_t count = 0;
      PSIO_REFLECT(HookCountRow, count)
   };
   using HookCountTable = psibase::Table<HookCountRow, psibase::SingletonKey{}>;
   PSIO_REFLECT_TYPENAME(HookCountTable)

   struct XHookTest : psibase::Service
   {
      static constexpr auto service = psibase::AccountNumber{"x-hooktest"};
      using Subjective              = psibase::SubjectiveTables<HookCountTable>;

      std::optional<psibase::HttpReply> serveSys(psibase::HttpRequest request);
      void                              onSession();
   };
   PSIO_REFLECT(XHookTest, method(serveSys, request), method(onSession))
   PSIBASE_REFLECT_TABLES(XHookTest, XHookTest::Subjective)
}  // namespace TestService
