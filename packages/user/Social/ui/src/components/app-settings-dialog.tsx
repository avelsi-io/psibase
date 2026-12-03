import { useQuery } from "@tanstack/react-query";
import { Settings } from "lucide-react";
import { useState } from "react";

import { usePriceLabel } from "@/components/price";
import { useConfig, useRefreshSocial } from "@/hooks/use-social";
import { decimalToRaw, rawToDecimal } from "@/lib/amount";
import { fetchAdSettings } from "@/lib/graphql";
import { socialAdmin } from "@/lib/plugin";

import { useConnectAccount } from "@shared/hooks/use-connect-account";
import { useCurrentUser } from "@shared/hooks/use-current-user";
import { Button } from "@shared/shadcn/ui/button";
import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle,
    DialogTrigger,
} from "@shared/shadcn/ui/dialog";
import { Input } from "@shared/shadcn/ui/input";
import { Label } from "@shared/shadcn/ui/label";
import { toast } from "@shared/shadcn/ui/sonner";

/** Account-shaped: 1-18 of a-z, 0-9 and -, starting with a letter. */
const ACCOUNT = /^[a-z][a-z0-9-]{0,17}$/;
const AMOUNT = /^(\d+(\.\d*)?|\.\d+)$/;
const WHOLE = /^\d+$/;

const PROPOSED =
    "Proposed. It runs when social's owner approves it in the staged transactions.";

/** One input with a Save button that proposes a change and reports whether it ran. */
function AdminField({
    id,
    label,
    placeholder,
    hint,
    valid,
    save,
    ran,
    success,
    inputMode,
}: {
    id: string;
    label: string;
    placeholder: string;
    hint: string;
    valid: (value: string) => boolean;
    save: (value: string) => Promise<unknown>;
    /** Whether the change ran, once saved. Undefined means it cannot tell. */
    ran: (value: string) => Promise<boolean | undefined>;
    success: (value: string) => string;
    inputMode?: "decimal" | "numeric";
}) {
    const [value, setValue] = useState("");
    const [pending, setPending] = useState(false);
    const refresh = useRefreshSocial();
    const input = value.trim();
    const ok = valid(input);

    const submit = async () => {
        setPending(true);
        try {
            await save(input);
            const done = await ran(input);
            if (done === false) {
                toast.info(PROPOSED);
            } else {
                toast.success(success(input));
                setValue("");
            }
        } catch (e) {
            toast.error(e instanceof Error ? e.message : String(e));
        } finally {
            setPending(false);
            refresh();
        }
    };

    return (
        <form
            className="flex flex-col gap-1"
            onSubmit={(event) => {
                event.preventDefault();
                if (ok && !pending) void submit();
            }}
        >
            <Label htmlFor={id}>{label}</Label>
            <div className="flex gap-2">
                <Input
                    id={id}
                    value={value}
                    placeholder={placeholder}
                    inputMode={inputMode}
                    autoComplete="off"
                    onChange={(event) => setValue(event.target.value)}
                />
                <Button type="submit" disabled={!ok || pending}>
                    {pending ? "Saving…" : "Save"}
                </Button>
            </div>
            <p className="text-muted-foreground text-xs">{hint}</p>
        </form>
    );
}

/**
 * The network-wide ad price: its minimum and how many contests an hour it
 * aims for, plus taking down an ad that breaches the terms of service.
 */
function AdSettingsSection() {
    const { data: config } = useConfig();
    const label = usePriceLabel();
    const precision = config?.precision ?? 4;
    const ads = useQuery({ queryKey: ["social", "ad-settings"], queryFn: fetchAdSettings });

    return (
        <div className="flex flex-col gap-3 border-t pt-4">
            <div className="flex flex-col gap-2 text-sm">
                <h3 className="font-semibold">Ads</h3>
                <div className="flex items-start justify-between gap-4">
                    <span className="text-muted-foreground">Opening an ad contest costs</span>
                    <span className="font-medium">
                        {ads.data ? label(ads.data.price) : "…"}
                    </span>
                </div>
                <div className="flex items-start justify-between gap-4">
                    <span className="text-muted-foreground">Minimum</span>
                    <span className="font-medium">
                        {ads.data ? label(ads.data.minimum, { free: false }) : "…"}
                    </span>
                </div>
                <div className="flex items-start justify-between gap-4">
                    <span className="text-muted-foreground">Target</span>
                    <span className="font-medium">
                        {ads.data ? `${ads.data.targetPerHour} an hour` : "…"}
                    </span>
                </div>
                <p className="text-muted-foreground">
                    Each ad runs for an hour, so the target is roughly how many ads are live
                    at once. More contests than that raise the price 10%; a quiet hour lowers
                    it 5%, down to the minimum.
                </p>
            </div>
            <AdminField
                id="ad-minimum"
                label="Minimum ad price"
                placeholder={ads.data ? rawToDecimal(ads.data.minimum, precision) : "0"}
                hint={`In tokens, up to ${precision} decimal places.`}
                inputMode="decimal"
                valid={(v) => AMOUNT.test(v)}
                save={(v) => socialAdmin.setAdPrice(v)}
                ran={async (v) =>
                    (await ads.refetch()).data?.minimum === decimalToRaw(v, precision)
                }
                success={(v) => `The minimum ad price is now ${v} tokens`}
            />
            <AdminField
                id="ad-target"
                label="Ads an hour"
                placeholder={ads.data ? String(ads.data.targetPerHour) : "10"}
                hint="Contests opened an hour, network-wide, before the price rises."
                inputMode="numeric"
                valid={(v) => WHOLE.test(v) && Number(v) > 0 && Number(v) < 2 ** 32}
                save={(v) => socialAdmin.setAdTarget(Number(v))}
                ran={async (v) => (await ads.refetch()).data?.targetPerHour === Number(v)}
                success={(v) => `The ad target is now ${v} an hour`}
            />
            <AdminField
                id="remove-ad"
                label="Take down an ad"
                placeholder="post id"
                hint="For ads that breach the terms of service. The advertiser is not refunded."
                inputMode="numeric"
                valid={(v) => WHOLE.test(v)}
                save={(v) => socialAdmin.removeAd(BigInt(v))}
                ran={async () => undefined}
                success={(v) => `Removed the ad on post ${v}, or proposed removing it`}
            />
        </div>
    );
}

