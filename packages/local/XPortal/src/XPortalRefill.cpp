#include <services/local/XPortal.hpp>

#include "XPortalDetail.hpp"

#include <psibase/dispatch.hpp>
#include <services/system/RTransact.hpp>
#include <services/system/VirtualServer.hpp>
#include <services/user/Tokens.hpp>

using namespace psibase;
using namespace LocalService;
using namespace SystemService;
using namespace UserService;

namespace xportal
{
   std::vector<Action> refillActions(const Signup& signup)
   {
      check(signup.account.has_value(), "refill has no account");
      auto sys = to<Tokens>().getSysToken();
      check(sys.has_value(), "system token is not set");
      // The tier grant stored on the refill. The buyer's buffer capacity is not an input.
      transactor<Tokens>        tokens{XPortal::creatorAccount, Tokens::service};
      transactor<VirtualServer> vserver{XPortal::creatorAccount, VirtualServer::service};
      return {tokens.credit(sys->id, VirtualServer::service, signup.tokens, refillMemo),
              vserver.buy_res_for(signup.tokens, *signup.account, Memo{refillMemo})};
   }

   Signup storeRefill(AccountNumber    account,
                      uint32_t         tier,
                      const TierOffer& offer,
                      std::string_view mode)
   {
      auto   xId = accountXId(account);
      Signup stored;
      PSIBASE_SUBJECTIVE_TX
      {
         Checksum256 id;
         raw::getRandom(id.data(), id.size());
         auto now = wallNow();
         stored   = Signup{.id        = id,
                           .usd_cents = offer.usd_cents,
                           .tokens    = offer.tokens,
                           .state     = std::string{statePending},
                           .created   = now,
                           .updated   = now,
                           .x_id      = std::move(xId),
                           .tier      = tier,
                           .mode      = std::string{mode},
                           .account   = account,
                           .kind      = std::string{kindRefill}};
         XPortal{}.open<SignupTable>().put(stored);
      }
      return stored;
   }

   RefillView refillView(const Signup& stored)
   {
      check(stored.account.has_value() && stored.tier.has_value(), "refill is incomplete");
      return RefillView{.id        = signupId(stored.id),
                        .kind      = std::string{kindRefill},
                        .account   = *stored.account,
                        .tier      = *stored.tier,
                        .usd_cents = stored.usd_cents,
                        .tokens    = stored.tokens,
                        .state     = stored.state};
   }

   std::optional<HttpReply> serveRefill(const HttpRequest& req, std::optional<std::int32_t> socket)
   {
      if (req.method == "OPTIONS")
         return HttpReply{.headers = cors(req)};
      if (req.method != "POST")
         return HttpReply::methodNotAllowed(req);
      if (req.contentType != "application/json")
         return textError(req, HttpStatus::unsupportedMediaType,
                          "Content-Type must be application/json\n");

      auto user = to<RTransact>().getUser(req);
      if (!user)
         return textError(req, HttpStatus::unauthorized, "not signed in\n");

      auto body =
          psio::convert_from_json<RefillBody>(std::string(req.body.begin(), req.body.end()));
      if (!body.tier)
         return textError(req, HttpStatus::badRequest, "tier is required\n");

      auto config = loadedConfig();
      if (!to<VirtualServer>().is_billing_enabled() || *body.tier >= config.tiers.size())
         return textError(req, HttpStatus::badRequest, "tier is not offered\n");
      const auto& tier   = config.tiers[*body.tier];
      const auto& stripe = activeStripe(config);
      if (!stripeConfigured(stripe))
         return textError(req, HttpStatus::forbidden, "stripe is not configured\n");

      auto offer  = paidOffer(config, tier);
      auto stored = storeRefill(*user, *body.tier, offer, config.mode);
      startCheckout(stripe, tier, stored, *socket);
      return std::nullopt;
   }

   HttpReply serveRefillStatus(const HttpRequest& req, std::string_view idText)
   {
      if (req.method == "OPTIONS")
         return HttpReply{.headers = cors(req)};
      if (req.method != "GET")
         return HttpReply::methodNotAllowed(req);
      auto user = to<RTransact>().getUser(req);
      if (!user)
         return textError(req, HttpStatus::unauthorized, "not signed in\n");
      auto id = parseSignupId(idText);
      if (!id)
         return textError(req, HttpStatus::badRequest, "invalid refill id\n");
      std::optional<Signup> stored;
      PSIBASE_SUBJECTIVE_TX
      {
         stored = XPortal{}.open<SignupTable>().get(*id);
      }
      if (!stored || !isRefill(*stored) || !stored->account || *stored->account != *user)
         return textError(req, HttpStatus::notFound, "refill not found\n");
      return jsonBody(req, refillView(*stored));
   }
}  // namespace xportal
