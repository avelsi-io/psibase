import { useMemo, useState } from "react";

import { Facts } from "@/components/facts";
import { useAdminMutation } from "@/hooks/use-admin-mutation";
import { useBridge } from "@/hooks/use-bridge";
import { rootForNetwork } from "@/lib/bitcoin";
import { errorMessage, fmtBtc } from "@/lib/format";
import { anyMismatch, type RootCheck } from "@/lib/signer-roots";
import type { CustodyKeyStatus, Policy, Snapshot } from "@/lib/types";

import { zAccount } from "@shared/lib/schemas/account";
import { Alert, AlertDescription, AlertTitle } from "@shared/shadcn/ui/alert";
import { Button } from "@shared/shadcn/ui/button";

import { Field, Step, intIn } from "./step";

/// The policy fields, their defaults and the ranges `Policy::validate` accepts.
const FIELDS = [
    { key: "fee_rate", label: "Fee rate (sat/vB)", initial: "2", min: 1, max: 1000 },
    { key: "max_fee_rate", label: "Maximum fee rate (sat/vB)", initial: "100", min: 1, max: 1000 },
    { key: "service_fee", label: "Bridge fee per withdrawal (sat)", initial: "100", min: 0, max: 1_000_000 },
    { key: "min_deposit", label: "Minimum deposit (sat)", initial: "1000", min: 1000, max: 2_100_000_000_000_000 },
    { key: "min_withdrawal", label: "Minimum withdrawal (sat)", initial: "10000", min: 1000, max: 2_100_000_000_000_000 },
    { key: "dust", label: "Minimum change (sat)", initial: "1000", min: 330, max: 10_000 },
    { key: "batch_seconds", label: "Batch interval (seconds)", initial: "300", min: 1, max: 3600 },
    { key: "batch_size", label: "Requests per batch", initial: "2", min: 1, max: 32 },
    { key: "max_inputs", label: "Inputs per batch", initial: "64", min: 1, max: 64 },
    { key: "report_blocks", label: "Deposit reporting window (blocks)", initial: "1000", min: 288, max: 52_560 },
] as const;
type Key = (typeof FIELDS)[number]["key"];

const satsHint = (key: Key, value: number) =>
    ["service_fee", "min_deposit", "min_withdrawal", "dust"].includes(key) && Number.isFinite(value)
        ? `${fmtBtc(value)} BTC`
        : undefined;

/// `btcbridge::init`: the custody policy over the three published keys, the relay's network and
/// the treasury that receives the bridge's fees.
export function PolicyStep({
    snapshot,
    keys,
    checks,
    ready,
    enabled,
}: {
    snapshot: Snapshot;
    keys: CustodyKeyStatus[];
    checks: Map<number, RootCheck> | null;
    ready: boolean;
    enabled: boolean;
}) {
    const done = !!snapshot.config;
    const relay = snapshot.relay;
    return (
        <Step
            n={4}
            title="Bridge policy"
            state={done ? "done" : ready && relay ? "next" : "waiting"}
            description={
                done
                    ? `The bridge is live. Its BTC is token #${snapshot.config!.token}; fees go to ${snapshot.config!.treasury}.`
                    : !ready
                      ? "Needs the three published custody keys."
                      : !relay
                        ? "Needs the relay: the policy names the relay's network."
                        : "The custody policy: its keys, fee and batching limits. It creates the bridge's BTC token."
            }
        >
            {!done && ready && relay && (
                <PolicyForm network={relay.network} keys={keys} checks={checks} enabled={enabled} />
            )}
            {done && snapshot.policy && <Facts rows={[["Policy", <PolicySummary policy={snapshot.policy} />]]} />}
        </Step>
    );
}

const PolicySummary = ({ policy: p }: { policy: Policy }) => (
    <span className="font-normal">
        {p.fee_rate}–{p.max_fee_rate} sat/vB · fee {fmtBtc(p.service_fee)} · min deposit {fmtBtc(p.min_deposit)} · min
        withdrawal {fmtBtc(p.min_withdrawal)} · batches of {p.batch_size} every {p.batch_seconds} s
    </span>
);

