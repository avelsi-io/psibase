import { useEffect, useRef, useState } from "react";

import { useStore } from "@tanstack/react-form";
import { Plus, TriangleAlert } from "lucide-react";

import { AssetField } from "@/components/form-fields";
import { PoolPriceFields } from "@/components/pool-price-fields";
import { QueryError } from "@/components/query-error";
import {
    AddTokensDialog,
    SettleStakeDialog,
    WithdrawStakeDialog,
} from "@/components/token-pool-dialogs";
import { useAssetMap } from "@/hooks/use-assets";
import { useConfirm } from "@/hooks/use-confirm";
import {
    useFavorRelays,
    useForwardOffers,
    useMyPoolStakes,
    usePoolStakes,
    useTokenPrecisionMap,
    useTokenRelays,
    useWalletBalance,
} from "@/hooks/use-favor-data";
import { useFavorContacts } from "@/hooks/use-favor-contacts";
import { DEFAULT_FORWARD } from "@/hooks/use-enable-forwarding";
import {
    useRemoveRelay,
    useRemoveTokenRelay,
    useSetGlobalForwardOffer,
    useSetPoolOpen,
    useSetRelay,
    useSetTokenRelay,
    useSettlePool,
} from "@/hooks/use-favor-mutations";
import { liveGlobalForward } from "@/lib/account-groups";
import {
    amountPlaceholder,
    displayAmount,
    formatRawAmount,
    humanToRaw,
} from "@/lib/amount";
import {
    amountFieldValidator,
    useAppForm,
} from "@/lib/form";
import type { Asset, FavorRelay, PoolStake, TokenRelay } from "@/lib/graphql";
import { sharePercent } from "@/lib/pool-bounds";
import { tokenLabel, tokenPrecisionMessage } from "@/lib/token";

import { useCurrentUser } from "@shared/hooks/use-current-user";

import { Button } from "@shared/shadcn/ui/button";
import { Label } from "@shared/shadcn/ui/label";
import { Switch } from "@shared/shadcn/ui/switch";
import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogHeader,
    DialogTitle,
} from "@/components/ui/dialog";
import { toast } from "@shared/shadcn/ui/sonner";
import {
    Table,
    TableBody,
    TableCell,
    TableHead,
    TableHeader,
    TableRow,
} from "@shared/shadcn/ui/table";

function parseTokenId(raw: string): number | undefined {
    const n = Number(raw.trim());
    if (!Number.isInteger(n) || n <= 0) return undefined;
    return n;
}

function poolKey(owner: string, lo: number, hi: number): string {
    return `${owner}:${lo}:${hi}`;
}

/** Form value for a stored reserve. Strips grouping and extra zeros past the asset's precision. */
function prefillAmount(amount: string, precision: number): string {
    const s = amount.trim().replaceAll(",", "");
    if (!s) return "";
    const [wholeRaw, fracRaw = ""] = s.split(".", 2);
    const whole = wholeRaw.replace(/^0+(?=\d)/, "") || "0";
    if (precision <= 0) return whole;
    const frac = fracRaw.slice(0, precision).replace(/0+$/, "");
    return frac ? `${whole}.${frac}` : whole;
}

