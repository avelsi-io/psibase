//! Shared liquidity for a [`TokenRelay`]: providers add tokens for shares and
//! settle their part of the pool's result with its owner.
//!
//! Each share claims its slice of the pool's tokens and of its Favor: the
//! curve's virtual reserve plus [`TokenRelay::fee_favor`]. A settle books
//! how much a provider's Favor slice has moved since they were last square
//! with the owner ([`PoolShare::settled_slice`]).
//!
//! Paying a settle in shares prices them at the pool's current price, which
//! anyone can move within a transaction. So only the provider ever pays in
//! shares, in an action they sign with a bound. A settle the owner starts is
//! booked as a debt: a later settle reverses it, so a price moved and moved
//! back nets to nothing.

use psibase::{services::tokens::Quantity, AccountNumber, Table};

use super::vault::{debit_into_sub, pay_from_sub, RELAY_MEMO};
use super::{emit_pair_activity, ActivityKind, Connection, Row};
use crate::math::{pool_deposit, pool_pay_in_shares, pool_slice};
use crate::tables::tables::{Pair, PoolShare, PoolShareTab, TokenRelay};

/// Most accounts that may hold shares in one pool, the owner included.
/// Closing a pool pays every one of them out in the same action.
pub const MAX_POOL_PROVIDERS: usize = 32;

/// Shares per token held when a pool's shares are set up. Fine shares keep
/// rounding at a millionth of a token, where one share per token would round
/// a deposit into a small pool by up to a whole share.
pub const SHARES_PER_TOKEN: u64 = 1_000_000;

/// Most shares a pool starts with. Shares grow with deposits, so this leaves
/// the pool room to grow some 65,000 times before the count overflows. A pool
/// holding more tokens than this starts at one share per token.
pub const MAX_INITIAL_SHARES: u64 = 1 << 48;

fn add(a: u64, b: u64) -> u64 {
    a.checked_add(b).expect("pool amount overflow")
}

fn slice(amount: u64, shares: u64, total: u64) -> u64 {
    pool_slice(amount, shares, total).expect("pool slice overflow")
}

impl PoolShare {
    /// Track Favor booked onto the pair: positive when the provider owes the
    /// owner, negative when the owner owes the provider.
    ///
    /// This is a running total for reconciling, not a balance, so it
    /// saturates. A payment outside the pool can make room on the pair while
    /// this total is already at the `i64` limit, and the settle that books
    /// into that room must not fail on the total.
    fn track_booked(&mut self, amount: u64, provider_owes: bool) {
        let amount = i64::try_from(amount).unwrap_or(i64::MAX);
        self.booked = if provider_owes {
            self.booked.saturating_add(amount)
        } else {
            self.booked.saturating_sub(amount)
        };
    }
}

/// How a provider's debt from a settle is paid.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Pay {
    /// Booked as a debt to the owner. A later settle reverses it.
    Debt,
    /// Shares moved to the owner, at most `max_shares`, and whatever they do
    /// not cover booked as a debt, at most `max_debt`. Only the provider pays
    /// this way, in an action they sign. Neither can be reversed once the
    /// shares are gone, so the provider bounds both.
    Shares { max_shares: u64, max_debt: u64 },
}

impl PoolShare {
    pub fn get(
        owner: AccountNumber,
        asset_id: u16,
        token_id: u32,
        provider: AccountNumber,
    ) -> Option<Self> {
        Self::by_pk(&(owner, asset_id, token_id, provider))
    }

    fn empty(relay: &TokenRelay, provider: AccountNumber) -> Self {
        Self {
            owner: relay.owner,
            asset_id: relay.asset_id,
            token_id: relay.token_id,
            provider,
            ..Default::default()
        }
    }

    /// Save, or erase once nothing is left: no shares, and nothing still to
    /// settle. A stake whose shares went to cover a debt the pair could not
    /// hold all of keeps the rest as its settled slice. History keeps the
    /// record.
    fn store(&self) {
        if self.shares == 0 && self.settled_slice == 0 {
            self.erase();
        } else {
            self.save();
        }
    }

    /// Settled to its slice now: nothing left to book.
    fn square(&self, relay: &TokenRelay) -> bool {
        slice(relay.pool_favor(), self.shares, relay.total()) == self.settled_slice
    }
}

