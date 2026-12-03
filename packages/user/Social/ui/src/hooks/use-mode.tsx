import { createContext, useContext, useEffect, useState } from "react";

/**
 * How prices are shown and paid. There is no separate switch: picking a Favor
 * asset in the currency menu is Favor mode, and picking the app's own token
 * (no asset) is Vanilla.
 */
export type Mode = "vanilla" | "favor";

type ModeState = {
    mode: Mode;
    /** The Favor asset prices are shown in, or null for the app's token. */
    currencyId: number | null;
    setCurrencyId: (id: number | null) => void;
};

const ModeContext = createContext<ModeState | null>(null);

const CURRENCY_KEY = "social-currency";

function load<T>(key: string, fallback: T): T {
    try {
        const raw = localStorage.getItem(key);
        return raw === null ? fallback : (JSON.parse(raw) as T);
    } catch {
        return fallback;
    }
}

export function ModeProvider({ children }: { children: React.ReactNode }) {
    const [currencyId, setCurrencyId] = useState<number | null>(() =>
        load<number | null>(CURRENCY_KEY, null),
    );

    useEffect(
        () => localStorage.setItem(CURRENCY_KEY, JSON.stringify(currencyId)),
        [currencyId],
    );

    const mode: Mode = currencyId === null ? "vanilla" : "favor";
    return (
        <ModeContext.Provider value={{ mode, currencyId, setCurrencyId }}>
            {children}
        </ModeContext.Provider>
    );
}

export function useMode(): ModeState {
    const state = useContext(ModeContext);
    if (!state) throw new Error("useMode needs a ModeProvider");
    return state;
}
