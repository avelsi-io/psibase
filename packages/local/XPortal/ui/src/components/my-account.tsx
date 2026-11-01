import { PageContainer } from "@shared/components/page-container";

import type { AccountMe } from "../lib/portal-api";
import { BuyResources } from "./buy-resources";

const Field = ({ label, value }: { label: string; value: string }) => (
    <div>
        <div className="text-muted-foreground text-xs">{label}</div>
        <p className="text-sm">{value}</p>
    </div>
);

export const MyAccount = ({ account }: { account: AccountMe }) => (
    <PageContainer className="space-y-6">
        <h2 className="text-lg font-medium">My account</h2>
        <div className="flex flex-col gap-3">
            <Field label="Account" value={account.account} />
            <Field
                label="X"
                value={account.x_handle ? `@${account.x_handle}` : "None"}
            />
            <Field label="Resources" value={account.psi_resources} />
        </div>
        <BuyResources />
    </PageContainer>
);
