import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";

import { Alert, AlertDescription, AlertTitle } from "@shared/shadcn/ui/alert";
import { Badge } from "@shared/shadcn/ui/badge";
import { Button } from "@shared/shadcn/ui/button";
import {
    Card,
    CardContent,
    CardDescription,
    CardHeader,
    CardTitle,
} from "@shared/shadcn/ui/card";
import { Input } from "@shared/shadcn/ui/input";
import { Label } from "@shared/shadcn/ui/label";
import { Switch } from "@shared/shadcn/ui/switch";
import { Textarea } from "@shared/shadcn/ui/textarea";
import { Toaster, toast } from "@shared/shadcn/ui/sonner";

import { AgentStatus, api, when } from "./api";

type ProviderStatus = {
    checked: number;
    chain_deployment: string | null;
    block_num: number;
    commit_num: number;
    waiting_keys: number[];
    waiting_requests: number[];
    ready_keys: number[];
    ready_requests: number[];
    published_keys: number[];
    signed_requests: number[];
    last_error: string | null;
};

type Provider = {
    account: string;
    pubkey: string;
    deployment: string | null;
    enabled: boolean;
    created: number;
    status: ProviderStatus;
};

type Status = {
    config: { enabled: boolean; interval_secs: number };
    agent: AgentStatus;
    providers: Provider[];
    independent: boolean;
};

const list = (items: number[]) => (items.length ? items.join(", ") : "none");

function ProviderCard({
    p,
    post,
}: {
    p: Provider;
    post: (path: string, body: unknown) => void;
}) {
    const s = p.status;
    const chain = s.chain_deployment;
    const mismatch = p.deployment && chain && p.deployment !== chain;
    const pin = () => {
        if (!chain) return;
        if (
            window.confirm(
                `Pin ${p.account} to the chain's signhash deployment?\n\n${chain}\n\nCompare this ID with the one the chain's administrators announced. The provider will refuse to act for any other deployment, and the pin cannot be changed: a new deployment needs a new provider with a new custody key.`,
            )
        )
            post("/api/providers/pin", { account: p.account, deployment: chain });
    };
    return (
        <Card>
            <CardHeader>
                <CardTitle className="flex items-center gap-2">
                    {p.account}
                    <Badge variant={p.enabled ? "default" : "secondary"}>
                        {p.enabled ? "enabled" : "disabled"}
                    </Badge>
                </CardTitle>
                <CardDescription>Created {when(p.created)}</CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
                <div className="space-y-1">
                    <Label>Account key (held by x-keys)</Label>
                    <Textarea readOnly rows={4} value={p.pubkey} className="font-mono text-xs" />
                    <p className="text-muted-foreground text-sm">
                        Set the {p.account} account's key to this public key, so this node can
                        sign the provider's publishKey and publishSig transactions. If the account
                        still uses auth-any, this node can claim it.
                    </p>
                    <Button
                        variant="outline"
                        size="sm"
                        onClick={() => post("/api/providers/claim", { account: p.account })}
                    >
                        Claim auth-any account
                    </Button>
                </div>
                <div className="space-y-1">
                    <Label>Deployment</Label>
                    <p className="font-mono text-xs break-all">
                        Pinned: {p.deployment ?? "not pinned"}
                    </p>
                    <p className="font-mono text-xs break-all">
                        On chain: {chain ?? "unknown (signhash not initialized or provider not listed)"}
                    </p>
                    {mismatch && (
                        <Alert variant="destructive">
                            <AlertDescription>
                                The chain's deployment differs from the pinned one. The provider
                                will not act.
                            </AlertDescription>
                        </Alert>
                    )}
                    <Button
                        variant="outline"
                        size="sm"
                        disabled={!chain || !!p.deployment}
                        onClick={pin}
                    >
                        Pin chain deployment
                    </Button>
                </div>
                <div className="flex items-center gap-2">
                    <Switch
                        checked={p.enabled}
                        disabled={!p.deployment}
                        onCheckedChange={(enabled) =>
                            post("/api/providers/enable", { account: p.account, enabled })
                        }
                    />
                    <Label>Publish keys and signatures for {p.account}</Label>
                </div>
                <div className="grid grid-cols-2 gap-x-6 gap-y-1 text-sm">
                    <span>Last check</span>
                    <span>{when(s.checked)}</span>
                    <span>Block / irreversible</span>
                    <span>
                        {s.block_num} / {s.commit_num}
                    </span>
                    <span>Keys awaiting finality</span>
                    <span>{list(s.waiting_keys)}</span>
                    <span>Requests awaiting finality</span>
                    <span>{list(s.waiting_requests)}</span>
                    <span>Keys being published</span>
                    <span>{list(s.ready_keys)}</span>
                    <span>Requests being signed</span>
                    <span>{list(s.ready_requests)}</span>
                    <span>Recently submitted keys</span>
                    <span>{list(s.published_keys)}</span>
                    <span>Recently submitted signatures</span>
                    <span>{list(s.signed_requests)}</span>
                </div>
                {s.last_error && (
                    <Alert variant="destructive">
                        <AlertTitle>Last error</AlertTitle>
                        <AlertDescription className="break-all">{s.last_error}</AlertDescription>
                    </Alert>
                )}
            </CardContent>
        </Card>
    );
}

