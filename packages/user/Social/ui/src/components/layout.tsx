import {
    Hash,
    House,
    Info,
    LogOut,
    MessagesSquare,
    MoreHorizontal,
    Settings,
    Users,
} from "lucide-react";
import { Link, NavLink, Outlet, useLocation } from "react-router-dom";

import { AppSettingsDialog } from "@/components/app-settings-dialog";
import { OutbidAlerts } from "@/components/outbid-alerts";
import { SetTokenDialog } from "@/components/set-token-dialog";
import { WalletButton } from "@/components/wallet-button";
import { useFavorPricing, useUserFavorAssets } from "@/hooks/use-favor-pricing";
import { useMode } from "@/hooks/use-mode";
import { useConfig } from "@/hooks/use-social";

import { Avatar } from "@shared/components/avatar";
import { useConnectAccount } from "@shared/hooks/use-connect-account";
import { useCurrentUser } from "@shared/hooks/use-current-user";
import { useLogout } from "@shared/hooks/use-logout";
import { cn } from "@shared/lib/utils";
import { Button } from "@shared/shadcn/ui/button";
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuLabel,
    DropdownMenuSeparator,
    DropdownMenuTrigger,
} from "@shared/shadcn/ui/dropdown-menu";
import {
    Select,
    SelectContent,
    SelectItem,
    SelectTrigger,
    SelectValue,
} from "@shared/shadcn/ui/select";

const TOKENS = "tokens";

/**
 * What prices are shown and paid in. The app's own token comes first; then
 * the Favor assets the user has a line or balance in. Picking one of those is
 * Favor mode.
 */
function CurrencySelect({ className }: { className?: string }) {
    const { currencyId, setCurrencyId } = useMode();
    const assets = useUserFavorAssets({ always: true });
    const chosen = assets.data?.find((a) => a.id === currencyId);
    return (
        <Select
            value={currencyId === null ? TOKENS : String(currencyId)}
            onValueChange={(value) => setCurrencyId(value === TOKENS ? null : Number(value))}
        >
            <SelectTrigger
                size="sm"
                className={cn("rounded-full", className)}
                aria-label="Show prices in"
            >
                <SelectValue>
                    {currencyId === null ? "Tokens" : (chosen?.symbol.toUpperCase() ?? "…")}
                </SelectValue>
            </SelectTrigger>
            <SelectContent>
                <SelectItem value={TOKENS}>Tokens</SelectItem>
                {assets.data?.map((asset) => (
                    <SelectItem key={asset.id} value={String(asset.id)}>
                        {asset.symbol.toUpperCase()}
                    </SelectItem>
                ))}
            </SelectContent>
        </Select>
    );
}

function FavorNotice() {
    const { mode } = useMode();
    const { pricing, error, isLoading } = useFavorPricing();
    const { data: user } = useCurrentUser();
    if (mode !== "favor") return null;
    const message = !user
        ? "Sign in to price things in your Favor currency."
        : error
          ? `Favor prices are unavailable: ${error} Prices are shown in tokens.`
          : isLoading
            ? "Getting Favor prices…"
            : pricing && !pricing.canPayWithFavor
              ? "Prices are quoted from your own pool. Favor can't sell you your own tokens, so you pay with the tokens you hold."
              : null;
    if (!message) return null;
    return <p className="bg-muted text-muted-foreground px-4 py-2 text-sm">{message}</p>;
}

function NotSetUp() {
    const { data: config } = useConfig();
    if (!config || config.tokenId !== null) return null;
    return (
        <div className="bg-destructive/10 text-destructive flex items-center justify-between gap-3 px-4 py-2 text-sm">
            <span>Social has no token yet, so nothing can be posted or bid on.</span>
            <SetTokenDialog />
        </div>
    );
}

function SignInButton({ className }: { className?: string }) {
    const location = useLocation();
    const { mutate: login, isPending } = useConnectAccount();
    return (
        <Button
            size="sm"
            className={cn("rounded-full font-bold", className)}
            disabled={isPending}
            onClick={() =>
                login({
                    enabled: true,
                    returnPath: `${location.pathname}${location.search}${location.hash}`,
                })
            }
        >
            Sign in
        </Button>
    );
}

