import { SourceForm } from "@/components/source-form";
import { useBridge } from "@/hooks/use-bridge";
import { NETWORKS } from "@/lib/bitcoin";

import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@shared/shadcn/ui/card";

export function Settings() {
    const { network } = useBridge();
    return (
        <Card>
            <CardHeader>
                <CardTitle>Bitcoin data source</CardTitle>
                <CardDescription>
                    Your browser reads Bitcoin blocks and transactions from an Esplora-compatible API (as served by
                    mempool.space, Blockstream or your own electrs) and broadcasts signed withdrawals through it. What
                    it returns is advisory: the bridge verifies every header and proof on Psibase. The choice is kept
                    in this browser.
                </CardDescription>
            </CardHeader>
            <CardContent className="flex flex-col gap-6">
                {network ? (
                    <SourceForm network={network} />
                ) : (
                    NETWORKS.map((n) => <SourceForm key={n} network={n} />)
                )}
            </CardContent>
        </Card>
    );
}
