import type { ComponentProps, ReactNode } from "react";

import { Badge } from "@shared/shadcn/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@shared/shadcn/ui/card";
import { Input } from "@shared/shadcn/ui/input";
import { Label } from "@shared/shadcn/ui/label";

export type StepState = "done" | "next" | "waiting" | "live";

const LABEL: Record<StepState, string> = {
    done: "Done",
    next: "Next",
    waiting: "Waiting",
    live: "Active",
};

export function Step({
    n,
    title,
    state,
    description,
    children,
}: {
    n: number;
    title: string;
    state: StepState;
    description: ReactNode;
    children?: ReactNode;
}) {
    return (
        <Card data-testid={`admin-step-${n}`}>
            <CardHeader>
                <CardTitle className="flex items-center gap-3">
                    <span className="bg-muted flex size-7 items-center justify-center rounded-full text-sm">{n}</span>
                    {title}
                    <Badge variant={state === "next" ? "default" : state === "waiting" ? "outline" : "secondary"}>
                        {LABEL[state]}
                    </Badge>
                </CardTitle>
                <CardDescription>{description}</CardDescription>
            </CardHeader>
            {children && <CardContent className="flex flex-col gap-4">{children}</CardContent>}
        </Card>
    );
}

/// A labelled input with its allowed range and the error for the current value.
export function Field({
    id,
    label,
    hint,
    error,
    ...props
}: { id: string; label: string; hint?: string; error?: string } & ComponentProps<typeof Input>) {
    return (
        <div className="flex flex-col gap-1.5">
            <Label htmlFor={id}>{label}</Label>
            <Input id={id} aria-invalid={!!error} autoComplete="off" spellCheck={false} {...props} />
            {error ? (
                <p className="text-destructive text-xs">{error}</p>
            ) : (
                hint && <p className="text-muted-foreground text-xs">{hint}</p>
            )}
        </div>
    );
}

/// An integer field's value, or the reason it is not one in `[min, max]`.
export function intIn(text: string, min: number, max: number): { value: number; error: string } {
    const t = text.trim();
    if (!/^\d+$/.test(t)) return { value: NaN, error: "Enter a whole number." };
    const value = Number(t);
    if (value < min || value > max)
        return { value, error: `Between ${min.toLocaleString()} and ${max.toLocaleString()}.` };
    return { value, error: "" };
}
