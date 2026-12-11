import { useMemo } from "react";
import { useLocalStorage } from "usehooks-ts";

import { DEFAULT_SOURCES, createEsplora, sourceStorageKey } from "@/lib/esplora";

/// The Bitcoin data source for a network: the user's choice, kept in this browser, or the
/// network's default.
export const useBitcoinSource = (network: string | undefined) => {
    const [saved, setSaved, removeSaved] = useLocalStorage<string | null>(
        sourceStorageKey(network ?? "none"),
        null,
    );
    const fallback = DEFAULT_SOURCES[network ?? ""] ?? "";
    const url = saved ?? fallback;
    const esplora = useMemo(() => createEsplora(url), [url]);
    return {
        url,
        isDefault: saved === null,
        fallback,
        save: setSaved,
        reset: removeSaved,
        esplora,
    };
};
