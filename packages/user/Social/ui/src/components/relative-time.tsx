const UNITS: [number, string][] = [
    [365 * 86_400, "y"],
    [30 * 86_400, "mo"],
    [7 * 86_400, "w"],
    [86_400, "d"],
    [3_600, "h"],
    [60, "m"],
];

export function relativeTime(ms: number): string {
    const seconds = Math.max(0, Math.floor((Date.now() - ms) / 1000));
    for (const [size, unit] of UNITS) {
        if (seconds >= size) return `${Math.floor(seconds / size)}${unit}`;
    }
    return "now";
}

export function RelativeTime({ ms }: { ms: number }) {
    return (
        <time
            dateTime={new Date(ms).toISOString()}
            title={new Date(ms).toLocaleString()}
            className="text-muted-foreground text-sm"
        >
            {relativeTime(ms)}
        </time>
    );
}
