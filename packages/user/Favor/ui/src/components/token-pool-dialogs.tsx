import { useRef, useState, type ReactNode } from "react";

import { useStore } from "@tanstack/react-form";
import { useQueryClient } from "@tanstack/react-query";
import { TriangleAlert } from "lucide-react";

import { useAssetMap } from "@/hooks/use-assets";
import {
    usePoolStakes,
    useTokenPrecision,
    useTokenRelays,
    useWalletBalance,
} from "@/hooks/use-favor-data";
import {
    useAddPoolLiquidity,
    useRemovePoolLiquidity,
    useSettlePool,
} from "@/hooks/use-favor-mutations";
import {
    amountPlaceholder,
    displayAmount,
    formatRawAmount,
    humanToRaw,
} from "@/lib/amount";
import { favorErrorMessage } from "@/lib/favor-errors";
import { amountFieldValidator, useAppForm } from "@/lib/form";
import {
    fetchPoolStakes,
    fetchTokenRelays,
    type PoolStake,
    type TokenRelay,
} from "@/lib/graphql";
import {
    addMovedPast,
    planAdd,
    planProviderSettle,
    planWithdraw,
    poolNumbers,
    rawToPlain,
    settleMovedPast,
    sharePercent,
    sharesToTokens,
    withdrawMovedPast,
    type PoolNumbers,
    type SettlePlan,
} from "@/lib/pool-bounds";
import { QueryKey } from "@/lib/query-keys";
import { tokenLabel, tokenPrecisionMessage } from "@/lib/token";

import { useCurrentUser } from "@shared/hooks/use-current-user";
import { Button } from "@shared/shadcn/ui/button";
import { toast } from "@shared/shadcn/ui/sonner";
import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle,
} from "@/components/ui/dialog";

const MOVED_NOTICE = "The pool moved. Check the new numbers and confirm again.";

const DIALOG_CLASS = "flex w-[calc(100vw-1.5rem)] flex-col sm:max-w-md";

const samePool =
    (pool: { owner: string; assetId: number; tokenId: number }) =>
    (row: TokenRelay) =>
        row.owner === pool.owner &&
        row.assetId === pool.assetId &&
        row.tokenId === pool.tokenId;

/** Fetches the pool now, bypassing the cache, and stores it there. */
function useFreshPool() {
    const qc = useQueryClient();
    const { data: user } = useCurrentUser();
    return async (pool: {
        owner: string;
        assetId: number;
        tokenId: number;
    }): Promise<TokenRelay | undefined> => {
        const rows = await qc.fetchQuery({
            queryKey: QueryKey.tokenRelays(user, pool.owner),
            queryFn: () => fetchTokenRelays(pool.owner),
            staleTime: 0,
        });
        return rows.find(samePool(pool));
    };
}

/** Fetches a stake now, bypassing the cache, and stores it there. */
function useFreshStake() {
    const qc = useQueryClient();
    const { data: user } = useCurrentUser();
    return async (stake: PoolStake): Promise<PoolStake | undefined> => {
        const rows = await qc.fetchQuery({
            queryKey: QueryKey.poolStakes(
                user,
                stake.owner,
                stake.assetId,
                stake.tokenId,
            ),
            queryFn: () =>
                fetchPoolStakes(stake.owner, stake.assetId, stake.tokenId),
            staleTime: 0,
        });
        return rows.find((row) => row.provider === stake.provider);
    };
}

function Notice({ children }: { children: ReactNode }) {
    return (
        <p
            className="flex items-start gap-2 text-sm text-amber-800 dark:text-amber-300"
            role="status"
        >
            <TriangleAlert aria-hidden className="mt-0.5 size-4 shrink-0" />
            <span>{children}</span>
        </p>
    );
}

/** What a provider's settle with owner `name` books, in one plain line. */
function settleSentence({
    plan,
    name,
    numbers,
    symbol,
    assetPrecision,
    tokenPrecision,
    tokenId,
}: {
    plan: SettlePlan;
    name: string;
    numbers: PoolNumbers;
    symbol: string;
    assetPrecision: number;
    tokenPrecision: number;
    tokenId: number;
}): string {
    if (plan.position > 0n) {
        return `${name} will owe you ${formatRawAmount(plan.position.toString(), assetPrecision)} ${symbol}.`;
    }
    if (plan.position === 0n) return "You're square.";
    const owed = `${formatRawAmount(plan.owed.toString(), assetPrecision)} ${symbol}`;
    if (plan.shortfall === 0n) {
        const worth = formatRawAmount(
            sharesToTokens(plan.sharesMoved, numbers).toString(),
            tokenPrecision,
        );
        return `You owe ${name} ${owed}. You'll pay it with about ${worth} ${tokenLabel(tokenId)} from your stake.`;
    }
    if (plan.sharesMoved === 0n) {
        return `You owe ${name} ${owed}. Your stake can't cover any of it at the pool's price, so it is recorded as a debt and you keep your stake.`;
    }
    return `You owe ${name} ${owed}. Your whole stake goes to cover it, and you'd still owe about ${formatRawAmount(plan.shortfall.toString(), assetPrecision)} ${symbol}.`;
}

