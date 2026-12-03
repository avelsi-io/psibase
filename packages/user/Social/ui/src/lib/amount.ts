/** Raw ledger units as a plain decimal string, e.g. 13000n at 4 places is "1.3". */
export function rawToDecimal(raw: bigint, precision: number): string {
    const negative = raw < 0n;
    const digits = (negative ? -raw : raw).toString().padStart(precision + 1, "0");
    const whole = digits.slice(0, digits.length - precision);
    const fraction = digits.slice(digits.length - precision).replace(/0+$/, "");
    return `${negative ? "-" : ""}${whole}${fraction ? `.${fraction}` : ""}`;
}

/** A decimal string as raw ledger units. Extra fraction digits are dropped. */
export function decimalToRaw(amount: string, precision: number): bigint {
    const s = amount.trim();
    if (!/^\d+(\.\d*)?$|^\.\d+$/.test(s)) return 0n;
    const [whole = "", fraction = ""] = s.split(".", 2);
    return BigInt(
        (whole || "0") + fraction.slice(0, precision).padEnd(precision, "0"),
    );
}

/** Raw units as a short label: "0", "0.0013", "12.5". */
export function formatRaw(raw: bigint, precision: number): string {
    return rawToDecimal(raw, precision);
}

/**
 * An amount of the social token: "1 token", "12.5 tokens".
 */
export function formatTokens(raw: bigint, precision: number): string {
    const amount = rawToDecimal(raw, precision);
    return `${amount} ${amount === "1" ? "token" : "tokens"}`;
}

/**
 * What being outbid pays a holder who paid `paid`: the service's 110% refund
 * (rounded down), plus the 10% author cut when the holder wrote the post.
 * `profit` is what that comes to above what they paid.
 */
export function outbidPayout(paid: bigint, isAuthor: boolean) {
    const refund = (paid * 11n) / 10n;
    const received = refund + (isAuthor ? paid / 10n : 0n);
    return { paid, refund, received, profit: received - paid };
}

/**
 * What a holder paid, from the refund they got when outbid. The refund is
 * 110% of it rounded down, and 110% steps by more than one raw unit per raw
 * unit, so no two prices round to the same refund: this is exact.
 */
export function paidFromRefund(refund: bigint): bigint {
    return (refund * 10n + 10n) / 11n;
}

/** A number of currency units, rounded for display. */
export function formatMoney(value: number): string {
    if (!Number.isFinite(value)) return "?";
    if (value === 0) return "0.00";
    if (value < 0.01) return value.toPrecision(2);
    return value.toLocaleString(undefined, {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
    });
}

/** Raw units of an asset or token as a JavaScript number. For display only. */
export function rawToNumber(raw: bigint, precision: number): number {
    return Number(raw) / 10 ** precision;
}
