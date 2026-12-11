import { useMutation } from "@tanstack/react-query";
import { useEffect, useState } from "react";

import { useBitcoinSource } from "@/hooks/use-bitcoin-source";
import { checkSource, createEsplora } from "@/lib/esplora";
import { errorMessage } from "@/lib/format";

import { Button } from "@shared/shadcn/ui/button";
import { Input } from "@shared/shadcn/ui/input";
import { Label } from "@shared/shadcn/ui/label";
import { toast } from "@shared/shadcn/ui/sonner";

import { networkLabel } from "./status-badges";

/// The Esplora-compatible API this browser uses for one Bitcoin network.
export function SourceForm({ network }: { network: string }) {
    const source = useBitcoinSource(network);
    const [value, setValue] = useState(source.url);
    const [error, setError] = useState("");
    useEffect(() => setValue(source.url), [source.url]);

    const test = useMutation({
        mutationFn: async (url: string) => Number(await createEsplora(checkSource(url))("/blocks/tip/height")),
        onSuccess: (height) => toast.success(`The source is at block ${height.toLocaleString()}`),
        onError: (e) => toast.error("The source did not answer", { description: e.message }),
    });

    const save = () => {
        try {
            source.save(checkSource(value));
            setError("");
            toast.success(`Bitcoin source for ${networkLabel(network)} saved in this browser`);
        } catch (e) {
            setError(errorMessage(e));
        }
    };

    const id = `source-${network}`;
    return (
        <form
            className="flex flex-col gap-2"
            onSubmit={(e) => {
                e.preventDefault();
                save();
            }}
        >
            <Label htmlFor={id}>{networkLabel(network)}</Label>
            <div className="flex flex-wrap gap-2">
                <Input
                    id={id}
                    className="min-w-64 flex-1"
                    value={value}
                    placeholder={source.fallback || "http://localhost:3002"}
                    onChange={(e) => setValue(e.target.value)}
                    spellCheck={false}
                />
                <Button type="submit" disabled={!value.trim()}>
                    Save
                </Button>
                <Button type="button" variant="outline" disabled={!value.trim() || test.isPending} onClick={() => test.mutate(value)}>
                    Test
                </Button>
                {!source.isDefault && (
                    <Button type="button" variant="ghost" onClick={source.reset}>
                        Use default
                    </Button>
                )}
            </div>
            {error && <p className="text-destructive text-xs">{error}</p>}
            <p className="text-muted-foreground text-xs">
                {source.isDefault
                    ? source.fallback
                        ? "Using the default source."
                        : "No default source for this network: enter one to use the bridge."
                    : `Saved in this browser.${source.fallback ? ` Default: ${source.fallback}` : ""}`}
            </p>
        </form>
    );
}