/** Add tokens to a pool: someone else's you may join, or your own (a top-up). */
export function AddTokensDialog({
    pool,
    onOpenChange,
    label,
}: {
    pool: TokenRelay | null;
    onOpenChange: (open: boolean) => void;
    label: (account: string) => string;
}) {
    return (
        <Dialog open={pool !== null} onOpenChange={onOpenChange}>
            <DialogContent className={DIALOG_CLASS}>
                {pool ? (
                    <AddTokensForm
                        key={`${pool.owner}:${pool.assetId}:${pool.tokenId}`}
                        initial={pool}
                        label={label}
                        onDone={() => onOpenChange(false)}
                    />
                ) : null}
            </DialogContent>
        </Dialog>
    );
}

function AddTokensForm({
    initial,
    label,
    onDone,
}: {
    initial: TokenRelay;
    label: (account: string) => string;
    onDone: () => void;
}) {
    const { data: user } = useCurrentUser();
    const { symbolOf, precisionOf } = useAssetMap();
    const { data: pools } = useTokenRelays(initial.owner);
    const pool = pools?.find(samePool(initial)) ?? initial;
    const { data: tokenPrecision, isError: precisionFailed } =
        useTokenPrecision(pool.tokenId);
    const { data: walletBalance, isSuccess: walletReady } = useWalletBalance(
        pool.tokenId,
    );
    const add = useAddPoolLiquidity();
    const freshPool = useFreshPool();
    const [notice, setNotice] = useState<string | null>(null);

    const isOwner = pool.owner === user;
    const symbol = symbolOf(pool.assetId);
    const token = tokenLabel(pool.tokenId);
    const assetPrecision = precisionOf(pool.assetId);

    const planFor = (row: TokenRelay, amount: string) =>
        tokenPrecision === undefined
            ? null
            : planAdd(
                  poolNumbers(row, assetPrecision, tokenPrecision),
                  humanToRaw(amount, tokenPrecision),
              );

    const validate = (value: string): string | undefined => {
        if (tokenPrecision === undefined) {
            return tokenPrecisionMessage(pool.tokenId, precisionFailed);
        }
        const invalid = amountFieldValidator(tokenPrecision, {
            allowZero: false,
        })({ value });
        if (invalid) return invalid;
        if (
            walletReady &&
            humanToRaw(value, tokenPrecision) >
                humanToRaw(walletBalance ?? "0", tokenPrecision)
        ) {
            return `More than your balance (${displayAmount(walletBalance ?? "0")}).`;
        }
        if (!planFor(pool, value)) return "Too small for this pool.";
        return undefined;
    };

    const submit = async (amount: string) => {
        const shown = planFor(pool, amount);
        if (!shown || tokenPrecision === undefined) return;
        setNotice(null);
        let fresh: TokenRelay | undefined;
        try {
            fresh = await freshPool(pool);
        } catch (e) {
            toast.error(favorErrorMessage((e as Error).message));
            return;
        }
        if (!fresh) {
            toast.error("That pool is gone.");
            onDone();
            return;
        }
        const next = planFor(fresh, amount);
        if (!next || addMovedPast(shown, next)) {
            setNotice(MOVED_NOTICE);
            return;
        }
        // The fresh read only decides whether to stop. The bounds signed are
        // those of the quote on screen: a new tolerance around the fresh
        // quote would accept more than the user confirmed.
        try {
            await add.mutateAsync({
                owner: pool.owner,
                assetId: pool.assetId,
                tokenId: pool.tokenId,
                amountTokens: amount,
                minShares: shown.minShares.toString(),
                maxFavor: rawToPlain(shown.maxFavor, assetPrecision),
            });
        } catch {
            return;
        }
        onDone();
    };

    // useAppForm keeps the first onSubmit and validators: read the latest.
    const latest = useRef({ submit, validate });
    latest.current = { submit, validate };
    const form = useAppForm({
        defaultValues: { amount: "" },
        onSubmit: async ({ value }) => latest.current.submit(value.amount.trim()),
    });
    const amount = useStore(form.store, (s) => s.values.amount);
    const plan = amount.trim() && !validate(amount) ? planFor(pool, amount) : null;
    const balanceRaw =
        tokenPrecision !== undefined && walletReady
            ? humanToRaw(walletBalance ?? "0", tokenPrecision)
            : 0n;

    return (
        <>
            <DialogHeader className="pr-8">
                <DialogTitle>
                    {isOwner
                        ? "Top up your pool"
                        : `Add tokens to ${label(pool.owner)}'s pool`}
                </DialogTitle>
                <DialogDescription>
                    {token} from your wallet join the pool at its price;
                    nothing is booked.
                </DialogDescription>
            </DialogHeader>
            <form
                className="grid gap-4"
                onSubmit={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    void form.handleSubmit();
                }}
            >
                {!isOwner && !pool.youLinedOwner ? (
                    <Notice>
                        You haven't lined {label(pool.owner)} in {symbol} —
                        you'd be holding their IOU.
                    </Notice>
                ) : null}
                <form.AppField
                    name="amount"
                    validators={{
                        onChange: ({ value }) => latest.current.validate(value),
                        onSubmit: ({ value }) => latest.current.validate(value),
                    }}
                    children={(field) => (
                        <field.TextField
                            label={`Amount (${token})`}
                            inputMode="decimal"
                            placeholder={
                                tokenPrecision === undefined
                                    ? ""
                                    : amountPlaceholder(tokenPrecision)
                            }
                            rightLabel={
                                !walletReady ? null : balanceRaw > 0n ? (
                                    <button
                                        type="button"
                                        className="text-muted-foreground hover:text-foreground cursor-pointer text-xs hover:underline"
                                        onClick={() =>
                                            form.setFieldValue(
                                                "amount",
                                                walletBalance ?? "",
                                            )
                                        }
                                    >
                                        Balance: {displayAmount(walletBalance ?? "0")}
                                    </button>
                                ) : (
                                    <span className="text-muted-foreground text-xs">
                                        Balance: 0
                                    </span>
                                )
                            }
                            required
                        />
                    )}
                />
                {plan ? (
                    <p className="text-muted-foreground text-sm">
                        These tokens buy about{" "}
                        <span className="text-foreground font-medium">
                            {sharePercent(plan.shares, plan.newTotal)}
                        </span>{" "}
                        of the pool.
                    </p>
                ) : null}
                {notice ? <Notice>{notice}</Notice> : null}
                <DialogFooter>
                    <Button type="button" variant="outline" onClick={onDone}>
                        Cancel
                    </Button>
                    <form.AppForm>
                        <form.SubmitButton
                            labels={["Add tokens", "Adding…"]}
                            loading={add.isPending}
                            disabled={!plan}
                        />
                    </form.AppForm>
                </DialogFooter>
            </form>
        </>
    );
}

