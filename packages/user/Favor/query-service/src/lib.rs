#[psibase::service(name = "favor+1")]
#[allow(non_snake_case)]
mod service {
    use async_graphql::*;
    use favor::tables::{
        Asset, AssetTable, BookAuth, BookAuthTab, CashQuote, CashQuoteTab, ClaimOffer,
        ClaimOfferTab, Connection, FavorInvite, FavorInviteTable, FavorRelay, FavorRelayTable,
        ForwardOffer, ForwardOfferTab, FxOffer, FxOfferTab, Line, Pair, PairTable, PayAuth,
        PayAuthTab, PayRequest, PoolShare, PoolShareTab, RequestTab, TokenRelay, TokenRelayTable,
        VaultTokenTab, PPM_SCALE, RATE_SCALE,
    };
    use psibase::services::tokens::{Decimal, Precision, Quantity, Wrapper as Tokens};
    use psibase::*;
    use serde::Deserialize;
    use serde_aux::field_attributes::deserialize_number_from_string;

    /// Ends of the account range, for a prefix scan on a key that starts with one.
    const FIRST_ACCOUNT: AccountNumber = AccountNumber::new(0);
    const LAST_ACCOUNT: AccountNumber = AccountNumber::new(u64::MAX);

    fn time_sec(t: TimePointSec) -> i64 {
        t.seconds as i64
    }

    fn asset_precision(id: u16) -> Precision {
        Asset::get(id).map(|a| a.precision).unwrap()
    }

    #[derive(SimpleObject, Clone)]
    struct AssetView {
        id: u16,
        /// GraphQL `AccountNumber` scalar (string on the wire).
        symbol: AccountNumber,
        precision: u8,
        description: String,
    }

    impl From<Asset> for AssetView {
        fn from(a: Asset) -> Self {
            Self {
                id: a.id,
                symbol: a.symbol,
                precision: a.precision.value(),
                description: a.description.to_string(),
            }
        }
    }

    #[derive(SimpleObject)]
    struct CreditLineView {
        creditor: AccountNumber,
        debtor: AccountNumber,
        assetId: u16,
        limit: Decimal,
        depleteOnDebit: bool,
        /// What the debtor owes the creditor for this directed pair/asset.
        exposure: Decimal,
        /// Budget left on a depleting line. A revolving line keeps it equal to
        /// `limit` and headroom ignores it. 0 on a reverse-claim-only row.
        remaining: Decimal,
        /// What the debtor can draw now: the reverse claim plus the line's
        /// headroom.
        capacity: Decimal,
        /// What the creditor already owes the debtor, included in `capacity`.
        /// A draw unwinds it first and needs no line for that part.
        reverseClaim: Decimal,
        /// False when this row is a reverse-claim-only path edge.
        isLine: bool,
    }

    impl CreditLineView {
        fn from_reverse_claim(
            creditor: AccountNumber,
            debtor: AccountNumber,
            asset_id: u16,
            reverse_claim: u64,
        ) -> Self {
            let p = asset_precision(asset_id);
            let zero = Decimal::new(0.into(), p);
            let claim = Decimal::new(reverse_claim.into(), p);
            Self {
                creditor,
                debtor,
                assetId: asset_id,
                limit: zero,
                depleteOnDebit: false,
                exposure: zero,
                remaining: zero,
                capacity: claim,
                reverseClaim: claim,
                isLine: false,
            }
        }

        fn from_line(
            creditor: AccountNumber,
            debtor: AccountNumber,
            asset_id: u16,
            line: Line,
        ) -> Self {
            let p = asset_precision(asset_id);
            let connection = Connection::get_live(creditor, debtor, asset_id);
            Self {
                creditor,
                debtor,
                assetId: asset_id,
                limit: Decimal::new(line.limit, p),
                depleteOnDebit: line.deplete_on_debit,
                exposure: Decimal::new(connection.forward(), p),
                remaining: Decimal::new(line.remaining, p),
                capacity: Decimal::new(connection.capacity().into(), p),
                reverseClaim: Decimal::new(connection.reverse(), p),
                isLine: true,
            }
        }
    }

    /// Lines on a `Pair` row: `(creditor, debtor, asset_id, line)`. The low side's line
    /// comes first.
    fn pair_lines(row: &Pair) -> Vec<(AccountNumber, AccountNumber, u16, Line)> {
        let mut lines = Vec::new();
        if let Some(line) = row.low_line {
            lines.push((row.low, row.high, row.asset_id, line));
        }
        if let Some(line) = row.high_line {
            lines.push((row.high, row.low, row.asset_id, line));
        }
        lines
    }

    /// The owed direction of a `Pair` row: `(creditor, debtor, amount)`.
    fn pair_owed(row: &Pair) -> Option<(AccountNumber, AccountNumber, u64)> {
        match row.balance {
            0 => None,
            b if b > 0 => Some((row.low, row.high, b.unsigned_abs())),
            b => Some((row.high, row.low, b.unsigned_abs())),
        }
    }

    fn all_pairs() -> Vec<Pair> {
        PairTable::with_service(favor::SERVICE)
            .get_index_pk()
            .iter()
            .collect()
    }

    /// `a` and `b` have any row between them: a line either way or a debt, in
    /// any asset. An immediate neighbour in the network.
    fn are_neighbours(a: AccountNumber, b: AccountNumber) -> bool {
        let (low, high) = if a.value <= b.value { (a, b) } else { (b, a) };
        PairTable::with_service(favor::SERVICE)
            .get_index_pk()
            .range((low, high, 0)..=(low, high, u16::MAX))
            .next()
            .is_some()
    }

    /// A token pool `user` may see: their own, an immediate neighbour's, or
    /// one they hold a stake in (a provider stays able to see a pool they are
    /// in, even if the owner later drops the line). Pools are not listed to
    /// the rest of the network.
    fn pool_visible(user: AccountNumber, owner: AccountNumber, asset_id: u16, token_id: u32) -> bool {
        user == owner
            || are_neighbours(user, owner)
            || PoolShareTab::with_service(favor::SERVICE)
                .get_index_pk()
                .get(&(owner, asset_id, token_id, user))
                .is_some()
    }

    fn pool_tokens(relay: &TokenRelay) -> u64 {
        // The Tokens tables are not ours to read, so ask Favor.
        favor::Wrapper::call()
            .tok_pair_bal(relay.owner, relay.asset_id, relay.token_id)
            .value
    }

    fn relay_view(user: AccountNumber, r: TokenRelay) -> TokenRelayView {
        let tokens = pool_tokens(&r);
        let open = r.open.unwrap_or(false);
        TokenRelayView {
            owner: r.owner,
            assetId: r.asset_id,
            tokenId: r.token_id,
            reserveFavor: Decimal::new(r.reserve_favor, asset_precision(r.asset_id)),
            tokenReserve: Decimal::new(Quantity::new(tokens), token_precision(r.token_id)),
            totalShares: r.total_shares.map(|s| s.to_string()),
            open,
            feeFavor: Decimal::new(
                Quantity::new(r.fee_favor.unwrap_or(0)),
                asset_precision(r.asset_id),
            ),
            canAdd: open && r.owner != user && Connection::knows(r.owner, user, r.asset_id),
            youLinedOwner: r.owner != user
                && Connection::get_live(user, r.owner, r.asset_id).line().is_some(),
        }
    }

    fn stake_view(relay: &TokenRelay, held: u64, stake: PoolShare) -> PoolStakeView {
        let total = relay.total_shares.unwrap_or(0);
        let precision = asset_precision(relay.asset_id);
        let pool_favor = relay
            .reserve_favor
            .value
            .saturating_add(relay.fee_favor.unwrap_or(0));
        let slice = |amount: u64| favor::math::pool_slice(amount, stake.shares, total).unwrap_or(0);
        let favor_slice = slice(pool_favor);
        PoolStakeView {
            owner: stake.owner,
            assetId: stake.asset_id,
            tokenId: stake.token_id,
            provider: stake.provider,
            shares: stake.shares.to_string(),
            totalShares: total.to_string(),
            tokens: Decimal::new(Quantity::new(slice(held)), token_precision(relay.token_id)),
            favorSlice: Decimal::new(Quantity::new(favor_slice), precision),
            settledSlice: Decimal::new(Quantity::new(stake.settled_slice), precision),
            position: (favor_slice as i128 - stake.settled_slice as i128).to_string(),
            booked: stake.booked.to_string(),
        }
    }

    /// Pools a token buy routes to before picking the best. Routing is the
    /// expensive part of a quote.
    const MAX_SWAP_POOLS: usize = 4;

    /// What `relay` pays or takes for `amount` (raw), with the owner's global
    /// forward applied. `tokens_in` false: `amount` is Favor and tokens come
    /// out. True: `amount` is tokens and Favor comes out.
    fn pool_quote(relay: &TokenRelay, amount: u64, tokens_in: bool) -> Option<TokenSwapQuoteView> {
        let tokens = pool_tokens(relay);
        if tokens_in {
            let favor_out = favor::math::try_swap_out(tokens, relay.reserve_favor.value, amount, 0)?;
            let owed = TokenRelay::try_owed_after_forward(
                relay.owner,
                relay.asset_id,
                Quantity::new(favor_out),
            )?;
            Some(TokenSwapQuoteView {
                favor: favor_out.to_string(),
                tokens: amount.to_string(),
                owed: owed.value.to_string(),
            })
        } else {
            let out = favor::math::try_swap_out(relay.reserve_favor.value, tokens, amount, 0)?;
            let owed = TokenRelay::try_owed_with_forward(
                relay.owner,
                relay.asset_id,
                Quantity::new(amount),
            )?;
            Some(TokenSwapQuoteView {
                favor: amount.to_string(),
                tokens: out.to_string(),
                owed: owed.value.to_string(),
            })
        }
    }

