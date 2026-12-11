import { useEffect } from "react";
import { Outlet, useLocation, useNavigate } from "react-router-dom";

import { AppSidebar } from "@/components/app-sidebar";
import { NetworkBadge, RelayBadge } from "@/components/status-badges";

import { Separator } from "@shared/shadcn/ui/separator";
import {
    SidebarInset,
    SidebarProvider,
    SidebarTrigger,
} from "@shared/shadcn/ui/sidebar";

const titles: [RegExp, string][] = [
    [/^\/explore\/batch\//, "Withdrawal transaction"],
    [/^\/explore/, "Explorer"],
    [/^\/admin/, "Administration"],
    [/^\/settings/, "Settings"],
    [/^/, "Bridge"],
];

export const Layout = () => {
    const location = useLocation();
    const navigate = useNavigate();

    // Links of the earlier app: `/#explorer/batch/2`, `/#explorer/utxos`, …
    useEffect(() => {
        const legacy = location.hash.match(/^#explorer(?:\/(\w+)(?:\/(\d+))?)?$/);
        if (!legacy) return;
        const [, view, id] = legacy;
        navigate(view === "batch" && id ? `/explore/batch/${id}` : `/explore/${view ?? "batches"}`, {
            replace: true,
        });
    }, [location.hash, navigate]);

    const title = titles.find(([re]) => re.test(location.pathname))![1];

    return (
        <SidebarProvider>
            <AppSidebar variant="inset" />
            <SidebarInset>
                <header className="flex h-16 shrink-0 items-center gap-2 px-4">
                    <SidebarTrigger className="-ml-1" />
                    <Separator orientation="vertical" className="mr-2 h-4" />
                    <h1 className="text-sm font-medium">{title}</h1>
                    <div className="ml-auto flex items-center gap-2">
                        <RelayBadge />
                        <NetworkBadge />
                    </div>
                </header>
                <div className="mx-auto flex w-full max-w-screen-xl flex-1 flex-col gap-4 p-4">
                    <Outlet />
                </div>
            </SidebarInset>
        </SidebarProvider>
    );
};