function IouPoolForm({
    assets,
    symbolOf,
    precisionOf,
    existing,
    onPosted,
}: {
    assets: Asset[];
    symbolOf: (id: number) => string;
    precisionOf: (id: number) => number;
    existing?: FavorRelay | null;
    onPosted: () => void;
}) {
    const setRelay = useSetRelay();
    const { data: user, isPending: userPending } = useCurrentUser();
    const {
        data: forwardOffers,
        isLoading: forwardsLoading,
        isError: forwardsError,
        refetch: refetchForwards,
    } = useForwardOffers();
    const setForward = useSetGlobalForwardOffer({ quiet: true });
    // A swap through this pool draws on you in the currency it pays out, which
    // needs a live global forward, and the pool pays out either currency.
    // useAppForm keeps the first onSubmit, so it reads these through a ref.
    // `undefined` means the list has not loaded: that is not "already on".
    const latest = useRef({ forwardOffers, setForward, symbolOf });
    latest.current = { forwardOffers, setForward, symbolOf };
    const forwardsKnown = forwardOffers !== undefined;
    const withoutForwarding = (ids: number[]): number[] | null => {
        const offers = latest.current.forwardOffers;
        if (!offers) return null;
        const nowSec = Math.floor(Date.now() / 1000);
        return ids.filter((id) => !liveGlobalForward(offers, id, nowSec));
    };
    const turnOnForwarding = async (ids: number[]) => {
        const missing = withoutForwarding(ids);
        if (!missing) {
            toast.error(
                "Pool posted, but forwarding could not be checked. Swaps through your pool fail until you turn it on.",
            );
            return;
        }
        const { setForward, symbolOf } = latest.current;
        const turnedOn: string[] = [];
        for (const id of missing) {
            const symbol = symbolOf(id).toUpperCase();
            try {
                await setForward.mutateAsync({
                    assetId: id,
                    ...DEFAULT_FORWARD,
                });
                turnedOn.push(symbol);
            } catch {
                toast.error(
                    `Pool posted, but forwarding is off for ${symbol}. Swaps through your pool fail until you turn it on.`,
                );
            }
        }
        if (turnedOn.length > 0) {
            toast.success(
                `Forwarding is on for ${turnedOn.join(" and ")}, so swaps can pass through your pool. It starts with no fee.`,
            );
        }
    };
    const form = useAppForm({
        defaultValues: {
            assetA: existing?.assetLo as number | undefined,
            assetB: existing?.assetHi as number | undefined,
            reserveA: existing
                ? prefillAmount(existing.reserveLo, precisionOf(existing.assetLo))
                : "",
            reserveB: existing
                ? prefillAmount(existing.reserveHi, precisionOf(existing.assetHi))
                : "",
        },
        onSubmit: async ({ value }) => {
            if (
                value.assetA === undefined ||
                value.assetB === undefined ||
                value.assetA === value.assetB ||
                !value.reserveA.trim() ||
                !value.reserveB.trim()
            ) {
                return;
            }
            if (!latest.current.forwardOffers) {
                toast.error(
                    "Could not check whether forwarding is on. Try again once it has loaded.",
                );
                return;
            }
            await new Promise<void>((resolve, reject) => {
                setRelay.mutate(
                    {
                        assetA: value.assetA!,
                        assetB: value.assetB!,
                        reserveA: value.reserveA.trim(),
                        reserveB: value.reserveB.trim(),
                    },
                    {
                        onSuccess: () => resolve(),
                        onError: (e: Error) => reject(e),
                    },
                );
            });
            await turnOnForwarding([value.assetA, value.assetB]);
            onPosted();
        },
    });

    useEffect(() => {
        if (!existing) return;
        form.reset({
            assetA: existing.assetLo,
            assetB: existing.assetHi,
            reserveA: prefillAmount(
                existing.reserveLo,
                precisionOf(existing.assetLo),
            ),
            reserveB: prefillAmount(
                existing.reserveHi,
                precisionOf(existing.assetHi),
            ),
        });
        // Prefill once per pool. form.reset identity is stable enough.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [existing?.assetLo, existing?.assetHi]);



    return (
        <form
            className="grid gap-4"
            onSubmit={(e) => {
                e.preventDefault();
                e.stopPropagation();
                void form.handleSubmit();
            }}
        >
            <form.Subscribe
                selector={(s) => s.values}
                children={(values) => {
                    const precA =
                        values.assetA !== undefined
                            ? precisionOf(values.assetA)
                            : 0;
                    const precB =
                        values.assetB !== undefined
                            ? precisionOf(values.assetB)
                            : 0;
                    const forwardingOff = withoutForwarding(
                        [values.assetA, values.assetB].filter(
                            (id): id is number => id !== undefined,
                        ),
                    );
                    const assetsDiffer =
                        values.assetA !== undefined &&
                        values.assetB !== undefined &&
                        values.assetA !== values.assetB;
                    return (
                        <>
                            <div className="grid gap-4 sm:grid-cols-2">
                                <form.Field
                                    name="assetA"
                                    children={(field) => (
                                        <AssetField
                                            label="Asset A"
                                            assets={assets}
                                            value={field.state.value}
                                            disabled={!!existing}
                                            onChange={(id) =>
                                                field.handleChange(id)
                                            }
                                        />
                                    )}
                                />
                                <form.Field
                                    name="assetB"
                                    children={(field) => (
                                        <AssetField
                                            label="Asset B"
                                            assets={assets}
                                            value={field.state.value}
                                            disabled={!!existing}
                                            onChange={(id) =>
                                                field.handleChange(id)
                                            }
                                        />
                                    )}
                                />
                            </div>
                            {values.assetA !== undefined &&
                            values.assetA === values.assetB ? (
                                <p className="text-sm text-destructive">
                                    Pick two different assets.
                                </p>
                            ) : null}
                            <PoolPriceFields
                                symbolA={
                                    values.assetA !== undefined
                                        ? symbolOf(values.assetA).toUpperCase()
                                        : "Asset A"
                                }
                                symbolB={
                                    values.assetB !== undefined
                                        ? symbolOf(values.assetB).toUpperCase()
                                        : "Asset B"
                                }
                                precisionA={precA}
                                precisionB={precB}
                                reserveA={values.reserveA}
                                reserveB={values.reserveB}
                                disabled={
                                    values.assetA === undefined ||
                                    values.assetB === undefined ||
                                    values.assetA === values.assetB
                                }
                                onReserves={(reserveA, reserveB) => {
                                    form.setFieldValue("reserveA", reserveA);
                                    form.setFieldValue("reserveB", reserveB);
                                }}
                            />
                            <div className="grid gap-4 sm:grid-cols-2">
                                <form.AppField
                                    name="reserveA"
                                    validators={{
                                        onChange: amountFieldValidator(precA, {
                                            allowZero: false,
                                        }),
                                        onSubmit: amountFieldValidator(precA, {
                                            allowZero: false,
                                        }),
                                    }}
                                    children={(field) => (
                                        <field.TextField
                                            label={
                                                values.assetA !== undefined
                                                    ? `${symbolOf(values.assetA).toUpperCase()} reserve`
                                                    : "Reserve A"
                                            }
                                            inputMode="decimal"
                                            placeholder={amountPlaceholder(
                                                precA,
                                            )}
                                            required
                                        />
                                    )}
                                />
                                <form.AppField
                                    name="reserveB"
                                    validators={{
                                        onChange: amountFieldValidator(precB, {
                                            allowZero: false,
                                        }),
                                        onSubmit: amountFieldValidator(precB, {
                                            allowZero: false,
                                        }),
                                    }}
                                    children={(field) => (
                                        <field.TextField
                                            label={
                                                values.assetB !== undefined
                                                    ? `${symbolOf(values.assetB).toUpperCase()} reserve`
                                                    : "Reserve B"
                                            }
                                            inputMode="decimal"
                                            placeholder={amountPlaceholder(
                                                precB,
                                            )}
                                            required
                                        />
                                    )}
                                />
                            </div>
                            {userPending || forwardsLoading ? (
                                <p className="text-muted-foreground text-sm">
                                    Checking whether forwarding is on…
                                </p>
                            ) : null}
                            {!user && !userPending ? (
                                <p className="text-muted-foreground text-sm">
                                    Sign in to post a pool.
                                </p>
                            ) : null}
                            {forwardsError && !forwardsKnown ? (
                                <p className="text-destructive text-sm">
                                    Could not check forwarding.{" "}
                                    <button
                                        type="button"
                                        className="underline"
                                        onClick={() => void refetchForwards()}
                                    >
                                        Retry
                                    </button>
                                </p>
                            ) : null}
                            {forwardingOff &&
                            forwardingOff.length > 0 &&
                            assetsDiffer ? (
                                <p className="text-muted-foreground text-sm">
                                    Swaps pass through you, so forwarding has to
                                    be on in both currencies. It is off for{" "}
                                    {forwardingOff
                                        .map((id) => symbolOf(id).toUpperCase())
                                        .join(" and ")}
                                    . Posting turns it on with no fee.
                                </p>
                            ) : null}
                            <form.AppForm>
                                <form.SubmitButton
                                    labels={
                                        existing
                                            ? ["Save", "Saving…"]
                                            : ["Post pool", "Posting…"]
                                    }
                                    loading={
                                        setRelay.isPending ||
                                        setForward.isPending
                                    }
                                    disabled={
                                        !forwardsKnown ||
                                        values.assetA === undefined ||
                                        values.assetB === undefined ||
                                        values.assetA === values.assetB ||
                                        !values.reserveA.trim() ||
                                        !values.reserveB.trim()
                                    }
                                />
                            </form.AppForm>
                        </>
                    );
                }}
            />
        </form>
    );
}

function TokenPoolForm({
    assets,
    symbolOf,
    precisionOf,
    onPosted,
}: {
    assets: Asset[];
    symbolOf: (id: number) => string;
    precisionOf: (id: number) => number;
    onPosted: () => void;
}) {
    const setRelay = useSetTokenRelay();
    // useAppForm keeps the first onSubmit. The ref is current when precision arrives.
    const tokenState = useRef({
        tokenId: undefined as number | undefined,
        precision: undefined as number | undefined,
        pending: false,
        failed: false,
    });
    const form = useAppForm({
        defaultValues: {
            assetId: undefined as number | undefined,
            tokenId: "",
            reserveFavor: "",
            reserveTokens: "",
        },
        onSubmit: async ({ value }) => {
            const tokenId = parseTokenId(value.tokenId);
            const state = tokenState.current;
            if (
                value.assetId === undefined ||
                tokenId === undefined ||
                state.precision === undefined ||
                !value.reserveFavor.trim() ||
                !value.reserveTokens.trim()
            ) {
                return;
            }
            await new Promise<void>((resolve, reject) => {
                setRelay.mutate(
                    {
                        assetId: value.assetId!,
                        tokenId,
                        reserveFavor: value.reserveFavor.trim(),
                        reserveTokens: value.reserveTokens.trim(),
                    },
                    {
                        onSuccess: () => resolve(),
                        onError: (e: Error) => reject(e),
                    },
                );
            });
            onPosted();
        },
    });
    const tokenIdRaw = useStore(form.store, (s) => s.values.tokenId);
    const reserveTokensRaw = useStore(form.store, (s) => s.values.reserveTokens);
    const tokenId = parseTokenId(tokenIdRaw);
    const {
        precision: tokenPrecisions,
        pending: tokenPending,
        failed: tokenFailed,
    } = useTokenPrecisionMap(tokenId === undefined ? [] : [tokenId]);
    const tokenPrecision =
        tokenId === undefined ? undefined : tokenPrecisions.get(tokenId);
    tokenState.current = {
        tokenId,
        precision: tokenPrecision,
        pending: tokenId !== undefined && tokenPending.has(tokenId),
        failed: tokenId !== undefined && tokenFailed.has(tokenId),
    };
    // The reserve is taken from your wallet: the UI credits Favor from it, and
    // the service moves that credit into the pool. It is not the cash vault.
    const { data: walletBalance, isSuccess: walletReady } =
        useWalletBalance(tokenId);

    const tokenReserveError = ({
        value,
    }: {
        value: string;
    }): string | undefined => {
        const state = tokenState.current;
        if (state.tokenId === undefined) return undefined;
        if (state.precision === undefined) {
            return tokenPrecisionMessage(state.tokenId, state.failed);
        }
        const invalid = amountFieldValidator(state.precision, {
            allowZero: false,
        })({ value });
        if (invalid) return invalid;
        const have = walletBalance
            ? humanToRaw(walletBalance, state.precision)
            : 0n;
        if (walletReady && humanToRaw(value, state.precision) > have) {
            return have > 0n
                ? `More than your balance (${displayAmount(walletBalance!)}).`
                : `You have none of ${tokenLabel(state.tokenId)}.`;
        }
        return undefined;
    };

    return (
        <form
            className="grid gap-4"
            onSubmit={(e) => {
                e.preventDefault();
                e.stopPropagation();
                void form.handleSubmit();
            }}
        >
            <form.Subscribe
                selector={(s) => s.values}
                children={(values) => {
                    const prec =
                        values.assetId !== undefined
                            ? precisionOf(values.assetId)
                            : 0;
                    const reserveBlocked =
                        tokenId !== undefined &&
                        tokenReserveError({ value: reserveTokensRaw }) !==
                            undefined;
                    return (
                        <>
                            <div className="grid gap-4 sm:grid-cols-2">
                                <form.Field
                                    name="assetId"
                                    children={(field) => (
                                        <AssetField
                                            label="IOU"
                                            assets={assets}
                                            value={field.state.value}
                                            onChange={(id) =>
                                                field.handleChange(id)
                                            }
                                        />
                                    )}
                                />
                                <form.AppField
                                    name="tokenId"
                                    validators={{
                                        onSubmit: ({ value }) =>
                                            parseTokenId(value) === undefined
                                                ? "Enter a token id"
                                                : undefined,
                                    }}
                                    children={(field) => (
                                        <field.TextField
                                            label="Token id"
                                            inputMode="numeric"
                                            required
                                        />
                                    )}
                                />
                            </div>
                            <PoolPriceFields
                                symbolA={
                                    values.assetId !== undefined
                                        ? symbolOf(values.assetId).toUpperCase()
                                        : "IOU"
                                }
                                symbolB={
                                    tokenId !== undefined
                                        ? tokenLabel(tokenId)
                                        : "Token"
                                }
                                precisionA={prec}
                                precisionB={tokenPrecision ?? 0}
                                reserveA={values.reserveFavor}
                                reserveB={values.reserveTokens}
                                disabled={
                                    values.assetId === undefined ||
                                    tokenId === undefined ||
                                    tokenPrecision === undefined
                                }
                                onReserves={(reserveFavor, reserveTokens) => {
                                    form.setFieldValue(
                                        "reserveFavor",
                                        reserveFavor,
                                    );
                                    form.setFieldValue(
                                        "reserveTokens",
                                        reserveTokens,
                                    );
                                }}
                            />
                            <div className="grid gap-4 sm:grid-cols-2">
                                <form.AppField
                                    name="reserveFavor"
                                    validators={{
                                        onChange: amountFieldValidator(prec, {
                                            allowZero: false,
                                        }),
                                        onSubmit: amountFieldValidator(prec, {
                                            allowZero: false,
                                        }),
                                    }}
                                    children={(field) => (
                                        <field.TextField
                                            label="IOU reserve"
                                            inputMode="decimal"
                                            placeholder={amountPlaceholder(
                                                prec,
                                            )}
                                            required
                                        />
                                    )}
                                />
                                <form.AppField
                                    name="reserveTokens"
                                    validators={{
                                        onChange: tokenReserveError,
                                        onSubmit: tokenReserveError,
                                    }}
                                    children={(field) => (
                                        <field.TextField
                                            label="Token reserve"
                                            inputMode="decimal"
                                            placeholder={
                                                tokenPrecision === undefined
                                                    ? ""
                                                    : amountPlaceholder(
                                                          tokenPrecision,
                                                      )
                                            }
                                            rightLabel={
                                                tokenId === undefined ||
                                                tokenPrecision === undefined ||
                                                !walletReady ? null : walletBalance &&
                                                  humanToRaw(
                                                      walletBalance,
                                                      tokenPrecision,
                                                  ) > 0n ? (
                                                    <button
                                                        type="button"
                                                        className="text-muted-foreground hover:text-foreground cursor-pointer text-xs hover:underline"
                                                        onClick={() =>
                                                            form.setFieldValue(
                                                                "reserveTokens",
                                                                walletBalance,
                                                            )
                                                        }
                                                    >
                                                        Balance:{" "}
                                                        {displayAmount(
                                                            walletBalance,
                                                        )}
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
                            </div>
                            {tokenId !== undefined &&
                            tokenPrecision === undefined ? (
                                <p
                                    className="text-sm text-destructive"
                                    role="status"
                                >
                                    {tokenPrecisionMessage(
                                        tokenId,
                                        tokenFailed.has(tokenId),
                                    )}
                                </p>
                            ) : null}
                            <form.AppForm>
                                <form.SubmitButton
                                    labels={["Post pool", "Posting…"]}
                                    loading={setRelay.isPending}
                                    disabled={
                                        values.assetId === undefined ||
                                        tokenId === undefined ||
                                        !values.reserveFavor.trim() ||
                                        !values.reserveTokens.trim() ||
                                        reserveBlocked
                                    }
                                />
                            </form.AppForm>
                        </>
                    );
                }}
            />
        </form>
    );
}

function IouPools({
    mine,
    loading,
    assets,
    symbolOf,
    precisionOf,
}: {
    mine: FavorRelay[];
    loading: boolean;
    assets: Asset[];
    symbolOf: (id: number) => string;
    precisionOf: (id: number) => number;
}) {
    const removeRelay = useRemoveRelay();
    const [editing, setEditing] = useState<FavorRelay | null>(null);
    return (
        <section className="grid gap-3">
            <h2 className="font-medium">IOU pools</h2>
            {loading ? (
                <p className="text-muted-foreground text-sm">Loading pools…</p>
            ) : mine.length === 0 ? (
                <p className="text-muted-foreground text-sm">
                    You have not posted an IOU pool.
                </p>
            ) : (
                <div className="overflow-x-auto rounded-md border">
                    <Table>
                        <TableHeader>
                            <TableRow>
                                <TableHead>Pair</TableHead>
                                <TableHead className="text-right">
                                    Reserves
                                </TableHead>
                                <TableHead />
                            </TableRow>
                        </TableHeader>
                        <TableBody>
                            {mine.map((row) => (
                                <TableRow
                                    key={poolKey(
                                        row.owner,
                                        row.assetLo,
                                        row.assetHi,
                                    )}
                                >
                                    <TableCell>
                                        {symbolOf(row.assetLo)} /{" "}
                                        {symbolOf(row.assetHi)}
                                    </TableCell>
                                    <TableCell className="text-right font-mono text-sm">
                                        {displayAmount(row.reserveLo)} /{" "}
                                        {displayAmount(row.reserveHi)}
                                    </TableCell>
                                    <TableCell className="text-right">
                                        <div className="flex justify-end gap-2">
                                            <Button
                                                type="button"
                                                size="sm"
                                                variant="outline"
                                                onClick={() => setEditing(row)}
                                            >
                                                Adjust
                                            </Button>
                                            <Button
                                                type="button"
                                                size="sm"
                                                variant="outline"
                                                disabled={removeRelay.isPending}
                                                onClick={() =>
                                                    removeRelay.mutate({
                                                        assetA: row.assetLo,
                                                        assetB: row.assetHi,
                                                    })
                                                }
                                            >
                                                Remove
                                            </Button>
                                        </div>
                                    </TableCell>
                                </TableRow>
                            ))}
                        </TableBody>
                    </Table>
                </div>
            )}
            <Dialog
                open={editing !== null}
                onOpenChange={(next) => {
                    if (!next) setEditing(null);
                }}
            >
                <DialogContent className="flex w-[calc(100vw-1.5rem)] flex-col overflow-y-auto sm:max-w-xl">
                    <DialogHeader className="pr-8">
                        <DialogTitle>Adjust pool</DialogTitle>
                        <DialogDescription>
                            Change the reserves so the price matches the market.
                            The pair stays the same. Saving replaces the
                            reserves. It does not pay anyone.
                        </DialogDescription>
                    </DialogHeader>
                    {editing ? (
                        <IouPoolForm
                            key={poolKey(
                                editing.owner,
                                editing.assetLo,
                                editing.assetHi,
                            )}
                            assets={assets}
                            symbolOf={symbolOf}
                            precisionOf={precisionOf}
                            existing={editing}
                            onPosted={() => setEditing(null)}
                        />
                    ) : null}
                </DialogContent>
            </Dialog>
        </section>
    );
}

const tokenPoolKey = (row: { owner: string; assetId: number; tokenId: number }) =>
    `${row.owner}:${row.assetId}:${row.tokenId}`;

const absRaw = (raw: bigint) => (raw < 0n ? -raw : raw);

/** A signed raw position, as the owner reads it. Positive: you owe them. */
function ownerPositionText(position: bigint, name: string, amount: string) {
    if (position > 0n) return `You owe ${name} ${amount}`;
    if (position < 0n) return `${name} owes you ${amount}`;
    return "Square";
}

/** A signed raw position, as the provider reads it. Positive: they owe you. */
function providerPositionText(position: bigint, name: string, amount: string) {
    if (position > 0n) return `${name} owes you ${amount}`;
    if (position < 0n) return `You owe ${name} ${amount}`;
    return "Square";
}

function PoolPair({
    assetId,
    tokenId,
    symbolOf,
}: {
    assetId: number;
    tokenId: number;
    symbolOf: (id: number) => string;
}) {
    return (
        <>
            {symbolOf(assetId)} → {tokenLabel(tokenId)}
        </>
    );
}

function PoolReserves({
    pool,
    symbol,
}: {
    pool: TokenRelay;
    symbol: string;
}) {
    return (
        <span className="font-mono">
            {displayAmount(pool.reserveFavor)} {symbol} ·{" "}
            {displayAmount(pool.tokenReserve)} tokens
        </span>
    );
}

function OwnedTokenPool({
    pool,
    user,
    symbolOf,
    precisionOf,
    label,
    removing,
    onTopUp,
    onRemove,
}: {
    pool: TokenRelay;
    user: string;
    symbolOf: (id: number) => string;
    precisionOf: (id: number) => number;
    label: (account: string) => string;
    removing: boolean;
    onTopUp: () => void;
    onRemove: (hasContributors: boolean) => void;
}) {
    const setOpen = useSetPoolOpen();
    const settle = useSettlePool();
    const shared = pool.totalShares !== null;
    const {
        data: stakes = [],
        isLoading: stakesLoading,
        isError: stakesError,
        refetch: refetchStakes,
    } = usePoolStakes(user, pool.assetId, pool.tokenId, shared);
    const symbol = symbolOf(pool.assetId);
    const precision = precisionOf(pool.assetId);
    const others = stakes.filter((s) => s.provider !== user);
    const rows = [
        ...stakes.filter((s) => s.provider === user),
        ...others,
    ];
    const switchId = `pool-open-${pool.assetId}-${pool.tokenId}`;
    const open =
        setOpen.isPending && setOpen.variables
            ? setOpen.variables.open
            : pool.open;

    return (
        <li className="grid gap-3 rounded-md border p-3">
            <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="min-w-0">
                    <p className="font-medium">
                        <PoolPair
                            assetId={pool.assetId}
                            tokenId={pool.tokenId}
                            symbolOf={symbolOf}
                        />
                    </p>
                    <p className="text-muted-foreground text-xs">
                        <PoolReserves pool={pool} symbol={symbol} />
                    </p>
                </div>
                <div className="flex gap-2">
                    <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        onClick={onTopUp}
                    >
                        Top up
                    </Button>
                    <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        // Closing pays contributors out, so wait to know if
                        // there are any. If that cannot be read, assume so.
                        disabled={removing || (shared && stakesLoading)}
                        onClick={() =>
                            onRemove(
                                shared && (stakesError || others.length > 0),
                            )
                        }
                    >
                        Remove
                    </Button>
                </div>
            </div>
            <div className="flex items-center gap-2">
                <Switch
                    id={switchId}
                    checked={open}
                    disabled={setOpen.isPending}
                    onCheckedChange={(next) =>
                        setOpen.mutate({
                            assetId: pool.assetId,
                            tokenId: pool.tokenId,
                            open: next,
                        })
                    }
                />
                <Label htmlFor={switchId} className="text-sm font-normal">
                    Open to people you've lined
                </Label>
            </div>
            {shared ? (
                <div className="grid gap-1.5">
                    <p className="text-muted-foreground text-xs font-medium">
                        Contributors
                    </p>
                    {stakesLoading ? (
                        <p className="text-muted-foreground text-sm">
                            Loading…
                        </p>
                    ) : stakesError ? (
                        <QueryError
                            what="contributors"
                            onRetry={() => void refetchStakes()}
                        />
                    ) : others.length === 0 ? (
                        <p className="text-muted-foreground text-sm">
                            Nobody else has added tokens yet.
                        </p>
                    ) : (
                        <ul className="divide-y rounded-md border">
                            {rows.map((s) => {
                                const mine = s.provider === user;
                                const name = mine ? "You" : label(s.provider);
                                const position = BigInt(s.position);
                                return (
                                    <li
                                        key={s.provider}
                                        className="flex flex-wrap items-center justify-between gap-2 px-3 py-2"
                                    >
                                        <div className="min-w-0">
                                            <p className="truncate text-sm font-medium">
                                                {name}
                                            </p>
                                            <p className="text-muted-foreground text-xs">
                                                {sharePercent(
                                                    BigInt(s.shares),
                                                    BigInt(s.totalShares),
                                                )}{" "}
                                                · {displayAmount(s.tokens)}{" "}
                                                tokens
                                            </p>
                                            {mine ? null : (
                                                <p className="text-sm">
                                                    {ownerPositionText(
                                                        position,
                                                        name,
                                                        `${formatRawAmount(absRaw(position).toString(), precision)} ${symbol}`,
                                                    )}
                                                </p>
                                            )}
                                        </div>
                                        {mine ? null : (
                                            <Button
                                                type="button"
                                                size="sm"
                                                variant="outline"
                                                disabled={
                                                    position === 0n ||
                                                    settle.isPending
                                                }
                                                onClick={() =>
                                                    settle.mutate({
                                                        owner: user,
                                                        provider: s.provider,
                                                        assetId: pool.assetId,
                                                        tokenId: pool.tokenId,
                                                        // Ignored for the owner.
                                                        maxShares: "0",
                                                        maxDebt: "0",
                                                    })
                                                }
                                            >
                                                Settle
                                            </Button>
                                        )}
                                    </li>
                                );
                            })}
                        </ul>
                    )}
                </div>
            ) : null}
        </li>
    );
}

function PoolStakeCard({
    stake,
    symbolOf,
    precisionOf,
    label,
    onSettle,
    onWithdraw,
}: {
    stake: PoolStake;
    symbolOf: (id: number) => string;
    precisionOf: (id: number) => number;
    label: (account: string) => string;
    onSettle: () => void;
    onWithdraw: () => void;
}) {
    const symbol = symbolOf(stake.assetId);
    const precision = precisionOf(stake.assetId);
    const name = label(stake.owner);
    const position = BigInt(stake.position);
    const booked = BigInt(stake.booked);
    const amount = (raw: bigint) =>
        `${formatRawAmount(absRaw(raw).toString(), precision)} ${symbol}`;
    return (
        <li className="grid gap-2 rounded-md border p-3">
            <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="min-w-0">
                    <p className="truncate font-medium">{name}'s pool</p>
                    <p className="text-muted-foreground text-xs">
                        <PoolPair
                            assetId={stake.assetId}
                            tokenId={stake.tokenId}
                            symbolOf={symbolOf}
                        />{" "}
                        ·{" "}
                        {sharePercent(
                            BigInt(stake.shares),
                            BigInt(stake.totalShares),
                        )}{" "}
                        · {displayAmount(stake.tokens)} tokens
                    </p>
                </div>
                <div className="flex gap-2">
                    <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        disabled={position === 0n}
                        onClick={onSettle}
                    >
                        Settle
                    </Button>
                    <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        onClick={onWithdraw}
                    >
                        Withdraw
                    </Button>
                </div>
            </div>
            <p className="text-sm">
                {providerPositionText(position, name, amount(position))}
            </p>
            {booked !== 0n ? (
                <p className="text-muted-foreground text-xs">
                    Already settled: {amount(booked)}{" "}
                    {booked > 0n ? `to ${name}` : "to you"}
                </p>
            ) : null}
        </li>
    );
}

function JoinableTokenPool({
    pool,
    symbolOf,
    label,
    onAdd,
}: {
    pool: TokenRelay;
    symbolOf: (id: number) => string;
    label: (account: string) => string;
    onAdd: () => void;
}) {
    const symbol = symbolOf(pool.assetId);
    const name = label(pool.owner);
    return (
        <li className="grid gap-2 rounded-md border p-3">
            <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="min-w-0">
                    <p className="truncate font-medium">{name}</p>
                    <p className="text-muted-foreground text-xs">
                        <PoolPair
                            assetId={pool.assetId}
                            tokenId={pool.tokenId}
                            symbolOf={symbolOf}
                        />{" "}
                        · <PoolReserves pool={pool} symbol={symbol} />
                    </p>
                </div>
                <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={onAdd}
                >
                    Add tokens
                </Button>
            </div>
            {!pool.youLinedOwner ? (
                <p className="flex items-start gap-1.5 text-xs text-amber-800 dark:text-amber-300">
                    <TriangleAlert
                        aria-hidden
                        className="mt-px size-3.5 shrink-0"
                    />
                    <span>
                        You haven't lined {name} in {symbol} — you'd be
                        holding their IOU
                    </span>
                </p>
            ) : null}
        </li>
    );
}

function TokenPools({
    pools,
    loading,
    symbolOf,
    precisionOf,
}: {
    pools: TokenRelay[];
    loading: boolean;
    symbolOf: (id: number) => string;
    precisionOf: (id: number) => number;
}) {
    const { user, label } = useFavorContacts("/swap");
    const removeRelay = useRemoveTokenRelay();
    const { confirm, confirmDialog } = useConfirm();
    const {
        data: stakes = [],
        isLoading: stakesLoading,
        isError: stakesError,
        refetch: refetchStakes,
    } = useMyPoolStakes();
    const [adding, setAdding] = useState<TokenRelay | null>(null);
    const [settling, setSettling] = useState<PoolStake | null>(null);
    const [withdrawing, setWithdrawing] = useState<PoolStake | null>(null);
    const mine = pools.filter((row) => row.owner === user);
    const joinable = pools.filter((row) => row.canAdd);

    const remove = async (pool: TokenRelay, hasContributors: boolean) => {
        if (
            hasContributors &&
            !(await confirm({
                title: "Close this pool?",
                description:
                    "Every contributor is paid out their tokens. What they owe you is booked as their debt, and what you owe them as yours.",
                confirmLabel: "Close pool",
                destructive: true,
            }))
        ) {
            return;
        }
        removeRelay.mutate({ assetId: pool.assetId, tokenId: pool.tokenId });
    };

    return (
        <section className="grid gap-6">
            <h2 className="font-medium">Token pools</h2>
            <div className="grid gap-3">
                <h3 className="text-sm font-medium">Your pools</h3>
                {loading ? (
                    <p className="text-muted-foreground text-sm">
                        Loading pools…
                    </p>
                ) : mine.length === 0 || !user ? (
                    <p className="text-muted-foreground text-sm">
                        You have not posted a token pool.
                    </p>
                ) : (
                    <ul className="grid gap-3">
                        {mine.map((row) => (
                            <OwnedTokenPool
                                key={tokenPoolKey(row)}
                                pool={row}
                                user={user}
                                symbolOf={symbolOf}
                                precisionOf={precisionOf}
                                label={label}
                                removing={removeRelay.isPending}
                                onTopUp={() => setAdding(row)}
                                onRemove={(hasContributors) =>
                                    void remove(row, hasContributors)
                                }
                            />
                        ))}
                    </ul>
                )}
            </div>
            <div className="grid gap-3">
                <h3 className="text-sm font-medium">Your stakes</h3>
                {stakesLoading ? (
                    <p className="text-muted-foreground text-sm">Loading…</p>
                ) : stakesError ? (
                    <QueryError
                        what="your stakes"
                        onRetry={() => void refetchStakes()}
                    />
                ) : stakes.length === 0 ? (
                    <p className="text-muted-foreground text-sm">
                        You have no tokens in other people's pools.
                    </p>
                ) : (
                    <ul className="grid gap-3">
                        {stakes.map((s) => (
                            <PoolStakeCard
                                key={tokenPoolKey(s)}
                                stake={s}
                                symbolOf={symbolOf}
                                precisionOf={precisionOf}
                                label={label}
                                onSettle={() => setSettling(s)}
                                onWithdraw={() => setWithdrawing(s)}
                            />
                        ))}
                    </ul>
                )}
            </div>
            <div className="grid gap-3">
                <h3 className="text-sm font-medium">Pools you can join</h3>
                {loading ? (
                    <p className="text-muted-foreground text-sm">
                        Loading pools…
                    </p>
                ) : joinable.length === 0 ? (
                    <p className="text-muted-foreground text-sm">
                        No pools are open to you yet.
                    </p>
                ) : (
                    <ul className="grid gap-3">
                        {joinable.map((row) => (
                            <JoinableTokenPool
                                key={tokenPoolKey(row)}
                                pool={row}
                                symbolOf={symbolOf}
                                label={label}
                                onAdd={() => setAdding(row)}
                            />
                        ))}
                    </ul>
                )}
            </div>
            <AddTokensDialog
                pool={adding}
                onOpenChange={(next) => {
                    if (!next) setAdding(null);
                }}
                label={label}
            />
            <SettleStakeDialog
                stake={settling}
                onOpenChange={(next) => {
                    if (!next) setSettling(null);
                }}
                label={label}
            />
            <WithdrawStakeDialog
                stake={withdrawing}
                onOpenChange={(next) => {
                    if (!next) setWithdrawing(null);
                }}
                label={label}
            />
            {confirmDialog}
        </section>
    );
}

export function PoolsSection() {
    const { data: user } = useCurrentUser();
    const { assets, symbolOf, precisionOf } = useAssetMap();
    const {
        data: relays = [],
        isLoading: relaysLoading,
        isError: relaysError,
        refetch: refetchRelays,
    } = useFavorRelays();
    const {
        data: tokenRelays = [],
        isLoading: tokenLoading,
        isError: tokenError,
        refetch: refetchTokenRelays,
    } = useTokenRelays();
    const [open, setOpen] = useState(false);
    const [kind, setKind] = useState<"iou" | "token">("iou");
    const mine = relays.filter((row) => row.owner === user);

    return (
        <section id="pools" className="scroll-mt-4 space-y-8">
            <div className="flex items-end justify-between gap-3">
                <div className="min-w-0">
                    <h2 className="text-base font-semibold tracking-tight sm:text-lg">
                        Pools
                    </h2>
                    <p className="text-muted-foreground text-sm">
                        Post a pool to price the swaps you forward. Pools have
                        no fee of their own.
                    </p>
                </div>
                <Button
                    type="button"
                    size="icon"
                    className="size-11 shrink-0 rounded-full bg-emerald-700 text-white hover:bg-emerald-800 dark:bg-emerald-600 dark:hover:bg-emerald-500 sm:size-9"
                    aria-label="Post a pool"
                    onClick={() => {
                        setKind("iou");
                        setOpen(true);
                    }}
                >
                    <Plus className="size-5" />
                </Button>
            </div>
            {relaysError || tokenError ? (
                <QueryError
                    what="pools"
                    onRetry={() => {
                        if (relaysError) void refetchRelays();
                        if (tokenError) void refetchTokenRelays();
                    }}
                />
            ) : null}
            <IouPools
                mine={mine}
                loading={relaysLoading}
                assets={assets}
                symbolOf={symbolOf}
                precisionOf={precisionOf}
            />
            <TokenPools
                pools={tokenRelays}
                loading={tokenLoading}
                symbolOf={symbolOf}
                precisionOf={precisionOf}
            />
            <Dialog open={open} onOpenChange={setOpen}>
                <DialogContent className="flex w-[calc(100vw-1.5rem)] flex-col overflow-y-auto sm:max-w-xl">
                    <DialogHeader className="pr-8">
                        <DialogTitle>Post a pool</DialogTitle>
                        {kind === "iou" ? (
                            <DialogDescription>
                                Type a market price and the other reserve follows.
                                You can also type both reserves. Posting creates
                                no debt. A payment you forward pays your forwarding fee.
                            </DialogDescription>
                        ) : (
                            <DialogDescription>
                                The IOU reserve is virtual. You deposit
                                the token reserve into this pool from your
                                wallet. A direct swap
                                with you pays your forwarding fee on that IOU. A
                                payment that only delivers the tokens does not pay
                                it again.
                            </DialogDescription>
                        )}
                    </DialogHeader>
                    <div className="flex gap-2">
                        <Button
                            type="button"
                            variant={kind === "iou" ? "default" : "outline"}
                            aria-pressed={kind === "iou"}
                            onClick={() => setKind("iou")}
                        >
                            IOU
                        </Button>
                        <Button
                            type="button"
                            variant={kind === "token" ? "default" : "outline"}
                            aria-pressed={kind === "token"}
                            onClick={() => setKind("token")}
                        >
                            Token
                        </Button>
                    </div>
                    {kind === "iou" ? (
                        <IouPoolForm
                            assets={assets}
                            symbolOf={symbolOf}
                            precisionOf={precisionOf}
                            onPosted={() => setOpen(false)}
                        />
                    ) : (
                        <TokenPoolForm
                            assets={assets}
                            symbolOf={symbolOf}
                            precisionOf={precisionOf}
                            onPosted={() => setOpen(false)}
                        />
                    )}
                </DialogContent>
            </Dialog>
        </section>
    );
}
