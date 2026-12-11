export type LogEntry = { time: number; text: string };

export type AgentStatus = {
    runs: number;
    last_start: number;
    last_end: number;
    last_ok: number;
    last_error: string | null;
    error_time: number;
    log: LogEntry[];
};

export async function api<T>(path: string, body?: unknown): Promise<T> {
    const res = await fetch(path, {
        method: body === undefined ? "GET" : "POST",
        headers: { "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    if (!res.ok) {
        let message = text;
        try {
            message = JSON.parse(text).error ?? text;
        } catch {
            // not JSON
        }
        throw new Error(message || `HTTP ${res.status}`);
    }
    return JSON.parse(text) as T;
}

export function when(seconds: number): string {
    return seconds ? new Date(seconds * 1000).toLocaleString() : "never";
}
