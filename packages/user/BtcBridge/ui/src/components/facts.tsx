import type * as React from "react";

import { fmtBtc } from "@/lib/format";

import { cn } from "@shared/lib/utils";

/// Label/value rows.
export function Facts({
    rows,
    className,
}: {
    rows: [React.ReactNode, React.ReactNode][];
    className?: string;
}) {
    return (
        <dl className={cn("divide-border divide-y text-sm", className)}>
            {rows.map(([label, value], n) => (
                <div key={n} className="flex justify-between gap-4 py-2">
                    <dt className="text-muted-foreground">{label}</dt>
                    <dd className="text-right font-medium break-all">{value}</dd>
                </div>
            ))}
        </dl>
    );
}

export const Mono = ({ children, className }: { children: React.ReactNode; className?: string }) => (
    <span className={cn("font-mono text-xs break-all", className)}>{children}</span>
);

export const Btc = ({ sats }: { sats: number | string | bigint }) => (
    <span className="tabular-nums">
        {fmtBtc(sats)} <span className="text-muted-foreground text-xs">BTC</span>
    </span>
);
