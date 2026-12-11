import { useMutation, useQuery } from "@tanstack/react-query";
import { useState } from "react";

import { Facts } from "@/components/facts";
import { SourceForm } from "@/components/source-form";
import { networkLabel } from "@/components/status-badges";
import { useAdminMutation } from "@/hooks/use-admin-mutation";
import { useBitcoinSource } from "@/hooks/use-bitcoin-source";
import { NETWORKS, contextStart, fetchCheckpointContext, headerHash } from "@/lib/bitcoin";
import { shortHash } from "@/lib/format";
import type { Snapshot } from "@/lib/types";

import { Button } from "@shared/shadcn/ui/button";
import { Label } from "@shared/shadcn/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@shared/shadcn/ui/select";

import { Field, Step, intIn } from "./step";

const REGTEST_GENESIS =
    "0100000000000000000000000000000000000000000000000000000000000000000000003ba3edfd7a7b12b27ac72c3e67768f617fc81bc3888a51323a9fb8aa4b1e5e4adae5494dffff7f2002000000";

const DEFAULT_REQUIRED: Record<string, number> = { bitcoin: 6, signet: 6, regtest: 7 };
// The service accepts 2027 headers, but past roughly 1,000 the node runs out of memory replying to
// the proposing transaction: the relay is initialized while the page reports a failure.
const MAX_CONTEXT = 1000;

type Prepared = { network: string; checkpoint: number; context: string[]; id: string };

/// `btcrelay::init`: the checkpoint the relay trusts, with the headers before it that its
/// timestamp and difficulty rules need.
export function RelayStep({ snapshot, enabled }: { snapshot: Snapshot; enabled: boolean }) {
    const relay = snapshot.relay;
    return (
        <Step
            n={3}
            title="Bitcoin relay"
            state={relay ? "done" : "next"}
            description={
                relay
                    ? `The relay follows ${networkLabel(relay.network)} from block ${relay.checkpoint_height.toLocaleString()}.`
                    : "The relay starts from a checkpoint block. It verifies every later header's proof of work against it."
            }
        >
            {relay ? (
                <Facts
                    rows={[
                        ["Network", networkLabel(relay.network)],
                        ["Checkpoint", `${relay.checkpoint_height.toLocaleString()} · ${shortHash(relay.checkpoint)}`],
                        ["Height", relay.height.toLocaleString()],
                        ["Confirmations required", relay.required],
                    ]}
                />
            ) : (
                <RelayInit enabled={enabled} />
            )}
        </Step>
    );
}

