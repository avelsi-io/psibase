#pragma once

#include <version>

namespace psio
{
   struct skip_reflect_t
   {
   };
   constexpr skip_reflect_t skip_reflect;
}  // namespace psio

#if __cpp_lib_reflection >= 202603L

#include <meta>
#include <ranges>

#define PSIO_SKIP_REFLECT [[= ::psio::skip_reflect]]

namespace psio::detail
{
   template <typename T, typename M>
   constexpr bool verify_psio_reflect()
   {
      constexpr std::meta::info types = dealias(^^M);
      static constexpr auto     reflected_members =
          std::define_static_array(template_arguments_of(types));
      static constexpr auto actual_members = std::define_static_array(
          nonstatic_data_members_of(^^T, std::meta::access_context::unchecked()) |
          std::views::filter([](auto item)
                             { return annotations_of_with_type(item, ^^skip_reflect_t).empty(); }));
      static_assert(reflected_members.size() == actual_members.size());
      template for (constexpr auto [reflected, actual] :
                    std::views::zip(reflected_members, actual_members))
      {
         static_assert(&[:actual:] == [:reflected:]);
      }
      return true;
   }
}  // namespace psio::detail

#else

#define PSIO_SKIP_REFLECT

namespace psio::detail
{

   template <typename T, typename M>
   constexpr bool verify_psio_reflect()
   {
      return true;
   }
}  // namespace psio::detail

#endif
