import { useCallback, useState } from "react";

/// Cursor paging: the current cursor and the cursors of the pages before it.
export function usePager() {
    const [stack, setStack] = useState<(string | null)[]>([]);
    const [cursor, setCursor] = useState<string | null>(null);
    const next = useCallback(
        (to: string | null) => {
            if (!to) return;
            setStack((s) => [...s, cursor]);
            setCursor(to);
        },
        [cursor],
    );
    const prev = useCallback(() => {
        setCursor(stack[stack.length - 1] ?? null);
        setStack(stack.slice(0, -1));
    }, [stack]);
    const reset = useCallback(() => {
        setStack([]);
        setCursor(null);
    }, []);
    return { cursor, page: stack.length + 1, hasPrev: stack.length > 0, next, prev, reset };
}
