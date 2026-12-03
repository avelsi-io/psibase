import NumberFlow, { type Format } from "@number-flow/react";

import { useFavorPricing } from "@/hooks/use-favor-pricing";
import { useMode } from "@/hooks/use-mode";
import { useConfig } from "@/hooks/use-social";
import { formatTokens, formatMoney, rawToNumber } from "@/lib/amount";

type ZeroOptions = {
    /**
     * Show 0 as "Free". Right for a fee or price; wrong for a balance, where
     * 0 means empty. Defaults to true.
     */
    free?: boolean;
};

/**
 * An amount of the social token. In Favor mode, its approximate
 * value in the chosen currency.
 */
export function usePriceLabel(): (raw: bigint, options?: ZeroOptions) => string {
    const { mode } = useMode();
    const { data: config } = useConfig();
    const { pricing } = useFavorPricing();
    const precision = config?.precision ?? 4;
    return (raw, { free = true } = {}) => {
        if (raw === 0n && free) return "Free";
        if (mode === "favor" && pricing) {
            return `≈ ${pricing.currency.symbol.toUpperCase()} ${formatMoney(pricing.value(raw))}`;
        }
        return formatTokens(raw, precision);
    };
}

/** What `usePriceLabel` shows, split up for `NumberFlow`. */
function usePriceParts(
    raw: bigint,
    free: boolean,
): { value: number; prefix?: string; suffix?: string; format: Format } | null {
    const { mode } = useMode();
    const { data: config } = useConfig();
    const { pricing } = useFavorPricing();
    const precision = config?.precision ?? 4;
    if (raw === 0n && free) return null;
    if (mode === "favor" && pricing) {
        const value = pricing.value(raw);
        return {
            value,
            prefix: `≈ ${pricing.currency.symbol.toUpperCase()} `,
            // Same rounding as `formatMoney`.
            format:
                value > 0 && value < 0.01
                    ? { maximumSignificantDigits: 2 }
                    : { minimumFractionDigits: 2, maximumFractionDigits: 2 },
        };
    }
    const value = rawToNumber(raw, precision);
    return {
        value,
        suffix: value === 1 ? " token" : " tokens",
        format: { maximumFractionDigits: precision },
    };
}

/** A price that rolls to its new value when it changes, e.g. after a bid. */
export function Price({
    raw,
    className,
    free = true,
}: { raw: bigint; className?: string } & ZeroOptions) {
    const parts = usePriceParts(raw, free);
    if (!parts) return <span className={className}>Free</span>;
    return (
        <NumberFlow
            value={parts.value}
            prefix={parts.prefix}
            suffix={parts.suffix}
            format={parts.format}
            locales="en"
            className={className}
        />
    );
}
