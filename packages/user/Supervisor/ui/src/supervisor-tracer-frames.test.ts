import { serialize } from "@/serialize";
import { Supervisor } from "@/supervisor";
import {
    TEST_ORIGIN,
    createTestSupervisor,
    mockAppCallArgs,
    mockAppPluginId,
    mockParentReplies,
} from "@/test/supervisor-test-harness";
import { TestPlugin } from "@/test/test-plugin";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { getCallArgs } from "@psibase/common-lib/messaging/function-call-request";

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

const INNER = { service: "inner", plugin: "plugin" };

// Stands in for a tracer-wrapped plugin: pushes its own frame around `body`.
function tracedPlugin(
    supervisor: Supervisor,
    id: { service: string; plugin: string },
    body: () => unknown,
): TestPlugin {
    const plugin = new TestPlugin(id, {
        call: () => {
            supervisor.pushTracerFrame(id.service);
            const ret = body();
            supervisor.popTracerFrame();
            return ret;
        },
    });
    plugin.stackManagedByTracer = true;
    return plugin;
}

describe("Supervisor tracer frames", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        window.location.href = TEST_ORIGIN;
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    it("does not push a second frame for a traced plugin", async () => {
        mockParentReplies();
        let stack: string[] = [];
        const supervisor = createTestSupervisor((s) => [
            tracedPlugin(s, mockAppPluginId(), () => {
                stack = s.getServiceStack();
            }),
        ]);

        await serialize(() =>
            supervisor.entry(TEST_ORIGIN, "id", mockAppCallArgs()),
        );

        expect(stack.filter((service) => service === "mock")).toHaveLength(1);
    });

    it("unwinds a traced frame left behind by a throw", async () => {
        mockParentReplies();
        let before: string[] = [];
        let after: string[] = [];
        const supervisor = createTestSupervisor((s) => [
            tracedPlugin(s, mockAppPluginId(), () => {
                before = s.getServiceStack();
                try {
                    s.call(
                        getCallArgs(INNER.service, INNER.plugin, "api", "fail", []),
                    );
                } catch {
                    // A caller that recovers keeps running on the same stack.
                }
                after = s.getServiceStack();
            }),
            tracedPlugin(s, INNER, () => {
                throw new Error("inner failed before its tracer popped");
            }),
        ]);

        await serialize(() =>
            supervisor.entry(TEST_ORIGIN, "id", mockAppCallArgs()),
        );

        expect(before).toContain("mock");
        expect(after).toEqual(before);
    });
});
