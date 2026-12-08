import { serialize } from "@/serialize";
import {
    TEST_ORIGIN,
    createTestSupervisor,
    mockAppCallArgs,
    mockParentReplies,
} from "@/test/supervisor-test-harness";
import { CALL_SENTINEL, createAppPlugin } from "@/test/test-plugin";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./plugin/plugin-loader", () => ({
    PluginLoader: class {
        trackPlugins() {}
        async processPlugins() {}
        async awaitReady() {}
    },
}));

vi.mock("./utils", () => ({
    networkNamePromise: Promise.resolve("network"),
    networkName: "network",
    isEmbedded: false,
    setQueryToken: vi.fn(),
    serviceFromOrigin: () => "homepage",
    parser: () => Promise.resolve({ parse: () => ({}) }),
    assert: (condition: unknown, errorMessage: string) => {
        if (!condition) {
            throw new Error(errorMessage);
        }
    },
    wasmFromUrl: vi.fn(),
}));

describe("Supervisor instantiation", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        window.location.href = TEST_ORIGIN;
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    it("does not instantiate plugins this entry's preload did not reach", async () => {
        const replies = mockParentReplies();
        const stale = createAppPlugin({ service: "stale", plugin: "plugin" });
        const instantiate = vi.spyOn(stale, "instantiate");
        const supervisor = createTestSupervisor(() => [], [stale]);

        await serialize(() =>
            supervisor.entry(TEST_ORIGIN, "id", mockAppCallArgs()),
        );

        expect(replies.get("id")).toBe(CALL_SENTINEL);
        expect(instantiate).not.toHaveBeenCalled();
    });
});