    /// Every stake in one pool.
    fn pool_stakes(relay: &TokenRelay) -> Vec<PoolShare> {
        PoolShareTab::with_service(favor::SERVICE)
            .get_index_pk()
            .range(
                (relay.owner, relay.asset_id, relay.token_id, FIRST_ACCOUNT)
                    ..=(relay.owner, relay.asset_id, relay.token_id, LAST_ACCOUNT),
            )
            .collect()
    }


    /// Search a path from `from` to `to` and seal it. `user` is the caller:
    /// the payer or the payee. The quote behind `quotePath` and pool buys.
    #[allow(clippy::too_many_arguments)]
    fn seal_route(
        user: AccountNumber,
        from: AccountNumber,
        to: AccountNumber,
        amount_raw: u64,
        fromAsset: u16,
        toAsset: Option<u16>,
        max_hops: u8,
        exact_out: bool,
    ) -> Result<RouteQuote> {
        let graph = build_path_graph(from, to, Some(max_hops), &[]);
        let (mut lines, routing, fx) = graph_edges(&graph);
        // A payee quoting for the payer routes a payment she did not
        // choose, and the chain limits where that route may start.
        let for_payer = user != from;
        if for_payer {
            limit_first_hops_to_payer_consent(&mut lines, from, to);
        }
        let found = if exact_out {
            favor::path_find::find_favor_path_exact_out(
                &lines, &routing, &fx, from, to, amount_raw, fromAsset, toAsset, max_hops,
                graph.now,
            )
        } else {
            favor::path_find::find_favor_path(
                &lines, &routing, &fx, from, to, amount_raw, fromAsset, toAsset, max_hops,
                graph.now,
            )
        };
        let Some(quote) = found else {
            return Err(async_graphql::Error::new(if for_payer {
                "no path the payer has agreed to: it must start at the payee, an account the payer has a line to or owes, or an account that owes the payer"
            } else {
                "no path"
            }));
        };
        let key = favor::tables::RouteKeyTable::with_service(favor::SERVICE)
            .get_index_pk()
            .get(&0)
            .ok_or_else(|| {
                async_graphql::Error::new(
                    "routing key is not set; the operator must run deploy.sh",
                )
            })?;
        let mut random = [0_u8; 24 + 12 * 48];
        unsafe {
            psibase::native_raw::getRandom(random.as_mut_ptr(), random.len());
        }
        let hops: Vec<favor::tables::PathHop> = quote
            .hops
            .iter()
            .map(|hop| favor::tables::PathHop {
                account: hop.account,
                asset_id: hop.asset_id,
            })
            .collect();
        let last_asset = hops.last().map(|h| h.asset_id).unwrap_or(fromAsset);
        let amount_out = quote.amount_out;
        let min_return = if exact_out { amount_raw } else { amount_out };
        let expires_at = graph.now + favor::route::QUOTE_TTL;
        let terms = favor::route::RouteTerms {
            epoch: key.epoch,
            payer: from,
            payee: to,
            from_asset: fromAsset,
            to_asset: last_asset,
            amount_in: quote.amount_in,
            amount_out,
            expires_at,
        };
        // What each hop draws, after fees. Execution prices every hop live
        // and rejects the payment if any draw differs from this.
        let amounts: Vec<u64> = quote.hops.iter().map(|hop| hop.amount).collect();
        let route = favor::route::seal(&key.secret, terms, &hops, &amounts, &random)
            .map_err(async_graphql::Error::new)?;
        Ok(RouteQuote {
            route,
            amountIn: quote.amount_in.to_string(),
            amountOut: amount_out.to_string(),
            minReturn: min_return.to_string(),
            expiresAt: expires_at,
            hopCount: hops.len() as u8,
        })
    }

    /// Every row with `account` on either side.
    fn pairs_involving(account: AccountNumber) -> Vec<Pair> {
        let table = PairTable::with_service(favor::SERVICE);
        let mut rows: Vec<Pair> = table
            .get_index_pk()
            .range((account, FIRST_ACCOUNT, 0)..=(account, LAST_ACCOUNT, u16::MAX))
            .collect();
        rows.extend(
            table
                .get_index_by_high()
                .range((account, FIRST_ACCOUNT, 0)..=(account, LAST_ACCOUNT, u16::MAX)),
        );
        rows
    }

    #[derive(SimpleObject)]
    struct ObligationView {
        creditor: AccountNumber,
        debtor: AccountNumber,
        assetId: u16,
        /// What the debtor owes the creditor (human decimal for the asset).
        amount: Decimal,
    }

    impl ObligationView {
        fn from_pair(row: &Pair) -> Option<Self> {
            let (creditor, debtor, owed) = pair_owed(row)?;
            Some(Self {
                creditor,
                debtor,
                assetId: row.asset_id,
                amount: Decimal::new(owed.into(), asset_precision(row.asset_id)),
            })
        }
    }

    #[derive(SimpleObject)]
    struct ForwardOfferView {
        poster: AccountNumber,
        /// `0` / empty when global.
        nextHop: AccountNumber,
        assetId: u16,
        feeFixed: Decimal,
        feePercentPpm: u32,
        expiresAt: i64,
        isGlobal: bool,
        allowUnknown: bool,
    }

    impl From<ForwardOffer> for ForwardOfferView {
        fn from(p: ForwardOffer) -> Self {
            Self {
                poster: p.poster,
                nextHop: p.next_hop,
                assetId: p.asset_id,
                feeFixed: Decimal::new(p.fee_fixed, asset_precision(p.asset_id)),
                feePercentPpm: p.fee_percent,
                expiresAt: time_sec(p.expires_at),
                isGlobal: p.is_global(),
                allowUnknown: p.allow_unknown,
            }
        }
    }

    #[derive(SimpleObject)]
    struct ClaimOfferView {
        poster: AccountNumber,
        /// `0` / empty when global.
        debtor: AccountNumber,
        assetId: u16,
        /// `1` buy, `2` sell.
        side: u8,
        feeFixed: Decimal,
        feePercentPpm: i32,
        /// Face still available.
        remaining: Decimal,
        expiresAt: i64,
        isGlobal: bool,
        isBuy: bool,
        isSell: bool,
    }

    impl From<ClaimOffer> for ClaimOfferView {
        fn from(p: ClaimOffer) -> Self {
            Self {
                poster: p.poster,
                debtor: p.debtor,
                assetId: p.asset_id,
                side: p.side,
                feeFixed: Decimal::new(p.fee_fixed, asset_precision(p.asset_id)),
                feePercentPpm: p.fee_percent,
                remaining: Decimal::new(p.remaining, asset_precision(p.asset_id)),
                expiresAt: time_sec(p.expires_at),
                isGlobal: p.is_global(),
                isBuy: p.side == ClaimOffer::BUY,
                isSell: p.is_sell(),
            }
        }
    }

    #[derive(SimpleObject)]
    struct FxOfferView {
        poster: AccountNumber,
        fromAsset: u16,
        toAsset: u16,
        /// True when the quote applies to debt the poster is owed.
        posterIsCreditor: bool,
        /// Fixed fee in **from** asset units (human decimal).
        feeFixed: Decimal,
        /// Chain `fx_rate` (RATE_SCALE fixed-point), not an asset amount.
        fxRate: String,
        /// From-asset still accepted (human decimal).
        remaining: Decimal,
        expiresAt: i64,
        /// Creditor side only: settles debt already owed, never opens a trade.
        rebookOnly: bool,
    }

    impl From<FxOffer> for FxOfferView {
        fn from(p: FxOffer) -> Self {
            Self {
                poster: p.poster,
                fromAsset: p.from_asset,
                toAsset: p.to_asset,
                posterIsCreditor: p.poster_is_creditor,
                feeFixed: Decimal::new(p.fee_fixed, asset_precision(p.from_asset)),
                fxRate: p.fx_rate.to_string(),
                remaining: Decimal::new(p.remaining, asset_precision(p.from_asset)),
                expiresAt: time_sec(p.expires_at),
                rebookOnly: p.rebook_only,
            }
        }
    }

    fn token_precision(token_id: u32) -> Precision {
        Tokens::call().getToken(token_id).precision
    }

    #[derive(SimpleObject)]
    struct FavorRelayView {
        owner: AccountNumber,
        assetLo: u16,
        assetHi: u16,
        reserveLo: Decimal,
        reserveHi: Decimal,
    }

    impl FavorRelayView {
        fn from_row(r: FavorRelay) -> Self {
            Self {
                owner: r.owner,
                assetLo: r.asset_lo,
                assetHi: r.asset_hi,
                reserveLo: Decimal::new(r.reserve_lo, asset_precision(r.asset_lo)),
                reserveHi: Decimal::new(r.reserve_hi, asset_precision(r.asset_hi)),
            }
        }
    }

