import { z } from "zod";

import { zAccountNumber } from "@shared/lib/schemas/account";
import { supervisor } from "@shared/lib/supervisor";

export const zGetAccountReturn = z
    .object({
        accountNum: z.string(),
        authService: z.string(),
    })
    .optional();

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
