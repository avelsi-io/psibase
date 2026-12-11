import type { U64 } from "./types";

const SATS = 100_000_000n;

/// Satoshis as BTC with all eight decimals.
export const fmtBtc = (sats: U64 | bigint) => {
    const n = BigInt(sats);
    const sign = n < 0n ? "-" : "";
    const abs = n < 0n ? -n : n;
    return `${sign}${abs / SATS}.${(abs % SATS).toString().padStart(8, "0")}`;
};

/// A BTC amount the user typed, in satoshis. Throws with a message for the form.
export function parseBtc(s: string): number {
    s = s.trim();
    if (!/^(\d+\.?\d{0,8}|\.\d{1,8})$/.test(s))
        throw Error(
            "Enter an amount in BTC, for example 0.0005, with at most eight decimals.",
        );
    const [whole = "0", fraction = ""] = s.split(".");
    const n = BigInt(whole || "0") * SATS + BigInt(fraction.padEnd(8, "0"));
    if (n <= 0n || n > 2_100_000_000_000_000n)
        throw Error("BTC amount out of range.");
    return Number(n);
}

export const tryParseBtc = (s: string): number | null => {
    try {
        return parseBtc(s);
    } catch {
        return null;
    }
};

export const shortHash = (s: string) =>
    s.length > 20 ? `${s.slice(0, 12)}…${s.slice(-6)}` : s;

export const when = (seconds: U64) =>
    Number(seconds) ? new Date(Number(seconds) * 1000).toLocaleString() : "—";

/// The header's timestamp: bytes 68..72, little-endian.
export const headerTime = (raw: string) =>
    parseInt(
        (raw.slice(136, 144).match(/../g) ?? []).reverse().join(""),
        16,
    );

export const errorMessage = (e: unknown) =>
    e instanceof Error ? e.message : String(e);
