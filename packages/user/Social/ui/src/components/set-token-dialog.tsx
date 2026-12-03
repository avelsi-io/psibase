import { useState } from "react";

import { useConfig, useRefreshSocial } from "@/hooks/use-social";

import { useConnectAccount } from "@shared/hooks/use-connect-account";
import { useCurrentUser } from "@shared/hooks/use-current-user";
import { supervisor } from "@shared/lib/supervisor";
import { Button } from "@shared/shadcn/ui/button";
import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle,
    DialogTrigger,
} from "@shared/shadcn/ui/dialog";
import { Input } from "@shared/shadcn/ui/input";
import { Label } from "@shared/shadcn/ui/label";
import { toast } from "@shared/shadcn/ui/sonner";

/**
 * Proposes `set_token` on behalf of the social account. It runs once social's
 * owner approves it. On a dev chain, that is the producer, so signing in as the
 * producer and pressing Set is enough.
 */
export function SetTokenDialog() {
    const [open, setOpen] = useState(false);
    const [tokenId, setTokenId] = useState("");
    const [pending, setPending] = useState(false);
    const { data: user } = useCurrentUser();
    const { mutate: login } = useConnectAccount();
    const { refetch } = useConfig();
    const refresh = useRefreshSocial();
    const valid = /^\d+$/.test(tokenId.trim());

    const submit = async () => {
        setPending(true);
        try {
            await supervisor.functionCall({
                service: "social",
                intf: "admin",
                method: "setToken",
                params: [Number(tokenId.trim())],
            });
            const { data } = await refetch();
            if (data?.tokenId !== null && data?.tokenId !== undefined) {
                toast.success(`Social now uses token ${data.tokenId}`);
                setOpen(false);
            } else {
                toast.info(
                    "Proposed. It runs when social's owner approves it in the staged transactions.",
                );
            }
        } catch (e) {
            toast.error(e instanceof Error ? e.message : String(e));
        } finally {
            setPending(false);
            refresh();
        }
    };

    return (
        <Dialog open={open} onOpenChange={setOpen}>
            <DialogTrigger asChild>
                <Button size="sm" variant="destructive">
                    Set token
                </Button>
            </DialogTrigger>
            <DialogContent>
                <DialogHeader>
                    <DialogTitle>Set the social token</DialogTitle>
                    <DialogDescription>
                        Every fee and bid is paid in this token. It can only be set once.
                        This proposes the change on behalf of the social account. It runs
                        when social's owner approves it. On a dev chain, sign in as the
                        producer and it runs straight away.
                    </DialogDescription>
                </DialogHeader>
                {user ? (
                    <form
                        className="flex flex-col gap-2"
                        onSubmit={(event) => {
                            event.preventDefault();
                            if (valid && !pending) void submit();
                        }}
                    >
                        <Label htmlFor="token-id">Token id</Label>
                        <Input
                            id="token-id"
                            inputMode="numeric"
                            value={tokenId}
                            placeholder="1"
                            onChange={(event) => setTokenId(event.target.value)}
                        />
                        <p className="text-muted-foreground text-sm">
                            Signed in as {user}. Find token ids in the Tokens app.
                        </p>
                        <DialogFooter>
                            <Button type="submit" disabled={!valid || pending}>
                                {pending ? "Setting…" : "Set"}
                            </Button>
                        </DialogFooter>
                    </form>
                ) : (
                    <DialogFooter>
                        <Button
                            onClick={() =>
                                login({ enabled: true, returnPath: location.pathname })
                            }
                        >
                            Sign in
                        </Button>
                    </DialogFooter>
                )}
            </DialogContent>
        </Dialog>
    );
}