impl TokenRelay {
    /// The pool's share count, set up on first use. Until then the owner holds
    /// the whole pool, so they get every share: [`SHARES_PER_TOKEN`] per token
    /// held, capped near [`MAX_INITIAL_SHARES`], with their slice of the Favor
    /// as their settled slice. Saves the owner's stake, not `self`.
    fn ensure_shares(&mut self) -> u64 {
        if let Some(total) = self.total_shares {
            return total;
        }
        let held = self.held_tokens().value;
        assert!(held > 0, "pool holds no tokens");
        let per_token = SHARES_PER_TOKEN.min(MAX_INITIAL_SHARES / held).max(1);
        let total = held.checked_mul(per_token).expect("pool shares overflow");
        PoolShare {
            shares: total,
            settled_slice: self.pool_favor(),
            ..PoolShare::empty(self, self.owner)
        }
        .save();
        self.total_shares = Some(total);
        total
    }

    fn total(&self) -> u64 {
        self.total_shares.unwrap_or(0)
    }

    fn fees(&self) -> u64 {
        self.fee_favor.unwrap_or(0)
    }

    /// The Favor the shares claim between them: the curve's reserve and the
    /// owner's kept fees.
    fn pool_favor(&self) -> u64 {
        add(self.reserve_favor.value, self.fees())
    }

    /// The owner's forward kept `fee` on a sale into the pool. Hold it with
    /// the shares so providers are not billed for it.
    pub(crate) fn keep_fee(&mut self, fee: u64) {
        self.fee_favor = Some(add(self.fees(), fee));
        self.save();
    }

    /// Every stake in this pool, the owner's included.
    pub fn stakes(&self) -> Vec<PoolShare> {
        let lo = (
            self.owner,
            self.asset_id,
            self.token_id,
            AccountNumber::new(0),
        );
        let hi = (
            self.owner,
            self.asset_id,
            self.token_id,
            AccountNumber::new(u64::MAX),
        );
        PoolShareTab::read()
            .get_index_pk()
            .range(lo..=hi)
            .collect()
    }

    /// The owner lets others add tokens, or stops new adds. Providers already
    /// in stay in either way.
    pub fn set_open(owner: AccountNumber, asset_id: u16, token_id: u32, open: bool) {
        let mut relay = Self::get_assert(owner, asset_id, token_id);
        relay.ensure_shares();
        relay.open = Some(open);
        relay.save();
    }

