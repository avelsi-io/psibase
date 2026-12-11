import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";

import { Alert, AlertDescription, AlertTitle } from "@shared/shadcn/ui/alert";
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
import {
    Select,
    SelectContent,
    SelectItem,
    SelectTrigger,
    SelectValue,
} from "@shared/shadcn/ui/select";
import { Switch } from "@shared/shadcn/ui/switch";
import { Textarea } from "@shared/shadcn/ui/textarea";
import { Toaster, toast } from "@shared/shadcn/ui/sonner";

import { AgentStatus, api, when } from "./api";

type Kind = "core" | "esplora";

type Status = {
    config: {
        enabled: boolean;
        interval_secs: number;
        page_size: number;
        account: string | null;
        pubkey: string | null;
        source: {
            kind: Kind;
            url: string;
            user: string;
            password_set: boolean;
            wallet: string;
        } | null;
    };
    agent: AgentStatus;
    progress: {
        checked: number;
        network: string;
        btc_height: number;
        relay_height: number;
        checkpoint_height: number;
        required: number;
        scan_after: number;
        queued: number;
        active_batches: number[];
    };
};

// Scheme, host and port: stored credentials are kept only while these and the type stay the same
function serverOf(url: string): string {
    try {
        const u = new URL(url);
        return `${u.protocol}//${u.host}`.toLowerCase();
    } catch {
        return url;
    }
}

