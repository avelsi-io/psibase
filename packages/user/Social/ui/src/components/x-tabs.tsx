import { cn } from "@shared/lib/utils";

/**
 * Equal-width tabs with a bar under the active one, as on X. Meant to sit in
 * a sticky header; `className` positions it.
 */
export function XTabs<T extends string>({
    value,
    onChange,
    tabs,
    className,
}: {
    value: T;
    onChange: (value: T) => void;
    tabs: { value: T; label: string }[];
    className?: string;
}) {
    return (
        <div role="tablist" className={cn("flex border-b", className)}>
            {tabs.map((tab) => {
                const active = tab.value === value;
                return (
                    <button
                        key={tab.value}
                        type="button"
                        role="tab"
                        aria-selected={active}
                        onClick={() => onChange(tab.value)}
                        className="hover:bg-muted/60 flex h-[53px] flex-1 items-stretch justify-center px-2 transition-colors"
                    >
                        <span
                            className={cn(
                                "relative flex items-center text-[15px] whitespace-nowrap",
                                active ? "text-foreground font-bold" : "text-muted-foreground font-medium",
                            )}
                        >
                            {tab.label}
                            {active && (
                                <span className="bg-primary absolute inset-x-0 bottom-0 h-1 rounded-full" />
                            )}
                        </span>
                    </button>
                );
            })}
        </div>
    );
}
