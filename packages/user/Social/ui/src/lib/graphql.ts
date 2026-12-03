import { z } from "zod";

import { graphql } from "@shared/lib/graphql";

/** GraphQL u64s arrive as numbers or strings. */
const zRaw = z.union([z.string(), z.number()]).transform((v) => BigInt(v));
const zTime = z
    .union([z.string(), z.number()])
    .transform((v) => (typeof v === "number" ? v * 1000 : Date.parse(v)));

export const zThread = z.object({
    name: z.string(),
    title: z.string(),
    description: z.string(),
    creator: z.string(),
    postCount: zRaw,
    createdAt: zTime,
});
export type Thread = z.infer<typeof zThread>;

export const zAd = z.object({
    advertiser: z.string(),
    text: z.string(),
    link: z.string().nullable(),
    bid: zRaw,
    /** CONTEST: outbid at 110% for a minute. LIVE: running. EXPIRED: slot free. */
    state: z.enum(["CONTEST", "LIVE", "EXPIRED"]),
    contestEndsAt: zTime,
    liveUntil: zTime,
    nextBid: zRaw.nullable(),
});
export type Ad = z.infer<typeof zAd>;

export const zPost = z.object({
    id: zRaw,
    thread: z.string(),
    parent: zRaw,
    author: z.string(),
    body: z.string(),
    createdAt: zTime,
    price: zRaw,
    holder: z.string(),
    bids: z.number(),
    replies: z.number(),
    /** Null once the auction has closed or the price is too high to bid on. */
    nextBid: zRaw.nullable(),
    auctionEndsAt: zTime,
    auctionOpen: z.boolean(),
    /** Who holds the post's NFT, once the auction is settled. */
    owner: z.string().nullable(),
    nftId: z.number().nullable(),
    ad: zAd.nullable(),
});
export type Post = z.infer<typeof zPost>;

/** FINISHED only applies to root feeds: posts whose auction has closed. */
export type Sort = "TRENDING" | "LATEST" | "FINISHED";

export type Page<T> = {
    items: T[];
    endCursor: string | null;
    hasNextPage: boolean;
};

const THREAD_FIELDS = "name title description creator postCount createdAt";
const POST_FIELDS =
    "id thread parent author body createdAt price holder bids replies nextBid " +
    "auctionEndsAt auctionOpen owner nftId " +
    "ad { advertiser text link bid state contestEndsAt liveUntil nextBid }";

const zConnection = <T extends z.ZodTypeAny>(node: T) =>
    z.object({
        edges: z.array(z.object({ cursor: z.string(), node })),
        pageInfo: z.object({ hasNextPage: z.boolean() }),
    });

function toPage<T>(conn: {
    edges: { cursor: string; node: T }[];
    pageInfo: { hasNextPage: boolean };
}): Page<T> {
    return {
        items: conn.edges.map((e) => e.node),
        endCursor: conn.edges.at(-1)?.cursor ?? null,
        hasNextPage: conn.pageInfo.hasNextPage,
    };
}

const str = (value: string) => JSON.stringify(value);

export type Config = {
    tokenId: number | null;
    precision: number;
    threadFee: bigint;
    /** Where platform fees go. Null burns them. */
    feeTo: string | null;
};

export async function fetchConfig(): Promise<Config> {
    const data = await graphql<unknown>(
        `{ config { tokenId precision threadFee feeTo } }`,
    );
    const { config } = z
        .object({
            config: z.object({
                tokenId: z.number().nullable(),
                precision: z.number().nullable(),
                threadFee: zRaw,
                feeTo: z.string().nullable(),
            }),
        })
        .parse(data);
    return {
        tokenId: config.tokenId,
        precision: config.precision ?? 4,
        threadFee: config.threadFee,
        feeTo: config.feeTo,
    };
}

export async function fetchThreads(): Promise<Thread[]> {
    const data = await graphql<unknown>(
        `{ threads(first: 200) { edges { cursor node { ${THREAD_FIELDS} } } pageInfo { hasNextPage } } }`,
    );
    return toPage(
        z.object({ threads: zConnection(zThread) }).parse(data).threads,
    ).items;
}

export async function fetchThread(name: string): Promise<Thread | null> {
    const data = await graphql<unknown>(
        `{ thread(name: ${str(name)}) { ${THREAD_FIELDS} } }`,
    );
    return z.object({ thread: zThread.nullable() }).parse(data).thread;
}

export async function fetchPostingFee(thread: string): Promise<bigint> {
    const data = await graphql<unknown>(
        `{ postingFee(thread: ${str(thread)}) }`,
    );
    return z.object({ postingFee: zRaw }).parse(data).postingFee;
}

