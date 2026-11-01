import { PageContainer } from "@shared/components/page-container";
import { Button } from "@shared/shadcn/ui/button";

import { SignInAccountButton } from "./sign-in-account";

export const SignInStep = () => (
    <PageContainer className="space-y-6">
        <h2 className="text-lg font-medium">Sign in</h2>
        <div className="flex justify-end gap-3">
            <SignInAccountButton variant="outline" />
            <Button asChild>
                <a href="/auth/x/start">Sign in with X</a>
            </Button>
        </div>
    </PageContainer>
);
