import { useBridge } from "@/hooks/use-bridge";
import { headerTime } from "@/lib/format";
import type { LiveSnapshot } from "@/lib/types";

import { Badge } from "@shared/shadcn/ui/badge";

export const networkLabel = (network: string | undefined) =>
    network === "bitcoin"
        ? "Bitcoin"
        : network === "signet"
          ? "Signet · test coins"
          : network === "regtest"
            ? "Regtest · test coins"
            : "Not initialized";

export function NetworkBadge() {
    const { network } = useBridge();
    return (
        <Badge variant={network === "bitcoin" ? "default" : "secondary"}>
            {networkLabel(network)}
        </Badge>
    );
}

/// Behind by more than six hours of Bitcoin time: someone needs to relay headers.
export const relayState = (s: LiveSnapshot) =>
    s.config.paused || s.relay.paused
        ? "paused"
        : Number(s.now) - headerTime(s.tip_header.raw) > 6 * 3600
          ? "stale"
          : "synchronized";

export function RelayBadge() {
    const { live } = useBridge();
    if (!live) return null;
    const state = relayState(live);
    return (
        <Badge variant={state === "synchronized" ? "outline" : "destructive"}>
            Relay {live.relay.height.toLocaleString()} ·{" "}
            {state === "paused" ? "Paused" : state === "stale" ? "Sync required" : "Synchronized"}
        </Badge>
    );
}