    #[derive(SimpleObject)]
    struct TokenRelayView {
        owner: AccountNumber,
        assetId: u16,
        tokenId: u32,
        reserveFavor: Decimal,
        tokenReserve: Decimal,
        /// Every share in the pool, as a raw integer string. Null until the
        /// pool is first opened or added to: the owner holds it all.
        totalShares: Option<String>,
        /// The owner lets accounts they have lined add tokens.
        open: bool,
        /// The owner's kept forward fees, held with the shares.
        feeFavor: Decimal,
        /// You may add tokens: the pool is open, the owner has lined you, and
        /// it is not yours.
        canAdd: bool,
        /// You have a credit line to the owner in the pool's asset, so you
        /// already agree to be owed by them in it. What a settle can leave
        /// you holding.
        youLinedOwner: bool,
    }

    /// One provider's stake in a token pool, valued now.
    #[derive(SimpleObject)]
    struct PoolStakeView {
        owner: AccountNumber,
        assetId: u16,
        tokenId: u32,
        provider: AccountNumber,
        /// Raw integer string.
        shares: String,
        /// Raw integer string: the pool's total, to show a percentage.
        totalShares: String,
        /// The stake's slice of the pool's tokens.
        tokens: Decimal,
        /// The stake's slice of the pool's Favor.
        favorSlice: Decimal,
        /// Its Favor slice when the provider and the owner were last square.
        settledSlice: Decimal,
        /// What a settle would book now, as a signed raw integer string in the
        /// pool's asset: `favorSlice - settledSlice`. Positive: the owner owes
        /// the provider. Negative: the provider owes the owner.
        position: String,
        /// Net the stake's settles have booked onto the pair, signed raw:
        /// positive is the provider owing the owner.
        booked: String,
    }

    #[derive(SimpleObject)]
    struct TokenSwapPairView {
        assetId: u16,
        tokenId: u32,
    }

    /// A token swap priced against the best pool, ready to sign. Raw units.
    #[derive(SimpleObject)]
    struct TokenSwapPlanView {
        sell: bool,
        /// Buying: the sealed route to the pool, for `pathCash`.
        route: Option<String>,
        /// Buying: hops in the route. Selling: 0.
        hopCount: u8,
        /// Buying: the IOU drawn on you. Selling: the tokens you send.
        amountIn: String,
        /// Buying: the IOU you owe, with the owner's forward on a direct
        /// swap. Selling: the IOU the pool's owner will owe you.
        owed: String,
        /// Buying: tokens you receive. Selling: tokens you send.
        tokens: String,
        /// Selling: the pool's owner, which the action needs. Not for
        /// display. Buying: null. The route's plain terms still name the
        /// owner as payee.
        owner: Option<AccountNumber>,
    }

    /// What a token pool does with an amount, all in raw units.
    #[derive(SimpleObject)]
    struct TokenSwapQuoteView {
        /// Buying tokens: the Favor the pool prices. Selling: the Favor the
        /// curve pays out, before the owner's forward.
        favor: String,
        /// Buying: tokens you receive. Selling: tokens you send.
        tokens: String,
        /// Buying: the Favor you owe, after the owner's global forward. Only
        /// a direct swap pays that forward. Selling: the Favor the owner owes
        /// you, after it.
        owed: String,
    }

    #[derive(SimpleObject)]
    struct CashQuoteView {
        poster: AccountNumber,
        assetId: u16,
        tokenId: u32,
        /// True: Favor → tokens (`cash_out`). False: tokens → Favor (`cash_in`).
        isOut: bool,
        /// Favor units for out, token units for in.
        feeFixed: Decimal,
        fxRate: String,
        /// Taker input still available. Same units as `feeFixed`.
        remaining: Decimal,
        expiresAt: i64,
    }

    impl From<CashQuote> for CashQuoteView {
        fn from(p: CashQuote) -> Self {
            let prec = if p.is_out {
                asset_precision(p.asset_id)
            } else {
                token_precision(p.token_id)
            };
            Self {
                poster: p.poster,
                assetId: p.asset_id,
                tokenId: p.token_id,
                isOut: p.is_out,
                feeFixed: Decimal::new(p.fee_fixed, prec),
                fxRate: p.fx_rate.to_string(),
                remaining: Decimal::new(p.remaining, prec),
                expiresAt: time_sec(p.expires_at),
            }
        }
    }

    #[derive(SimpleObject)]
    struct CashVaultView {
        poster: AccountNumber,
        tokenId: u32,
        balance: Decimal,
    }

    #[derive(SimpleObject, Clone)]
    struct ConstantsView {
        ppmScale: u32,
        rateScale: String,
    }

    /// Scoped subgraph for path discovery between two accounts.
    #[derive(SimpleObject)]
    struct PathGraphView {
        /// Accounts discovered while expanding from `from` (includes `from` / `to`).
        accounts: Vec<AccountNumber>,
        creditLines: Vec<CreditLineView>,
        forwardOffers: Vec<ForwardOfferView>,
        fxOffers: Vec<FxOfferView>,
        /// Constant-product Favor relays owned by an account on the path.
        relays: Vec<FavorRelayView>,
        /// Chain unix seconds at query time (offer / FX expiry).
        now: i64,
    }

    /// History row from `history.favor.activity` (amounts already human decimals).
    #[derive(Deserialize, SimpleObject)]
    struct ActivityEvent {
        account: AccountNumber,
        counterparty: AccountNumber,
        #[serde(deserialize_with = "deserialize_number_from_string")]
        asset_id: u16,
        kind: String,
        amount: Decimal,
        netted: Decimal,
        #[serde(deserialize_with = "deserialize_number_from_string")]
        other_asset_id: u16,
        actor: AccountNumber,
        #[serde(default, deserialize_with = "deserialize_number_from_string")]
        request_id: u32,
        #[serde(default)]
        memo: String,
    }

    #[derive(SimpleObject)]
    struct PayRequestView {
        id: u32,
        kind: u8,
        poster: AccountNumber,
        counterparty: AccountNumber,
        assetId: u16,
        amount: Decimal,
        remaining: Decimal,
        memo: String,
        expiresAt: i64,
        createdAt: i64,
    }

    #[derive(SimpleObject)]
    struct PayAuthView {
        id: u32,
        payer: AccountNumber,
        payee: AccountNumber,
        assetId: u16,
        amount: Decimal,
        maxSpend: Decimal,
        periodSeconds: u32,
        nextDue: i64,
        endsAt: i64,
    }

    impl From<PayAuth> for PayAuthView {
        fn from(row: PayAuth) -> Self {
            let p = asset_precision(row.asset_id);
            Self {
                id: row.id,
                payer: row.payer,
                payee: row.payee,
                assetId: row.asset_id,
                amount: Decimal::new(row.amount, p),
                maxSpend: Decimal::new(row.max_spend, p),
                periodSeconds: row.period_seconds,
                nextDue: time_sec(row.next_due),
                endsAt: time_sec(row.ends_at),
            }
        }
    }

    impl From<PayRequest> for PayRequestView {
        fn from(r: PayRequest) -> Self {
            let p = asset_precision(r.asset_id);
            Self {
                id: r.id,
                kind: r.kind,
                poster: r.poster,
                counterparty: r.counterparty,
                assetId: r.asset_id,
                amount: Decimal::new(r.amount, p),
                remaining: Decimal::new(r.remaining, p),
                memo: r.memo.to_string(),
                expiresAt: time_sec(r.expires_at),
                createdAt: time_sec(r.created_at),
            }
        }
    }

    #[derive(SimpleObject)]
    struct InviteView {
        id: u32,
        inviter: AccountNumber,
        assetId: u16,
        limit: Decimal,
        depleteOnDebit: bool,
        createdAt: i64,
        /// Invite-service expiry (`0` if the invite record is gone).
        expiry: i64,
        /// First claimee; null until then.
        claimedBy: Option<AccountNumber>,
        /// What the inviter will owe the claimee, booked at the claim. 0 when
        /// the invite carries only a line.
        deposit: Decimal,
    }

    #[derive(SimpleObject)]
    struct BookAuthView {
        debtor: AccountNumber,
        creditor: AccountNumber,
        assetId: u16,
        remaining: Decimal,
        expiresAt: i64,
    }

    impl From<BookAuth> for BookAuthView {
        fn from(row: BookAuth) -> Self {
            Self {
                debtor: row.debtor,
                creditor: row.creditor,
                assetId: row.asset_id,
                remaining: Decimal::new(row.remaining, asset_precision(row.asset_id)),
                expiresAt: time_sec(row.expires_at),
            }
        }
    }

    impl InviteView {
        fn from_row(row: FavorInvite) -> Self {
            let p = asset_precision(row.asset_id);
            let expiry = psibase::services::invite::Wrapper::call().getExpDate(row.id);
            Self {
                id: row.id,
                inviter: row.inviter,
                assetId: row.asset_id,
                limit: Decimal::new(row.limit, p),
                depleteOnDebit: row.deplete_on_debit,
                createdAt: time_sec(row.created_at),
                expiry: time_sec(expiry),
                claimedBy: row.claimed_by,
                deposit: Decimal::new(row.deposit.unwrap_or_default(), p),
            }
        }
    }

    struct Query {
        user: Option<AccountNumber>,
    }

    impl Query {
        /// The signed-in caller, from the http-server session. Private
        /// relationship data and quotes need one.
        fn user(&self) -> Result<AccountNumber, async_graphql::Error> {
            self.user
                .ok_or_else(|| async_graphql::Error::new("sign in to read your private network"))
        }