/**
 * Settings for the whole app, proposed on behalf of the social account like
 * Set token: they run once social's owner approves them. On a dev chain,
 * signing in as the producer runs them straight away.
 */
export function AppSettingsDialog({
    trigger,
}: {
    /** What opens it. Defaults to a gear icon button. */
    trigger?: React.ReactNode;
} = {}) {
    const [open, setOpen] = useState(false);
    const [account, setAccount] = useState("");
    const [pending, setPending] = useState(false);
    const { data: user } = useCurrentUser();
    const { mutate: login } = useConnectAccount();
    const { data: config, refetch } = useConfig();
    const refresh = useRefreshSocial();

    const input = account.trim().toLowerCase();
    const valid = ACCOUNT.test(input);
    const current = config?.feeTo ?? null;

    const save = async (to: string) => {
        setPending(true);
        try {
            await socialAdmin.setFeeTo(to);
            const { data } = await refetch();
            if ((data?.feeTo ?? "") === to) {
                toast.success(
                    to ? `Platform fees now go to ${to}` : "Platform fees are burned again",
                );
                setAccount("");
            } else {
                toast.info(
                    "Proposed. It runs when social's owner approves it in the staged transactions.",
                );
            }
        } catch (e) {
            toast.error(e instanceof Error ? e.message : String(e));
        } finally {
            setPending(false);
            refresh();
        }
    };

    return (
        <Dialog open={open} onOpenChange={setOpen}>
            <DialogTrigger asChild>
                {trigger ?? (
                    <Button size="icon" variant="ghost" aria-label="App settings">
                        <Settings />
                    </Button>
                )}
            </DialogTrigger>
            <DialogContent className="max-h-[90vh] overflow-y-auto">
                <DialogHeader>
                    <DialogTitle>App settings</DialogTitle>
                    <DialogDescription>
                        Changes are proposed on behalf of the social account and run when
                        social's owner approves them. On a dev chain, sign in as the
                        producer and they run straight away.
                    </DialogDescription>
                </DialogHeader>

                <div className="flex flex-col gap-2 text-sm">
                    <div className="flex items-start justify-between gap-4">
                        <span className="text-muted-foreground">Token</span>
                        <span className="font-medium">
                            {config?.tokenId != null ? `Token ${config.tokenId}` : "Not set"}
                        </span>
                    </div>
                    <div className="flex items-start justify-between gap-4">
                        <span className="text-muted-foreground">Platform fees go to</span>
                        <span className="font-medium">{current ?? "Burned"}</span>
                    </div>
                    <p className="text-muted-foreground">
                        Platform fees are thread fees, posting fees, the first bid on a reply,
                        what is left of every other bid after the 110% refund and the
                        author's 10%, and 10% of every winning ad.
                    </p>
                </div>

                {user ? (
                    <form
                        className="flex flex-col gap-2"
                        onSubmit={(event) => {
                            event.preventDefault();
                            if (valid && input !== current && !pending) void save(input);
                        }}
                    >
                        <Label htmlFor="fee-to">Platform fee account</Label>
                        <div className="flex gap-2">
                            <Input
                                id="fee-to"
                                value={account}
                                placeholder={current ?? "account name"}
                                autoComplete="off"
                                onChange={(event) => setAccount(event.target.value)}
                            />
                            <Button
                                type="submit"
                                disabled={!valid || input === current || pending}
                            >
                                {pending ? "Saving…" : "Save"}
                            </Button>
                        </div>
                        <p className="text-muted-foreground min-h-5 text-sm">
                            {input && !valid
                                ? "Up to 18 characters: a-z, 0-9 and -, starting with a letter."
                                : "Fees are credited to this account."}
                        </p>
                        {current && (
                            <DialogFooter>
                                <Button
                                    type="button"
                                    variant="outline"
                                    disabled={pending}
                                    onClick={() => void save("")}
                                >
                                    Burn fees instead
                                </Button>
                            </DialogFooter>
                        )}
                    </form>
                ) : null}
                {user ? (
                    <AdSettingsSection />
                ) : (
                    <DialogFooter>
                        <Button
                            onClick={() =>
                                login({ enabled: true, returnPath: location.pathname })
                            }
                        >
                            Sign in
                        </Button>
                    </DialogFooter>
                )}
            </DialogContent>
        </Dialog>
    );
}
