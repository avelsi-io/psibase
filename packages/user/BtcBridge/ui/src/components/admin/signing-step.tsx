import type { SigningConfig } from "@/lib/types";

import { useState } from "react";

import { useAdminMutation } from "@/hooks/use-admin-mutation";
import { toHex } from "@/lib/bitcoin";

import { CopyButton } from "@shared/components/copy-button";
import { zAccount } from "@shared/lib/schemas/account";
import { Button } from "@shared/shadcn/ui/button";

import { Field, Step } from "./step";

const randomDeployment = () => toHex(crypto.getRandomValues(new Uint8Array(32)));

export const DEFAULT_PROVIDERS = ["sigone", "sigtwo", "sigtri"];

/// `signhash::init`, proposed as `signhash`. Each provider's operator pins the deployment
/// identity in their signer (x-signhash) before enabling it.
export function SigningStep({
    config,
    enabled,
    loading,
}: {
    config: SigningConfig | null | undefined;
    enabled: boolean;
    loading: boolean;
}) {
    const [deployment, setDeployment] = useState(randomDeployment);
    const [providers, setProviders] = useState(DEFAULT_PROVIDERS.join(", "));
    const list = providers
        .split(/[\s,]+/)
        .map((p) => p.trim())
        .filter(Boolean);
    const error = !list.length
        ? "At least one provider is required."
        : list.length > 32
          ? "At most 32 providers."
          : list.some((p) => !zAccount.safeParse(p).success)
            ? "Not a valid account name."
            : new Set(list).size !== list.length
              ? "Providers must be distinct."
              : "";
    const init = useAdminMutation("initSigning", () => [deployment, list], {
        loading: "Initializing the signing service",
        success: "Signing service initialized",
    });

    return (
        <Step
            n={1}
            title="Signing service"
            state={config ? "done" : loading ? "waiting" : "next"}
            description={
                config
                    ? "The signing service is initialized. Each provider's operator pins this deployment identity in their signer before enabling it."
                    : "The signing service (signhash) needs a deployment identity and its signing providers. The identity is generated here at random. Each provider's signer is pinned to it once and refuses work from any other deployment, so a provider's custody key serves this deployment only."
            }
        >
            {config ? (
                <div className="flex flex-col gap-2 text-sm">
                    <div className="bg-muted flex items-start gap-2 rounded p-3">
                        <code className="flex-1 break-all font-mono text-xs" data-testid="signing-deployment">
                            {config.deployment}
                        </code>
                        <CopyButton text={config.deployment} ariaLabel="Copy deployment identity" />
                    </div>
                    <p>
                        Providers: <span data-testid="signing-providers">{config.providers.join(", ")}</span>
                    </p>
                </div>
            ) : (
                !loading && (
                    <>
                        <div className="flex items-end gap-2">
                            <div className="flex-1">
                                <Field
                                    id="deployment"
                                    label="Deployment identity (32 bytes)"
                                    value={deployment}
                                    readOnly
                                    className="font-mono text-xs"
                                />
                            </div>
                            <Button variant="outline" onClick={() => setDeployment(randomDeployment())}>
                                Regenerate
                            </Button>
                        </div>
                        <Field
                            id="signing-providers"
                            label="Signing providers"
                            value={providers}
                            error={error}
                            onChange={(e) => setProviders(e.target.value)}
                            hint="Accounts that run the signing provider software, comma separated."
                        />
                        <p className="text-muted-foreground text-xs">This can be done only once.</p>
                        <Button
                            className="self-start"
                            disabled={!enabled || !!error || init.isPending}
                            onClick={() => init.mutate(undefined)}
                        >
                            Initialize signing service
                        </Button>
                    </>
                )
            )}
        </Step>
    );
}
