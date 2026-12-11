import type * as React from "react";

import {
    ArrowLeftRight,
    Blocks,
    Coins,
    FileStack,
    ListOrdered,
    MapPin,
    Settings,
    ShieldCheck,
    Wallet,
} from "lucide-react";
import { Link, NavLink, useLocation } from "react-router-dom";

import { siblingUrl } from "@psibase/common-lib";

import { NetworkLogo } from "@shared/components/network-logo";
import { UserSidebarNavFooter } from "@shared/components/user-sidebar-nav-footer";
import {
    Sidebar,
    SidebarContent,
    SidebarFooter,
    SidebarGroup,
    SidebarGroupLabel,
    SidebarHeader,
    SidebarMenu,
    SidebarMenuButton,
    SidebarMenuItem,
    SidebarRail,
} from "@shared/shadcn/ui/sidebar";

type Item = { to: string; label: string; icon: React.ElementType; active?: RegExp };

const bridgeItems: Item[] = [
    { to: "/", label: "Deposit & withdraw", icon: ArrowLeftRight, active: /^\/$/ },
];
const explorerItems: Item[] = [
    { to: "/explore/batches", label: "Transactions", icon: FileStack, active: /^\/explore\/batch/ },
    { to: "/explore/withdrawals", label: "Withdrawals", icon: ListOrdered },
    { to: "/explore/deposits", label: "Deposits", icon: Coins },
    { to: "/explore/utxos", label: "Custody UTXOs", icon: Blocks },
    { to: "/explore/addresses", label: "Deposit addresses", icon: MapPin },
];
const operateItems: Item[] = [
    { to: "/admin", label: "Administration", icon: ShieldCheck },
    { to: "/settings", label: "Settings", icon: Settings },
];

function NavGroup({ label, items }: { label: string; items: Item[] }) {
    const location = useLocation();
    return (
        <SidebarGroup>
            <SidebarGroupLabel>{label}</SidebarGroupLabel>
            <SidebarMenu>
                {items.map(({ to, label, icon: Icon, active }) => (
                    <SidebarMenuItem key={to}>
                        <SidebarMenuButton
                            asChild
                            tooltip={label}
                            isActive={(active ?? new RegExp(`^${to}`)).test(location.pathname)}
                        >
                            <NavLink to={to} end>
                                <Icon />
                                <span>{label}</span>
                            </NavLink>
                        </SidebarMenuButton>
                    </SidebarMenuItem>
                ))}
            </SidebarMenu>
        </SidebarGroup>
    );
}

export function AppSidebar(props: React.ComponentProps<typeof Sidebar>) {
    return (
        <Sidebar collapsible="icon" {...props}>
            <SidebarHeader>
                <Link to={siblingUrl()}>
                    <SidebarMenuButton size="lg" asChild>
                        <NetworkLogo />
                    </SidebarMenuButton>
                </Link>
            </SidebarHeader>
            <SidebarContent>
                <NavGroup label="BTC Bridge" items={bridgeItems} />
                <NavGroup label="Explorer" items={explorerItems} />
                <NavGroup label="Operate" items={operateItems} />
                <SidebarGroup className="mt-auto">
                    <SidebarMenu>
                        <SidebarMenuItem>
                            <SidebarMenuButton asChild tooltip="Wallet">
                                <a href={siblingUrl(null, "homepage", "/tokens")} target="_blank" rel="noopener">
                                    <Wallet />
                                    <span>Open wallet</span>
                                </a>
                            </SidebarMenuButton>
                        </SidebarMenuItem>
                    </SidebarMenu>
                </SidebarGroup>
            </SidebarContent>
            <SidebarFooter>
                <UserSidebarNavFooter />
            </SidebarFooter>
            <SidebarRail />
        </Sidebar>
    );
}
