//! Quote a token sale across independent pools of the same pair. Only the
//! signed allocations go on chain; execution prices them again against live state.

use crate::math::{try_apply_hop_fee, try_invert_hop_fee, try_swap_in, try_swap_out, PPM_SCALE};
use psibase::AccountNumber;
use std::cmp::Reverse;

pub const MAX_LEGS: usize = 4;
const MAX_CANDIDATES: usize = 8;

/// Curve and live global forward, in raw units.
#[derive(Clone, Copy, Debug)]
pub struct Pool {
    pub owner: AccountNumber,
    pub tokens: u64,
    pub favor: u64,
    pub fee_fixed: u64,
    pub fee_percent: u32,
}

impl Pool {
    /// The same two floors as `TokenRelay::sell`: price the curve, then the fee.
    pub fn owed(&self, tokens: u64) -> Option<u64> {
        let face = try_swap_out(self.tokens, self.favor, tokens, 0)?;
        try_apply_hop_fee(face, self.fee_fixed, self.fee_percent)
    }

    /// First input paying at least `owed`, including both rounding steps.
    fn input(&self, owed: u64) -> Option<u64> {
        let face = try_invert_hop_fee(owed, self.fee_fixed, self.fee_percent)?;
        try_swap_in(self.tokens, self.favor, face, 0)
    }

    /// A split leg must pay something and fit the seller's willingness to hold
    /// this claim. The last affordable input may be on a long rounding plateau.
    pub fn candidate(self, capacity: u64, reverse: u64) -> Option<Candidate> {
        let min = self.input(1)?;
        let max = capacity
            .checked_add(1)
            .and_then(|next| self.input(next))
            .map_or(u64::MAX - self.tokens, |next| next - 1);
        (min <= max).then_some(Candidate {
            pool: self,
            min,
            max,
            reverse,
        })
    }
}

#[derive(Clone, Copy, Debug)]
pub struct Candidate {
    pool: Pool,
    min: u64,
    max: u64,
    reverse: u64,
}

#[derive(Clone, Copy, Debug)]
pub struct Leg {
    pub owner: AccountNumber,
    pub tokens: u64,
    pub owed: u64,
    netted: u64,
}

#[derive(Default, Debug)]
pub struct Plan {
    pub legs: Vec<Leg>,
    pub owed: u64,
    netted: u64,
}

impl Candidate {
    fn fill(&self, tokens: u64) -> Option<Leg> {
        if !(self.min..=self.max).contains(&tokens) {
            return None;
        }
        let owed = self.pool.owed(tokens)?;
        Some(Leg {
            owner: self.pool.owner,
            tokens,
            owed,
            netted: owed.min(self.reverse),
        })
    }

    fn rank(&self, tokens: u64) -> (u64, u64) {
        self.fill(tokens.min(self.max))
            .map_or((0, 0), |leg| (leg.owed, leg.netted))
    }

    // Probe the adjacent raw units and the two ends of the current output
    // plateau. A small input change can be worth many units, or none at all.
    fn nearby(&self, x: u64) -> Vec<Leg> {
        let Some(base) = self.fill(x) else {
            return Vec::new();
        };
        let mut choices = vec![base];
        for tokens in [
            x + 1,
            x - 1,
            self.pool.input(base.owed).unwrap_or(x),
            self.pool.input(base.owed + 1).unwrap_or(x),
        ] {
            if !choices.iter().any(|leg| leg.tokens == tokens) {
                choices.extend(self.fill(tokens));
            }
        }
        choices
    }
}

/// For a fixed set of pools the fixed fees are sunk. Equal marginal returns
/// give T + x = lambda * sqrt(T * F * (1 - percentage)), clamped to each
/// pool's usable input range. Solve for lambda again as limits bind.
fn allocate(pools: &[Candidate], amount: u64) -> Option<[u64; MAX_LEGS]> {
    let min: u128 = pools.iter().map(|p| p.min as u128).sum();
    let max: u128 = pools.iter().map(|p| p.max as u128).sum();
    if !(min..=max).contains(&(amount as u128)) {
        return None;
    }

    let mut weights = [0u128; MAX_LEGS];
    let mut remaining = amount as u128;
    for (i, p) in pools.iter().enumerate() {
        remaining += p.pool.tokens as u128;
        weights[i] = p.pool.tokens as u128 * p.pool.favor as u128;
    }
    // Normalise together before taking roots, so even small reserves keep
    // fractional precision. Four 60-bit weights times four u64 reserves fit u128.
    let shift = weights.iter().max()?.leading_zeros();
    for (i, p) in pools.iter().enumerate() {
        let keep = (PPM_SCALE - p.pool.fee_percent) as u128;
        // Multiply by the kept fraction without overflowing on large products
        // or losing a much smaller pool to division before multiplication.
        let product = weights[i] << shift;
        let scale = PPM_SCALE as u128;
        let scaled = product / scale * keep + (product % scale) * keep / scale;
        weights[i] = (scaled.isqrt() >> 4).max(1);
    }

    let mut inputs = [0; MAX_LEGS];
    loop {
        let denominator: u128 = weights.iter().sum();
        let mut shares = [0u128; MAX_LEGS];
        for (i, p) in pools.iter().enumerate() {
            if weights[i] != 0 {
                shares[i] = (remaining * weights[i]).clamp(
                    (p.pool.tokens + p.min) as u128 * denominator,
                    (p.pool.tokens + p.max) as u128 * denominator,
                );
            }
        }
        let assigned: u128 = shares.iter().sum();
        let target = remaining * denominator;
        if assigned == target {
            for (i, p) in pools.iter().enumerate() {
                if weights[i] != 0 {
                    inputs[i] = (shares[i] / denominator) as u64 - p.pool.tokens;
                }
            }
            return Some(inputs);
        }
        // If clamping assigned too much, lambda has to fall, so only lower
        // bounds are final. If too little, only upper bounds are final.
        for (i, p) in pools.iter().enumerate() {
            let bound = if assigned > target { p.min } else { p.max };
            let reserve = (p.pool.tokens + bound) as u128;
            if weights[i] != 0 && shares[i] == reserve * denominator {
                inputs[i] = bound;
                weights[i] = 0;
                remaining -= reserve;
            }
        }
    }
}

