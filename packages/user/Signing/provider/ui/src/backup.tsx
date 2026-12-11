import { useState } from "react";

import { SaveKeyStep } from "@shared/components/account-key/save-key-step";
import { Button } from "@shared/shadcn/ui/button";
import {
    CardAction,
    CardContent,
    CardDescription,
    CardFooter,
    CardTitle,
} from "@shared/shadcn/ui/card";
import { Dialog, DialogContent, DialogTitle } from "@shared/shadcn/ui/dialog";
import { Input } from "@shared/shadcn/ui/input";
import { Label } from "@shared/shadcn/ui/label";
import { Progress } from "@shared/shadcn/ui/progress";
import { RadioGroup, RadioGroupItem } from "@shared/shadcn/ui/radio-group";

/// The custody key of a new provider, as the creation reply carries it once
export type Backup = { account: string; xprv: string; tprv: string };

type Encoding = "tprv" | "xprv";

/// Re-entering the key proves it was saved. The server compares it with the
/// provider's key; either encoding is accepted.
export function ConfirmBackupForm({
    account,
    onConfirm,
    onBack,
    contentClassName,
    footerClassName,
}: {
    account: string;
    onConfirm: (key: string) => Promise<unknown>;
    onBack?: () => void;
    contentClassName?: string;
    footerClassName?: string;
}) {
    const [key, setKey] = useState("");
    const [error, setError] = useState("");
    const [pending, setPending] = useState(false);
    return (
        <form
            className="flex flex-col gap-6"
            onSubmit={async (e) => {
                e.preventDefault();
                setPending(true);
                setError("");
                try {
                    await onConfirm(key.trim());
                } catch (err) {
                    setError((err as Error).message);
                } finally {
                    setPending(false);
                }
            }}
        >
            <CardContent className={`flex flex-col gap-4 ${contentClassName ?? ""}`}>
                <div className="space-y-2">
                    <CardTitle className="text-3xl font-normal">Confirm the backup</CardTitle>
                    <CardDescription>
                        Enter {account}&apos;s custody key from your backup. The provider can be
                        enabled only after this.
                    </CardDescription>
                </div>
                <input type="text" name="username" autoComplete="username" value={account} readOnly hidden />
                <div className="space-y-1">
                    <Label htmlFor={`confirm-${account}`}>Custody key</Label>
                    <Input
                        id={`confirm-${account}`}
                        type="password"
                        autoComplete="new-password"
                        placeholder="tprv… or xprv…"
                        value={key}
                        onChange={(e) => setKey(e.target.value)}
                    />
                    {error && <p className="text-destructive text-sm">{error}</p>}
                </div>
            </CardContent>
            <CardFooter
                className={`flex flex-1 ${onBack ? "justify-between" : "justify-end"} ${footerClassName ?? ""}`}
            >
                {onBack && (
                    <CardAction>
                        <Button type="button" variant="link" className="-ml-4" onClick={onBack}>
                            Back
                        </Button>
                    </CardAction>
                )}
                <CardAction>
                    <Button type="submit" disabled={!key || pending}>
                        {pending ? "Confirming…" : "Confirm"}
                    </Button>
                </CardAction>
            </CardFooter>
        </form>
    );
}

/// Captive dialog that shows a new provider's custody key once and asks for it
/// back before closing. The key exists only in this dialog's state.
export function BackupDialog({
    backup,
    onConfirm,
    onDone,
}: {
    backup: Backup;
    onConfirm: (key: string) => Promise<unknown>;
    onDone: () => void;
}) {
    const [step, setStep] = useState<"save" | "confirm">("save");
    const [encoding, setEncoding] = useState<Encoding>("tprv");
    const key = backup[encoding];
    return (
        <Dialog open onOpenChange={() => {}}>
            <DialogContent
                className="sm:max-w-xl"
                showCloseButton={false}
                onPointerDownOutside={(e) => e.preventDefault()}
                onInteractOutside={(e) => e.preventDefault()}
                onEscapeKeyDown={(e) => e.preventDefault()}
            >
                <Progress value={step === "save" ? 50 : 100} />
                {step === "save" ? (
                    <>
                        <DialogTitle className="sr-only">Back up the custody key</DialogTitle>
                        <SaveKeyStep
                            accountName={backup.account}
                            keyB64={key}
                            keyFile={{
                                filename: `${backup.account}-custody.${encoding}.txt`,
                                content: `${key}\n`,
                            }}
                            title={`Back up ${backup.account}'s custody key`}
                            description={
                                <>
                                    This BIP32 master extended private key controls this
                                    provider&apos;s share of every custody output. It is shown{" "}
                                    <span className="font-semibold">only now</span>: this node
                                    never returns it again. With it, the provider can be restored
                                    on any node.
                                </>
                            }
                            keyLabel="Custody key"
                            acknowledgement="I have stored the custody key where I can recover it, and I understand this node will not show it again."
                            onContinue={() => setStep("confirm")}
                            contentClassName="px-0"
                            footerClassName="px-0"
                        >
                            <div className="space-y-2">
                                <Label>Encoding</Label>
                                <RadioGroup
                                    value={encoding}
                                    onValueChange={(v) => setEncoding(v as Encoding)}
                                    className="flex gap-6"
                                >
                                    <Label className="flex items-center gap-2 font-normal">
                                        <RadioGroupItem value="tprv" /> tprv (test networks)
                                    </Label>
                                    <Label className="flex items-center gap-2 font-normal">
                                        <RadioGroupItem value="xprv" /> xprv (mainnet)
                                    </Label>
                                </RadioGroup>
                                <p className="text-muted-foreground text-sm">
                                    Both encode the same key; the prefix only tells wallets which
                                    network it is for.
                                </p>
                            </div>
                        </SaveKeyStep>
                    </>
                ) : (
                    <>
                        <DialogTitle className="sr-only">Confirm the backup</DialogTitle>
                        <ConfirmBackupForm
                            account={backup.account}
                            onBack={() => setStep("save")}
                            onConfirm={async (k) => {
                                await onConfirm(k);
                                onDone();
                            }}
                            contentClassName="px-0"
                            footerClassName="px-0"
                        />
                    </>
                )}
            </DialogContent>
        </Dialog>
    );
}
