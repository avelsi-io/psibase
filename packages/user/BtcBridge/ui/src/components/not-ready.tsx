import { Link } from "react-router-dom";

import { useBridge } from "@/hooks/use-bridge";

import { Button } from "@shared/shadcn/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@shared/shadcn/ui/card";
import { Skeleton } from "@shared/shadcn/ui/skeleton";

/// What a page shows until the bridge has a policy, a relay and a token.
export function NotReady() {
    const { snapshot } = useBridge();
    if (snapshot.isPending) return <Skeleton className="h-48 w-full" />;
    return (
        <Card>
            <CardHeader>
                <CardTitle>{snapshot.isError ? "BTC Bridge is unavailable" : "BTC Bridge is not set up yet"}</CardTitle>
                <CardDescription>
                    {snapshot.isError
                        ? snapshot.error.message
                        : "Its custody keys, Bitcoin relay and policy have not been initialized on this network."}
                </CardDescription>
            </CardHeader>
            {!snapshot.isError && (
                <CardContent>
                    <Button asChild variant="outline">
                        <Link to="/admin">Open administration</Link>
                    </Button>
                </CardContent>
            )}
        </Card>
    );
}
