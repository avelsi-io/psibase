import { ChevronRight, Repeat2 } from "lucide-react";

import {
    Dialog,
    DialogClose,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle,
    DialogTrigger,
} from "@/components/ui/dialog";

import { QueryError } from "@/components/query-error";

import {
    useNettingSettings,
    useSettlementOpportunity,
} from "@/hooks/use-favor-data";
import { useSetNetting, useSettle } from "@/hooks/use-favor-mutations";
import { displayAmount } from "@/lib/amount";

import { Button } from "@shared/shadcn/ui/button";
import { Label } from "@shared/shadcn/ui/label";
import {
    Select,
    SelectContent,
    SelectItem,
    SelectTrigger,
    SelectValue,
} from "@shared/shadcn/ui/select";
import { Switch } from "@shared/shadcn/ui/switch";

type Currency = { assetId: number; symbol: string };

export function CircularSettlement({
    assetId,
    symbol,
    label,
    specific,
}: Currency & {
    label: (account: string) => string;
    specific?: { account: string; onClose: () => void };
}) {
    const settings = useNettingSettings();
    const save = useSetNetting();
    const rows = (settings.data ?? []).filter((r) => r.assetId === assetId);
    const defaultOn = rows.find((r) => r.isGlobal)?.allowed ?? false;
    const defaultText = defaultOn ? "On" : "Off";
    const status = settings.isSuccess
        ? defaultText
        : settings.isError
          ? "Unavailable"
          : "…";
    // An exception can outlive both the balance and the credit line.
    const exceptions = new Map(
        rows.filter((r) => !r.isGlobal).map((r) => [r.counterparty, r.allowed]),
    );
    const people = specific ? [specific.account] : [...exceptions.keys()];
    const busy = save.isPending || settings.fetchStatus !== "idle";
    // A person can opt in just for specific accounts, even with the default off.
    const discover =
        !specific && settings.isSuccess && !busy && rows.some((r) => r.allowed);
    const update = (counterparty: string, allowed: boolean | undefined) =>
        save.mutate({ counterparty, assetId, allowed });

    const renderChoice = (account: string) => {
        const name = label(account);
        const allowed = exceptions.get(account);
        const choice =
            allowed === undefined ? "default" : allowed ? "allow" : "deny";
        return (
            <div key={account} className="grid gap-2">
                <Label htmlFor={`settlement-${account}`}>
                    With {name}
                    {name !== account ? ` (${account})` : ""}
                </Label>
                <Select
                    disabled={busy}
                    value={choice}
                    onValueChange={(value) =>
                        update(
                            account,
                            value === "default" ? undefined : value === "allow",
                        )
                    }
                >
                    <SelectTrigger
                        id={`settlement-${account}`}
                        className="w-full"
                    >
                        <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                        <SelectItem value="default">
                            Use my {symbol} default ({defaultText})
                        </SelectItem>
                        <SelectItem value="allow">Always allow</SelectItem>
                        <SelectItem value="deny">Never allow</SelectItem>
                    </SelectContent>
                </Select>
            </div>
        );
    };

    return (
        <>
            <Dialog
                defaultOpen={!!specific}
                onOpenChange={(open) => {
                    if (!open) specific?.onClose();
                }}
            >
                {!specific ? (
                    <DialogTrigger asChild>
                        <Button
                            type="button"
                            variant="ghost"
                            className="h-auto min-h-11 flex-wrap justify-start gap-x-2 whitespace-normal"
                        >
                            <Repeat2 aria-hidden />
                            Allow circular settlement
                            <span className="text-muted-foreground text-xs">
                                {symbol} default: {status} ·{" "}
                                {exceptions.size
                                    ? `${exceptions.size} exception${exceptions.size === 1 ? "" : "s"}`
                                    : "Manage exceptions"}
                            </span>
                            <ChevronRight aria-hidden />
                        </Button>
                    </DialogTrigger>
                ) : null}
                <DialogContent className="sm:max-w-md">
                    <DialogHeader>
                        <DialogTitle>
                            Circular settlement in {symbol}
                        </DialogTitle>
                        <DialogDescription>
                            Everyone in a circle of three must allow settlement
                            with both others. Favor finds matches automatically.
                            Any of you can choose “Clear debts” to reduce what
                            each person owes and is owed by the same amount. No
                            money moves and there are no fees.
                            <span className="text-foreground mt-2 block font-medium">
                                Allowing this may let people infer other debts.
                            </span>
                        </DialogDescription>
                    </DialogHeader>
                    {settings.isError ? (
                        <QueryError
                            what="your settlement settings"
                            onRetry={() => void settings.refetch()}
                        />
                    ) : null}
                    {settings.isPending ? (
                        <p
                            role="status"
                            className="text-muted-foreground text-sm"
                        >
                            Loading settings…
                        </p>
                    ) : null}
                    {settings.isSuccess && !specific ? (
                        <>
                            <Label className="justify-between rounded-lg border p-3 leading-snug">
                                Allow circular settlement by default for{" "}
                                {symbol}
                                <Switch
                                    checked={defaultOn}
                                    disabled={busy}
                                    onCheckedChange={(allowed) =>
                                        update("", allowed)
                                    }
                                />
                            </Label>
                            <div className="space-y-1">
                                <h3 className="text-sm font-medium">
                                    Exceptions
                                </h3>
                                <p className="text-muted-foreground text-xs">
                                    These override your {symbol} default. To add
                                    one, open a person’s account and choose More
                                    → Circular settlement on their {symbol} row.
                                </p>
                            </div>
                        </>
                    ) : null}
                    {settings.isSuccess ? people.map(renderChoice) : null}
                    <DialogFooter>
                        <DialogClose asChild>
                            <Button type="button" disabled={save.isPending}>
                                {save.isPending ? "Saving…" : "Done"}
                            </Button>
                        </DialogClose>
                    </DialogFooter>
                </DialogContent>
            </Dialog>
            {discover ? (
                <SettlementCard assetId={assetId} symbol={symbol} />
            ) : null}
        </>
    );
}

function SettlementCard({ assetId, symbol }: Currency) {
    const settle = useSettle(assetId);
    const query = useSettlementOpportunity(assetId, !settle.isPending);
    const proposal = query.data;
    if (query.isError) {
        return (
            <QueryError
                what="circular settlements"
                onRetry={() => void query.refetch()}
            />
        );
    }
    if (
        !query.isSuccess ||
        query.fetchStatus !== "idle" ||
        !proposal ||
        proposal.expiresAt * 1000 <= Date.now()
    )
        return null;

    return (
        <section className="bg-card flex flex-wrap items-center justify-between gap-3 rounded-xl border p-4">
            <div className="min-w-0 flex-1 basis-64 space-y-1">
                <h2 className="text-sm font-semibold">Circular settlement</h2>
                <p
                    id="settlement-effect"
                    className="text-muted-foreground text-sm"
                >
                    Reduce what you owe and what you’re owed by{" "}
                    <strong className="text-foreground tabular-nums">
                        {displayAmount(proposal.amount)} {symbol}
                    </strong>{" "}
                    each. No fees or money transfers.
                </p>
            </div>
            <Button
                type="button"
                className="min-h-11 sm:min-h-9"
                aria-describedby="settlement-effect"
                disabled={settle.isPending}
                onClick={() => settle.mutate(proposal)}
            >
                {settle.isPending ? "Clearing…" : "Clear debts"}
            </Button>
        </section>
    );
}
