/**
 * Safety bounds for token pool actions, in raw units. Mirrors the service:
 * `pool_deposit` (add), `pool_pay_in_shares` (a provider's settle) and
 * `pay_out` (withdraw). Every bound allows 1% for the pool moving between
 * the quote and the transaction, so users never type share counts.
 */
import { humanToRaw, rawToFixed } from "@/lib/amount";
import type { TokenRelay } from "@/lib/graphql";

/** Service `SHARES_PER_TOKEN` and `MAX_INITIAL_SHARES`. */
const SHARES_PER_TOKEN = 1_000_000n;
const MAX_INITIAL_SHARES = 1n << 48n;

const atMost = (raw: bigint) => (raw * 99n) / 100n;
const atLeast = (raw: bigint) => (raw * 101n) / 100n + 1n;
const min = (a: bigint, b: bigint) => (a < b ? a : b);

/**
 * Human decimal for a plugin argument, with exactly `precision` fraction
 * digits. The chain rejects a longer fraction (`"1.50"` is not precision 1),
 * so this must not pad to two places the way display formatting does.
 */
export function rawToPlain(raw: bigint, precision: number): string {
    return rawToFixed(raw, precision);
}

export type PoolNumbers = {
    /** Tokens the pool holds. */
    held: bigint;
    /** The curve's virtual Favor reserve. */
    reserveFavor: bigint;
    /** The owner's kept forward fees, held with the shares. */
    feeFavor: bigint;
    /** Share count, or what it will be set up as on first use. */
    totalShares: bigint;
};

/** Shares a never-shared pool starts with: the owner holds them all. */
function initialShares(held: bigint): bigint {
    if (held <= 0n) return 0n;
    let perToken = min(SHARES_PER_TOKEN, MAX_INITIAL_SHARES / held);
    if (perToken < 1n) perToken = 1n;
    return held * perToken;
}

export function poolNumbers(
    pool: TokenRelay,
    assetPrecision: number,
    tokenPrecision: number,
): PoolNumbers {
    const held = humanToRaw(pool.tokenReserve, tokenPrecision);
    return {
        held,
        reserveFavor: humanToRaw(pool.reserveFavor, assetPrecision),
        feeFavor: humanToRaw(pool.feeFavor, assetPrecision),
        totalShares:
            pool.totalShares !== null
                ? BigInt(pool.totalShares)
                : initialShares(held),
    };
}

export type AddPlan = {
    /** Shares the tokens should get. */
    shares: bigint;
    /** The pool's share count after the add. */
    newTotal: bigint;
    /** Favor slice the new shares should start at. */
    entryFavor: bigint;
    /** Raw bound. */
    minShares: bigint;
    /** Raw bound, pool's asset. */
    maxFavor: bigint;
};

/** Adding `tokensIn` raw tokens. Null when the chain would reject it as too small. */
export function planAdd(p: PoolNumbers, tokensIn: bigint): AddPlan | null {
    if (p.held <= 0n || p.totalShares <= 0n || tokensIn <= 0n) return null;
    const shares = (p.totalShares * tokensIn) / p.held;
    const curveFavor = (p.reserveFavor * tokensIn) / p.held;
    if (shares <= 0n || curveFavor <= 0n) return null;
    const entryFavor = ((p.reserveFavor + p.feeFavor) * tokensIn) / p.held;
    return {
        shares,
        newTotal: p.totalShares + shares,
        entryFavor,
        minShares: atMost(shares),
        maxFavor: atLeast(entryFavor),
    };
}

/** Whether a fresh add is worse than the bounds of the one the user saw. */
export function addMovedPast(shown: AddPlan, fresh: AddPlan): boolean {
    return fresh.shares < shown.minShares || fresh.entryFavor > shown.maxFavor;
}

export type SettlePlan = {
    /** Signed raw: positive, the owner owes the provider. */
    position: bigint;
    /** What the provider owes, when `position` is negative. */
    owed: bigint;
    /** Shares expected to move to the owner. */
    sharesMoved: bigint;
    /** What those shares are not expected to cover, booked as a debt. */
    shortfall: bigint;
    /** Raw bound. */
    maxShares: bigint;
    /** Raw bound, pool's asset. */
    maxDebt: bigint;
};

/**
 * A provider settling `shares` with signed raw `position`. A debt is paid in
 * shares at the curve's price (`reserveFavor / totalShares`, fees excluded),
 * rounded up; what the shares do not cover is booked as a debt. Shares worth
 * nothing once rounded do not move at all: the whole debt is booked and the
 * stake is kept. Null when the pool has no reserve or shares to price them
 * with.
 */