/** The live pool and stake behind a provider's dialog. */
function useLiveStake(target: PoolStake) {
    const { symbolOf, precisionOf } = useAssetMap();
    const { data: pools, isLoading: poolLoading } = useTokenRelays(
        target.owner,
    );
    const { data: stakes } = usePoolStakes(
        target.owner,
        target.assetId,
        target.tokenId,
    );
    const { data: tokenPrecision } = useTokenPrecision(target.tokenId);
    const pool = pools?.find(samePool(target));
    const stake =
        stakes?.find((row) => row.provider === target.provider) ?? target;
    const assetPrecision = precisionOf(target.assetId);
    const numbersOf = (row: TokenRelay | undefined) =>
        row && tokenPrecision !== undefined
            ? poolNumbers(row, assetPrecision, tokenPrecision)
            : null;
    return {
        stake,
        numbers: numbersOf(pool),
        numbersOf,
        loading: poolLoading || tokenPrecision === undefined,
        missing: !poolLoading && !pool,
        symbol: symbolOf(target.assetId),
        assetPrecision,
        tokenPrecision: tokenPrecision ?? 0,
    };
}

/** A provider settles their stake with the pool's owner. */
export function SettleStakeDialog({
    stake,
    onOpenChange,
    label,
}: {
    stake: PoolStake | null;
    onOpenChange: (open: boolean) => void;
    label: (account: string) => string;
}) {
    return (
        <Dialog open={stake !== null} onOpenChange={onOpenChange}>
            <DialogContent className={DIALOG_CLASS}>
                {stake ? (
                    <SettleStakeBody
                        key={`${stake.owner}:${stake.assetId}:${stake.tokenId}`}
                        target={stake}
                        label={label}
                        onDone={() => onOpenChange(false)}
                    />
                ) : null}
            </DialogContent>
        </Dialog>
    );
}

