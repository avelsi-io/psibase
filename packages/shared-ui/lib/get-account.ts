import { z } from "zod";

import { zAccountNumber } from "@shared/lib/schemas/account";
import { supervisor } from "@shared/lib/supervisor";

export const zGetAccountReturn = z
    .object({
        accountNum: z.string(),
        authService: z.string(),
    })
    .optional();

/**
 * Looks up an account on the network.
 *
 * Resolves to `undefined` only when the account does not exist (a malformed
 * name cannot exist, so it also resolves to `undefined`). Any failure to
 * perform the lookup — supervisor/plugin errors, network or query errors, an
 * unexpected response — is thrown, so callers do not mistake it for "not
 * found".
 */
export const getAccount = async (
    accountName: string,
): Promise<z.infer<typeof zGetAccountReturn>> => {
    if (!zAccountNumber.safeParse(accountName).success) return undefined;

    return zGetAccountReturn.parse(
        await supervisor.functionCall({
            method: "getAccount",
            params: [accountName],
            service: "accounts",
            plugin: "query",
            intf: "api",
        }),
    );
};

export const zAccountNameStatus = z.enum(["Available", "Taken", "Invalid"]);

export const isAccountAvailable = async (
    accountName: string,
): Promise<z.infer<typeof zAccountNameStatus>> => {
    try {
        const account = await getAccount(accountName);
        return zAccountNameStatus.parse(account ? "Taken" : "Available");
    } catch (e) {
        console.error(e);
        return zAccountNameStatus.parse("Invalid");
    }
};
