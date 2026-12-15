import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
    AlarmClockMinus,
    LoaderCircle,
    TicketCheck,
    TriangleAlert,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { z } from "zod";

import { QueryError } from "@/components/query-error";
import { ReciprocateLineForm } from "@/components/reciprocate-line-form";

import { useAssetMap } from "@/hooks/use-assets";
import { useCreditLines } from "@/hooks/use-favor-data";
import { displayAmount } from "@/lib/amount";
import { inviteClaimedBy } from "@/lib/contacts";
import { fetchInvite } from "@/lib/graphql";
import {
    type PendingReciprocal,
    forgetPendingReciprocal,
    importInviteToken,
    isPositiveAmount,
    peekPendingReciprocal,
    rejectActiveInvite,
    rememberPendingReciprocal,
} from "@/lib/invite";

import { useConnectAccount } from "@shared/hooks/use-connect-account";
import { useCurrentUser } from "@shared/hooks/use-current-user";
import QueryKey from "@shared/lib/query-keys";
import { Button } from "@shared/shadcn/ui/button";
import {
    Card,
    CardContent,
    CardDescription,
    CardHeader,
    CardTitle,
} from "@shared/shadcn/ui/card";
import { toast } from "@shared/shadcn/ui/sonner";

const cardClass = "mx-auto mt-4 w-full max-w-sm [overflow-wrap:anywhere]";

function termsFromInvite(row: {
    inviter: string;
    assetId: number;
    limit: string;
    depleteOnDebit: boolean;
    deposit: string;
}): PendingReciprocal {
    return {
        inviter: row.inviter,
        assetId: row.assetId,
        limit: row.limit,
        depleteOnDebit: row.depleteOnDebit,
        deposit: row.deposit,
    };
}

