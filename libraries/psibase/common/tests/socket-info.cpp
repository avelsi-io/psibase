#include <catch2/catch_all.hpp>
#include <psibase/SocketInfo.hpp>

using namespace psibase;

TEST_CASE("ipv6 addresses")
{
   auto parse = [](std::string_view s) -> std::optional<std::string>
   {
      if (auto addr = parseIPV6Address(s))
         return to_string(*addr);
      return std::nullopt;
   };
   CHECK(parse("::") == "::");
   CHECK(parse("::1") == "::1");
   CHECK(parse("fe80::") == "fe80::");
   CHECK(parse("1:2:3:4:5:6:7:8") == "1:2:3:4:5:6:7:8");
   CHECK(parse("1::8") == "1::8");
   CHECK(parse(":") == std::nullopt);
   CHECK(parse(":::") == std::nullopt);
   CHECK(parse("1::2::3") == std::nullopt);
   CHECK(parse("1:2:3:4:5:6:7:8::") == std::nullopt);
}