function SourceCard({
    data,
    post,
}: {
    data: Status;
    post: (path: string, body: unknown) => void;
}) {
    const s = data.config.source;
    const [kind, setKind] = useState<Kind>(s?.kind ?? "core");
    const [url, setUrl] = useState(s?.url ?? "");
    const [user, setUser] = useState(s?.user ?? "");
    const [password, setPassword] = useState("");
    const [wallet, setWallet] = useState(s?.wallet ?? "btcbridge");
    useEffect(() => {
        if (s) {
            setKind(s.kind);
            setUrl(s.url);
            setUser(s.user);
            setWallet(s.wallet);
        }
        // Only when the stored source changes
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [s?.kind, s?.url, s?.user, s?.wallet]);
    const sameServer = !!s && s.kind === kind && serverOf(s.url) === serverOf(url);
    const changeServer = (nextKind: Kind, nextUrl: string) => {
        if (s && (s.kind !== nextKind || serverOf(s.url) !== serverOf(nextUrl)) && user === s.user)
            setUser("");
    };
    const save = () => {
        post("/api/source", {
            kind,
            url,
            user,
            wallet,
            ...(password ? { password } : {}),
        });
        setPassword("");
    };
    return (
        <Card>
            <CardHeader>
                <CardTitle>Bitcoin source</CardTitle>
                <CardDescription>
                    A Bitcoin Core node (JSON-RPC; deposits are found through a watch-only
                    descriptor wallet it keeps) or an Esplora HTTP API such as
                    https://mempool.space/signet/api.
                </CardDescription>
            </CardHeader>
            <CardContent className="space-y-3">
                <div className="space-y-1">
                    <Label>Type</Label>
                    <Select
                        value={kind}
                        onValueChange={(v) => {
                            changeServer(v as Kind, url);
                            setKind(v as Kind);
                        }}
                    >
                        <SelectTrigger>
                            <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                            <SelectItem value="core">Bitcoin Core JSON-RPC</SelectItem>
                            <SelectItem value="esplora">Esplora HTTP API</SelectItem>
                        </SelectContent>
                    </Select>
                </div>
                <div className="space-y-1">
                    <Label>URL</Label>
                    <Input
                        placeholder={
                            kind === "core"
                                ? "http://127.0.0.1:18443"
                                : "https://mempool.space/signet/api"
                        }
                        value={url}
                        onChange={(e) => {
                            changeServer(kind, e.target.value);
                            setUrl(e.target.value);
                        }}
                    />
                    <p className="text-muted-foreground text-sm">
                        http:// is accepted only for localhost and private network addresses;
                        use https:// for any other host.
                    </p>
                </div>
                {kind === "core" && (
                    <>
                        <div className="space-y-1">
                            <Label>RPC user</Label>
                            <Input value={user} onChange={(e) => setUser(e.target.value)} />
                        </div>
                        <div className="space-y-1">
                            <Label>RPC password</Label>
                            <Input
                                type="password"
                                placeholder={
                                    s?.password_set && sameServer
                                        ? "set (leave empty to keep)"
                                        : "not set for this server"
                                }
                                value={password}
                                onChange={(e) => setPassword(e.target.value)}
                            />
                            <p className="text-muted-foreground text-sm">
                                Changing the type, scheme, host or port clears the stored user
                                and password; enter them again for the new server.
                            </p>
                        </div>
                        <div className="space-y-1">
                            <Label>Watch-only wallet</Label>
                            <Input value={wallet} onChange={(e) => setWallet(e.target.value)} />
                        </div>
                    </>
                )}
                <Button disabled={!url} onClick={save}>
                    Save source
                </Button>
            </CardContent>
        </Card>
    );
}

export default function App() {
    const queryClient = useQueryClient();
    const [account, setAccount] = useState("");
    const [intervalText, setIntervalText] = useState("");
    const [pageText, setPageText] = useState("");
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
                    <AlertTitle>Cannot load x-btcrelay</AlertTitle>
                    <AlertDescription>{(error as Error).message}</AlertDescription>
                </Alert>
            </div>
        );
    }
    if (!data) return <div className="p-6">Loading…</div>;
    const c = data.config;
    const a = data.agent;
    const p = data.progress;

    return (
        <div className="mx-auto max-w-3xl space-y-6 p-6">
            <Toaster />
            <div>
                <h1 className="text-2xl font-semibold">Bitcoin relayer</h1>
                <p className="text-muted-foreground">
                    Relays Bitcoin headers, proves deposits, and drives withdrawal batches
                    through signing, broadcast and completion. It holds no custody secrets.
                </p>
            </div>
            <Card>
                <CardHeader>
                    <CardTitle>Relayer loop</CardTitle>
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
                        <div className="space-y-1">
                            <Label>Addresses per scan</Label>
                            <Input
                                placeholder={String(c.page_size)}
                                value={pageText}
                                onChange={(e) => setPageText(e.target.value)}
                            />
                        </div>
                        <Button
                            variant="outline"
                            disabled={!intervalText && !pageText}
                            onClick={() => {
                                post("/api/config", {
                                    ...(intervalText ? { interval_secs: Number(intervalText) } : {}),
                                    ...(pageText ? { page_size: Number(pageText) } : {}),
                                });
                                setIntervalText("");
                                setPageText("");
                            }}
                        >
                            Save
                        </Button>
                    </div>
                    <p className="text-muted-foreground text-sm">
                        Choosing a source type sets the interval to its default: 60 seconds for
                        Esplora, whose public servers rate-limit, and 10 seconds for Bitcoin
                        Core. A source that answers 429 or 5xx doubles the interval, up to 32
                        times, until a run succeeds without it.
                    </p>
                    <div className="grid grid-cols-2 gap-x-6 gap-y-1 text-sm">
                        <span>Network</span>
                        <span>{p.network || "unknown"}</span>
                        <span>Bitcoin height</span>
                        <span>{p.btc_height}</span>
                        <span>Relayed height</span>
                        <span>{p.relay_height}</span>
                        <span>Checkpoint height</span>
                        <span>{p.checkpoint_height}</span>
                        <span>Required confirmations</span>
                        <span>{p.required}</span>
                        <span>Next deposit address scan from</span>
                        <span>index {p.scan_after}</span>
                        <span>Queued withdrawals</span>
                        <span>{p.queued}</span>
                        <span>Active batches</span>
                        <span>{p.active_batches.length ? p.active_batches.join(", ") : "none"}</span>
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
            <SourceCard data={data} post={post} />
            <Card>
                <CardHeader>
                    <CardTitle>Relayer account</CardTitle>
                    <CardDescription>
                        The psibase account that submits headers, proofs and batch actions. Its
                        key is held by this node's x-keys.
                    </CardDescription>
                </CardHeader>
                <CardContent className="space-y-3">
                    <div className="flex items-end gap-2">
                        <div className="space-y-1">
                            <Label>Account</Label>
                            <Input
                                placeholder={c.account ?? "not set"}
                                value={account}
                                onChange={(e) => setAccount(e.target.value)}
                            />
                        </div>
                        <Button
                            variant="outline"
                            disabled={!account}
                            onClick={() => {
                                post("/api/config", { account });
                                setAccount("");
                            }}
                        >
                            Set
                        </Button>
                    </div>
                    {c.pubkey ? (
                        <div className="space-y-1">
                            <Label>Account key</Label>
                            <Textarea
                                readOnly
                                rows={4}
                                value={c.pubkey}
                                className="font-mono text-xs"
                            />
                            <p className="text-muted-foreground text-sm">
                                Set the relayer account's key to this public key. If the account
                                still uses auth-any, this node can claim it.
                            </p>
                            <Button
                                variant="outline"
                                size="sm"
                                disabled={!c.account}
                                onClick={() => post("/api/claim", {})}
                            >
                                Claim auth-any account
                            </Button>
                        </div>
                    ) : (
                        <Button onClick={() => post("/api/key", {})}>Create account key</Button>
                    )}
                </CardContent>
            </Card>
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
