import { supervisor } from "@shared/lib/supervisor";

export type BridgeAction = {
    sender: string;
    service: string;
    method: string;
    data: unknown;
};

const here = () =>
    `${window.location.pathname}${window.location.search}${window.location.hash}`;

/// One transaction of user actions, sent by the connected account through the bridge plugin.
export const submitActions = (actions: BridgeAction[]) =>
    supervisor.functionCall(
        {
            service: "btcbridge",
            intf: "api",
            method: "submit",
            params: [JSON.stringify(actions)],
        },
        { enabled: true, returnPath: here() },
    );

/// Administration, proposed on behalf of `signhash`, `btcbridge` or `btcrelay` by the connected account.
export const callAdmin = (method: string, params: unknown[]) =>
    supervisor.functionCall(
        { service: "btcbridge", intf: "admin", method, params },
        { enabled: true, returnPath: here() },
    );