export function planProviderSettle(
    position: bigint,
    shares: bigint,
    p: PoolNumbers,
): SettlePlan | null {
    if (position >= 0n) {
        return {
            position,
            owed: 0n,
            sharesMoved: 0n,
            shortfall: 0n,
            maxShares: 0n,
            maxDebt: 0n,
        };
    }
    const owed = -position;
    const S = p.totalShares;
    const R = p.reserveFavor;
    if (R <= 0n || S <= 0n) return null;
    const need = (owed * S + R - 1n) / R;
    if (need <= shares) {
        return {
            position,
            owed,
            sharesMoved: need,
            shortfall: 0n,
            maxShares: min(shares, atLeast(need)),
            maxDebt: 0n,
        };
    }
    const covered = (shares * R) / S;
    if (covered === 0n) {
        // A bound of no shares: if the pool moves so they would cover
        // something, the chain refuses and the user confirms new numbers.
        return {
            position,
            owed,
            sharesMoved: 0n,
            shortfall: owed,
            maxShares: 0n,
            maxDebt: atLeast(owed),
        };
    }
    const shortfall = owed > covered ? owed - covered : 0n;
    return {
        position,
        owed,
        sharesMoved: shares,
        shortfall,
        maxShares: shares,
        maxDebt: atLeast(shortfall),
    };
}

/** Whether a fresh settle is worse than the bounds of the one the user saw. */
export function settleMovedPast(shown: SettlePlan, fresh: SettlePlan): boolean {
    return (
        fresh.sharesMoved > shown.maxShares || fresh.shortfall > shown.maxDebt
    );
}

export type WithdrawPlan = {
    settle: SettlePlan;
    /** Raw shares asked for. */
    requested: bigint;
    /** Shares expected to be left after the settle. */
    remaining: bigint;
    /** Shares expected to be paid out. */
    take: bigint;
    /** Raw tokens expected. */
    tokens: bigint;
    /** Raw bound. 0 when the settle takes every share. */
    minTokens: bigint;
    /** The settle takes every share: nothing is paid out. */
    leavesEmpty: boolean;
};

/**
 * Withdrawing `percent` of `shares`. A provider settles the whole stake
 * first; the share count does not change (shares move to the owner), so the
 * payout is `held · take / totalShares`.
 */
export function planWithdraw(
    position: bigint,
    shares: bigint,
    p: PoolNumbers,
    percent: number,
): WithdrawPlan | null {
    const settle = planProviderSettle(position, shares, p);
    if (!settle || shares <= 0n || p.totalShares <= 0n) return null;
    let requested =
        percent >= 100 ? shares : (shares * BigInt(Math.trunc(percent))) / 100n;
    if (requested < 1n) requested = 1n;
    const remaining = shares - settle.sharesMoved;
    if (remaining <= 0n) {
        return {
            settle,
            requested,
            remaining: 0n,
            take: 0n,
            tokens: 0n,
            minTokens: 0n,
            leavesEmpty: true,
        };
    }
    const take = min(requested, remaining);
    const tokens =
        take === p.totalShares ? p.held : (p.held * take) / p.totalShares;
    return {
        settle,
        requested,
        remaining,
        take,
        tokens,
        minTokens: atMost(tokens),
        leavesEmpty: false,
    };
}

/** Whether a fresh withdrawal is worse than the bounds of the one the user saw. */
export function withdrawMovedPast(
    shown: WithdrawPlan,
    fresh: WithdrawPlan,
): boolean {
    return (
        settleMovedPast(shown.settle, fresh.settle) ||
        (fresh.leavesEmpty && !shown.leavesEmpty) ||
        fresh.tokens < shown.minTokens
    );
}

/** Raw tokens a number of shares claims. */
export function sharesToTokens(shares: bigint, p: PoolNumbers): bigint {
    return p.totalShares > 0n ? (p.held * shares) / p.totalShares : 0n;
}

/** `33.33%`. Never shows a held stake as 0%. */
export function sharePercent(shares: bigint, total: bigint): string {
    if (total <= 0n || shares <= 0n) return "0%";
    const bp = (shares * 10_000n) / total;
    if (bp === 0n) return "<0.01%";
    return `${bp / 100n}.${(bp % 100n).toString().padStart(2, "0")}%`;
}