function RelayInit({ enabled }: { enabled: boolean }) {
    const [network, setNetwork] = useState("signet");
    const source = useBitcoinSource(network);
    const [checkpointText, setCheckpointText] = useState("");
    const [requiredText, setRequiredText] = useState(String(DEFAULT_REQUIRED.signet));
    const [progress, setProgress] = useState("");
    const [prepared, setPrepared] = useState<Prepared | null>(null);

    const tip = useQuery({
        queryKey: ["btcbridge", "admin", "tip", source.url],
        enabled: !!source.url,
        retry: false,
        queryFn: async () => Number(await source.esplora("/blocks/tip/height")),
    });
    const required = intIn(requiredText, 1, 144);
    const checkpoint = intIn(checkpointText, 0, tip.data ?? 0x7fffffff);
    const contextSize = checkpoint.error ? 0 : checkpoint.value - contextStart(network, checkpoint.value) + 1;
    const checkpointError =
        checkpoint.error || (contextSize > MAX_CONTEXT ? `Its context is ${contextSize} headers; at most ${MAX_CONTEXT}.` : "");

    const fetchContext = useMutation({
        mutationFn: async (): Promise<Prepared> => {
            setPrepared(null);
            const context = await fetchCheckpointContext(source.esplora, network, checkpoint.value, (done, total) =>
                setProgress(`Fetched ${done} of ${total} headers`),
            );
            return {
                network,
                checkpoint: checkpoint.value,
                context,
                id: await headerHash(context[context.length - 1]),
            };
        },
        onSuccess: setPrepared,
        onSettled: () => setProgress(""),
    });
    const init = useAdminMutation(
        "initRelay",
        (p: Prepared) => [p.network, p.checkpoint, p.context, required.value],
        { loading: "Initializing the relay", success: "Relay initialized" },
    );

    const select = (n: string) => {
        setNetwork(n);
        setPrepared(null);
        setCheckpointText("");
        setRequiredText(String(DEFAULT_REQUIRED[n]));
    };
    const startAtGenesis = async () => {
        setCheckpointText("0");
        setPrepared({ network, checkpoint: 0, context: [REGTEST_GENESIS], id: await headerHash(REGTEST_GENESIS) });
    };
    // The most recent checkpoint whose context fits: past `epoch + MAX_CONTEXT - 1` the context
    // would reach back to the start of the difficulty epoch and exceed the limit.
    const suggest = (tipHeight: number) => {
        const recent = Math.max(0, tipHeight - required.value);
        const epoch = Math.floor(recent / 2016) * 2016;
        setCheckpointText(String(network === "regtest" ? recent : Math.min(recent, epoch + MAX_CONTEXT - 1)));
        setPrepared(null);
    };
    const suggestSmall = (tipHeight: number) => {
        const recent = Math.max(0, tipHeight - required.value);
        const epoch = Math.floor(recent / 2016) * 2016;
        setCheckpointText(String(network === "regtest" ? recent : Math.min(recent, epoch + 10)));
        setPrepared(null);
    };

    return (
        <div className="flex flex-col gap-4">
            <div className="flex flex-col gap-1.5">
                <Label>Network</Label>
                <Select value={network} onValueChange={select}>
                    <SelectTrigger className="w-56" aria-label="Network">
                        <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                        {NETWORKS.map((n) => (
                            <SelectItem key={n} value={n}>
                                {networkLabel(n)}
                            </SelectItem>
                        ))}
                    </SelectContent>
                </Select>
            </div>
            <SourceForm network={network} />
            <p className="text-muted-foreground text-sm">
                {!source.url
                    ? "Set a Bitcoin source for this network to fetch a checkpoint."
                    : tip.isError
                      ? `The Bitcoin source did not answer: ${tip.error.message}`
                      : tip.data !== undefined
                        ? `The source's tip is block ${tip.data.toLocaleString()}.`
                        : "Asking the source for its tip…"}
            </p>
            <div className="grid gap-3 sm:grid-cols-2">
                <Field
                    id="checkpoint"
                    label="Checkpoint height"
                    value={checkpointText}
                    onChange={(e) => {
                        setCheckpointText(e.target.value);
                        setPrepared(null);
                    }}
                    error={checkpointText ? checkpointError : undefined}
                    hint={
                        checkpointText && !checkpointError
                            ? `Context: ${contextSize} headers from block ${contextStart(network, checkpoint.value).toLocaleString()}`
                            : "A block deep enough not to be reorganized."
                    }
                />
                <Field
                    id="relay-required"
                    label="Confirmations required"
                    value={requiredText}
                    onChange={(e) => setRequiredText(e.target.value)}
                    error={required.error}
                    hint="1 to 144. On Bitcoin it can later only be raised."
                />
            </div>
            <div className="flex flex-wrap gap-2">
                {tip.data !== undefined && (
                    <>
                        <Button variant="outline" onClick={() => suggest(tip.data!)}>
                            Recent block
                        </Button>
                        {network !== "regtest" && (
                            <Button variant="outline" onClick={() => suggestSmall(tip.data!)}>
                                Smallest context
                            </Button>
                        )}
                    </>
                )}
                {network === "regtest" && (
                    <Button variant="outline" onClick={() => void startAtGenesis()}>
                        Regtest genesis
                    </Button>
                )}
                <Button
                    variant="outline"
                    disabled={!source.url || !checkpointText || !!checkpointError || fetchContext.isPending}
                    onClick={() => fetchContext.mutate()}
                >
                    Fetch checkpoint
                </Button>
            </div>
            {progress && <p className="text-muted-foreground text-xs">{progress}</p>}
            {fetchContext.isError && <p className="text-destructive text-sm">{fetchContext.error.message}</p>}
            {prepared && (
                <div className="flex flex-col gap-3 rounded-lg border p-4">
                    <Facts
                        rows={[
                            ["Checkpoint", `${prepared.checkpoint.toLocaleString()} · ${shortHash(prepared.id)}`],
                            ["Context headers", prepared.context.length],
                            ["Confirmations required", required.error ? "—" : required.value],
                        ]}
                    />
                    <Button
                        className="self-start"
                        disabled={!enabled || !!required.error || init.isPending}
                        onClick={() => init.mutate(prepared)}
                    >
                        Initialize relay
                    </Button>
                </div>
            )}
        </div>
    );
}