    /// `provider` adds `tokens_in` at the pool's price and gets shares. The
    /// Favor the shares claim grows by the same proportion, so nobody owes
    /// anyone anything yet. The tokens come from the provider's credit to
    /// Favor, as when a pool is posted.
    ///
    /// The owner may always add to their own pool. Anyone else needs it open,
    /// and the owner to have lined them, in any asset.
    /// The shares are `tokens_in` over the tokens the pool holds, so
    /// `min_shares` guards against sales into the pool landing first.
    /// `max_favor` caps the Favor slice the new shares start at, which a
    /// higher price raises.
    pub fn add_liquidity(
        owner: AccountNumber,
        provider: AccountNumber,
        asset_id: u16,
        token_id: u32,
        tokens_in: Quantity,
        min_shares: u64,
        max_favor: Quantity,
    ) -> u64 {
        assert!(tokens_in.value > 0, "pool add amount must be positive");
        let mut relay = Self::get_assert(owner, asset_id, token_id);
        if provider != owner {
            assert!(
                relay.open.unwrap_or(false),
                "pool is not open to other providers"
            );
            // Settles can make the provider owe the owner with no line, so the
            // owner must already know them: the same consent a line gives.
            assert!(
                Connection::knows(owner, provider, asset_id),
                "the pool owner has not lined you"
            );
        }
        let total = relay.ensure_shares();
        let mut stake = match PoolShare::get(owner, asset_id, token_id, provider) {
            Some(stake) => stake,
            None => {
                assert!(
                    relay.stakes().len() < MAX_POOL_PROVIDERS,
                    "pool has the most providers it can hold"
                );
                PoolShare::empty(&relay, provider)
            }
        };
        let held = relay.held_tokens().value;
        let (shares, curve_favor) =
            pool_deposit(total, held, relay.reserve_favor.value, tokens_in.value)
                .expect("pool add is too small for this pool");
        // Kept fees grow in proportion too, so each share's slice of them is
        // unchanged.
        let fee_favor = slice(relay.fees(), tokens_in.value, held);
        // The shares round down on their own, so they can claim less Favor
        // than was added; the rest goes to the shares already there, like the
        // tokens the rounding leaves behind. The provider starts square at
        // what their stake actually gained, not at what was added.
        let new_total = add(total, shares);
        let new_shares = add(stake.shares, shares);
        let before = slice(relay.pool_favor(), stake.shares, total);
        let after = slice(
            add(add(relay.pool_favor(), curve_favor), fee_favor),
            new_shares,
            new_total,
        );
        let entry_slice = after.saturating_sub(before);
        assert!(shares >= min_shares, "pool shares below min_shares");
        assert!(entry_slice <= max_favor.value, "pool favor above max_favor");

        debit_into_sub(provider, token_id, relay.pair_sub(), tokens_in, RELAY_MEMO);
        relay.reserve_favor = Quantity::new(add(relay.reserve_favor.value, curve_favor));
        if fee_favor > 0 {
            relay.fee_favor = Some(add(relay.fees(), fee_favor));
        }
        relay.total_shares = Some(new_total);
        relay.save();
        // What the provider already had to settle is unchanged.
        stake.shares = new_shares;
        stake.settled_slice = add(stake.settled_slice, entry_slice);
        stake.save();

        emit_pair_activity(
            provider,
            provider,
            owner,
            asset_id,
            ActivityKind::PoolAdd,
            Quantity::new(entry_slice),
            Quantity::new(0),
            asset_id,
            0,
            &format!("{} tokens for {shares} shares", tokens_in.value),
        );
        shares
    }

    /// Settle `provider`'s stake with the owner: book what their slice of the
    /// pool's Favor has moved since their settled slice, then reset it.
    ///
    /// The owner settling books a debt either way, which a later settle
    /// reverses. The provider settling pays what they owe in shares, at most
    /// `max_shares`; what their shares do not cover is booked as a debt, at
    /// most `max_debt`.
    pub fn settle_provider(
        owner: AccountNumber,
        provider: AccountNumber,
        actor: AccountNumber,
        asset_id: u16,
        token_id: u32,
        max_shares: u64,
        max_debt: Quantity,
    ) {
        assert!(provider != owner, "the owner does not settle with themselves");
        assert!(
            actor == owner || actor == provider,
            "only the pool owner or the provider can settle"
        );
        let relay = Self::get_assert(owner, asset_id, token_id);
        let mut stake = PoolShare::get(owner, asset_id, token_id, provider)
            .expect("not a provider of this pool");
        let pay = if actor == owner {
            Pay::Debt
        } else {
            Pay::Shares {
                max_shares,
                max_debt: max_debt.value,
            }
        };
        relay.settle_stake(&mut stake, actor, pay);
        stake.store();
    }

    /// Book up to `amount` for `creditor` on `debtor`: as much as the pair's
    /// `i64` balance can take. Returns what was booked and what that netted.
    fn book_what_fits(
        &self,
        creditor: AccountNumber,
        debtor: AccountNumber,
        amount: u64,
    ) -> (u64, Quantity) {
        let booked = amount.min(Pair::room(creditor, debtor, self.asset_id));
        if booked == 0 {
            return (0, Quantity::new(0));
        }
        let netted =
            Connection::get_live(creditor, debtor, self.asset_id).deposit(Quantity::new(booked));
        (booked, netted)
    }

