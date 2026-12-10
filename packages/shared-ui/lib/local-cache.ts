const PREFIX = "psibase.cache.";

/**
 * Reads a non-sensitive cached value from `localStorage` so repeat page loads
 * can render immediately while React Query refreshes in the background.
 */
export function readCached<T>(key: string): T | undefined {
    try {
        const raw = window.localStorage.getItem(`${PREFIX}${key}`);
        return raw ? (JSON.parse(raw) as T) : undefined;
    } catch {
        return undefined;
    }
}

export function writeCached(key: string, value: unknown): void {
    try {
        window.localStorage.setItem(`${PREFIX}${key}`, JSON.stringify(value));
    } catch {
        // Storage may be unavailable or full; caching is an optimization only.
    }
}