        /// Fail unless the caller is `who`.
        fn require(&self, who: AccountNumber, what: &str) -> Result<(), async_graphql::Error> {
            if self.user()? != who {
                return Err(async_graphql::Error::new(format!(
                    "you can only read your own {what}"
                )));
            }
            Ok(())
        }
    }

    #[Object]
    impl Query {
        /// Fixed scales used by Favor rate math.
        async fn constants(&self) -> ConstantsView {
            ConstantsView {
                ppmScale: PPM_SCALE,
                rateScale: RATE_SCALE.to_string(),
            }
        }

        /// All registered assets.
        async fn assets(&self) -> Vec<AssetView> {
            AssetTable::with_service(favor::SERVICE)
                .get_index_pk()
                .iter()
                .map(AssetView::from)
                .collect()
        }

        async fn asset(&self, id: u16) -> Option<AssetView> {
            Asset::get(id).map(AssetView::from)
        }

        async fn assetBySymbol(&self, symbol: AccountNumber) -> Option<AssetView> {
            Asset::get_by_symbol(symbol).map(AssetView::from)
        }

        /// Credit-line invite posted by `inviter`.
        async fn invite(&self, id: u32) -> Option<InviteView> {
            FavorInviteTable::with_service(favor::SERVICE)
                .get_index_pk()
                .get(&id)
                .map(InviteView::from_row)
        }

        /// Invites created by `inviter`, newest id last. Only the inviter may list them.
        async fn invites(&self, inviter: AccountNumber) -> Result<Vec<InviteView>> {
            self.require(inviter, "invites")?;
            Ok(FavorInviteTable::with_service(favor::SERVICE)
                .get_index_by_inviter()
                .range((inviter, 0)..=(inviter, u32::MAX))
                .map(InviteView::from_row)
                .collect())
        }

        /// Book-auths where `account` is debtor (granted) and/or creditor
        /// (received). Only rows the caller is a party to are returned.
        async fn bookAuths(
            &self,
            account: AccountNumber,
            asDebtor: Option<bool>,
            asCreditor: Option<bool>,
        ) -> Result<Vec<BookAuthView>> {
            let me = self.user()?;
            let want_debtor = asDebtor.unwrap_or(true);
            let want_creditor = asCreditor.unwrap_or(true);
            // The caller's grants by primary key, the ones to them by creditor.
            let table = BookAuthTab::with_service(favor::SERVICE);
            let span = (me, FIRST_ACCOUNT, 0)..=(me, LAST_ACCOUNT, u16::MAX);
            let mut rows: Vec<BookAuth> = table.get_index_pk().range(span.clone()).collect();
            rows.extend(table.get_index_by_creditor().range(span));
            rows.sort_by_key(|a| (a.debtor.value, a.creditor.value, a.asset_id));
            rows.dedup_by_key(|a| (a.debtor.value, a.creditor.value, a.asset_id));
            Ok(rows
                .into_iter()
                .filter(|a| {
                    (want_debtor && a.debtor == account) || (want_creditor && a.creditor == account)
                })
                .map(BookAuthView::from)
                .collect())
        }

        /// Credit lines where `account` is creditor and/or debtor. Only lines
        /// the caller is a party to are returned: ask about someone else and
        /// you see the lines between you. `limit` / `exposure` are human
        /// decimals for the line's asset.
        async fn creditLines(
            &self,
            account: AccountNumber,
            asCreditor: Option<bool>,
            asDebtor: Option<bool>,
        ) -> Result<Vec<CreditLineView>> {
            let me = self.user()?;
            let want_creditor = asCreditor.unwrap_or(true);
            let want_debtor = asDebtor.unwrap_or(true);
            Ok(pairs_involving(account)
                .iter()
                .flat_map(pair_lines)
                .filter(|(creditor, debtor, _, _)| *creditor == me || *debtor == me)
                .filter(|(creditor, debtor, _, _)| {
                    (want_creditor && *creditor == account) || (want_debtor && *debtor == account)
                })
                .map(|(creditor, debtor, asset_id, line)| {
                    CreditLineView::from_line(creditor, debtor, asset_id, line)
                })
                .collect())
        }

        /// Obligations where `account` is creditor and/or debtor: one per pair
        /// row with a balance, in the owed direction. Only obligations the
        /// caller is a party to are returned. `amount` is a human decimal for
        /// the obligation's asset.
        async fn obligations(
            &self,
            account: AccountNumber,
            asCreditor: Option<bool>,
            asDebtor: Option<bool>,
        ) -> Result<Vec<ObligationView>> {
            let me = self.user()?;
            let want_creditor = asCreditor.unwrap_or(true);
            let want_debtor = asDebtor.unwrap_or(true);
            Ok(pairs_involving(account)
                .iter()
                .filter_map(ObligationView::from_pair)
                .filter(|o| o.creditor == me || o.debtor == me)
                .filter(|o| {
                    (want_creditor && o.creditor == account) || (want_debtor && o.debtor == account)
                })
                .collect())
        }

        /// Pair exposure: what `debtor` owes `creditor` in `assetId`.
        /// Human decimal for that asset. The caller must be one of the two.
        async fn exposure(
            &self,
            creditor: AccountNumber,
            debtor: AccountNumber,
            assetId: u16,
        ) -> Result<Decimal> {
            let me = self.user()?;
            if me != creditor && me != debtor {
                return Err(async_graphql::Error::new(
                    "you can only read an exposure you are a party to",
                ));
            }
            Ok(Decimal::new(
                Pair::exposure(creditor, debtor, assetId),
                asset_precision(assetId),
            ))
        }

        /// Path-forward offers posted by `poster` (global + specific next
        /// hops). Routing fees are private: only the poster may read them.
        async fn forwardOffers(&self, poster: AccountNumber) -> Result<Vec<ForwardOfferView>> {
            self.require(poster, "forwarding offers")?;
            Ok(ForwardOfferTab::with_service(favor::SERVICE)
                .get_index_pk()
                .range((poster, FIRST_ACCOUNT, 0)..=(poster, LAST_ACCOUNT, u16::MAX))
                .map(ForwardOfferView::from)
                .collect())
        }

        /// Claim offers posted by `poster` (buy and sell, global + specific).
        async fn claimOffers(&self, poster: AccountNumber) -> Vec<ClaimOfferView> {
            ClaimOfferTab::with_service(favor::SERVICE)
                .get_index_pk()
                .range((poster, FIRST_ACCOUNT, 0, 0)..=(poster, LAST_ACCOUNT, u16::MAX, u8::MAX))
                .map(ClaimOfferView::from)
                .collect()
        }

        /// Requests where `account` is poster and/or named counterparty. Only
        /// requests the caller posted or is named on are returned. Open
        /// invoices (`counterparty` 0) appear only for the poster.
        async fn requests(
            &self,
            account: AccountNumber,
            asPoster: Option<bool>,
            asCounterparty: Option<bool>,
            openOnly: Option<bool>,
        ) -> Result<Vec<PayRequestView>> {
            let me = self.user()?;
            let want_poster = asPoster.unwrap_or(true);
            let want_counter = asCounterparty.unwrap_or(true);
            let open_only = openOnly.unwrap_or(false);
            // What the caller posted, plus what names them. Id order, no repeats.
            let table = RequestTab::with_service(favor::SERVICE);
            let span = (me, 0)..=(me, u32::MAX);
            let mut rows: Vec<PayRequest> =
                table.get_index_by_poster().range(span.clone()).collect();
            rows.extend(table.get_index_by_counterparty().range(span));
            rows.sort_by_key(|r| r.id);
            rows.dedup_by_key(|r| r.id);
            Ok(rows
                .into_iter()
                .filter(|r| {
                    (want_poster && r.poster == account)
                        || (want_counter && r.counterparty == account)
                })
                .filter(|r| !open_only || r.remaining.value > 0)
                .map(PayRequestView::from)
                .collect())
        }

        /// One request by id. The poster and the named counterparty can read
        /// it. An open invoice (`counterparty` 0) can be read by any signed-in
        /// caller, because its link is how it is paid.
        async fn request(&self, id: u32) -> Result<Option<PayRequestView>> {
            let me = self.user()?;
            Ok(PayRequest::get(id)
                .filter(|r| r.poster == me || r.counterparty == me || r.counterparty.value == 0)
                .map(PayRequestView::from))
        }

        /// Repeating payments where `account` is the payer or the payee.
        /// Only series the caller is a party to are returned.
        async fn payAuths(&self, account: AccountNumber) -> Result<Vec<PayAuthView>> {
            let me = self.user()?;
            // Series the caller pays plus series that pay them. Id order, no repeats.
            let table = PayAuthTab::with_service(favor::SERVICE);
            let span = (me, 0)..=(me, u32::MAX);
            let mut rows: Vec<PayAuth> = table.get_index_by_payer().range(span.clone()).collect();
            rows.extend(table.get_index_by_payee().range(span));
            rows.sort_by_key(|row| row.id);
            rows.dedup_by_key(|row| row.id);
            Ok(rows
                .into_iter()
                .filter(|row| row.payer == account || row.payee == account)
                .map(PayAuthView::from)
                .collect())
        }

        /// Tokens precision (for cash-quote rates).
        async fn tokenPrecision(&self, tokenId: u32) -> u8 {
            Tokens::call().getToken(tokenId).precision.value()
        }

