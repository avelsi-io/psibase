import { useState } from "react";

import { toHex } from "@/lib/bitcoin";

import { CopyButton } from "@shared/components/copy-button";
import { Button } from "@shared/shadcn/ui/button";

import { Field, Step } from "./step";

const randomDeployment = () => toHex(crypto.getRandomValues(new Uint8Array(32)));

export const DEFAULT_PROVIDERS = ["sigone", "sigtwo", "sigtri"];

export const chainUrl = () => {
    const [, ...root] = window.location.host.split(".");
    return `${window.location.protocol}//${root.join(".")}`;
};

/// `signhash init`. The Signing package has no plugin, so a browser cannot send actions as
/// `signhash`; the step gives the deployment identity and the exact command to run instead.
export function SigningStep({ done, onDone }: { done: boolean; onDone: () => void }) {
    const [deployment, setDeployment] = useState(randomDeployment);
    const [providers, setProviders] = useState(DEFAULT_PROVIDERS.join(", "));
    const list = providers
        .split(/[\s,]+/)
        .map((p) => p.trim())
        .filter(Boolean);
    const action = [
        {
            sender: "signhash",
            service: "signhash",
            method: "init",
            data: { deployment, providers: list },
        },
    ];
    const command = `echo '${JSON.stringify(action)}' | psibase push -a ${chainUrl()}`;

    return (
        <Step
            n={1}
            title="Signing service"
            state={done ? "done" : "next"}
            description={
                done
                    ? "The signing service is initialized: custody keys have been requested from it."
                    : "The signing service (signhash) needs a deployment identity and its signing providers. The identity binds the providers' key derivation to this deployment; it is generated here at random."
            }
        >
            {!done && (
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
                        onChange={(e) => setProviders(e.target.value)}
                        hint="Accounts that run the signing provider software, comma separated."
                    />
                    <div className="flex flex-col gap-2">
                        <p className="text-sm">
                            The Signing package has no browser plugin, so this step cannot be sent from here. Run it
                            with the psibase CLI as the <code>signhash</code> account (add{" "}
                            <code>--proposer &lt;account&gt;</code> to propose it on a chain where{" "}
                            <code>signhash</code> needs other approvals):
                        </p>
                        <div className="bg-muted flex items-start gap-2 rounded p-3">
                            <code className="flex-1 font-mono text-xs break-all" data-testid="signing-command">
                                {command}
                            </code>
                            <CopyButton text={command} ariaLabel="Copy command" />
                        </div>
                        <Button variant="ghost" className="self-start" onClick={onDone}>
                            It is initialized: continue
                        </Button>
                    </div>
                </>
            )}
        </Step>
    );
}