function SettleStakeBody({
    target,
    label,
    onDone,
}: {
    target: PoolStake;
    label: (account: string) => string;
    onDone: () => void;
}) {
    const live = useLiveStake(target);
    const settle = useSettlePool();
    const freshPool = useFreshPool();
    const freshStake = useFreshStake();
    const [notice, setNotice] = useState<string | null>(null);
    const [checking, setChecking] = useState(false);
    const name = label(target.owner);

    const planOf = (stake: PoolStake, numbers: PoolNumbers | null) =>
        numbers
            ? planProviderSettle(
                  BigInt(stake.position),
                  BigInt(stake.shares),
                  numbers,
              )
            : null;
    const plan = planOf(live.stake, live.numbers);

    const submit = async () => {
        if (!plan) return;
        setNotice(null);
        setChecking(true);
        let next: SettlePlan | null = null;
        try {
            const [pool, stake] = await Promise.all([
                freshPool(target),
                freshStake(target),
            ]);
            if (!stake) {
                toast.error("You no longer have a stake in this pool.");
                onDone();
                return;
            }
            if (!pool) {
                toast.error("Couldn't load this pool.");
                return;
            }
            next = planOf(stake, live.numbersOf(pool));
        } catch (e) {
            toast.error(favorErrorMessage((e as Error).message));
            return;
        } finally {
            setChecking(false);
        }
        if (!next || settleMovedPast(plan, next)) {
            setNotice(MOVED_NOTICE);
            return;
        }
        if (next.position === 0n) {
            toast.success("You're already square.");
            onDone();
            return;
        }
        // Sign the bounds of the quote on screen, not of the fresh read.
        try {
            await settle.mutateAsync({
                owner: target.owner,
                provider: target.provider,
                assetId: target.assetId,
                tokenId: target.tokenId,
                maxShares: plan.maxShares.toString(),
                maxDebt: rawToPlain(plan.maxDebt, live.assetPrecision),
            });
        } catch {
            return;
        }
        onDone();
    };

    return (
        <>
            <DialogHeader className="pr-8">
                <DialogTitle>Settle with {name}</DialogTitle>
                <DialogDescription>
                    Books what your stake has gained or lost since you were
                    last square.
                </DialogDescription>
            </DialogHeader>
            {live.missing ? (
                <p className="text-destructive text-sm">
                    Couldn't load this pool.
                </p>
            ) : live.loading || !live.numbers ? (
                <p className="text-muted-foreground text-sm">Loading…</p>
            ) : !plan ? (
                <p className="text-destructive text-sm">
                    This pool can't price a settle right now.
                </p>
            ) : (
                <p className="text-sm">
                    {settleSentence({
                        plan,
                        name,
                        numbers: live.numbers,
                        symbol: live.symbol,
                        assetPrecision: live.assetPrecision,
                        tokenPrecision: live.tokenPrecision,
                        tokenId: target.tokenId,
                    })}
                </p>
            )}
            {notice ? <Notice>{notice}</Notice> : null}
            <DialogFooter>
                <Button type="button" variant="outline" onClick={onDone}>
                    Cancel
                </Button>
                <Button
                    type="button"
                    disabled={
                        !plan ||
                        plan.position === 0n ||
                        checking ||
                        settle.isPending
                    }
                    onClick={() => void submit()}
                >
                    {checking || settle.isPending ? "Settling…" : "Settle"}
                </Button>
            </DialogFooter>
        </>
    );
}

const WITHDRAW_PERCENTS = [25, 50, 100] as const;

/** A provider takes some or all of their stake out as tokens. */
export function WithdrawStakeDialog({
    stake,
    onOpenChange,
    label,
}: {
    stake: PoolStake | null;
    onOpenChange: (open: boolean) => void;
    label: (account: string) => string;
}) {
    return (
        <Dialog open={stake !== null} onOpenChange={onOpenChange}>
            <DialogContent className={DIALOG_CLASS}>
                {stake ? (
                    <WithdrawStakeBody
                        key={`${stake.owner}:${stake.assetId}:${stake.tokenId}`}
                        target={stake}
                        label={label}
                        onDone={() => onOpenChange(false)}
                    />
                ) : null}
            </DialogContent>
        </Dialog>
    );
}