        /// Cash quotes (Favor asset ↔ token) posted by `poster`. Like
        /// `fxOffers`, there is no way to list every account's quotes: you ask
        /// about one account. Without `poster` the answer is empty.
        async fn cashQuotes(&self, poster: Option<AccountNumber>) -> Vec<CashQuoteView> {
            let Some(who) = poster else {
                return Vec::new();
            };
            CashQuoteTab::with_service(favor::SERVICE)
                .get_index_pk()
                .range((who, 0, 0, false)..=(who, u16::MAX, u32::MAX, true))
                .map(CashQuoteView::from)
                .collect()
        }

        /// Tokens in Favor's `{poster}/{token_id}` sub-account (cash window).
        /// The tokens a poster has used come from Favor's own index, and each
        /// balance is asked of Favor: the Tokens tables are not ours to read.
        async fn cashVault(&self, poster: AccountNumber) -> Vec<CashVaultView> {
            VaultTokenTab::with_service(favor::SERVICE)
                .get_index_pk()
                .range((poster, 0)..=(poster, u32::MAX))
                .filter_map(|v| {
                    let balance = favor::Wrapper::call().csh_vault_bal(poster, v.token_id);
                    if balance.value == 0 {
                        return None;
                    }
                    Some(CashVaultView {
                        poster,
                        tokenId: v.token_id,
                        balance: Decimal::new(balance, token_precision(v.token_id)),
                    })
                })
                .collect()
        }

        /// Tokens in `account`'s own wallet, for funding a pool or the vault.
        /// Read through the Tokens service, which owns them. Only the account
        /// itself may ask.
        async fn walletBalance(&self, account: AccountNumber, tokenId: u32) -> Result<Decimal> {
            self.require(account, "your wallet balance")?;
            let balance = Tokens::call().getBalance(tokenId, account);
            Ok(Decimal::new(balance, token_precision(tokenId)))
        }

        /// Tokens Favor has credited to `account` that have not been debited
        /// into `account`'s wallet yet. Read through the Tokens service; only
        /// the account itself may ask.
        async fn pendingTokenBalance(
            &self,
            account: AccountNumber,
            tokenId: u32,
        ) -> Result<Decimal> {
            self.require(account, "your pending token balance")?;
            let balance = Tokens::call().getSharedBal(tokenId, favor::SERVICE, account);
            Ok(Decimal::new(balance, token_precision(tokenId)))
        }

        /// FX quotes posted by `poster` (middle man / claim holder). Without
        /// `poster` the answer is empty.
        async fn fxOffers(&self, poster: Option<AccountNumber>) -> Vec<FxOfferView> {
            let Some(who) = poster else {
                return Vec::new();
            };
            FxOfferTab::with_service(favor::SERVICE)
                .get_index_pk()
                .range((who, 0, 0, false)..=(who, u16::MAX, u16::MAX, true))
                .map(FxOfferView::from)
                .collect()
        }

        /// Whether a routing key exists. Without one no route can be sealed or opened.
        async fn routingReady(&self) -> bool {
            favor::tables::RouteKeyTable::with_service(favor::SERVICE)
                .get_index_pk()
                .get(&0)
                .is_some()
        }

        /// Search a path and seal it. The hops are not in this result.
        ///
        /// `amount` is a raw integer string. Exact-out means that is what the
        /// payee receives. Otherwise it is what the payer sends. Caller must
        /// be the payer or the payee.
        async fn quotePath(
            &self,
            from: AccountNumber,
            to: AccountNumber,
            amount: String,
            fromAsset: u16,
            toAsset: Option<u16>,
            maxHops: Option<u8>,
            exactOut: Option<bool>,
        ) -> Result<RouteQuote> {
            let user = self.user()?;
            if user != from && user != to {
                return Err(async_graphql::Error::new(
                    "sign in as the payer or the payee to quote a path",
                ));
            }
            if from == to && toAsset == Some(fromAsset) {
                return Err(async_graphql::Error::new(
                    "from and to are the same account",
                ));
            }
            let exact_out = exactOut.unwrap_or(false);
            let amount_asset = if exact_out {
                toAsset.unwrap_or(fromAsset)
            } else {
                fromAsset
            };
            let amount_raw = Quantity::from_str(&amount, asset_precision(amount_asset))
                .map_err(|_| async_graphql::Error::new("amount is not a valid decimal"))?
                .value;
            if amount_raw == 0 {
                return Err(async_graphql::Error::new("amount must be positive"));
            }
            if exact_out && toAsset.is_none() {
                return Err(async_graphql::Error::new(
                    "exact-out quote requires toAsset",
                ));
            }
            let max_hops = maxHops.unwrap_or(6).clamp(1, 12);
            seal_route(user, from, to, amount_raw, fromAsset, toAsset, max_hops, exact_out)
        }

        /// Quote selling `amount` raw tokens into `owner`'s pool for `assetId`,
        /// then routing the proceeds back to yourself in `toAsset`: tokens for
        /// an IOU the pool does not pay in, through relays and FX offers.
        /// Submit the route with `tok_sell_path`.
        ///
        /// The search counts the claim the sale will book on `owner` as if it
        /// already existed, and the route must start by spending it.
        async fn quoteTokenSell(
            &self,
            owner: AccountNumber,
            assetId: u16,
            tokenId: u32,
            amount: String,
            toAsset: u16,
            maxHops: Option<u8>,
        ) -> Result<TokenSellQuote> {
            let user = self.user()?;
            if owner == user {
                return Err(async_graphql::Error::new("cannot swap with self"));
            }
            if toAsset == assetId {
                return Err(async_graphql::Error::new(
                    "the pool already pays in that asset: use tok_relay_in",
                ));
            }
            let tokens: u64 = amount
                .trim()
                .parse()
                .map_err(|_| async_graphql::Error::new("amount must be a whole raw number"))?;
            if tokens == 0 {
                return Err(async_graphql::Error::new("amount must be positive"));
            }
            let relay = TokenRelayTable::with_service(favor::SERVICE)
                .get_index_pk()
                .get(&(owner, assetId, tokenId))
                .ok_or_else(|| async_graphql::Error::new("that pool does not exist"))?;
            let reserve_tokens = pool_tokens(&relay);
            let favor_out =
                favor::math::try_swap_out(reserve_tokens, relay.reserve_favor.value, tokens, 0)
                    .ok_or_else(|| async_graphql::Error::new("the pool cannot fill that amount"))?;
            let claim = favor::tables::TokenRelay::owed_after_forward(
                owner,
                assetId,
                Quantity::new(favor_out),
            )
            .value;
            if claim == 0 {
                return Err(async_graphql::Error::new("the pool pays nothing for that amount"));
            }

            let max_hops = maxHops.unwrap_or(6).clamp(2, 12);
            let route = seal_token_sell_route(user, owner, assetId, claim, toAsset, max_hops)?;
            Ok(TokenSellQuote {
                tokens: tokens.to_string(),
                claim: claim.to_string(),
                route,
            })
        }

        /// What `owner`'s token pool for `assetId` and `tokenId` pays or takes
        /// for `amount` (raw units), with the owner's global forward applied.
        /// `tokensIn` false: `amount` is Favor and tokens come out. True:
        /// `amount` is tokens and Favor comes out. Signed in only, like a path
        /// quote: the forward fee shows up in the result.
        async fn tokenSwapQuote(
            &self,
            owner: AccountNumber,
            assetId: u16,
            tokenId: u32,
            amount: String,
            tokensIn: bool,
        ) -> Result<TokenSwapQuoteView> {
            let user = self.user()?;
            let amount: u64 = amount
                .trim()
                .parse()
                .map_err(|_| async_graphql::Error::new("amount must be a whole raw number"))?;
            if amount == 0 {
                return Err(async_graphql::Error::new("amount must be positive"));
            }
            // A pool you cannot see does not exist, as far as you can tell.
            let missing = || async_graphql::Error::new("that pool does not exist");
            if !pool_visible(user, owner, assetId, tokenId) {
                return Err(missing());
            }
            let relay = TokenRelayTable::with_service(favor::SERVICE)
                .get_index_pk()
                .get(&(owner, assetId, tokenId))
                .ok_or_else(missing)?;
            pool_quote(&relay, amount, tokensIn).ok_or_else(|| {
                async_graphql::Error::new("the pool cannot fill that amount")
            })
        }

