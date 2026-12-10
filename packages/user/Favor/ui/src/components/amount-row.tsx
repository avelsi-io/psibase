import { useId } from "react";

import { CurrencyPicker, type TokenOption } from "@/components/currency-picker";
import { displayAmount } from "@/lib/amount";
import type { Asset } from "@/lib/graphql";

import { Input } from "@shared/shadcn/ui/input";
import { Label } from "@shared/shadcn/ui/label";

/** Digits and one dot, so a pasted "1,000.50 USD" becomes "1000.50". */
export function sanitizeAmount(raw: string): string {
    const cleaned = raw.replace(/[^\d.]/g, "");
    const dot = cleaned.indexOf(".");
    if (dot === -1) return cleaned;
    return `${cleaned.slice(0, dot + 1)}${cleaned.slice(dot + 1).replace(/\./g, "")}`;
}

/** An amount box with its currency picker inside. */
export function AmountRow({
    label,
    amount,
    onAmount,
    readOnly,
    disabled,
    assetLocked,
    error,
    placeholder,
    assets,
    assetId,
    onAsset,
    tokenOptions,
    tokenId,
    onToken,
    balance,
    onUseBalance,
    pendingBalance,
    onDebitPending,
    debitingPending,
}: {
    label: string;
    amount: string;
    onAmount?: (amount: string) => void;
    readOnly?: boolean;
    disabled?: boolean;
    /** The currency cannot be changed here; the amount still can. */
    assetLocked?: boolean;
    error?: string;
    placeholder: string;
    assets: Asset[];
    assetId: number | undefined;
    onAsset: (id: number) => void;
    /** Tokens that can be picked next to the IOUs. */
    tokenOptions?: TokenOption[];
    /** The chosen token. When set, no IOU is chosen. */
    tokenId?: number;
    onToken?: (id: number) => void;
    /** Human decimal balance to show beside the label. Hidden when undefined. */
    balance?: string;
    /** Fills the amount with the balance. Without it the balance is plain text. */
    onUseBalance?: () => void;
    /** Unclaimed token balance credited by Favor, waiting to be debited. */
    pendingBalance?: string;
    /** Debits `pendingBalance` from Favor into the user's wallet. */
    onDebitPending?: () => void;
    debitingPending?: boolean;
}) {
    const inputId = useId();
    const hasPending =
        pendingBalance !== undefined && /[1-9]/.test(pendingBalance);
    return (
        <div className="flex flex-col gap-1.5">
            <div className="flex items-baseline justify-between gap-2">
                <Label
                    htmlFor={inputId}
                    className="text-muted-foreground text-[11px] font-medium tracking-wider uppercase"
                >
                    {label}
                </Label>
                {balance === undefined && !hasPending ? null : (
                    <div className="flex items-center gap-2">
                        {hasPending && onDebitPending ? (
                            <button
                                type="button"
                                disabled={disabled || debitingPending}
                                onClick={onDebitPending}
                                className="bg-primary/10 text-primary hover:bg-primary/20 cursor-pointer rounded-full px-2 py-0.5 text-xs font-medium transition-colors disabled:opacity-50"
                            >
                                {debitingPending
                                    ? "Debiting…"
                                    : `Debit ${displayAmount(pendingBalance)}`}
                            </button>
                        ) : null}
                        {balance === undefined ? null : onUseBalance &&
                          /[1-9]/.test(balance) &&
                          !disabled &&
                          !readOnly ? (
                            <button
                                type="button"
                                className="text-muted-foreground hover:text-foreground cursor-pointer text-xs hover:underline"
                                onClick={onUseBalance}
                            >
                                Balance: {displayAmount(balance)}
                            </button>
                        ) : (
                            <span className="text-muted-foreground text-xs">
                                Balance: {displayAmount(balance)}
                            </span>
                        )}
                    </div>
                )}
            </div>
            <div className="relative">
                <Input
                    id={inputId}
                    value={amount}
                    readOnly={readOnly}
                    disabled={disabled}
                    tabIndex={readOnly || disabled ? -1 : undefined}
                    inputMode="decimal"
                    placeholder={placeholder}
                    aria-invalid={error ? true : undefined}
                    onChange={
                        readOnly || disabled
                            ? undefined
                            : (e) => onAmount?.(sanitizeAmount(e.target.value))
                    }
                    className="h-14 pr-32 font-mono text-2xl tabular-nums md:text-2xl"
                />
                <div className="absolute top-1/2 right-2 -translate-y-1/2">
                    <CurrencyPicker
                        variant="pill"
                        assets={assets}
                        assetId={assetId}
                        onAssetId={onAsset}
                        tokenOptions={tokenOptions}
                        tokenId={tokenId}
                        onTokenId={onToken}
                        disabled={disabled || assetLocked}
                    />
                </div>
            </div>
            {error ? (
                <p className="text-destructive text-xs">{error}</p>
            ) : null}
        </div>
    );
}
