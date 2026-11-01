import { useConnectAccount } from "@shared/hooks/use-connect-account";
import { Button } from "@shared/shadcn/ui/button";

export const SignInAccountButton = ({
    variant = "default",
}: {
    variant?: "default" | "outline";
}) => {
    const { mutate: signIn, isPending } = useConnectAccount({
        onError: (error) => console.error("Sign in failed:", error),
    });

    return (
        <Button
            type="button"
            variant={variant}
            disabled={isPending}
            onClick={() => signIn()}
        >
            Sign in with your account
        </Button>
    );
};
