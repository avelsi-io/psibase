import { type ReactNode, useState } from "react";

import { useAdminMutation } from "@/hooks/use-admin-mutation";
import { fmtBtc, when } from "@/lib/format";
import type { LiveSnapshot } from "@/lib/types";

import { Button } from "@shared/shadcn/ui/button";

import { Field, Step, intIn } from "./step";

/// Weight of one custody input, as the core library budgets it.
const INPUT_WEIGHT = 41 * 4 + 256;

function Form({
    title,
    description,
    children,
    disabled,
    onSubmit,
    action,
}: {
    title: string;
    description: ReactNode;
    children: ReactNode;
    disabled: boolean;
    onSubmit: () => void;
    action: string;
}) {
    return (
        <form
            className="flex flex-col gap-3 rounded-lg border p-4"
            onSubmit={(e) => {
                e.preventDefault();
                onSubmit();
            }}
        >
            <div>
                <h3 className="font-medium">{title}</h3>
                <p className="text-muted-foreground text-sm">{description}</p>
            </div>
            <div className="grid gap-3 sm:grid-cols-2">{children}</div>
            <Button type="submit" className="self-start" disabled={disabled}>
                {action}
            </Button>
        </form>
    );
}

/// Policy changes on a live bridge.
export function OperateStep({ live, enabled }: { live: LiveSnapshot; enabled: boolean }) {
    const p = live.policy,
        mainnet = p.network === "bitcoin",
        fees = live.deposit_fee_terms,
        announced = live.deposit_fee_policy;

    const [feeBps, setFeeBps] = useState(String(fees.fee_bps));
    const [publisherBps, setPublisherBps] = useState(String(fees.publisher_bps));
    const fee = intIn(feeBps, 0, 100),
        publisher = intIn(publisherBps, 0, 10_000);
    const setDepFees = useAdminMutation("setDepFees", () => [fee.value, publisher.value], {
        loading: "Setting deposit fees",
        success: announced ? "Deposit fee change announced" : "Deposit fees set",
    });

    const inputCost = Math.ceil((INPUT_WEIGHT * p.fee_rate) / 4);
    const [minDeposit, setMinDeposit] = useState(String(p.min_deposit));
    const [minWithdrawal, setMinWithdrawal] = useState(String(p.min_withdrawal));
    const dep = intIn(minDeposit, Math.max(1000, inputCost), 2_100_000_000_000_000),
        wd = intIn(minWithdrawal, 1000, 2_100_000_000_000_000);
    const setTestMins = useAdminMutation("setTestMins", () => [dep.value, wd.value], {
        loading: "Setting minimums",
        success: "Minimums updated",
    });

    const current = p.report_blocks ?? 1000;
    const [reportBlocks, setReportBlocks] = useState(String(current));
    const report = intIn(reportBlocks, mainnet ? current : 288, 52_560);
    const setReport = useAdminMutation("setReportBlocks", () => [report.value], {
        loading: "Setting the reporting window",
        success: "Reporting window updated",
    });

    const [requiredText, setRequiredText] = useState(String(live.relay.required));
    const required = intIn(requiredText, mainnet ? live.relay.required : 1, 144);
    const setRequired = useAdminMutation("setRequired", () => [required.value], {
        loading: "Setting confirmation depth",
        success: "Confirmation depth updated",
    });

    return (
        <Step
            n={5}
            title="Operation"
            state="live"
            description="Change the live bridge's fees and limits. Each change is checked by the services."
        >
            <Form
                title="Deposit fees"
                description={
                    <>
                        Taken from each deposit; the first proof publisher receives a share of it.{" "}
                        {announced?.pending
                            ? `A change to ${announced.pending.fee_bps / 100}% takes effect ${when(announced.activates_at)}. `
                            : ""}
                        {announced ? "Changes take effect 24 hours after they are announced." : "The first setting takes effect at once."}
                    </>
                }
                disabled={!enabled || !!fee.error || !!publisher.error || setDepFees.isPending}
                onSubmit={() => setDepFees.mutate(undefined)}
                action={announced ? "Announce fees" : "Set fees"}
            >
                <Field
                    id="fee-bps"
                    label="Deposit fee (basis points)"
                    value={feeBps}
                    onChange={(e) => setFeeBps(e.target.value)}
                    error={fee.error}
                    hint={`${fee.value / 100}% · at most 1%`}
                />
                <Field
                    id="publisher-bps"
                    label="Publisher share (basis points of the fee)"
                    value={publisherBps}
                    onChange={(e) => setPublisherBps(e.target.value)}
                    error={publisher.error}
                    hint={`${publisher.value / 100}% of the fee`}
                />
            </Form>
            {!mainnet && (
                <Form
                    title="Test minimums"
                    description={`Test networks only. The minimum deposit must cover the cost of spending it: ${inputCost} sat at ${p.fee_rate} sat/vB.`}
                    disabled={!enabled || !!dep.error || !!wd.error || setTestMins.isPending}
                    onSubmit={() => setTestMins.mutate(undefined)}
                    action="Set minimums"
                >
                    <Field
                        id="min-deposit"
                        label="Minimum deposit (sat)"
                        value={minDeposit}
                        onChange={(e) => setMinDeposit(e.target.value)}
                        error={dep.error}
                        hint={dep.error ? undefined : `${fmtBtc(dep.value)} BTC`}
                    />
                    <Field
                        id="min-withdrawal"
                        label="Minimum withdrawal (sat)"
                        value={minWithdrawal}
                        onChange={(e) => setMinWithdrawal(e.target.value)}
                        error={wd.error}
                        hint={wd.error ? undefined : `${fmtBtc(wd.value)} BTC`}
                    />
                </Form>
            )}
            <Form
                title="Deposit reporting window"
                description={`How many Bitcoin blocks a deposit can still be reported after it confirms. Now ${current}.${mainnet ? " On Bitcoin it can only be lengthened." : ""}`}
                disabled={!enabled || !!report.error || report.value === current || setReport.isPending}
                onSubmit={() => setReport.mutate(undefined)}
                action="Set window"
            >
                <Field
                    id="report-blocks"
                    label="Blocks"
                    value={reportBlocks}
                    onChange={(e) => setReportBlocks(e.target.value)}
                    error={report.error}
                    hint={report.error ? undefined : `About ${Math.round(report.value / 144)} days`}
                />
            </Form>
            <Form
                title="Confirmation depth"
                description={`Bitcoin confirmations the relay requires before a deposit or payment counts. Now ${live.relay.required}.${mainnet ? " On Bitcoin it can only be raised." : ""}`}
                disabled={!enabled || !!required.error || required.value === live.relay.required || setRequired.isPending}
                onSubmit={() => setRequired.mutate(undefined)}
                action="Set depth"
            >
                <Field
                    id="required"
                    label="Confirmations"
                    value={requiredText}
                    onChange={(e) => setRequiredText(e.target.value)}
                    error={required.error}
                />
            </Form>
        </Step>
    );
}
