import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";

import { CustodyStep } from "@/components/admin/custody-step";
import { OperateStep } from "@/components/admin/operate-step";
import { PolicyStep } from "@/components/admin/policy-step";
import { RelayStep } from "@/components/admin/relay-step";
import { SigningStep } from "@/components/admin/signing-step";
import { useBridge } from "@/hooks/use-bridge";
import { bridge, signer, signing } from "@/lib/api";
import { checkRoots } from "@/lib/signer-roots";
import { isLive } from "@/lib/types";

import { useConnectAccount } from "@shared/hooks/use-connect-account";
import { Alert, AlertDescription, AlertTitle } from "@shared/shadcn/ui/alert";
import { Button } from "@shared/shadcn/ui/button";
import { Skeleton } from "@shared/shadcn/ui/skeleton";

/// Setup and policy of the bridge. Each step is offered only when the services would accept it.
export function Admin() {
    const { user, isUserPending, snapshot } = useBridge();
    const { mutate: login } = useConnectAccount();
    const custody = useQuery({
        queryKey: ["btcbridge", "custody"],
        queryFn: bridge.custody,
        refetchInterval: 5000,
    });
    const signingConfig = useQuery({
        queryKey: ["btcbridge", "signing"],
        queryFn: signing.config,
        refetchInterval: (q) => (q.state.data ? false : 5000),
    });

    const s = snapshot.data;
    const keys = useMemo(() => custody.data?.keys ?? [], [custody.data]);
    const published = keys.length === 3 && keys.every((k) => k.public_root);
    const keyIds = keys.map((k) => k.key);
    // This node's signer, when it runs here, reports the roots its keys derive
    const signerRoots = useQuery({
        queryKey: ["x-signhash", "roots", keyIds],
        queryFn: () => signer.roots(keyIds),
        enabled: keyIds.length > 0,
        retry: false,
        refetchInterval: 10_000,
    });
    const rootChecks = useMemo(
        () =>
            signerRoots.isPending && keyIds.length
                ? null
                : checkRoots(keys, signerRoots.data ?? null, signingConfig.data?.deployment),
        [keys, keyIds.length, signerRoots.data, signerRoots.isPending, signingConfig.data],
    );

    if (snapshot.isPending || isUserPending) return <Skeleton className="h-64 w-full" />;
    if (!s) return <p className="text-destructive text-sm">{snapshot.error?.message}</p>;

    return (
        <div className="flex flex-col gap-4">
            <Alert>
                <AlertTitle>Administration</AlertTitle>
                <AlertDescription>
                    <p>
                        Setup and policy actions run as the <code>signhash</code>, <code>btcbridge</code> and{" "}
                        <code>btcrelay</code> service accounts. Your account proposes them; they execute at once when your account alone satisfies
                        the service account&apos;s authorization (on a development chain, the block producer), and
                        otherwise wait in Config&apos;s pending transactions for the other approvals.
                    </p>
                </AlertDescription>
                {!user && (
                    <Button className="mt-2 w-fit" onClick={() => login()}>
                        Log in
                    </Button>
                )}
            </Alert>
            <SigningStep config={signingConfig.data} enabled={!!user} loading={signingConfig.isPending} />
            <CustodyStep keys={keys} checks={rootChecks} enabled={!!user} loading={custody.isPending} />
            <RelayStep snapshot={s} enabled={!!user} />
            <PolicyStep snapshot={s} keys={keys} checks={rootChecks} ready={published} enabled={!!user} />
            {isLive(s) && <OperateStep live={s} enabled={!!user} />}
        </div>
    );
}
