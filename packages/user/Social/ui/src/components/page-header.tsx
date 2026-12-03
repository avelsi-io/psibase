import { ArrowLeft } from "lucide-react";
import { useNavigate } from "react-router-dom";

import { cn } from "@shared/lib/utils";

/**
 * Where sticky page chrome sits: under the top bar on phones and tablets, at
 * the top of the window from `lg` up, where the side columns replace it.
 */
export const STICKY_TOP = "sticky top-[53px] z-10 lg:top-0";

/**
 * A page's sticky title bar, as on X: an optional back arrow, the title and a
 * subtitle, and anything on the right. `children` sit below, e.g. tabs.
 */
export function PageHeader({
    title,
    subtitle,
    back = false,
    actions,
    children,
}: {
    title: React.ReactNode;
    subtitle?: React.ReactNode;
    back?: boolean;
    actions?: React.ReactNode;
    children?: React.ReactNode;
}) {
    const navigate = useNavigate();
    return (
        <div className={cn(STICKY_TOP, "bg-background/85 backdrop-blur-md")}>
            <div className="flex min-h-[53px] items-center gap-4 px-4 py-1.5">
                {back && (
                    <button
                        type="button"
                        aria-label="Back"
                        className="hover:bg-muted -ml-2 rounded-full p-2 transition-colors"
                        onClick={() => (history.length > 1 ? navigate(-1) : navigate("/"))}
                    >
                        <ArrowLeft className="size-5" />
                    </button>
                )}
                <div className="min-w-0 flex-1">
                    <h1 className="truncate text-xl leading-6 font-bold">{title}</h1>
                    {subtitle && (
                        <p className="text-muted-foreground truncate text-[13px]">{subtitle}</p>
                    )}
                </div>
                {actions}
            </div>
            {children}
        </div>
    );
}