function WithdrawStakeBody({
    target,
    label,
    onDone,
}: {
    target: PoolStake;
    label: (account: string) => string;
    onDone: () => void;
}) {
    const live = useLiveStake(target);
    const withdraw = useRemovePoolLiquidity();
    const freshPool = useFreshPool();
    const freshStake = useFreshStake();
    const [percent, setPercent] = useState<number>(100);
    const [notice, setNotice] = useState<string | null>(null);
    const [checking, setChecking] = useState(false);
    const name = label(target.owner);
    const token = tokenLabel(target.tokenId);

    const planOf = (stake: PoolStake, numbers: PoolNumbers | null) =>
        numbers
            ? planWithdraw(
                  BigInt(stake.position),
                  BigInt(stake.shares),
                  numbers,
                  percent,
              )
            : null;
    const plan = planOf(live.stake, live.numbers);

    const submit = async () => {
        if (!plan) return;
        setNotice(null);
        setChecking(true);
        let next: ReturnType<typeof planOf> = null;
        try {
            const [pool, stake] = await Promise.all([
                freshPool(target),
                freshStake(target),
            ]);
            if (!stake) {
                toast.error("You no longer have a stake in this pool.");
                onDone();
                return;
            }
            if (!pool) {
                toast.error("Couldn't load this pool.");
                return;
            }
            next = planOf(stake, live.numbersOf(pool));
        } catch (e) {
            toast.error(favorErrorMessage((e as Error).message));
            return;
        } finally {
            setChecking(false);
        }
        if (!next || withdrawMovedPast(plan, next)) {
            setNotice(MOVED_NOTICE);
            return;
        }
        // Sign the bounds of the quote on screen, not of the fresh read.
        try {
            await withdraw.mutateAsync({
                owner: target.owner,
                assetId: target.assetId,
                tokenId: target.tokenId,
                shares: plan.requested.toString(),
                maxSettleShares: plan.settle.maxShares.toString(),
                maxSettleDebt: rawToPlain(
                    plan.settle.maxDebt,
                    live.assetPrecision,
                ),
                minTokens: plan.leavesEmpty
                    ? "0"
                    : rawToPlain(plan.minTokens, live.tokenPrecision),
            });
        } catch {
            return;
        }
        onDone();
    };

    return (
        <>
            <DialogHeader className="pr-8">
                <DialogTitle>Withdraw from {name}'s pool</DialogTitle>
                <DialogDescription>
                    Settles your stake first, then pays you {token}.
                </DialogDescription>
            </DialogHeader>
            <div className="flex gap-2" role="group" aria-label="How much">
                {WITHDRAW_PERCENTS.map((p) => (
                    <Button
                        key={p}
                        type="button"
                        size="sm"
                        variant={percent === p ? "default" : "outline"}
                        aria-pressed={percent === p}
                        onClick={() => {
                            setPercent(p);
                            setNotice(null);
                        }}
                    >
                        {p === 100 ? "All" : `${p}%`}
                    </Button>
                ))}
            </div>
            {live.missing ? (
                <p className="text-destructive text-sm">
                    Couldn't load this pool.
                </p>
            ) : live.loading || !live.numbers ? (
                <p className="text-muted-foreground text-sm">Loading…</p>
            ) : !plan ? (
                <p className="text-destructive text-sm">
                    This pool can't price a withdrawal right now.
                </p>
            ) : (
                <div className="grid gap-2 text-sm">
                    {plan.settle.position !== 0n ? (
                        <p>
                            {settleSentence({
                                plan: plan.settle,
                                name,
                                numbers: live.numbers,
                                symbol: live.symbol,
                                assetPrecision: live.assetPrecision,
                                tokenPrecision: live.tokenPrecision,
                                tokenId: target.tokenId,
                            })}
                        </p>
                    ) : null}
                    {plan.leavesEmpty ? (
                        <Notice>
                            Settling takes your whole stake, so you'd leave
                            with no tokens.
                        </Notice>
                    ) : (
                        <p>
                            You'll get about{" "}
                            <span className="font-medium">
                                {formatRawAmount(
                                    plan.tokens.toString(),
                                    live.tokenPrecision,
                                )}{" "}
                                {token}
                            </span>{" "}
                            (at least{" "}
                            {formatRawAmount(
                                plan.minTokens.toString(),
                                live.tokenPrecision,
                            )}
                            ).
                        </p>
                    )}
                </div>
            )}
            {notice ? <Notice>{notice}</Notice> : null}
            <DialogFooter>
                <Button type="button" variant="outline" onClick={onDone}>
                    Cancel
                </Button>
                <Button
                    type="button"
                    disabled={!plan || checking || withdraw.isPending}
                    onClick={() => void submit()}
                >
                    {checking || withdraw.isPending
                        ? "Withdrawing…"
                        : "Withdraw"}
                </Button>
            </DialogFooter>
        </>
    );
}