/// Reprice nearby integer allocations. The last pool takes the exact residual,
/// so no token dust is dropped. At most 5^3 trials, regardless of trade size.
fn reprice(
    choices: &[Vec<Leg>],
    last: &Candidate,
    remaining: u64,
    legs: &mut Vec<Leg>,
    best: &mut Plan,
) {
    if let Some((head, rest)) = choices.split_first() {
        for leg in head {
            if leg.tokens < remaining {
                legs.push(*leg);
                reprice(rest, last, remaining - leg.tokens, legs, best);
                legs.pop();
            }
        }
    } else if let Some(final_leg) = last.fill(remaining) {
        let Some(owed) = legs
            .iter()
            .try_fold(final_leg.owed, |n, l| n.checked_add(l.owed))
        else {
            return;
        };
        let netted = final_leg.netted + legs.iter().map(|l| l.netted).sum::<u64>();
        if (owed, netted, Reverse(legs.len() + 1))
            > (best.owed, best.netted, Reverse(best.legs.len()))
        {
            best.owed = owed;
            best.netted = netted;
            best.legs.clone_from(legs);
            best.legs.push(final_leg);
        }
    }
}

/// Best split found among distinct neighbours. The caller also prices all
/// single-pool alternatives, including sales that do not require a credit line.
pub fn best(mut pools: Vec<Candidate>, amount: u64, max_pools: usize) -> Option<Plan> {
    let limit = max_pools.min(MAX_LEGS);
    pools.retain(|p| p.min < amount);
    if limit < 2 || pools.len() < 2 {
        return None;
    }
    // Bound the subset search to 154 combinations. Keep strong full-size
    // fills and also pools competitive at the size of a smaller leg.
    if pools.len() > MAX_CANDIDATES {
        pools.sort_by_cached_key(|p| Reverse(p.rank(amount)));
        pools[MAX_LEGS..].sort_by_cached_key(|p| Reverse(p.rank(amount / limit as u64)));
        pools.truncate(MAX_CANDIDATES);
    }

    let mut best = Plan::default();
    let mut legs = Vec::with_capacity(limit);
    for mask in 0usize..1 << pools.len() {
        if !(2..=limit).contains(&(mask.count_ones() as usize)) {
            continue;
        }
        let group: Vec<_> = pools
            .iter()
            .enumerate()
            .filter_map(|(i, p)| (mask & (1 << i) != 0).then_some(*p))
            .collect();
        let Some(inputs) = allocate(&group, amount) else {
            continue;
        };
        let (last, rest) = group.split_last().unwrap();
        let choices: Vec<_> = rest.iter().zip(inputs).map(|(p, x)| p.nearby(x)).collect();
        reprice(&choices, last, amount, &mut legs, &mut best);
    }
    (best.owed > 0).then_some(best)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pool(owner: u64, tokens: u64, favor: u64) -> Pool {
        Pool {
            owner: AccountNumber::new(owner),
            tokens,
            favor,
            fee_fixed: 0,
            fee_percent: 0,
        }
    }

    fn open(p: Pool) -> Candidate {
        p.candidate(i64::MAX as u64, 0).unwrap()
    }

    #[test]
    fn identical_pools_share_equally_but_a_better_price_gets_more() {
        let mut pools: Vec<_> = (1..=3)
            .map(|i| open(pool(i, 9_000_000, 9_000_000)))
            .collect();
        let even = best(pools.clone(), 3_000_000, 4).unwrap();
        assert_eq!(even.owed, 2_700_000);
        assert!(even.legs.iter().all(|leg| leg.tokens == 1_000_000));

        pools[0] = open(pool(1, 9_000_000, 9_090_000));
        let better = best(pools, 3_000_000, 4).unwrap();
        // Rounding each continuous share independently leaves a raw unit on the table.
        assert_eq!(better.owed, 2_709_134);
        assert_eq!(better.legs.iter().map(|l| l.tokens).sum::<u64>(), 3_000_000);
        assert!(better.legs[0].tokens.abs_diff(1_033_195) <= 2);
    }

    #[test]
    fn percentage_changes_the_weights_and_fixed_fees_can_erase_the_gain() {
        let a = pool(1, 9_000_000, 9_000_000);
        let mut b = pool(2, 9_000_000, 9_000_000);
        b.fee_percent = 190_000;
        let quote = best(vec![open(a), open(b)], 3_000_000, 2).unwrap();
        // The post-trade token reserves should be in the ratio 1 : sqrt(0.81).
        assert!(quote.legs[0].tokens.abs_diff(2_052_632) <= 2);
        assert_eq!(quote.owed, 2_365_713);
        b.fee_fixed = 200_000;
        let costly = best(vec![open(a), open(b)], 3_000_000, 2).unwrap();
        assert_eq!(costly.owed, quote.owed - b.fee_fixed);
        assert!(costly.owed < a.owed(3_000_000).unwrap());
    }

    #[test]
    fn exact_credit_bounds_include_rounding_plateaus_and_skip_empty_fills() {
        let mut p = pool(1, 1_000, 10);
        p.fee_fixed = 1;
        p.fee_percent = 200_000;
        let first = p.candidate(2, 0).unwrap();
        assert_eq!((first.min, first.max), (429, 999));
        assert_eq!(p.owed(first.min - 1), None);
        assert_eq!(p.owed(first.max), Some(2));
        assert_eq!(p.owed(first.max + 1), Some(3));
        assert!(p.candidate(0, 0).is_none());
        assert!(pool(2, 1, 100).candidate(49, 0).is_none());

        p.owner = AccountNumber::new(2);
        let pair = vec![first, p.candidate(2, 0).unwrap()];
        assert!(best(pair.clone(), 857, 2).is_none());
        assert_eq!(best(pair.clone(), 1_998, 2).unwrap().owed, 4);
        assert!(best(pair, 1_999, 2).is_none());
    }

    #[test]
    fn recompute_after_both_upper_and_lower_bounds_bind() {
        let capped = pool(1, 1_000, 10_000).candidate(200, 0).unwrap();
        let mut expensive = pool(2, 1_000, 100);
        expensive.fee_fixed = 40;
        let group = [capped, open(expensive), open(pool(3, 1_000, 1_000))];
        assert_eq!(allocate(&group, 2_000), Some([20, 695, 1_285, 0]));
    }

    #[test]
    fn ties_prefer_netting_then_fewer_legs() {
        let mut pools: Vec<_> = (1..=2)
            .map(|i| open(pool(i, 9_000_000, 9_000_000)))
            .collect();
        let mut third = pool(3, 9_000_000, 9_000_000);
        third.fee_fixed = 128_572; // Exactly the benefit of adding this pool.
        pools.push(open(third));
        let two = best(pools.clone(), 3_000_000, 3).unwrap();
        assert_eq!(two.legs.len(), 2);
        pools[2] = third.candidate(1_000_000, 500_000).unwrap();
        let three = best(pools, 3_000_000, 3).unwrap();
        assert_eq!(three.legs.len(), 3);
        assert_eq!(three.owed, two.owed);
        assert_eq!(three.netted, 500_000);
    }

    #[test]
    fn shortlist_includes_pools_competitive_only_at_smaller_sizes() {
        let mut pools: Vec<_> = (1..=9)
            .map(|i| open(pool(i, 9_000_000, 9_000_000)))
            .collect();
        let small = pool(10, 1_000_000, 1_700_000);
        pools.push(open(small));
        let quote = best(pools, 3_000_000, 10).unwrap();
        assert_eq!(quote.legs.len(), MAX_LEGS);
        assert!(quote.legs.iter().any(|l| l.owner == small.owner));
        assert_eq!(quote.legs.iter().map(|l| l.tokens).sum::<u64>(), 3_000_000);
    }

    #[test]
    fn small_high_price_pool_keeps_its_weight_beside_a_deep_pool() {
        let small = pool(1, 10, 10_000);
        let deep = pool(2, 1 << 62, 1 << 62);
        let quote = best(vec![open(small), open(deep)], 8_000, 2).unwrap();
        // 300 in the small pool pays 9,677. Putting everything there pays only 9,987.
        assert!(quote.owed >= 9_677 + 7_699, "{quote:?}");
    }

    #[test]
    fn large_reserves_and_aggregate_outputs_do_not_wrap() {
        let room = (1u64 << 62) - 1;
        let pools: Vec<_> = (1..=4)
            .map(|i| open(pool(i, u64::MAX - room, u64::MAX)))
            .collect();
        let quote = best(pools.clone(), 4 * room, 4).unwrap();
        assert_eq!(quote.owed, 4 * room);
        assert!(quote.legs.iter().all(|l| l.tokens == room));
        assert!(best(pools, 4 * room + 1, 4).is_none());
        let overflow = (1..=4)
            .map(|i| pool(i, 1, 1 << 63).candidate(1 << 62, 0).unwrap())
            .collect();
        assert!(best(overflow, 4, 4).is_none());
    }
}