        /// The best pool for a swap between `assetId` and `tokenId`, priced
        /// and ready to sign. You do not choose the pool, and the UI does not
        /// show whose it is. That is not a secret from the client: a buy's
        /// sealed route carries its payee, the pool's owner, in the clear, and
        /// a direct swap leaves you owing that owner.
        ///
        /// `sell` false buys tokens with the IOU: when `exactOut` is false
        /// (default), `amount` is the IOU in human decimals; when `exactOut` is
        /// true, `amount` is the exact token amount to buy (with a 1% curve
        /// slippage margin). The plan carries a sealed route to the pool for
        /// `pathCash`. Any pool you can reach through the network will do,
        /// including cross-asset pools reached through FX.
        /// `sell` true sells tokens from your wallet: `amount` is tokens.
        /// Neighbour pools in the same asset use direct `tok_relay_in`; other
        /// reachable pools route the proceeds back via `tok_sell_path`.
        async fn tokenSwapPlan(
            &self,
            assetId: u16,
            tokenId: u32,
            amount: String,
            sell: bool,
            maxHops: Option<u8>,
            exactOut: Option<bool>,
        ) -> Result<TokenSwapPlanView> {
            let user = self.user()?;
            let exact_out = !sell && exactOut.unwrap_or(false);
            let precision = if sell || exact_out {
                token_precision(tokenId)
            } else {
                asset_precision(assetId)
            };
            let amount_raw = Quantity::from_str(amount.trim(), precision)
                .map_err(|_| async_graphql::Error::new("amount is not a valid decimal"))?
                .value;
            if amount_raw == 0 {
                return Err(async_graphql::Error::new("amount must be positive"));
            }
            let pools: Vec<(TokenRelay, u64)> = TokenRelayTable::with_service(favor::SERVICE)
                .get_index_pk()
                .iter()
                .filter(|r| r.token_id == tokenId && r.owner != user)
                .map(|r| {
                    let held = pool_tokens(&r);
                    (r, held)
                })
                .filter(|(r, held)| r.reserve_favor.value > 0 && *held > 0)
                .collect();
            if pools.is_empty() {
                return Err(async_graphql::Error::new(
                    "no pool you can reach swaps this IOU for that token",
                ));
            }

            if sell {
                let mut same_asset: Vec<(&TokenRelay, u64)> = Vec::new();
                let mut other_asset: Vec<(&TokenRelay, u64)> = Vec::new();
                for (r, held) in &pools {
                    let Some(favor_out) =
                        favor::math::try_swap_out(*held, r.reserve_favor.value, amount_raw, 0)
                    else {
                        continue;
                    };
                    // A pool whose forward takes the whole output cannot fill this.
                    let Some(owed) = TokenRelay::try_owed_after_forward(
                        r.owner,
                        r.asset_id,
                        Quantity::new(favor_out),
                    ) else {
                        continue;
                    };
                    if owed.value == 0 {
                        continue;
                    }
                    if r.asset_id == assetId {
                        same_asset.push((r, owed.value));
                    } else {
                        other_asset.push((r, owed.value));
                    }
                }
                if same_asset.is_empty() && other_asset.is_empty() {
                    return Err(async_graphql::Error::new(
                        "no pool can fill that many tokens",
                    ));
                }
                same_asset.sort_by_key(|(_, claim)| std::cmp::Reverse(*claim));
                other_asset.sort_by_key(|(_, claim)| std::cmp::Reverse(*claim));

                let mut best: Option<(u64, Option<String>, u8, Option<AccountNumber>)> = None;
                // Direct neighbour pools in the target asset: no routing needed.
                for (r, claim) in same_asset
                    .iter()
                    .filter(|(r, _)| are_neighbours(user, r.owner))
                {
                    if best.as_ref().map_or(true, |b| *claim > b.0) {
                        best = Some((*claim, None, 0, Some(r.owner)));
                    }
                }
                // Non-neighbour same-asset pools + cross-asset pools: route
                // proceeds back to `user` in `assetId` via `tok_sell_path`.
                let max_hops = maxHops.unwrap_or(6).clamp(2, 12);
                let mut first_error: Option<async_graphql::Error> = None;
                let routed_candidates = same_asset
                    .iter()
                    .filter(|(r, _)| !are_neighbours(user, r.owner))
                    .chain(other_asset.iter())
                    .take(MAX_SWAP_POOLS);
                for (r, claim) in routed_candidates {
                    if r.asset_id == assetId && best.as_ref().is_some_and(|b| *claim <= b.0) {
                        continue;
                    }
                    match seal_token_sell_route(user, r.owner, r.asset_id, *claim, assetId, max_hops) {
                        Ok(route) => {
                            let out: u64 = match route.amountOut.parse() {
                                Ok(v) if v > 0 => v,
                                _ => continue,
                            };
                            if best.as_ref().map_or(true, |b| out > b.0) {
                                best = Some((out, Some(route.route), route.hopCount, None));
                            }
                        }
                        Err(e) => {
                            first_error.get_or_insert(e);
                        }
                    }
                }
                let (owed, route, hop_count, owner) = best.ok_or_else(|| {
                    first_error.unwrap_or_else(|| async_graphql::Error::new("no path"))
                })?;
                return Ok(TokenSwapPlanView {
                    sell: true,
                    route,
                    hopCount: hop_count,
                    amountIn: amount_raw.to_string(),
                    owed: owed.to_string(),
                    tokens: amount_raw.to_string(),
                    owner,
                });
            }

            let max_hops = maxHops.unwrap_or(6).clamp(1, 12);
            if exact_out {
                // Exact tokens out: find the pool whose sealed route costs the
                // least `assetId` to deliver at least `amount_raw` tokens.
                let mut candidates: Vec<(&TokenRelay, u64)> = pools
                    .iter()
                    .filter_map(|(r, held)| {
                        if amount_raw >= *held {
                            return None;
                        }
                        let exact = (r.reserve_favor.value as u128)
                            .checked_mul(amount_raw as u128)?
                            / (*held - amount_raw) as u128
                            + 1;
                        // 1% curve buffer so minor pool movement before signing still fills.
                        let buffered = exact.checked_add(exact / 100)?;
                        let favor_needed = u64::try_from(buffered).ok()?;
                        Some((r, favor_needed))
                    })
                    .collect();
                if candidates.is_empty() {
                    return Err(async_graphql::Error::new(
                        "no pool holds that many tokens",
                    ));
                }
                // Try same-asset pools first (cheapest first), then cross-asset pools (deepest first).
                candidates.sort_by_key(|(r, favor_needed)| {
                    (r.asset_id != assetId, *favor_needed)
                });
                let mut first_error: Option<async_graphql::Error> = None;
                let best = candidates
                    .into_iter()
                    .take(MAX_SWAP_POOLS)
                    .filter_map(|(r, favor_needed)| {
                        let route = match seal_route(
                            user,
                            user,
                            r.owner,
                            favor_needed,
                            assetId,
                            Some(r.asset_id),
                            max_hops,
                            true,
                        ) {
                            Ok(route) => route,
                            Err(e) => {
                                first_error.get_or_insert(e);
                                return None;
                            }
                        };
                        let amount_in: u64 = route.amountIn.parse().ok()?;
                        let direct = route.hopCount <= 1;
                        let owed = if direct {
                            TokenRelay::try_owed_with_forward(
                                r.owner,
                                r.asset_id,
                                Quantity::new(amount_in),
                            )?
                            .value
                        } else {
                            amount_in
                        };
                        Some((route, owed))
                    })
                    .min_by_key(|(_, owed)| *owed);
                let (route, owed) = best.ok_or_else(|| {
                    first_error.unwrap_or_else(|| {
                        async_graphql::Error::new("no pool can fill that many tokens")
                    })
                })?;
                return Ok(TokenSwapPlanView {
                    sell: false,
                    hopCount: route.hopCount,
                    amountIn: route.amountIn,
                    route: Some(route.route),
                    owed: owed.to_string(),
                    tokens: amount_raw.to_string(),
                    owner: None,
                });
            }

            // Exact-in buy: price same-asset pools that look best on their
            // curves (falling back to cross-asset pools if needed), then route.
            let same_asset_pools: Vec<&(TokenRelay, u64)> = pools
                .iter()
                .filter(|(r, _)| r.asset_id == assetId)
                .collect();
            let mut ranked: Vec<&(TokenRelay, u64)> = if !same_asset_pools.is_empty() {
                same_asset_pools
            } else {
                pools.iter().collect()
            };
            ranked.sort_by_key(|(r, held)| {
                std::cmp::Reverse(
                    favor::math::try_swap_out(r.reserve_favor.value, *held, amount_raw, 0)
                        .unwrap_or(0),
                )
            });
            // The first pool's routing error is the one to report when none
            // can be reached, as `quotePath` would.
            let mut first_error: Option<async_graphql::Error> = None;
            let best = ranked
                .into_iter()
                .take(MAX_SWAP_POOLS)
                .filter_map(|(r, held)| {
                    let route = match seal_route(
                        user,
                        user,
                        r.owner,
                        amount_raw,
                        assetId,
                        Some(r.asset_id),
                        max_hops,
                        false,
                    ) {
                        Ok(route) => route,
                        Err(e) => {
                            first_error.get_or_insert(e);
                            return None;
                        }
                    };
                    // A one-hop path hands the pool exactly what you send. A
                    // longer one hands it what is left after fees.
                    let direct = route.hopCount <= 1;
                    let favor_in: u64 = if direct {
                        route.amountIn.parse().ok()?
                    } else {
                        route.amountOut.parse().ok()?
                    };
                    let tokens =
                        favor::math::try_swap_out(r.reserve_favor.value, *held, favor_in, 0)?;
                    // Only a direct swap pays the owner's forward on top.
                    let owed = if direct {
                        TokenRelay::try_owed_with_forward(
                            r.owner,
                            r.asset_id,
                            Quantity::new(favor_in),
                        )?
                        .value
                    } else {
                        amount_raw
                    };
                    (tokens > 0).then_some((route, owed, tokens))
                })
                .max_by_key(|(_, _, tokens)| *tokens);
            let (route, owed, tokens) = best.ok_or_else(|| {
                first_error.unwrap_or_else(|| {
                    async_graphql::Error::new("no pool can fill that amount")
                })
            })?;
            Ok(TokenSwapPlanView {
                sell: false,
                hopCount: route.hopCount,
                amountIn: route.amountIn,
                route: Some(route.route),
                owed: owed.to_string(),
                tokens: tokens.to_string(),
                owner: None,
            })
        }

