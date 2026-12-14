import type { ReactNode } from "react";

import {
    TextInput,
    type TextInputProps,
} from "@shared/components/form/internal/text-input";
import { cn } from "@shared/lib/utils";
import { Label } from "@shared/shadcn/ui/label";

import { useFieldContext } from "../app-form";
import { FieldErrors } from "./field-errors";

type TextFieldProps = Omit<
    TextInputProps,
    "value" | "name" | "onChange" | "onBlur" | "aria-invalid" | "ariaInvalid"
> & {
    label?: string;
    rightLabel?: ReactNode;
    description?: string;
    startContent?: React.ReactNode;
    endContent?: React.ReactNode;
    /** Rewrites the value before it is stored, for example lowercasing an account name. */
    normalize?: (value: string) => string;
};

export const TextField = ({
    label,
    description,
    rightLabel,
    startContent,
    endContent,
    normalize,
    onCompositionEnd,
    ...props
}: TextFieldProps) => {
    const field = useFieldContext<string>();

    const isError = field.state.meta.errors.length > 0;
    // const isBlurred = field.state.meta.isBlurred;
    const isTouched = field.state.meta.isTouched;

    const updateValue = (input: HTMLInputElement, shouldNormalize: boolean) => {
        const raw = input.value;
        const next = normalize && shouldNormalize ? normalize(raw) : raw;
        const start = input.selectionStart;
        const end = input.selectionEnd;
        field.handleChange(next);
        // Case folding keeps the same length, but React still
        // drops the caret to the end when the controlled value
        // differs from what the keypress inserted.
        if (next !== raw && start !== null && end !== null) {
            const delta = next.length - raw.length;
            requestAnimationFrame(() => {
                if (document.activeElement === input) {
                    input.setSelectionRange(
                        Math.max(0, start + delta),
                        Math.max(0, end + delta),
                    );
                }
            });
        }
    };

    return (
        <div className="flex flex-col gap-2">
            <div className="flex items-center justify-between">
                <Label
                    className={cn(isError && isTouched && "text-destructive")}
                >
                    {label}
                </Label>
                {rightLabel && rightLabel}
            </div>
            <TextInput
                startContent={startContent}
                endContent={endContent}
                value={field.state.value}
                name={field.name}
                onChange={(e) => {
                    const composing =
                        "isComposing" in e.nativeEvent &&
                        Boolean(e.nativeEvent.isComposing);
                    updateValue(e.currentTarget, !composing);
                }}
                onCompositionEnd={(e) => {
                    if (normalize) {
                        const raw = e.currentTarget.value;
                        const next = normalize(raw);
                        if (next !== raw || next !== field.state.value) {
                            updateValue(e.currentTarget, true);
                        }
                    }
                    onCompositionEnd?.(e);
                }}
                onBlur={field.handleBlur}
                aria-invalid={isError && isTouched}
                {...props}
            />
            {description && (
                <p className="text-muted-foreground text-sm">{description}</p>
            )}
            <FieldErrors meta={field.state.meta} />
        </div>
    );
};
