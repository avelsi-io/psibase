import { Info } from "lucide-react";
import { useState } from "react";

import { cn } from "@shared/lib/utils";
import {
    Tooltip,
    TooltipContent,
    TooltipTrigger,
} from "@shared/shadcn/ui/tooltip";

/**
 * An info icon with a tooltip. It opens on hover and also on a tap, so it
 * works on phones, and its content can hold links.
 */
export function InfoTip({
    children,
    label = "More info",
    className,
}: {
    children: React.ReactNode;
    label?: string;
    className?: string;
}) {
    const [open, setOpen] = useState(false);
    return (
        <Tooltip open={open} onOpenChange={setOpen}>
            <TooltipTrigger asChild>
                <button
                    type="button"
                    aria-label={label}
                    className={cn(
                        "text-muted-foreground hover:text-foreground inline-flex rounded-full align-middle",
                        className,
                    )}
                    onClick={(event) => {
                        event.stopPropagation();
                        setOpen((was) => !was);
                    }}
                >
                    <Info className="size-4" />
                </button>
            </TooltipTrigger>
            <TooltipContent
                className="max-w-72 text-left text-sm leading-snug"
                onClick={(event) => event.stopPropagation()}
            >
                {children}
            </TooltipContent>
        </Tooltip>
    );
}