export type ThreadFee = {
    /** Raw units the next post pays. */
    current: bigint;
    /** Raw units the fee never decays below. */
    minimum: bigint;
    /** Posts per window before the fee rises. */
    target: number;
    windowSeconds: number;
    increasePpm: number;
    decreasePpm: number;
    /** Raw units the first bid on a reply pays, as set. 0 means 1 raw unit. */
    replyBid: bigint;
};

export async function fetchThreadFee(thread: string): Promise<ThreadFee | null> {
    const data = await graphql<unknown>(
        `{ threadFee(thread: ${str(thread)}) { current minimum target windowSeconds increasePpm decreasePpm replyBid } }`,
    );
    return z
        .object({
            threadFee: z
                .object({
                    current: zRaw,
                    minimum: zRaw,
                    target: z.number(),
                    windowSeconds: z.number(),
                    increasePpm: z.number(),
                    decreasePpm: z.number(),
                    replyBid: zRaw,
                })
                .nullable(),
        })
        .parse(data).threadFee;
}

export async function fetchPost(id: bigint): Promise<Post | null> {
    const data = await graphql<unknown>(`{ post(id: ${id}) { ${POST_FIELDS} } }`);
    return z.object({ post: zPost.nullable() }).parse(data).post;
}

export async function fetchPosts(p: {
    thread?: string;
    sort: Sort;
    after?: string | null;
}): Promise<Page<Post>> {
    const args = [
        p.thread ? `thread: ${str(p.thread)}` : "",
        `sort: ${p.sort}`,
        "first: 20",
        p.after ? `after: ${str(p.after)}` : "",
    ]
        .filter(Boolean)
        .join(", ");
    const data = await graphql<unknown>(
        `{ posts(${args}) { edges { cursor node { ${POST_FIELDS} } } pageInfo { hasNextPage } } }`,
    );
    return toPage(z.object({ posts: zConnection(zPost) }).parse(data).posts);
}

export async function fetchReplies(p: {
    parent: bigint;
    sort: Sort;
    after?: string | null;
}): Promise<Page<Post>> {
    const after = p.after ? `, after: ${str(p.after)}` : "";
    const data = await graphql<unknown>(
        `{ replies(parent: ${p.parent}, sort: ${p.sort}, first: 20${after}) { edges { cursor node { ${POST_FIELDS} } } pageInfo { hasNextPage } } }`,
    );
    return toPage(z.object({ replies: zConnection(zPost) }).parse(data).replies);
}

/** Raw units of ad proceeds `id`'s NFT holder can collect. */
export async function fetchEarned(id: bigint): Promise<bigint> {
    const data = await graphql<unknown>(`{ post(id: ${id}) { earned } }`);
    return (
        z.object({ post: z.object({ earned: zRaw }).nullable() }).parse(data).post?.earned ?? 0n
    );
}

export type AdSettings = {
    /** Raw units that open an ad contest right now. */
    price: bigint;
    minimum: bigint;
    targetPerHour: number;
};

export async function fetchAdSettings(): Promise<AdSettings> {
    const data = await graphql<unknown>(`{ adSettings { price minimum targetPerHour } }`);
    return z
        .object({
            adSettings: z.object({ price: zRaw, minimum: zRaw, targetPerHour: z.number() }),
        })
        .parse(data).adSettings;
}

export type Outbid = {
    /** The event's row id. Only ever increases, so it orders outbids. */
    cursor: bigint;
    /** The post. */
    id: bigint;
    bidder: string;
    price: bigint;
    /** What came back to the user. */
    refund: bigint;
};

/** The latest times `user` was outbid, oldest first. */
export async function fetchOutbids(user: string): Promise<Outbid[]> {
    const data = await graphql<unknown>(
        `{ outbids(user: ${str(user)}, last: 20) { edges { cursor node { id bidder price refund } } } }`,
    );
    return z
        .object({
            outbids: z.object({
                edges: z
                    .object({
                        cursor: z.string(),
                        node: z.object({
                            id: zRaw,
                            bidder: z.string(),
                            price: zRaw,
                            refund: zRaw,
                        }),
                    })
                    .array(),
            }),
        })
        .parse(data)
        .outbids.edges.map((e) => ({ cursor: BigInt(e.cursor), ...e.node }));
}

export async function fetchWallet(
    user: string,
): Promise<{ balance: bigint; owed: bigint }> {
    const data = await graphql<unknown>(
        `{ balance(user: ${str(user)}) owed(user: ${str(user)}) }`,
    );
    return z.object({ balance: zRaw, owed: zRaw }).parse(data);
}
