import { describe, expect, it } from "vitest";

import { ReadWriteLock } from "./serialize";

describe("ReadWriteLock", () => {
    it("runs shared readers concurrently up to maxShared", async () => {
        const lock = new ReadWriteLock(2);
        let active = 0;
        let maxObserved = 0;
        const resolvers: Array<() => void> = [];

        const makeReader = () =>
            lock.runShared(async () => {
                active++;
                maxObserved = Math.max(maxObserved, active);
                await new Promise<void>((r) => resolvers.push(r));
                active--;
            });

        const p1 = makeReader();
        const p2 = makeReader();
        const p3 = makeReader();
        await Promise.resolve();

        expect(active).toBe(2);
        expect(maxObserved).toBe(2);
        expect(resolvers).toHaveLength(2);

        resolvers.shift()!();
        await p1;
        await Promise.resolve();
        expect(active).toBe(2);
        expect(resolvers).toHaveLength(2);

        resolvers.shift()!();
        resolvers.shift()!();
        await Promise.all([p2, p3]);
        expect(active).toBe(0);
    });

    it("enforces writer exclusivity and prevents reader starvation of waiting writers", async () => {
        const lock = new ReadWriteLock(4);
        const order: string[] = [];
        let releaseR1!: () => void;
        let releaseW!: () => void;

        const r1 = lock.runShared(async () => {
            order.push("r1-start");
            await new Promise<void>((r) => (releaseR1 = r));
            order.push("r1-end");
        });
        await Promise.resolve();

        const w = lock.runExclusive(async () => {
            order.push("w-start");
            await new Promise<void>((r) => (releaseW = r));
            order.push("w-end");
        });
        // r2 arrives after writer w is queued, so it must wait until w finishes.
        const r2 = lock.runShared(async () => {
            order.push("r2-start");
        });
        await Promise.resolve();
        expect(order).toEqual(["r1-start"]);

        releaseR1();
        await r1;
        await Promise.resolve();
        expect(order).toEqual(["r1-start", "r1-end", "w-start"]);

        releaseW();
        await Promise.all([w, r2]);
        expect(order).toEqual([
            "r1-start",
            "r1-end",
            "w-start",
            "w-end",
            "r2-start",
        ]);
    });
});