        /// Constant-product Favor relays. Omit `owner` for every relay.
        async fn favorRelays(&self, owner: Option<AccountNumber>) -> Vec<FavorRelayView> {
            let table = FavorRelayTable::with_service(favor::SERVICE);
            let rows: Vec<FavorRelay> = match owner {
                Some(o) => table
                    .get_index_pk()
                    .range((o, 0, 0)..=(o, u16::MAX, u16::MAX))
                    .collect(),
                None => table.get_index_pk().iter().collect(),
            };
            rows.into_iter().map(FavorRelayView::from_row).collect()
        }

        /// Favor↔token pools you can see: your own, and your immediate
        /// neighbours' (anyone you have a line with either way, or a debt
        /// with, in any asset). Pools are not listed to the rest of the
        /// network; buying from them goes through `tokenSwapPlan`. Omit
        /// `owner` for all of them.
        /// `tokenReserve` is the pair sub-account `{owner}/{asset}/{token}`.
        async fn tokenRelays(&self, owner: Option<AccountNumber>) -> Result<Vec<TokenRelayView>> {
            let user = self.user()?;
            let table = TokenRelayTable::with_service(favor::SERVICE);
            let rows: Vec<TokenRelay> = match owner {
                Some(o) => table
                    .get_index_pk()
                    .range((o, 0, 0)..=(o, u16::MAX, u32::MAX))
                    .collect(),
                None => table.get_index_pk().iter().collect(),
            };
            Ok(rows
                .into_iter()
                .filter(|r| pool_visible(user, r.owner, r.asset_id, r.token_id))
                .map(|r| relay_view(user, r))
                .collect())
        }

        /// The IOU and token pairs some pool swaps, to offer on the swap page.
        /// No owners and no counts: `tokenSwapPlan` picks the pool.
        async fn tokenSwapPairs(&self) -> Result<Vec<TokenSwapPairView>> {
            self.user()?;
            let mut pairs: Vec<(u16, u32)> = TokenRelayTable::with_service(favor::SERVICE)
                .get_index_pk()
                .iter()
                .map(|r| (r.asset_id, r.token_id))
                .collect();
            pairs.sort_unstable();
            pairs.dedup();
            Ok(pairs
                .into_iter()
                .map(|(assetId, tokenId)| TokenSwapPairView { assetId, tokenId })
                .collect())
        }

        /// The stakes in one token pool. The owner sees every one; anyone
        /// else sees only their own.
        async fn poolStakes(
            &self,
            owner: AccountNumber,
            assetId: u16,
            tokenId: u32,
        ) -> Result<Vec<PoolStakeView>> {
            let user = self.user()?;
            if !pool_visible(user, owner, assetId, tokenId) {
                return Ok(vec![]);
            }
            let Some(relay) = TokenRelayTable::with_service(favor::SERVICE)
                .get_index_pk()
                .get(&(owner, assetId, tokenId))
            else {
                return Ok(vec![]);
            };
            let held = pool_tokens(&relay);
            Ok(pool_stakes(&relay)
                .into_iter()
                .filter(|s| user == owner || s.provider == user)
                .map(|s| stake_view(&relay, held, s))
                .collect())
        }

        /// Your stakes in other people's token pools.
        async fn myPoolStakes(&self) -> Result<Vec<PoolStakeView>> {
            let user = self.user()?;
            let stakes: Vec<PoolShare> = PoolShareTab::with_service(favor::SERVICE)
                .get_index_by_provider()
                .range((user, FIRST_ACCOUNT, 0, 0)..=(user, LAST_ACCOUNT, u16::MAX, u32::MAX))
                .filter(|s| s.owner != user)
                .collect();
            let relays = TokenRelayTable::with_service(favor::SERVICE);
            Ok(stakes
                .into_iter()
                .filter_map(|s| {
                    let relay = relays
                        .get_index_pk()
                        .get(&(s.owner, s.asset_id, s.token_id))?;
                    let held = pool_tokens(&relay);
                    Some(stake_view(&relay, held, s))
                })
                .collect())
        }

        /// Activity history for `account`. Omit `counterparty` / `assetId` for
        /// the full feed (inbox). `last` is Relay-style (chronological page).
        /// Amounts are human decimals.
        async fn activity(
            &self,
            account: AccountNumber,
            counterparty: Option<AccountNumber>,
            assetId: Option<u16>,
            first: Option<i32>,
            last: Option<i32>,
            before: Option<String>,
            after: Option<String>,
        ) -> async_graphql::Result<EventConnection<ActivityEvent>> {
            // Your history only. Another account's feed names who it paid.
            self.require(account, "activity")?;
            // `?` params are bound as TEXT. asset_id is an integer column, so
            // `asset_id = ?` with "1" matches nothing; interpolate like Tokens.
            let mut cond = "account = ?".to_string();
            let mut params = vec![account.to_string()];
            if let Some(who) = counterparty {
                cond.push_str(" AND counterparty = ?");
                params.push(who.to_string());
            }
            if let Some(id) = assetId {
                cond.push_str(&format!(" AND (asset_id = {id} OR other_asset_id = {id})"));
            }
            let default_last = if counterparty.is_some() && assetId.is_some() {
                50
            } else {
                200
            };
            EventQuery::new("history.favor.activity")
                .condition_with_params(cond, params)
                .first(first)
                .last(last.or(Some(default_last)))
                .before(before)
                .after(after)
                .query()
        }
    }

    #[derive(SimpleObject)]
    struct RouteQuote {
        /// Sealed hop list. Submit this to `path_pay` / `pay_inv` / `run_pay_auth`.
        route: String,
        /// Raw units the payer is drawn for.
        amountIn: String,
        /// Raw units the payee receives.
        amountOut: String,
        /// Raw units to pass as `min_return`.
        minReturn: String,
        expiresAt: i64,
        /// How many hops were sealed. The blob itself does not reveal this.
        hopCount: u8,
    }

    /// Lines, offers and relays reachable from `from` and `to` within
    /// `max_hops`. `seeds` are more accounts to start from: a token sale's pool
    /// owner, whom the seller can draw on once the sale books a claim.
    /// A token sale routed onward. `route` pays `claim` from the pool owner
    /// back to the seller in the asset they asked for.
    #[derive(SimpleObject)]
    struct TokenSellQuote {
        /// Raw tokens sold.
        tokens: String,
        /// Raw units of the pool's asset the sale books, after the owner's forward.
        claim: String,
        route: RouteQuote,
    }

    /// Find and seal a route that spends the `claim` booked on `owner` by a
    /// token sale, delivering `to_asset` back to `user` (`tok_sell_path`).
    fn seal_token_sell_route(
        user: AccountNumber,
        owner: AccountNumber,
        pool_asset: u16,
        claim: u64,
        to_asset: u16,
        max_hops: u8,
    ) -> Result<RouteQuote> {
        let graph = build_path_graph(user, user, Some(max_hops), &[owner]);
        let (mut lines, routing, fx) = graph_edges(&graph);
        // Only the sale's claim may start the route: drop the seller's other
        // first hops in the pool's asset, then add the claim to the owner's edge.
        lines.retain(|l| !(l.debtor == user && l.asset_id == pool_asset && l.creditor != owner));
        match lines
            .iter_mut()
            .find(|l| l.creditor == owner && l.debtor == user && l.asset_id == pool_asset)
        {
            Some(edge) => {
                edge.capacity = edge.capacity.saturating_add(claim);
                edge.reverse_claim = edge.reverse_claim.saturating_add(claim);
            }
            None => lines.push(favor::path_find::LineEdge {
                creditor: owner,
                debtor: user,
                asset_id: pool_asset,
                capacity: claim,
                reverse_claim: claim,
                exposure: 0,
                is_line: false,
            }),
        }
        let quote = favor::path_find::find_favor_path_sell(
            &lines,
            &routing,
            &fx,
            user,
            user,
            claim,
            pool_asset,
            Some(to_asset),
            max_hops,
            graph.now,
        )
        .filter(|q| q.hops.first().map(|h| h.account) == Some(owner))
        .ok_or_else(|| {
            async_graphql::Error::new(if to_asset == pool_asset {
                "no path"
            } else {
                "no path from that pool's asset to yours"
            })
        })?;
        seal_quote(&quote, user, user, pool_asset, quote.amount_out, graph.now)
    }

    /// Seal a found path into a route `path_pay`, `path_cash` or
    /// `tok_sell_path` can open.
    fn seal_quote(
        quote: &favor::path_find::PathQuote,
        from: AccountNumber,
        to: AccountNumber,
        from_asset: u16,
        min_return: u64,
        now: i64,
    ) -> Result<RouteQuote> {
        let key = favor::tables::RouteKeyTable::with_service(favor::SERVICE)
            .get_index_pk()
            .get(&0)
            .ok_or_else(|| {
                async_graphql::Error::new("routing key is not set; the operator must run deploy.sh")
            })?;
        let mut random = [0_u8; 24 + 12 * 48];
        unsafe {
            psibase::native_raw::getRandom(random.as_mut_ptr(), random.len());
        }
        let hops: Vec<favor::tables::PathHop> = quote
            .hops
            .iter()
            .map(|hop| favor::tables::PathHop {
                account: hop.account,
                asset_id: hop.asset_id,
            })
            .collect();
        let last_asset = hops.last().map(|h| h.asset_id).unwrap_or(from_asset);
        let amount_out = quote.amount_out;
        let expires_at = now + favor::route::QUOTE_TTL;
        let terms = favor::route::RouteTerms {
            epoch: key.epoch,
            payer: from,
            payee: to,
            from_asset,
            to_asset: last_asset,
            amount_in: quote.amount_in,
            amount_out,
            expires_at,
        };
        // What each hop draws, after fees. Execution prices every hop live
        // and rejects the payment if any draw differs from this.
        let amounts: Vec<u64> = quote.hops.iter().map(|hop| hop.amount).collect();
        let route = favor::route::seal(&key.secret, terms, &hops, &amounts, &random)
            .map_err(async_graphql::Error::new)?;
        Ok(RouteQuote {
            route,
            amountIn: quote.amount_in.to_string(),
            amountOut: amount_out.to_string(),
            minReturn: min_return.to_string(),
            expiresAt: expires_at,
            hopCount: hops.len() as u8,
        })
    }