export default function App() {
    const queryClient = useQueryClient();
    const [account, setAccount] = useState("");
    const [intervalText, setIntervalText] = useState("");
    const { data, error } = useQuery({
        queryKey: ["status"],
        queryFn: () => api<Status>("/api/status"),
        refetchInterval: 3000,
    });
    const mutation = useMutation({
        mutationFn: ({ path, body }: { path: string; body: unknown }) => api<Status>(path, body),
        onSuccess: (status) => queryClient.setQueryData(["status"], status),
        onError: (e: Error) => toast.error(e.message),
    });
    const post = (path: string, body: unknown) => mutation.mutate({ path, body });

    if (error) {
        return (
            <div className="mx-auto max-w-3xl p-6">
                <Alert variant="destructive">
                    <AlertTitle>Cannot load x-signhash</AlertTitle>
                    <AlertDescription>{(error as Error).message}</AlertDescription>
                </Alert>
            </div>
        );
    }
    if (!data) return <div className="p-6">Loading…</div>;
    const c = data.config;
    const a = data.agent;

    return (
        <div className="mx-auto max-w-3xl space-y-6 p-6">
            <Toaster />
            <div>
                <h1 className="text-2xl font-semibold">Signing providers</h1>
                <p className="text-muted-foreground">
                    Signhash providers hosted by this node. Each provider's custody seed is
                    generated here and never leaves this node's x-signhash database.
                </p>
            </div>
            {!data.independent && (
                <Alert variant="destructive">
                    <AlertTitle>Not independent custody</AlertTitle>
                    <AlertDescription>
                        {data.providers.length} providers are hosted on this one node. Whoever
                        controls this node controls all of their seeds, so together they provide
                        no more security than a single signer. Use this only for testing.
                    </AlertDescription>
                </Alert>
            )}
            <Card>
                <CardHeader>
                    <CardTitle>Signing loop</CardTitle>
                    <CardDescription>
                        Acts only on requests this node reports as irreversible.
                    </CardDescription>
                </CardHeader>
                <CardContent className="space-y-4">
                    <div className="flex items-center gap-2">
                        <Switch
                            checked={c.enabled}
                            onCheckedChange={(enabled) => post("/api/config", { enabled })}
                        />
                        <Label>Enabled</Label>
                    </div>
                    <div className="flex items-end gap-2">
                        <div className="space-y-1">
                            <Label>Poll interval (seconds)</Label>
                            <Input
                                placeholder={String(c.interval_secs)}
                                value={intervalText}
                                onChange={(e) => setIntervalText(e.target.value)}
                            />
                        </div>
                        <Button
                            variant="outline"
                            disabled={!intervalText}
                            onClick={() => {
                                post("/api/config", {
                                    enabled: c.enabled,
                                    interval_secs: Number(intervalText),
                                });
                                setIntervalText("");
                            }}
                        >
                            Save
                        </Button>
                    </div>
                    <div className="grid grid-cols-2 gap-x-6 gap-y-1 text-sm">
                        <span>Runs</span>
                        <span>{a.runs}</span>
                        <span>Last run</span>
                        <span>{when(a.last_start)}</span>
                        <span>Last success</span>
                        <span>{when(a.last_ok)}</span>
                    </div>
                    {a.last_error && (
                        <Alert variant="destructive">
                            <AlertTitle>Last error ({when(a.error_time)})</AlertTitle>
                            <AlertDescription className="break-all">{a.last_error}</AlertDescription>
                        </Alert>
                    )}
                </CardContent>
            </Card>
            <Card>
                <CardHeader>
                    <CardTitle>Add a provider</CardTitle>
                    <CardDescription>
                        Creates a custody seed and an account key for a signhash provider account.
                    </CardDescription>
                </CardHeader>
                <CardContent className="flex items-end gap-2">
                    <div className="space-y-1">
                        <Label>Provider account</Label>
                        <Input value={account} onChange={(e) => setAccount(e.target.value)} />
                    </div>
                    <Button
                        disabled={!account}
                        onClick={() => {
                            post("/api/providers", { account });
                            setAccount("");
                        }}
                    >
                        Create
                    </Button>
                </CardContent>
            </Card>
            {data.providers.map((p) => (
                <ProviderCard key={p.account} p={p} post={post} />
            ))}
            <Card>
                <CardHeader>
                    <CardTitle>Activity</CardTitle>
                </CardHeader>
                <CardContent>
                    <ul className="space-y-1 font-mono text-xs">
                        {[...a.log].reverse().map((l, n) => (
                            <li key={n}>
                                {when(l.time)} {l.text}
                            </li>
                        ))}
                    </ul>
                </CardContent>
            </Card>
        </div>
    );
}
