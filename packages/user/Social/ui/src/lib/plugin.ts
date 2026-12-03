import { supervisor } from "@shared/lib/supervisor";

export const SOCIAL = "social";

/** A Favor `path_cash` the plugin runs in the same transaction. */
export type FavorPayment = {
    route: string;
    /** Raw units of the first hop's asset. */
    amount: string;
    /** Decimal tokens the payment must deliver. */
    minTokens: string;
    /** Raw units, for a one-hop path. */
    maxOwed: string;
};

const call = (method: string, params: unknown[]) =>
    supervisor.functionCall({ service: SOCIAL, intf: "api", method, params });

export const social = {
    createThread: (
        name: string,
        title: string,
        description: string,
        maxFee: string,
        favor?: FavorPayment,
    ) => call("createThread", [name, title, description, maxFee, favor]),
    post: (thread: string, body: string, maxFee: string, favor?: FavorPayment) =>
        call("post", [thread, body, maxFee, favor]),
    reply: (parent: bigint, body: string) => call("reply", [parent, body]),
    bid: (id: bigint, price: string, favor?: FavorPayment) =>
        call("bid", [id, price, favor]),
    collect: (amount: string) => call("collect", [amount]),
    /** `maxPrice` is decimal tokens. `link` must be an http(s) URL. */
    advertise: (
        post: bigint,
        text: string,
        link: string | null,
        maxPrice: string,
        favor?: FavorPayment,
    ) => call("advertise", [post, text, link ?? undefined, maxPrice, favor]),
    settle: (post: bigint) => call("settle", [post]),
    collectProceeds: (post: bigint) => call("collectProceeds", [post]),
    /** `amount` is decimal tokens, `minFavor` decimal units of the pool's asset. */
    cashOut: (owner: string, assetId: number, amount: string, minFavor: string) =>
        call("cashOut", [owner, assetId, amount, minFavor]),
    /** `route` and raw `minReturn` from Favor's `quoteTokenSell`. */
    cashOutRouted: (route: string, amount: string, minReturn: string) =>
        call("cashOutRouted", [route, amount, minReturn]),
};

/**
 * Settings only the social account can change. The signed-in user proposes
 * them on social's behalf, and they run once social's owner approves.
 */
export const socialAdmin = {
    setAdPrice: (minimum: string) =>
        supervisor.functionCall({
            service: SOCIAL,
            intf: "admin",
            method: "setAdPrice",
            params: [minimum],
        }),
    setAdTarget: (perHour: number) =>
        supervisor.functionCall({
            service: SOCIAL,
            intf: "admin",
            method: "setAdTarget",
            params: [perHour],
        }),
    removeAd: (post: bigint) =>
        supervisor.functionCall({
            service: SOCIAL,
            intf: "admin",
            method: "removeAd",
            params: [post],
        }),
    /** An empty `account` burns platform fees instead. */
    setFeeTo: (account: string) =>
        supervisor.functionCall({
            service: SOCIAL,
            intf: "admin",
            method: "setFeeTo",
            params: [account],
        }),
    setMinFee: (thread: string, fee: string) =>
        supervisor.functionCall({
            service: SOCIAL,
            intf: "admin",
            method: "setMinFee",
            params: [thread, fee],
        }),
    setReplyBid: (thread: string, price: string) =>
        supervisor.functionCall({
            service: SOCIAL,
            intf: "admin",
            method: "setReplyBid",
            params: [thread, price],
        }),
};

/** Runs a signed-in GraphQL query against Favor, through the social plugin. */
export async function favorGraphql<T>(query: string): Promise<T> {
    const result = (await supervisor.functionCall({
        service: SOCIAL,
        intf: "favorQuotes",
        method: "graphql",
        params: [query],
    })) as string;
    const response = JSON.parse(result) as {
        data: T;
        errors?: { message: string }[];
    };
    if (response.errors?.length) {
        throw new Error(response.errors[0].message);
    }
    return response.data;
}
