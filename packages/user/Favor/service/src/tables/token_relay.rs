use psibase::{
    services::tokens::{Quantity, Wrapper as Tokens},
    AccountNumber, ServiceWrapper,
};

use super::vault::{debit_into_sub, pay_from_sub, RELAY_MEMO};
use super::{
    apply_hop_fee, emit_pair_activity, invert_hop_fee, relay_sub, ActivityKind, Connection, Row,
};
use crate::math::try_swap_out;
use crate::tables::tables::{Asset, ForwardOffer, TokenRelay, TokenSellLeg};

enum Sale {
    /// The seller accepts one named owner's IOU, or spends it on a sealed route.
    Deposit { min_favor: Quantity },
    /// Automatic allocation across owners must fit the seller's live lines.
    Split,
}

impl TokenRelay {
    /// Tokens in the pool's sub-account `{owner}/{asset_id}/{token_id}`. Zero
    /// when there is none.
    pub fn token_reserve(owner: AccountNumber, asset_id: u16, token_id: u32) -> Quantity {
        Tokens::call()
            .getSubBal(token_id, relay_sub(owner, asset_id, token_id))
            .unwrap_or_else(|| Quantity::new(0))
    }

    pub fn get(owner: AccountNumber, asset_id: u16, token_id: u32) -> Option<Self> {
        Self::by_pk(&(owner, asset_id, token_id))
    }

    pub fn get_assert(owner: AccountNumber, asset_id: u16, token_id: u32) -> Self {
        Self::get(owner, asset_id, token_id).unwrap_or_else(|| {
            panic!("token relay not found: owner={owner}, asset_id={asset_id}, token_id={token_id}")
        })
    }

    fn pair_sub(&self) -> String {
        relay_sub(self.owner, self.asset_id, self.token_id)
    }

    fn held_tokens(&self) -> Quantity {
        Self::token_reserve(self.owner, self.asset_id, self.token_id)
    }

    /// Fund the owner's pool for this pair from their credit to Favor.
    pub fn post(
        owner: AccountNumber,
        asset_id: u16,
        token_id: u32,
        reserve_favor: Quantity,
        reserve_tokens: Quantity,
    ) {
        assert!(reserve_favor.value > 0, "relay reserve must be positive");
        assert!(
            reserve_tokens.value > 0,
            "relay token reserve must be positive"
        );
        Asset::get_assert(asset_id);
        Tokens::call().getToken(token_id);
        assert!(
            Self::get(owner, asset_id, token_id).is_none(),
            "relay already posted for this pair"
        );

        debit_into_sub(
            owner,
            token_id,
            relay_sub(owner, asset_id, token_id),
            reserve_tokens,
            RELAY_MEMO,
        );
        Self {
            owner,
            asset_id,
            token_id,
            reserve_favor,
        }
        .save();
    }

    /// Return the live token reserve to the owner without changing any claims.
    pub fn remove(&self) {
        self.pay_tokens(self.owner, self.held_tokens());
        self.erase();
    }

    /// Favor a taker owes for drawing `face` from the owner's pool, once the
    /// owner's live global forward is grossed on. The curve prices `face`; the
    /// forward is on top. With no live forward it is `face`. A direct path pay
    /// does not call this.
    pub fn owed_with_forward(owner: AccountNumber, asset_id: u16, face: Quantity) -> Quantity {
        let Some(fwd) = ForwardOffer::get(owner, ForwardOffer::GLOBAL, asset_id) else {
            return face;
        };
        if !fwd.is_live() {
            return face;
        }
        invert_hop_fee(face, fwd.fee_fixed, fwd.fee_percent)
    }

    /// Favor the owner owes a taker who sells into the pool, after the same
    /// forward is taken off `face`. The curve still prices `face`.
    pub fn owed_after_forward(owner: AccountNumber, asset_id: u16, face: Quantity) -> Quantity {
        let Some(fwd) = Self::live_forward(owner, asset_id) else {
            return face;
        };
        apply_hop_fee(face, fwd.fee_fixed, fwd.fee_percent)
    }

    /// The owner's live global forward on `asset_id`, if any.
    pub fn live_forward(owner: AccountNumber, asset_id: u16) -> Option<ForwardOffer> {
        ForwardOffer::get(owner, ForwardOffer::GLOBAL, asset_id).filter(|fwd| fwd.is_live())
    }

