import { Composites } from "@/plugin/composites";
import { serialize } from "@/serialize";
import { Supervisor } from "@/supervisor";
import {
    TEST_ORIGIN,
    createTestSupervisor,
    mockAppCallArgs,
    mockAppPluginId,
    mockParentReplies,
} from "@/test/supervisor-test-harness";
import { CALL_SENTINEL, TestPlugin } from "@/test/test-plugin";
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

const LEAF = { service: "host", plugin: "callstack" };

// Stands in for the composite's host:callstack member.
function callstackLeaf(frames: string[]): TestPlugin {
    return new TestPlugin(LEAF, {
        call: (intf, method, params) => {
            if (intf === "write" && method === "push") {
                frames.push(params[0] as string);
            } else if (intf === "write" && method === "pop") {
                frames.pop();
            } else if (intf === "unwind" && method === "depth") {
                return frames.length;
            } else if (intf === "unwind" && method === "truncate") {
                frames.length = Math.min(frames.length, params[0] as number);
            } else {
                throw new Error(
                    `Unexpected leaf call ${intf ?? ""}->${method}`,
                );
            }
        },
    });
}

function composeWithLeaf(supervisor: Supervisor): void {
    const { composites } = supervisor as unknown as { composites: Composites };
    vi.spyOn(composites, "attach").mockResolvedValue([LEAF, mockAppPluginId()]);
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

    it("keeps a call's frame until its promise settles", async () => {
        const replies = mockParentReplies();
        let during: string[] = [];
        let after: string[] = [];
        const supervisor = createTestSupervisor((s) => [
            new TestPlugin(mockAppPluginId(), {
                call: () =>
                    s
                        .call(
                            getCallArgs(
                                INNER.service,
                                INNER.plugin,
                                "api",
                                "get",
                                [],
                            ),
                        )
                        .then(() => {
                            after = s.getServiceStack();
                            return CALL_SENTINEL;
                        }),
            }),
            new TestPlugin(INNER, {
                call: async () => {
                    await Promise.resolve();
                    during = s.getServiceStack();
                },
            }),
        ]);

        await serialize(() =>
            supervisor.entry(TEST_ORIGIN, "id", mockAppCallArgs()),
        );

        expect(during).toContain("inner");
        expect(after).not.toContain("inner");
        expect(replies.get("id")).toBe(CALL_SENTINEL);
    });

    it("unwinds a call's frame when its promise rejects", async () => {
        mockParentReplies();
        let before: string[] = [];
        let after: string[] = [];
        const supervisor = createTestSupervisor((s) => [
            new TestPlugin(mockAppPluginId(), {
                call: () => {
                    before = s.getServiceStack();
                    return s
                        .call(
                            getCallArgs(
                                INNER.service,
                                INNER.plugin,
                                "api",
                                "fail",
                                [],
                            ),
                        )
                        .catch(() => {
                            after = s.getServiceStack();
                        });
                },
            }),
            new TestPlugin(INNER, {
                call: async () => {
                    await Promise.resolve();
                    throw new Error("inner failed after suspending");
                },
            }),
        ]);

        await serialize(() =>
            supervisor.entry(TEST_ORIGIN, "id", mockAppCallArgs()),
        );

        expect(before).toContain("mock");
        expect(after).toEqual(before);
    });

    it("mirrors every frame onto the composite's callstack leaf", async () => {
        mockParentReplies();
        const leaf: string[] = [];
        let stack: string[] = [];
        let mirrored: string[] = [];
        const supervisor = createTestSupervisor((s) => [
            callstackLeaf(leaf),
            tracedPlugin(s, mockAppPluginId(), () => {
                stack = s.getServiceStack();
                mirrored = [...leaf];
            }),
        ]);
        composeWithLeaf(supervisor);

        await serialize(() =>
            supervisor.entry(TEST_ORIGIN, "id", mockAppCallArgs()),
        );

        expect(stack).toContain("mock");
        expect(mirrored).toEqual(stack);
    });

    it("unwinds leaf frames left behind by a throw", async () => {
        mockParentReplies();
        const leaf: string[] = [];
        let before: string[] = [];
        let after: string[] = [];
        const supervisor = createTestSupervisor((s) => [
            callstackLeaf(leaf),
            tracedPlugin(s, mockAppPluginId(), () => {
                before = [...leaf];
                try {
                    s.call(
                        getCallArgs(
                            INNER.service,
                            INNER.plugin,
                            "api",
                            "fail",
                            [],
                        ),
                    );
                } catch {
                    // A caller that recovers keeps running on the same stack.
                }
                after = [...leaf];
            }),
            tracedPlugin(s, INNER, () => {
                // A composite tracer pushes to the leaf without the Supervisor.
                leaf.push("in-composite");
                throw new Error("inner failed before its tracers popped");
            }),
        ]);
        composeWithLeaf(supervisor);

        await serialize(() =>
            supervisor.entry(TEST_ORIGIN, "id", mockAppCallArgs()),
        );

        expect(before).toContain("mock");
        expect(after).toEqual(before);
    });
});
