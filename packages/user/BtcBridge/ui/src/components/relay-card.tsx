import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";

import { useBridge } from "@/hooks/use-bridge";
import { useBridgeMutation } from "@/hooks/use-bridge-mutation";
import { participate, syncHeaders } from "@/lib/coordinator";
import { errorMessage, headerTime, shortHash } from "@/lib/format";
import type { LiveSnapshot } from "@/lib/types";

import { Button } from "@shared/shadcn/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@shared/shadcn/ui/card";
import { Label } from "@shared/shadcn/ui/label";
import { Switch } from "@shared/shadcn/ui/switch";

import { Facts } from "./facts";
import { relayState } from "./status-badges";

const ROUND_MS = 30000;

/// The relay's view of Bitcoin, and the public coordination anyone signed in can run.
export function RelayCard({ live }: { live: LiveSnapshot }) {
    const { user, source, coordinator, refresh } = useBridge();
    const [progress, setProgress] = useState("");
    const [auto, setAuto] = useState(false);
    const [autoError, setAutoError] = useState("");
    const r = live.relay;
    const age = Number(live.now) - headerTime(live.tip_header.raw);

    const sync = useBridgeMutation(
        async () => {
            const n = await syncHeaders(coordinator(setProgress));
            setProgress("");
            return n;
        },
        {
            loading: "Relaying Bitcoin headers",
            success: (n: number) => (n ? `Relayed ${n} headers` : "The relay already has the source's chain"),
        },
    );

    // While enabled, run one coordination round every ROUND_MS; each round continues where the last stopped.
    const cursor = useRef<string | null>(null);
    useEffect(() => {
        if (!auto || !user || !source.url) return;
        let stopped = false;
        let timer: ReturnType<typeof setTimeout>;
        const round = async () => {
            try {
                cursor.current = await participate(coordinator(setProgress), cursor.current);
                setAutoError("");
            } catch (e) {
                setAutoError(errorMessage(e));
            } finally {
                setProgress("");
                void refresh();
                if (!stopped) timer = setTimeout(round, ROUND_MS);
            }
        };
        void round();
        return () => {
            stopped = true;
            clearTimeout(timer);
        };
    }, [auto, user, source.url, coordinator, refresh]);

    return (
        <Card>
            <CardHeader>
                <CardTitle>Bitcoin relay</CardTitle>
                <CardDescription>
                    The relay verifies every Bitcoin header&apos;s proof of work
                    {r.network === "signet" ? " and the signet block signature" : ""} on Psibase. Anyone may relay
                    headers and publish proofs; your browser fetches them from the Bitcoin source.
                </CardDescription>
            </CardHeader>
            <CardContent className="flex flex-col gap-4">
                <Facts
                    rows={[
                        ["State", { paused: "Paused", stale: "Sync required", synchronized: "Synchronized" }[relayState(live)]],
                        ["Height", r.height.toLocaleString()],
                        ["Tip", <span className="font-mono text-xs" title={r.tip}>{shortHash(r.tip)}</span>],
                        ["Tip age", age > 0 ? `${Math.round(age / 60)} min` : "—"],
                        ["Confirmations required", r.required],
                        ["Checkpoint", `${r.checkpoint_height.toLocaleString()} · ${shortHash(r.checkpoint)}`],
                    ]}
                />
                {r.network === "signet" && (
                    <p className="text-muted-foreground text-xs">
                        On signet the signet signers are trusted, as they are by every signet node.
                    </p>
                )}
                {!source.url ? (
                    <p className="text-sm">
                        Set a Bitcoin data source in{" "}
                        <Link className="underline" to="/settings">
                            Settings
                        </Link>{" "}
                        to relay headers or coordinate.
                    </p>
                ) : (
                    <>
                        <Button
                            variant="outline"
                            className="self-start"
                            disabled={!user || sync.isPending || auto}
                            onClick={() => sync.mutate()}
                        >
                            {user ? "Sync headers now" : "Log in to relay headers"}
                        </Button>
                        <div className="flex items-start gap-3">
                            <Switch id="participate" checked={auto} disabled={!user} onCheckedChange={setAuto} />
                            <div className="flex flex-col gap-1">
                                <Label htmlFor="participate">Help coordinate while this page is open</Label>
                                <p className="text-muted-foreground text-xs">
                                    Every {ROUND_MS / 1000} s: relay headers, publish confirmed deposit proofs, move
                                    pending batches through signing, broadcast and settle them, and form due batches.
                                    Each step is a transaction from your account.
                                </p>
                            </div>
                        </div>
                    </>
                )}
                {progress && <p className="text-muted-foreground text-xs">{progress}</p>}
                {autoError && <p className="text-destructive text-xs">{autoError}</p>}
            </CardContent>
        </Card>
    );
}
