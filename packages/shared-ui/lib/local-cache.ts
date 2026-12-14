const PREFIX = "psibase.cache.";

export interface CachedEntry<T> {
    value: T;
    savedAt: number;
}

function isCachedEntry(raw: unknown): raw is CachedEntry<unknown> {
    return (
        !!raw &&
        typeof raw === "object" &&
        !Array.isArray(raw) &&
        "value" in raw &&
        typeof (raw as Partial<CachedEntry<unknown>>).savedAt === "number"
    );
}

/**
 * Reads a non-sensitive cached entry (`{ value, savedAt }`) from `localStorage`.
 * Plain values written before timestamps were added return `savedAt: 0`.
 */
export function readCachedEntry<T>(key: string): CachedEntry<T> | undefined {
    try {
        const raw = window.localStorage.getItem(`${PREFIX}${key}`);
        if (!raw) return undefined;
        const parsed: unknown = JSON.parse(raw);
        if (isCachedEntry(parsed)) {
            return parsed as CachedEntry<T>;
        }
        return { value: parsed as T, savedAt: 0 };
    } catch {
        return undefined;
    }
}

export function readCached<T>(key: string): T | undefined {
    return readCachedEntry<T>(key)?.value;
}

export function writeCached(key: string, value: unknown): void {
    try {
        const entry: CachedEntry<unknown> = { value, savedAt: Date.now() };
        window.localStorage.setItem(`${PREFIX}${key}`, JSON.stringify(entry));
    } catch {
        // Storage may be unavailable or full; caching is an optimization only.
    }
}
