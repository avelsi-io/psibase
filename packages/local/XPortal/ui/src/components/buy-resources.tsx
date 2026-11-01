import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";

import { Button } from "@shared/shadcn/ui/button";
import { Label } from "@shared/shadcn/ui/label";
import { RadioGroup, RadioGroupItem } from "@shared/shadcn/ui/radio-group";
import { Spinner } from "@shared/shadcn/ui/spinner";

import {
    accountQueryKey,
    errorText,
    formatTokenAmount,
    formatUsdCents,
    getRefill,
    getSystemToken,
    getTiers,
    isPaidSignupReceipt,
    PortalError,
    requestRefill,
    systemTokenQueryKey,
} from "../lib/portal-api";
import { EmbeddedCheckoutPane } from "./pay-step";

const POLL_INTERVAL_MS = 1000;

type Step =
    | { kind: "pick" }
    | {
          kind: "pay";
          refillId: string;
          clientSecret: string;
          publishableKey: string;
      }
    | { kind: "provisioning"; refillId: string }
    | { kind: "done" }
    | { kind: "error"; message: string };

/** Paid tier picker, Embedded Checkout, and the refill's status. */
export const BuyResources = () => {
    const queryClient = useQueryClient();
    const tiers = useQuery({ queryKey: ["tiers"], queryFn: getTiers });
    const systemToken = useQuery({
        queryKey: systemTokenQueryKey,
        queryFn: getSystemToken,
    });
    const [chosen, setChosen] = useState<string | null>(null);
    const [step, setStep] = useState<Step>({ kind: "pick" });

    const refillId = step.kind === "provisioning" ? step.refillId : null;
    const refill = useQuery({
        queryKey: ["refill", refillId],
        queryFn: () => getRefill(refillId!),
        enabled: refillId != null,
        retry: (failureCount, queryError) =>
            !(queryError instanceof PortalError && queryError.status === 401) &&
            failureCount < 3,
        refetchInterval: (query) => {
            const state = query.state.data?.state;
            return state === "pending" || state === "queued"
                ? POLL_INTERVAL_MS
                : false;
        },
    });

    useEffect(() => {
        if (step.kind !== "provisioning") return;
        if (refill.data?.state === "funded") {
            void queryClient.invalidateQueries({ queryKey: accountQueryKey });
            setStep({ kind: "done" });
            return;
        }
        if (refill.data?.state === "failed") {
            setStep({
                kind: "error",
                message: "The purchase could not be completed.",
            });
            return;
        }
        if (refill.error) {
            setStep({ kind: "error", message: errorText(refill.error) });
        }
    }, [step.kind, refill.data?.state, refill.error, queryClient]);

    const { mutate: buy, isPending } = useMutation({
        mutationFn: requestRefill,
        onSuccess: (receipt) => {
            if (!isPaidSignupReceipt(receipt)) {
                setStep({
                    kind: "error",
                    message: "Checkout did not start.",
                });
                return;
            }
            setStep({
                kind: "pay",
                refillId: receipt.signup_id,
                clientSecret: receipt.client_secret,
                publishableKey: receipt.publishable_key,
            });
        },
        onError: (error) => {
            console.error("Refill request failed:", error);
            setStep({ kind: "error", message: errorText(error) });
        },
    });

    const backToTiers = () => setStep({ kind: "pick" });

    let body;
    if (tiers.isPending || systemToken.isPending) {
        body = (
            <div className="flex justify-center py-6">
                <Spinner className="text-muted-foreground size-5" />
            </div>
        );
    } else if (tiers.isError || systemToken.isError) {
        body = (
            <p className="text-destructive text-sm">
                {errorText(tiers.error ?? systemToken.error)}
            </p>
        );
    } else if (step.kind === "provisioning") {
        body = (
            <div className="bg-muted/40 flex items-center justify-center gap-3 rounded-lg border px-6 py-10">
                <Spinner className="text-muted-foreground size-5" />
                <p className="text-muted-foreground text-sm">Adding resources…</p>
            </div>
        );
    } else if (step.kind === "done") {
        body = (
            <div className="space-y-4">
                <p className="text-sm">Resources added.</p>
                <div className="flex justify-end">
                    <Button type="button" variant="outline" onClick={backToTiers}>
                        Buy more
                    </Button>
                </div>
            </div>
        );
    } else if (step.kind === "error") {
        body = (
            <div className="space-y-4">
                <p className="text-destructive text-sm">{step.message}</p>
                <div className="flex justify-end">
                    <Button type="button" variant="outline" onClick={backToTiers}>
                        Back
                    </Button>
                </div>
            </div>
        );
    } else if (step.kind === "pay") {
        body = (
            <EmbeddedCheckoutPane
                clientSecret={step.clientSecret}
                publishableKey={step.publishableKey}
                onPaid={() =>
                    setStep({ kind: "provisioning", refillId: step.refillId })
                }
                onBack={backToTiers}
            />
        );
    } else {
        const token = systemToken.data;
        const options = (tiers.data?.tiers ?? []).map((tier) => ({
            value: String(tier.index),
            label: tier.label,
            tokens: token
                ? formatTokenAmount(tier.tokens.value, token)
                : tier.tokens.value,
            usdCents: tier.usd_cents,
        }));
        const selected = chosen ?? options[0]?.value;
        body =
            options.length === 0 ? (
                <p className="text-muted-foreground text-sm">
                    No paid tiers are offered right now.
                </p>
            ) : (
                <>
                    <RadioGroup
                        value={selected}
                        onValueChange={setChosen}
                        className="divide-y rounded-lg border"
                    >
                        {options.map((option) => (
                            <Label
                                key={option.value}
                                htmlFor={`refill-tier-${option.value}`}
                                className="flex cursor-pointer items-center gap-3 px-4 py-3 font-normal"
                            >
                                <RadioGroupItem
                                    value={option.value}
                                    id={`refill-tier-${option.value}`}
                                />
                                <span className="flex min-w-0 flex-1 flex-col">
                                    <span>{option.label}</span>
                                    <span className="text-muted-foreground text-sm">
                                        {option.tokens}
                                    </span>
                                </span>
                                <span className="text-muted-foreground">
                                    {formatUsdCents(option.usdCents)}
                                </span>
                            </Label>
                        ))}
                    </RadioGroup>
                    <div className="flex justify-end">
                        <Button
                            type="button"
                            disabled={isPending || !selected}
                            onClick={() => buy(Number(selected))}
                        >
                            {isPending ? "Starting checkout..." : "Buy"}
                        </Button>
                    </div>
                </>
            );
    }

    return (
        <section className="space-y-4 border-t pt-6">
            <h2 className="text-lg font-medium">Buy more resources</h2>
            {body}
        </section>
    );
};