    fn build_path_graph(
        from: AccountNumber,
        to: AccountNumber,
        max_hops: Option<u8>,
        seeds: &[AccountNumber],
    ) -> PathGraphView {
        let max_hops = max_hops.unwrap_or(6).clamp(1, 12) as usize;
        use std::collections::HashSet;

        let pairs = all_pairs();
        let all_lines: Vec<(AccountNumber, AccountNumber, u16, Line)> =
            pairs.iter().flat_map(pair_lines).collect();
        let all_obs: Vec<(AccountNumber, AccountNumber, u16, u64)> = pairs
            .iter()
            .filter_map(|row| {
                pair_owed(row)
                    .map(|(creditor, debtor, owed)| (creditor, debtor, row.asset_id, owed))
            })
            .collect();

        let mut debtors: HashSet<AccountNumber> = HashSet::new();
        debtors.insert(from);
        debtors.insert(to);
        debtors.extend(seeds.iter().copied());

        let mut selected_lines: Vec<(AccountNumber, AccountNumber, u16, Line)> = Vec::new();
        let mut seen_line: HashSet<(AccountNumber, AccountNumber, u16)> = HashSet::new();
        let mut reverse_only: Vec<CreditLineView> = Vec::new();

        for _ in 0..max_hops {
            let frontier: HashSet<AccountNumber> = debtors.clone();
            let mut grew = false;
            for line in &all_lines {
                let (creditor, debtor, asset_id, _) = *line;
                if !frontier.contains(&debtor) {
                    continue;
                }
                let key = (creditor, debtor, asset_id);
                if !seen_line.insert(key) {
                    continue;
                }
                selected_lines.push(*line);
                if debtors.insert(creditor) {
                    grew = true;
                }
            }
            // Claims: if frontier account is owed by X, they can path-draw on X
            // (create reverse debt and auto-net) without X having lined them.
            for &(creditor, debtor, asset_id, reverse_claim) in &all_obs {
                if !frontier.contains(&creditor) {
                    continue;
                }
                let key = (debtor, creditor, asset_id);
                if seen_line.contains(&key) {
                    continue;
                }
                seen_line.insert(key);
                reverse_only.push(CreditLineView::from_reverse_claim(
                    debtor,
                    creditor,
                    asset_id,
                    reverse_claim,
                ));
                if debtors.insert(debtor) {
                    grew = true;
                }
            }
            if !grew {
                break;
            }
        }

        let mut credit_lines: Vec<CreditLineView> = selected_lines
            .into_iter()
            .map(|(creditor, debtor, asset_id, line)| {
                CreditLineView::from_line(creditor, debtor, asset_id, line)
            })
            .collect();
        credit_lines.extend(reverse_only);

        let now_tp = services::transact::Wrapper::call()
            .currentBlock()
            .time
            .seconds();
        let now = time_sec(now_tp);

        let forward_offers: Vec<ForwardOfferView> = ForwardOfferTab::with_service(favor::SERVICE)
            .get_index_pk()
            .iter()
            .filter(|p| debtors.contains(&p.poster) && p.is_live())
            .map(ForwardOfferView::from)
            .collect();

        let relay_rows: Vec<FavorRelay> = FavorRelayTable::with_service(favor::SERVICE)
            .get_index_pk()
            .iter()
            .filter(|r| debtors.contains(&r.owner))
            .collect();
        let relay_pairs: HashSet<(AccountNumber, u16, u16)> = relay_rows
            .iter()
            .map(|r| (r.owner, r.asset_lo, r.asset_hi))
            .collect();
        let relays = relay_rows
            .into_iter()
            .map(FavorRelayView::from_row)
            .collect();

        let fx_offers: Vec<FxOfferView> = FxOfferTab::with_service(favor::SERVICE)
            .get_index_pk()
            .iter()
            .filter(|p| {
                // A rebook-only row settles one person's debt. It is not a path rate.
                if !(debtors.contains(&p.poster)
                    && p.is_live()
                    && p.poster_is_creditor
                    && !p.rebook_only)
                {
                    return false;
                }
                let (lo, hi) = if p.from_asset < p.to_asset {
                    (p.from_asset, p.to_asset)
                } else {
                    (p.to_asset, p.from_asset)
                };
                !relay_pairs.contains(&(p.poster, lo, hi))
            })
            .map(FxOfferView::from)
            .collect();

        let accounts = debtors.into_iter().collect();

        PathGraphView {
            accounts,
            creditLines: credit_lines,
            forwardOffers: forward_offers,
            fxOffers: fx_offers,
            relays,
            now,
        }
    }

    /// Where the chain lets a payee-run payment start: the payee, an account
    /// the payer lined in any asset (even at 0), or an account that owes the
    /// payer, where the draw only unwinds the claim. Any other first
    /// hop can still use what that account already owes the payer, and no more.
    fn limit_first_hops_to_payer_consent(
        lines: &mut [favor::path_find::LineEdge],
        payer: AccountNumber,
        payee: AccountNumber,
    ) {
        // Same rule as `Connection::knows`: a line in any asset. A debt is not
        // consent.
        let mut lined: std::collections::HashSet<AccountNumber> = std::collections::HashSet::new();
        for row in pairs_involving(payer) {
            for (creditor, debtor, _, _) in pair_lines(&row) {
                if creditor == payer {
                    lined.insert(debtor);
                }
            }
        }
        for edge in lines.iter_mut() {
            if edge.debtor == payer && edge.creditor != payee && !lined.contains(&edge.creditor) {
                // Unwind only: the same shape as a reverse-claim-only edge.
                edge.capacity = edge.reverse_claim;
                edge.is_line = false;
            }
        }
    }

    fn raw_qty(d: &Decimal) -> u64 {
        d.quantity.value
    }

    fn graph_edges(
        graph: &PathGraphView,
    ) -> (
        Vec<favor::path_find::LineEdge>,
        Vec<favor::path_find::RoutingEdge>,
        Vec<favor::path_find::FxEdge>,
    ) {
        let lines = graph
            .creditLines
            .iter()
            .map(|l| favor::path_find::LineEdge {
                creditor: l.creditor,
                debtor: l.debtor,
                asset_id: l.assetId,
                capacity: raw_qty(&l.capacity),
                reverse_claim: raw_qty(&l.reverseClaim),
                exposure: raw_qty(&l.exposure),
                is_line: l.isLine,
            })
            .collect();
        let routing = graph
            .forwardOffers
            .iter()
            .map(|r| favor::path_find::RoutingEdge {
                creditor: r.nextHop,
                debtor: r.poster,
                asset_id: r.assetId,
                hop_fee_fixed: raw_qty(&r.feeFixed),
                hop_fee_percent_ppm: r.feePercentPpm,
                expires_at: r.expiresAt,
                allow_unknown: r.allowUnknown,
            })
            .collect();
        let mut fx: Vec<favor::path_find::FxEdge> = Vec::new();
        for r in &graph.relays {
            fx.push(favor::path_find::FxEdge {
                poster: r.owner,
                from_asset: r.assetLo,
                to_asset: r.assetHi,
                fee_fixed: 0,
                fx_rate: 0,
                remaining: 0,
                expires_at: 0,
                reserve_in: raw_qty(&r.reserveLo),
                reserve_out: raw_qty(&r.reserveHi),
            });
            fx.push(favor::path_find::FxEdge {
                poster: r.owner,
                from_asset: r.assetHi,
                to_asset: r.assetLo,
                fee_fixed: 0,
                fx_rate: 0,
                remaining: 0,
                expires_at: 0,
                reserve_in: raw_qty(&r.reserveHi),
                reserve_out: raw_qty(&r.reserveLo),
            });
        }
        for p in &graph.fxOffers {
            fx.push(favor::path_find::FxEdge {
                poster: p.poster,
                from_asset: p.fromAsset,
                to_asset: p.toAsset,
                fee_fixed: raw_qty(&p.feeFixed),
                fx_rate: p.fxRate.parse().unwrap_or(0),
                remaining: raw_qty(&p.remaining),
                expires_at: p.expiresAt,
                reserve_in: 0,
                reserve_out: 0,
            });
        }
        (lines, routing, fx)
    }

    #[action]
    #[allow(non_snake_case)]
    fn serveSys(
        request: HttpRequest,
        _socket: Option<i32>,
        user: Option<AccountNumber>,
    ) -> Option<HttpReply> {
        None.or_else(|| serve_graphql(&request, Query { user }))
            .or_else(|| serve_graphiql(&request))
    }
}