    /// Book the change in `stake`'s Favor slice since it was settled. Does not save
    /// `stake`; moves shares to the owner's stake and saves that.
    ///
    /// A debt between the two is an `i64`, but a slice can move further than
    /// that. What does not fit is left unsettled, so `settled_slice` moves only
    /// by what was booked, and a later settle books the rest once there is
    /// room. Nothing here fails on the size of the move.
    fn settle_stake(&self, stake: &mut PoolShare, actor: AccountNumber, pay: Pay) {
        let total = self.total();
        let pool_favor = self.pool_favor();
        let now = slice(pool_favor, stake.shares, total);
        if now > stake.settled_slice {
            // Takers drew Favor for tokens: the owner holds their claims, and
            // owes the provider their part.
            let gain = now - stake.settled_slice;
            let (booked, netted) = self.book_what_fits(stake.provider, self.owner, gain);
            if booked == 0 {
                return;
            }
            stake.track_booked(booked, false);
            stake.settled_slice += booked;
            let left = gain - booked;
            emit_pair_activity(
                actor,
                self.owner,
                stake.provider,
                self.asset_id,
                ActivityKind::PoolSettle,
                Quantity::new(booked),
                netted,
                self.asset_id,
                0,
                // The memo leads with the debtor, as a path hop's does, so
                // history can say who owes whom.
                &if left > 0 {
                    format!(
                        "{} owes {}; {left} more than the pair can hold",
                        self.owner, stake.provider
                    )
                } else {
                    format!("{} owes {}", self.owner, stake.provider)
                },
            );
        } else if now < stake.settled_slice {
            // Takers sold tokens for the owner's Favor: the provider owes the
            // owner their part.
            let owed = stake.settled_slice - now;
            let (moved, shortfall) = match pay {
                Pay::Debt => (0, owed),
                Pay::Shares {
                    max_shares,
                    max_debt,
                } => {
                    // A share's tokens are worth the curve's reserve per share.
                    let paid = pool_pay_in_shares(
                        owed,
                        stake.shares,
                        total,
                        self.reserve_favor.value,
                    )
                    .expect("pool settle overflow");
                    assert!(paid.0 <= max_shares, "pool settle shares above max_shares");
                    assert!(paid.1 <= max_debt, "pool settle debt above max_debt");
                    paid
                }
            };
            if moved > 0 {
                stake.shares -= moved;
                let mut own = PoolShare::get(self.owner, self.asset_id, self.token_id, self.owner)
                    .unwrap_or_else(|| PoolShare::empty(self, self.owner));
                own.shares = add(own.shares, moved);
                own.settled_slice = slice(pool_favor, own.shares, total);
                own.save();
            }
            let (booked, netted) = self.book_what_fits(self.owner, stake.provider, shortfall);
            if booked > 0 {
                stake.track_booked(booked, true);
            }
            // What could not be booked stays owed: the slice is settled down
            // to what the remaining shares hold plus that.
            let left = shortfall - booked;
            stake.settled_slice = add(slice(pool_favor, stake.shares, total), left);
            if moved == 0 && booked == 0 {
                return;
            }
            emit_pair_activity(
                actor,
                self.owner,
                stake.provider,
                self.asset_id,
                ActivityKind::PoolSettle,
                Quantity::new(owed - left),
                netted,
                self.asset_id,
                0,
                &if left > 0 {
                    format!(
                        "{} owes {}: {moved} shares, {booked} as debt; {left} more than the pair can hold",
                        stake.provider, self.owner
                    )
                } else {
                    format!(
                        "{} owes {}: {moved} shares, {booked} as debt",
                        stake.provider, self.owner
                    )
                },
            );
        }
    }

    /// Pay `take` of `stake`'s shares out as tokens. Settle first: after a
    /// settle the Favor slice of the shares equals their settled slice, so it
    /// leaves with them and nothing more is booked. Saves `stake`, and `self`
    /// while shares remain. The caller erases `self` when the last share goes.
    ///
    /// A slice that rounds to no tokens still leaves: the shares go and
    /// nothing is paid. Otherwise one dust stake could block closing the pool.
    /// `actor` is who caused it: the provider withdrawing, or the owner
    /// closing the pool.
    fn pay_out(&mut self, stake: &mut PoolShare, take: u64, actor: AccountNumber) -> u64 {
        assert!(take > 0, "no shares to withdraw");
        let total = self.total();
        let held = self.held_tokens().value;
        let tokens_out = if take == total {
            held
        } else {
            slice(held, take, total)
        };
        let curve_out = slice(self.reserve_favor.value, take, total);
        let fees_out = slice(self.fees(), take, total);

        stake.shares -= take;
        if stake.shares == 0 {
            // Settled before this, or a closing pool forgoing what the pair
            // could not hold: nothing is carried on.
            stake.settled_slice = 0;
        }
        let left = total - take;
        self.total_shares = Some(left);
        self.reserve_favor = self.reserve_favor - Quantity::new(curve_out);
        self.fee_favor = Some(self.fees() - fees_out);
        if left > 0 {
            assert!(
                self.reserve_favor.value > 0 && tokens_out < held,
                "pool withdrawal would empty a side of the pool"
            );
            stake.settled_slice = slice(self.pool_favor(), stake.shares, left);
            self.save();
        }
        stake.store();
        if tokens_out > 0 {
            pay_from_sub(
                self.pair_sub(),
                stake.provider,
                self.token_id,
                Quantity::new(tokens_out),
                RELAY_MEMO,
            );
        }
        emit_pair_activity(
            actor,
            stake.provider,
            self.owner,
            self.asset_id,
            ActivityKind::PoolWithdraw,
            Quantity::new(add(curve_out, fees_out)),
            Quantity::new(0),
            self.asset_id,
            0,
            &if actor == stake.provider {
                format!("{take} shares for {tokens_out} tokens")
            } else {
                format!("pool closed: {take} shares for {tokens_out} tokens")
            },
        );
        tokens_out
    }