export function InvitePage() {
    const [searchParams] = useSearchParams();
    const token = searchParams.get("token");
    const navigate = useNavigate();
    const queryClient = useQueryClient();
    const { data: user, isLoading: userLoading } = useCurrentUser();
    const { symbolOf } = useAssetMap();
    const { mutateAsync: connectAccount, isPending: connecting } =
        useConnectAccount();
    const credit = useCreditLines();
    const { data: lines } = credit;

    const [reciprocal, setReciprocal] = useState<PendingReciprocal | null>(
        () => (token ? null : peekPendingReciprocal()),
    );

    const imported = useQuery({
        enabled: !!token && !reciprocal,
        queryKey: ["favor", "importInvite", token],
        queryFn: () => importInviteToken(z.string().parse(token)),
        retry: false,
        staleTime: Infinity,
    });

    const inviteId = imported.data;
    const invite = useQuery({
        enabled: inviteId !== undefined && !reciprocal,
        queryKey: ["favor", "invite", inviteId],
        queryFn: () => fetchInvite(inviteId!),
        retry: false,
    });

    useEffect(() => {
        if (reciprocal || token) return;
        const stored = peekPendingReciprocal();
        if (stored) setReciprocal(stored);
    }, [reciprocal, token]);

    useEffect(() => {
        if (reciprocal || peekPendingReciprocal()) return;
        if (inviteId === undefined || invite.isLoading) return;
        const row = invite.data;
        if (invite.error || !row) {
            void rejectActiveInvite();
            return;
        }
        const expired = row.expiry > 0 && row.expiry * 1000 < Date.now();
        if (expired || inviteClaimedBy(row)) void rejectActiveInvite();
    }, [reciprocal, inviteId, invite.isLoading, invite.error, invite.data]);

    const alreadyLinedBack = useMemo(() => {
        if (!user || !reciprocal || !lines) return false;
        return lines.some(
            (l) =>
                l.creditor === user &&
                l.debtor === reciprocal.inviter &&
                l.assetId === reciprocal.assetId,
        );
    }, [user, reciprocal, lines]);

    const finishReciprocal = useCallback(() => {
        forgetPendingReciprocal();
        setReciprocal(null);
        navigate("/accounts", { replace: true });
    }, [navigate]);

    useEffect(() => {
        if (!reciprocal || userLoading) return;
        if (user && user === reciprocal.inviter) {
            finishReciprocal();
        }
    }, [reciprocal, user, userLoading, finishReciprocal]);

    const claim = async (row: NonNullable<typeof invite.data>) => {
        const terms = termsFromInvite(row);
        rememberPendingReciprocal(terms);
        try {
            await connectAccount({
                enabled: true,
                returnPath: "/invite",
            });
        } catch (e) {
            forgetPendingReciprocal();
            toast.error(
                e instanceof Error ? e.message : "Could not claim invite",
            );
            return;
        }
        setReciprocal(terms);
        await queryClient.invalidateQueries({
            queryKey: QueryKey.currentUser(),
        });
        navigate("/invite", { replace: true });
    };

    if (reciprocal) {
        const bouncing = user && user === reciprocal.inviter;
        if (userLoading || bouncing || (user && credit.isPending)) {
            return (
                <Card className={cardClass}>
                    <CardHeader>
                        <div className="mx-auto">
                            <LoaderCircle className="h-12 w-12 animate-spin" />
                        </div>
                        <CardTitle className="text-center">Loading…</CardTitle>
                    </CardHeader>
                </Card>
            );
        }
        if (credit.isError) {
            return (
                <div className={cardClass}>
                    <QueryError
                        what="your credit limits"
                        onRetry={() => void credit.refetch()}
                    />
                    <Button
                        className="mt-3 w-full"
                        variant="outline"
                        onClick={finishReciprocal}
                    >
                        Continue without offering credit
                    </Button>
                </div>
            );
        }
        return (
            <ReciprocateLineForm
                terms={reciprocal}
                skipLine={alreadyLinedBack}
                onDone={finishReciprocal}
            />
        );
    }

    if (!token) {
        return (
            <Card className={cardClass}>
                <CardHeader>
                    <div className="mx-auto">
                        <TriangleAlert className="h-12 w-12" />
                    </div>
                    <CardTitle>Token not found</CardTitle>
                    <CardDescription>
                        This invitation link is missing its token. Ask the
                        sender for a new one.
                    </CardDescription>
                </CardHeader>
            </Card>
        );
    }

    if (imported.isLoading || invite.isLoading) {
        return (
            <Card className={cardClass}>
                <CardHeader>
                    <div className="mx-auto">
                        <LoaderCircle className="h-12 w-12 animate-spin" />
                    </div>
                    <CardTitle className="text-center">Loading…</CardTitle>
                </CardHeader>
            </Card>
        );
    }

    if (imported.error) {
        return (
            <Card className={cardClass}>
                <CardHeader>
                    <div className="mx-auto">
                        <TriangleAlert className="h-12 w-12" />
                    </div>
                    <CardTitle>Invalid invitation</CardTitle>
                    <CardDescription>
                        {imported.error.message ||
                            "This invitation token is not valid."}
                    </CardDescription>
                </CardHeader>
            </Card>
        );
    }

    const row = invite.data;
    if (invite.error || !row) {
        return (
            <Card className={cardClass}>
                <CardHeader>
                    <div className="mx-auto">
                        <TriangleAlert className="h-12 w-12" />
                    </div>
                    <CardTitle>Invite not found</CardTitle>
                    <CardDescription>
                        This Favor invite was already claimed, revoked, or never
                        existed. Ask the sender for a new one.
                    </CardDescription>
                </CardHeader>
            </Card>
        );
    }

    const claimedBy = inviteClaimedBy(row);
    if (claimedBy) {
        return (
            <Card className={cardClass}>
                <CardHeader>
                    <div className="mx-auto">
                        <TicketCheck className="h-12 w-12" />
                    </div>
                    <CardTitle>Invite already claimed</CardTitle>
                    <CardDescription>
                        This Favor invite was claimed by {claimedBy}. Ask the
                        sender for a new one if you still need it.
                    </CardDescription>
                </CardHeader>
            </Card>
        );
    }

    const now = Date.now();
    const expired = row.expiry > 0 && row.expiry * 1000 < now;
    if (expired) {
        return (
            <Card className={cardClass}>
                <CardHeader>
                    <div className="mx-auto">
                        <AlarmClockMinus className="h-12 w-12" />
                    </div>
                    <CardTitle>Expired invitation</CardTitle>
                    <CardDescription>
                        This invitation from {row.inviter} has expired. Ask them
                        for a new one.
                    </CardDescription>
                </CardHeader>
            </Card>
        );
    }

    const symbol = symbolOf(row.assetId);
    const limit = displayAmount(row.limit);
    const deposit = displayAmount(row.deposit);
    const hasLine = isPositiveAmount(row.limit);
    const hasDeposit = isPositiveAmount(row.deposit);

    return (
        <Card className={cardClass}>
            <CardHeader>
                <div className="mx-auto">
                    <TicketCheck className="h-12 w-12" />
                </div>
                <CardTitle>Join Favor</CardTitle>
                <CardDescription>
                    <span className="text-foreground font-medium">
                        {row.inviter}
                    </span>{" "}
                    invited you to Favor. These terms take effect when you claim
                    the invite.
                    {hasLine
                        ? " Accepting credit doesn’t create a debt."
                        : null}
                </CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
                <dl className="text-muted-foreground grid grid-cols-2 gap-x-3 gap-y-1 text-sm">
                    {hasLine ? (
                        <>
                            <dt>You can owe them up to</dt>
                            <dd className="text-foreground text-right font-mono">
                                {limit} {symbol}
                            </dd>
                            <dt>Repayments restore credit</dt>
                            <dd className="text-foreground text-right">
                                {row.depleteOnDebit ? "No" : "Yes"}
                            </dd>
                        </>
                    ) : null}
                    {hasDeposit ? (
                        <>
                            <dt>They’ll owe you for an expense</dt>
                            <dd className="text-foreground text-right font-mono">
                                {deposit} {symbol}
                            </dd>
                        </>
                    ) : null}
                </dl>
                <Button
                    className="w-full"
                    disabled={connecting}
                    onClick={() => void claim(row)}
                >
                    {connecting
                        ? "Connecting…"
                        : user
                          ? `Claim as ${user}`
                          : "Create or connect account"}
                </Button>
            </CardContent>
        </Card>
    );
}