function AccountMenu({ user, compact = false }: { user: string; compact?: boolean }) {
    const location = useLocation();
    const { mutateAsync: login, isPending: isSwitching } = useConnectAccount();
    const { mutateAsync: logout, isPending: isLoggingOut } = useLogout();

    const onSwitchAccount = async () => {
        await login({
            enabled: true,
            returnPath: `${location.pathname}${location.search}${location.hash}`,
        });
    };

    const onLogout = async () => {
        await logout();
        window.location.replace("/");
    };

    return (
        <DropdownMenu>
            <DropdownMenuTrigger asChild>
                {compact ? (
                    <button
                        type="button"
                        aria-label={`Account menu (${user})`}
                        className="hover:bg-muted flex items-center rounded-full p-0.5 transition-colors"
                    >
                        <Avatar account={user} className="size-8" />
                    </button>
                ) : (
                    <button
                        type="button"
                        aria-label={`Account menu (${user})`}
                        className="hover:bg-muted flex w-full items-center gap-3 rounded-full p-2 text-left transition-colors xl:pr-4"
                    >
                        <Avatar account={user} className="size-10 shrink-0" />
                        <span className="hidden min-w-0 flex-1 truncate font-bold xl:inline">
                            {user}
                        </span>
                        <MoreHorizontal className="text-muted-foreground hidden size-4 shrink-0 xl:inline" />
                    </button>
                )}
            </DropdownMenuTrigger>
            <DropdownMenuContent
                side={compact ? "bottom" : "top"}
                align="start"
                sideOffset={6}
                className="min-w-48 rounded-xl"
            >
                <DropdownMenuLabel className="truncate font-semibold">
                    @{user}
                </DropdownMenuLabel>
                <DropdownMenuSeparator />
                <DropdownMenuItem
                    disabled={isSwitching || isLoggingOut}
                    onClick={onSwitchAccount}
                >
                    <Users className="size-4" />
                    Switch account
                </DropdownMenuItem>
                <DropdownMenuItem
                    disabled={isSwitching || isLoggingOut}
                    onClick={onLogout}
                >
                    <LogOut className="size-4" />
                    Log out
                </DropdownMenuItem>
            </DropdownMenuContent>
        </DropdownMenu>
    );
}

const NAV = [
    { to: "/", label: "Home", icon: House, end: true },
    { to: "/threads", label: "Threads", icon: Hash, end: false },
    { to: "/about", label: "About", icon: Info, end: false },
];

/** Desktop: a column of big nav items, icon-only until `xl`, as on X. */
function SideNav() {
    const { data: user } = useCurrentUser();
    const item =
        "hover:bg-muted flex items-center gap-4 rounded-full p-3 text-xl transition-colors xl:pr-6";
    return (
        <header className="sticky top-0 hidden h-screen w-[88px] shrink-0 flex-col items-end px-2 py-1 lg:flex xl:w-[275px] xl:items-stretch">
            <div className="flex h-full flex-col items-center xl:items-stretch">
                <Link
                    to="/"
                    aria-label="Social"
                    className="hover:bg-muted mb-1 flex w-fit items-center gap-3 rounded-full p-3 transition-colors"
                >
                    <MessagesSquare className="size-7" />
                    <span className="hidden text-xl font-bold xl:inline">Social</span>
                </Link>
                <nav className="flex flex-col items-center gap-1 xl:items-stretch">
                    {NAV.map(({ to, label, icon: Icon, end }) => (
                        <NavLink
                            key={to}
                            to={to}
                            end={end}
                            aria-label={label}
                            className={({ isActive }) =>
                                cn(item, "w-fit", isActive ? "font-bold" : "font-normal")
                            }
                        >
                            {({ isActive }) => (
                                <>
                                    <Icon className="size-7" strokeWidth={isActive ? 2.5 : 1.75} />
                                    <span className="hidden xl:inline">{label}</span>
                                </>
                            )}
                        </NavLink>
                    ))}
                    <AppSettingsDialog
                        trigger={
                            <button type="button" aria-label="Settings" className={cn(item, "w-fit")}>
                                <Settings className="size-7" strokeWidth={1.75} />
                                <span className="hidden xl:inline">Settings</span>
                            </button>
                        }
                    />
                </nav>
                <div className="mt-auto py-3">
                    {user ? (
                        <AccountMenu user={user} />
                    ) : (
                        <SignInButton className="h-11 px-5 text-base" />
                    )}
                </div>
            </div>
        </header>
    );
}