    /// [`Self::owed_with_forward`] for a quote: `None` where the swap itself
    /// would fail, so one pool that cannot be priced does not fail a quote
    /// that looks at several.
    pub fn try_owed_with_forward(
        owner: AccountNumber,
        asset_id: u16,
        face: Quantity,
    ) -> Option<Quantity> {
        match Self::live_forward(owner, asset_id) {
            None => Some(face),
            Some(fwd) => {
                crate::math::try_invert_hop_fee(face.value, fwd.fee_fixed.value, fwd.fee_percent)
                    .map(Quantity::new)
            }
        }
    }

    /// [`Self::owed_after_forward`] for a quote: `None` where the forward
    /// would take the whole output and the swap would fail.
    pub fn try_owed_after_forward(
        owner: AccountNumber,
        asset_id: u16,
        face: Quantity,
    ) -> Option<Quantity> {
        match Self::live_forward(owner, asset_id) {
            None => Some(face),
            Some(fwd) => {
                crate::math::try_apply_hop_fee(face.value, fwd.fee_fixed.value, fwd.fee_percent)
                    .map(Quantity::new)
            }
        }
    }

    /// `owed` is the Favor this call books before netting. A claim it unwinds counts.
    pub fn assert_max_owed(owed: Quantity, max_owed: Quantity) {
        assert!(owed.value <= max_owed.value, "relay favor above max_owed");
    }

    /// Favor in, tokens out. No curve fee. Returns the tokens out; does not
    /// move them.
    pub fn swap_favor_in(&mut self, amount_favor: Quantity) -> Quantity {
        let reserve = self
            .reserve_favor
            .value
            .checked_add(amount_favor.value)
            .expect("relay reserve overflow");
        let out = try_swap_out(
            self.reserve_favor.value,
            self.held_tokens().value,
            amount_favor.value,
            0,
        )
        .expect("relay swap produced nothing");
        self.reserve_favor = Quantity::new(reserve);
        self.save();
        Quantity::new(out)
    }

    /// Tokens in, Favor out. No curve fee. Does not move tokens or change the
    /// reserve; follow it with [`Self::release_favor`].
    pub fn quote_favor_out(&self, amount_tokens: Quantity) -> Quantity {
        let tokens = self.held_tokens();
        let out = try_swap_out(
            tokens.value,
            self.reserve_favor.value,
            amount_tokens.value,
            0,
        )
        .expect("relay swap produced nothing");
        Quantity::new(out)
    }

    /// Take `amount_out` of Favor off the virtual reserve, after a swap that
    /// [`Self::quote_favor_out`] priced.
    pub fn release_favor(&mut self, amount_out: Quantity) {
        assert!(
            amount_out.value < self.reserve_favor.value,
            "relay favor reserve exceeded"
        );
        self.reserve_favor = self.reserve_favor - amount_out;
        self.save();
    }

    fn pay_tokens(&self, to: AccountNumber, amount: Quantity) {
        if amount.value == 0 {
            return;
        }
        pay_from_sub(self.pair_sub(), to, self.token_id, amount, RELAY_MEMO);
    }

    /// Path already drew `amount_favor` on `owner`. Pay the curve's tokens to `recipient`.
    pub fn pay_tokens_for_favor(
        owner: AccountNumber,
        asset_id: u16,
        token_id: u32,
        amount_favor: Quantity,
        recipient: AccountNumber,
        min_tokens: Quantity,
    ) -> Quantity {
        let mut relay = Self::get_assert(owner, asset_id, token_id);
        let tokens_out = relay.swap_favor_in(amount_favor);
        assert!(
            tokens_out.value >= min_tokens.value,
            "relay tokens below min_tokens"
        );
        relay.pay_tokens(recipient, tokens_out);
        // The path already recorded the Favor draw. Recipient holds tokens,
        // not a claim on `owner`, so this is not another liability row.
        tokens_out
    }