    /// `provider` takes up to `shares` out as tokens. A non-owner settles
    /// their whole stake first, paying what they owe in shares, so they
    /// cannot leave with tokens that back the owner's Favor. That settle moves
    /// at most `max_settle_shares`, whatever `shares` is, and books at most
    /// `max_settle_debt` that the shares do not cover: a small withdrawal at a
    /// moved price cannot hand the owner a large one. `min_tokens` floors what
    /// is paid. More than they hold withdraws all of it. A stake the settle
    /// takes entirely leaves with no tokens, if `min_tokens` allows that. The
    /// last share out closes the pool.
    pub fn withdraw_liquidity(
        owner: AccountNumber,
        provider: AccountNumber,
        asset_id: u16,
        token_id: u32,
        shares: u64,
        max_settle_shares: u64,
        max_settle_debt: Quantity,
        min_tokens: Quantity,
    ) -> Quantity {
        assert!(shares > 0, "pool withdrawal must name some shares");
        let mut relay = Self::get_assert(owner, asset_id, token_id);
        relay.ensure_shares();
        let mut stake = PoolShare::get(owner, asset_id, token_id, provider)
            .expect("not a provider of this pool");
        if provider != owner {
            relay.settle_stake(
                &mut stake,
                provider,
                Pay::Shares {
                    max_shares: max_settle_shares,
                    max_debt: max_settle_debt.value,
                },
            );
            // Withdrawing would drop what the debt between them could not
            // hold. The rest can be settled once there is room.
            assert!(
                stake.square(&relay),
                "the debt between you and the pool owner is at its limit; settle the rest before withdrawing"
            );
        }
        if stake.shares == 0 {
            // The settle took every share; what they did not cover is booked.
            assert!(min_tokens.value == 0, "pool tokens below min_tokens");
            stake.store();
            return Quantity::new(0);
        }
        let take = shares.min(stake.shares);
        let tokens_out = relay.pay_out(&mut stake, take, provider);
        assert!(
            tokens_out >= min_tokens.value,
            "pool tokens below min_tokens"
        );
        if relay.total() == 0 {
            relay.erase();
        }
        Quantity::new(tokens_out)
    }

    /// Before the pool closes: settle every other provider and pay them their
    /// tokens, then erase every stake. The owner is closing, so what a
    /// provider owes is booked as a debt, not taken in shares at a price the
    /// owner could have moved. Saves `self` as it goes; the caller pays the
    /// owner the rest and erases it.
    pub(crate) fn pay_out_providers(&mut self) {
        if self.total_shares.is_none() {
            return;
        }
        for mut stake in self.stakes() {
            if stake.provider == self.owner {
                continue;
            }
            // What the pair cannot hold is forgone: a pool can always close.
            self.settle_stake(&mut stake, self.owner, Pay::Debt);
            let take = stake.shares;
            if take > 0 {
                self.pay_out(&mut stake, take, self.owner);
            } else {
                stake.erase();
            }
        }
        if let Some(own) = PoolShare::get(self.owner, self.asset_id, self.token_id, self.owner) {
            own.erase();
        }
    }
}