/** Desktop: currency and wallet, sticky on the right, as X's side column. */
function RightRail() {
    return (
        <aside className="sticky top-0 hidden h-screen w-[290px] shrink-0 flex-col gap-4 px-6 py-3 lg:flex xl:w-[350px]">
            <div className="flex flex-col gap-3 rounded-2xl border p-4">
                <h2 className="text-xl font-bold">Wallet</h2>
                <div className="flex flex-wrap items-center gap-2">
                    <WalletButton />
                    <CurrencySelect className="w-28" />
                </div>
                <p className="text-muted-foreground text-sm">
                    Prices show in the currency you pick. Tokens are the app's own.
                </p>
            </div>
            <div className="flex flex-col gap-2 rounded-2xl border p-4">
                <h2 className="text-xl font-bold">How it works</h2>
                <p className="text-muted-foreground text-sm">
                    Every post is up for auction for a week. Whoever holds it at the end wins
                    its NFT, and the ad money it earns.
                </p>
                <Link to="/about" className="text-primary text-sm font-medium hover:underline">
                    About auctions
                </Link>
            </div>
        </aside>
    );
}

/** Phones and tablets: account, logo, then currency and wallet. */
function TopBar() {
    const { data: user } = useCurrentUser();
    return (
        <div className="bg-background/85 sticky top-0 z-20 flex h-[53px] items-center gap-2 border-b px-3 backdrop-blur-md lg:hidden">
            <div className="flex w-20 shrink-0 items-center">
                {user ? (
                    <AccountMenu user={user} compact />
                ) : (
                    <SignInButton className="h-8 px-3" />
                )}
            </div>
            <Link to="/" aria-label="Social" className="flex flex-1 justify-center">
                <MessagesSquare className="size-6" />
            </Link>
            <div className="flex shrink-0 items-center justify-end gap-1.5">
                <CurrencySelect className="h-8 w-[88px] px-2.5" />
                <WalletButton compact />
            </div>
        </div>
    );
}

/** Phones and tablets: the nav, fixed to the bottom. */
function BottomNav() {
    const tab =
        "text-muted-foreground flex flex-1 items-center justify-center py-3 transition-colors";
    return (
        <nav className="bg-background/90 fixed inset-x-0 bottom-0 z-20 flex border-t pb-[env(safe-area-inset-bottom)] backdrop-blur-md lg:hidden">
            {NAV.map(({ to, label, icon: Icon, end }) => (
                <NavLink
                    key={to}
                    to={to}
                    end={end}
                    aria-label={label}
                    className={({ isActive }) => cn(tab, isActive && "text-foreground")}
                >
                    {({ isActive }) => (
                        <Icon className="size-[26px]" strokeWidth={isActive ? 2.5 : 1.75} />
                    )}
                </NavLink>
            ))}
            <AppSettingsDialog
                trigger={
                    <button type="button" aria-label="Settings" className={tab}>
                        <Settings className="size-[26px]" strokeWidth={1.75} />
                    </button>
                }
            />
        </nav>
    );
}

export function Layout() {
    return (
        <div className="flex min-h-screen justify-center">
            <SideNav />
            <main className="min-h-screen w-full max-w-[600px] min-w-0 pb-[calc(3.5rem+env(safe-area-inset-bottom))] sm:border-x lg:pb-0">
                <TopBar />
                <NotSetUp />
                <FavorNotice />
                <Outlet />
            </main>
            <RightRail />
            <BottomNav />
            <OutbidAlerts />
        </div>
    );
}