function PolicyForm({
    network,
    keys,
    checks,
    enabled,
}: {
    network: string;
    keys: CustodyKeyStatus[];
    checks: Map<number, RootCheck> | null;
    enabled: boolean;
}) {
    const mismatch = !!checks && anyMismatch(checks);
    const { user } = useBridge();
    const [values, setValues] = useState<Record<Key, string>>(
        () => Object.fromEntries(FIELDS.map((f) => [f.key, f.initial])) as Record<Key, string>,
    );
    const [treasury, setTreasury] = useState(user ?? "");

    const xpubs = useMemo(() => {
        try {
            return { keys: [...keys].sort((a, b) => a.signer - b.signer).map((k) => rootForNetwork(k.public_root, network)), error: "" };
        } catch (e) {
            return { keys: [], error: errorMessage(e) };
        }
    }, [keys, network]);

    const parsed = FIELDS.map((f) => ({ ...f, ...intIn(values[f.key], f.min, f.max) }));
    const get = (key: Key) => parsed.find((f) => f.key === key)!;
    const errors: Partial<Record<Key, string>> = Object.fromEntries(parsed.map((f) => [f.key, f.error]));
    if (!errors.max_fee_rate && !errors.fee_rate && get("fee_rate").value > get("max_fee_rate").value)
        errors.max_fee_rate = "At least the fee rate.";
    const treasuryError = zAccount.safeParse(treasury).success ? "" : "Not a valid account name.";
    const valid = !Object.values(errors).some(Boolean) && !treasuryError && !xpubs.error;

    const policy = (): Policy => ({
        network,
        xpubs: xpubs.keys,
        ...(Object.fromEntries(parsed.map((f) => [f.key, f.value])) as Omit<Policy, "network" | "xpubs">),
    });
    const init = useAdminMutation("init", () => [JSON.stringify(policy()), treasury], {
        loading: "Initializing the bridge",
        success: "Bridge initialized",
    });

    return (
        <div className="flex flex-col gap-4">
            <div className="flex flex-col gap-1">
                <span className="text-sm font-medium">Custody keys as {network} encodes them</span>
                {xpubs.error ? (
                    <p className="text-destructive text-xs">{xpubs.error}</p>
                ) : (
                    xpubs.keys.map((x, n) => (
                        <code key={n} className="font-mono text-xs break-all">
                            {n + 1}. {x}
                        </code>
                    ))
                )}
            </div>
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                {FIELDS.map((f) => {
                    const v = get(f.key).value;
                    return (
                        <Field
                            key={f.key}
                            id={`policy-${f.key}`}
                            label={f.label}
                            value={values[f.key]}
                            inputMode="numeric"
                            onChange={(e) => setValues({ ...values, [f.key]: e.target.value })}
                            error={errors[f.key]}
                            hint={satsHint(f.key, v) ?? `${f.min.toLocaleString()} to ${f.max.toLocaleString()}`}
                        />
                    );
                })}
                <Field
                    id="policy-treasury"
                    label="Treasury account"
                    value={treasury}
                    onChange={(e) => setTreasury(e.target.value.trim())}
                    error={treasuryError}
                    hint="Receives the bridge's fees."
                />
            </div>
            {mismatch && (
                <Alert variant="destructive">
                    <AlertTitle>Custody roots do not match this node&apos;s signer</AlertTitle>
                    <AlertDescription>
                        A root on chain is not the one this node&apos;s x-signhash derives for that provider (see the
                        custody step). The bridge cannot be initialized over these keys.
                    </AlertDescription>
                </Alert>
            )}
            <Button
                className="self-start"
                disabled={!enabled || !valid || !checks || mismatch || init.isPending}
                onClick={() => init.mutate(undefined)}
            >
                Initialize bridge
            </Button>
        </div>
    );
}