    /// Taker draws `amount_favor` on the owner and receives tokens from the pair.
    ///
    /// The curve prices the face. A live global forward grosses it into the
    /// Favor booked on the taker. `max_owed` caps that amount before netting.
    pub fn relay_out(
        owner: AccountNumber,
        taker: AccountNumber,
        asset_id: u16,
        token_id: u32,
        amount_favor: Quantity,
        min_tokens: Quantity,
        max_owed: Quantity,
    ) -> Quantity {
        assert!(taker != owner, "cannot swap with self");
        assert!(amount_favor.value > 0, "relay amount must be positive");
        // The owner can replace the forward before inclusion. Check the cap
        // before the curve or the claim moves.
        let owed = Self::owed_with_forward(owner, asset_id, amount_favor);
        Self::assert_max_owed(owed, max_owed);
        let mut relay = Self::get_assert(owner, asset_id, token_id);
        let tokens_out = relay.swap_favor_in(amount_favor);
        assert!(
            tokens_out.value >= min_tokens.value,
            "relay tokens below min_tokens"
        );
        let netted = Connection::get_live(owner, taker, asset_id).apply_draw(owed);
        relay.pay_tokens(taker, tokens_out);
        emit_pair_activity(
            taker,
            owner,
            taker,
            asset_id,
            ActivityKind::RelayOut,
            owed,
            netted,
            asset_id,
            0,
            "",
        );
        tokens_out
    }

    /// Taker sells tokens into the owner's pair. Owner owes the taker Favor.
    ///
    /// The taker signs, so the tokens come straight from the credit they gave
    /// Favor (`tokens.credit` first), the same way a pool is funded. They do
    /// not need to be in the cash vault, which is for orders other people take
    /// while the poster is away.
    pub fn relay_in(
        owner: AccountNumber,
        taker: AccountNumber,
        asset_id: u16,
        token_id: u32,
        amount_tokens: Quantity,
        min_favor: Quantity,
    ) -> Quantity {
        assert!(taker != owner, "cannot swap with self");
        assert!(amount_tokens.value > 0, "relay amount must be positive");
        Self::get_assert(owner, asset_id, token_id).sell(
            taker,
            amount_tokens,
            Sale::Deposit { min_favor },
        )
    }

    pub fn split_in(
        taker: AccountNumber,
        asset_id: u16,
        token_id: u32,
        amount_tokens: Quantity,
        legs: &[TokenSellLeg],
        min_favor: Quantity,
    ) {
        assert!(
            (2..=crate::split::MAX_LEGS).contains(&legs.len()),
            "invalid number of split pools"
        );
        let mut total = 0u64;
        for (i, leg) in legs.iter().enumerate() {
            assert!(leg.tokens.value > 0, "split amount must be positive");
            assert!(leg.owner != taker, "cannot swap with self");
            assert!(
                !legs[..i].iter().any(|prev| prev.owner == leg.owner),
                "duplicate split pool"
            );
            total = total
                .checked_add(leg.tokens.value)
                .expect("split token total overflow");
        }
        assert_eq!(total, amount_tokens.value, "split token total mismatch");

        let mut received = 0u64;
        for leg in legs {
            let relay =
                Self::get(leg.owner, asset_id, token_id).expect("split pool no longer available");
            let owed = relay.sell(taker, leg.tokens, Sale::Split);
            received = received
                .checked_add(owed.value)
                .expect("split favor total overflow");
        }
        assert!(received >= min_favor.value, "split favor below min_favor");
    }

    fn sell(mut self, taker: AccountNumber, amount_tokens: Quantity, sale: Sale) -> Quantity {
        let owner = self.owner;
        let asset_id = self.asset_id;
        let favor = self.quote_favor_out(amount_tokens);
        let owed = Self::owed_after_forward(owner, asset_id, favor);
        let connection = Connection::get_live(taker, owner, asset_id);
        let netted = match sale {
            Sale::Deposit { min_favor } => {
                assert!(owed.value >= min_favor.value, "relay favor below min_favor");
                connection.deposit(owed)
            }
            Sale::Split => connection.apply_draw(owed),
        };
        debit_into_sub(
            taker,
            self.token_id,
            self.pair_sub(),
            amount_tokens,
            RELAY_MEMO,
        );
        // The reserve moves by the curve. The forward keeps the rest.
        self.release_favor(favor);
        emit_pair_activity(
            taker,
            taker,
            owner,
            asset_id,
            ActivityKind::RelayIn,
            owed,
            netted,
            asset_id,
            0,
            "",
        );
        owed
    }
}
