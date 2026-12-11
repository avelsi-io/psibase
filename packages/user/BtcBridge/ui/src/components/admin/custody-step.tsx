import { useState } from "react";

import { RecordTable, Sub } from "@/components/records";
import { useAdminMutation } from "@/hooks/use-admin-mutation";
import type { CustodyKeyStatus } from "@/lib/types";

import { zAccount } from "@shared/lib/schemas/account";
import { Badge } from "@shared/shadcn/ui/badge";
import { Button } from "@shared/shadcn/ui/button";
import { TableCell, TableRow } from "@shared/shadcn/ui/table";

import { DEFAULT_PROVIDERS } from "./signing-step";
import { Field, Step } from "./step";

/// `btcbridge::createKeys`, then each provider's key publication.
export function CustodyStep({
    keys,
    enabled,
    loading,
}: {
    keys: CustodyKeyStatus[];
    enabled: boolean;
    loading: boolean;
}) {
    const [providers, setProviders] = useState(DEFAULT_PROVIDERS);
    const errors = providers.map((p, n) =>
        !zAccount.safeParse(p).success
            ? "Not a valid account name."
            : providers.indexOf(p) !== n
              ? "Three distinct providers are required."
              : "",
    );
    const create = useAdminMutation("createKeys", () => [providers], {
        loading: "Requesting custody keys",
        success: "Custody keys requested from the three providers",
    });
    const published = keys.filter((k) => k.public_root).length;

    return (
        <Step
            n={2}
            title="Custody keys"
            state={!keys.length ? (loading ? "waiting" : "next") : published === 3 ? "done" : "waiting"}
            description={
                !keys.length
                    ? "The bridge asks three signing providers for one key each. Deposits are 2-of-3 multisig over these keys."
                    : published === 3
                      ? "All three providers published their public keys."
                      : `Waiting for the providers to publish their public keys (${published}/3). Each provider's signer software publishes its key once the request is final.`
            }
        >
            {!keys.length && !loading ? (
                <>
                    <div className="grid gap-3 sm:grid-cols-3">
                        {providers.map((p, n) => (
                            <Field
                                key={n}
                                id={`provider-${n}`}
                                label={`Signer ${n + 1} provider`}
                                value={p}
                                error={errors[n]}
                                onChange={(e) => setProviders(providers.map((q, m) => (m === n ? e.target.value.trim() : q)))}
                            />
                        ))}
                    </div>
                    <p className="text-muted-foreground text-xs">
                        Providers must be among the signing service&apos;s providers. This can be done only once.
                    </p>
                    <Button
                        className="self-start"
                        disabled={!enabled || errors.some(Boolean) || create.isPending}
                        onClick={() => create.mutate(undefined)}
                    >
                        Request custody keys
                    </Button>
                </>
            ) : (
                keys.length > 0 && (
                    <RecordTable head={["Signer", "Provider", "Key", "Public root"]}>
                        {keys.map((k) => (
                            <TableRow key={k.signer}>
                                <TableCell>{k.signer + 1}</TableCell>
                                <TableCell>{k.provider}</TableCell>
                                <TableCell>
                                    #{k.key}
                                    <Sub>Requested in block {k.requested_block}</Sub>
                                </TableCell>
                                <TableCell className="max-w-96 whitespace-normal">
                                    {k.public_root ? (
                                        <>
                                            <span className="font-mono text-xs break-all">{k.public_root}</span>
                                            <Sub>Published in block {k.published_block}</Sub>
                                        </>
                                    ) : (
                                        <Badge variant="outline">Not published</Badge>
                                    )}
                                </TableCell>
                            </TableRow>
                        ))}
                    </RecordTable>
                )
            )}
        </Step>
    );
}
