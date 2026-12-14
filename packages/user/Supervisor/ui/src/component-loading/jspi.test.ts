import {
    collectJspiExportNames,
    collectJspiImportNames,
} from "@/component-loading/loader";
import { performHttpRequest } from "@/plugin/http-request";
import { Plugins } from "@/plugin/plugins";
import { Supervisor } from "@/supervisor";
import {
    TEST_ORIGIN,
    mockParentReplies,
} from "@/test/supervisor-test-harness";
import { Functions } from "@/wit-extraction";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../plugin/plugin-loader", () => ({
    PluginLoader: class {
        trackPlugins() {}
        async processPlugins() {}
        async awaitReady() {}
    },
}));

vi.mock("../utils", () => ({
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

describe("JSPI import/export collection", () => {
    it("collects async bridge imports and all non-constructor cross-plugin imports", () => {
        const imported: Functions = {
            namespace: "app",
            package: "plugin",
            funcs: [],
            interfaces: [
                {
                    namespace: "wasi",
                    package: "io",
                    name: "streams",
                    funcs: [{ name: "read", dynamicLink: false }],
                },
                {
                    namespace: "supervisor",
                    package: "bridge",
                    name: "intf",
                    funcs: [
                        { name: "send-request", dynamicLink: false },
                        { name: "service-stack", dynamicLink: false },
                        { name: "sign", dynamicLink: false },
                        { name: "import-key", dynamicLink: false },
                    ],
                },
                {
                    namespace: "supervisor",
                    package: "bridge",
                    name: "database",
                    funcs: [
                        { name: "get", dynamicLink: false },
                        { name: "set", dynamicLink: false },
                    ],
                },
                {
                    namespace: "host",
                    package: "http",
                    name: "api",
                    funcs: [
                        { name: "get-json", dynamicLink: false },
                        { name: "[constructor]client", dynamicLink: false },
                        { name: "[method]client.fetch", dynamicLink: false },
                    ],
                },
            ],
        };

        expect(collectJspiImportNames(imported)).toEqual([
            "supervisor:bridge/intf#send-request",
            "supervisor:bridge/intf#sign",
            "supervisor:bridge/intf#import-key",
            "supervisor:bridge/database#get",
            "host:http/api#get-json",
            "api#get-json",
            "host:http/api#[method]client.fetch",
            "api#[method]client.fetch",
        ]);
    });

    it("collects non-wasi non-constructor exports", () => {
        const exported: Functions = {
            namespace: "app",
            package: "plugin",
            funcs: [
                { name: "run", dynamicLink: false },
                { name: "[constructor]root", dynamicLink: false },
            ],
            interfaces: [
                {
                    namespace: "wasi",
                    package: "cli",
                    name: "run",
                    funcs: [{ name: "run", dynamicLink: false }],
                },
                {
                    namespace: "app",
                    package: "plugin",
                    name: "api",
                    funcs: [
                        { name: "submit", dynamicLink: false },
                        { name: "[constructor]session", dynamicLink: false },
                        { name: "[method]session.close", dynamicLink: false },
                    ],
                },
            ],
        };

        expect(collectJspiExportNames(exported)).toEqual([
            "app:plugin/api#submit",
            "api#submit",
            "app:plugin/api#[method]session.close",
            "api#[method]session.close",
            "run",
        ]);
    });
});

describe("performHttpRequest", () => {
    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it("strips forbidden headers, copies Uint8Array body, and forwards credentials", async () => {
        let capturedInit: RequestInit | undefined;
        const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
            capturedInit = init;
            return new Response(new Uint8Array([1, 2, 3]), {
                status: 200,
                headers: { "content-type": "application/octet-stream" },
            });
        });
        vi.stubGlobal("fetch", fetchMock);

        const bodyBytes = new Uint8Array([9, 8, 7]);
        const res = await performHttpRequest(
            {
                uri: "http://example.test/api",
                method: "POST",
                headers: [
                    { key: "User-Agent", value: "bad" },
                    { key: "Host", value: "spoof" },
                    { key: "X-Test", value: "ok" },
                ],
                body: { tag: "bytes", val: bodyBytes },
            },
            "http://example.test/api",
            true,
        );

        // Mutating the original wasm buffer must not affect the copied request body.
        bodyBytes.fill(0);

        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(capturedInit?.credentials).toBe("include");
        const sentHeaders = capturedInit?.headers as Headers;
        expect(sentHeaders.has("user-agent")).toBe(false);
        expect(sentHeaders.has("host")).toBe(false);
        expect(sentHeaders.get("x-test")).toBe("ok");
        expect(Array.from(capturedInit?.body as Uint8Array)).toEqual([9, 8, 7]);
        expect(res.status).toBe(200);
        expect(Array.from(res.body)).toEqual([1, 2, 3]);
    });
});

describe("Supervisor async JSPI calls", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        window.location.href = TEST_ORIGIN;
        vi.stubGlobal(
            "fetch",
            vi.fn(async () => new Response(JSON.stringify({ data: { depsFor: null } }), {
                status: 200,
                headers: { "content-type": "application/json" },
            })),
        );
    });

    afterEach(() => {
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
    });

    it("keeps call stack intact across async call, callResource, and callDyn", async () => {
        const replies = mockParentReplies();
        const supervisor = new Supervisor();
        let observedStackInTarget: string[] = [];

        const makePlugin = (
            service: string,
            plugin: string,
            handlers: {
                call?: (
                    intf: string,
                    method: string,
                    params: unknown[],
                ) => unknown;
                resourceCall?: (
                    intf: string,
                    type: string,
                    handle: number | undefined,
                    method: string,
                    params: unknown[],
                ) => unknown;
            },
        ) => ({
            id: { service, plugin },
            instantiate: async () => {},
            dispose: () => {},
            getJson: () => "{}",
            call: handlers.call ?? (() => null),
            resourceCall: handlers.resourceCall ?? (() => null),
        });

        const plugins = (supervisor as unknown as { plugins: Plugins }).plugins;
        const getCtx = (
            plugins as unknown as {
                getServiceContext: (s: string) => { plugins: unknown[] };
            }
        ).getServiceContext.bind(plugins);

        getCtx("transact").plugins.push(
            makePlugin("transact", "admin", {
                call: async () => null,
            }),
        );
        getCtx("host").plugins.push(
            makePlugin("host", "types", {
                resourceCall: async (_intf, _type, _handle, method) => {
                    await Promise.resolve();
                    if (method === "get-service") return "target";
                    if (method === "get-plugin") return "plugin";
                    if (method === "get-intf") return "api";
                    return null;
                },
            }),
        );
        getCtx("target").plugins.push(
            makePlugin("target", "plugin", {
                call: async () => {
                    await Promise.resolve();
                    observedStackInTarget = supervisor.getServiceStack();
                    return "async-ok";
                },
            }),
        );
        getCtx("caller").plugins.push(
            makePlugin("caller", "plugin", {
                call: async () => {
                    await Promise.resolve();
                    return await supervisor.callDyn({
                        handle: 1,
                        method: "run",
                        params: [],
                    });
                },
            }),
        );

        vi.spyOn(
            supervisor as unknown as { doPreload: () => Promise<void> },
            "doPreload",
        ).mockResolvedValue(undefined);

        await supervisor.entry(TEST_ORIGIN, "async-1", {
            service: "caller",
            plugin: "plugin",
            intf: "api",
            method: "go",
            params: [],
        });

        expect(observedStackInTarget).toEqual([
            "homepage",
            "caller",
            "target",
        ]);
        expect(replies.get("async-1")).toBe("async-ok");
    });

    it("does not dispose plugin instances on pagehide while an async entry is suspended", async () => {
        const replies = mockParentReplies();
        const supervisor = new Supervisor();
        const dispose = vi.fn();
        let finishTxDisposed = false;
        let resumeCall!: () => void;
        const callPaused = new Promise<void>((resolve) => {
            resumeCall = resolve;
        });
        let signalCallStarted!: () => void;
        const pluginStarted = new Promise<void>((resolve) => {
            signalCallStarted = resolve;
        });

        const plugins = (supervisor as unknown as { plugins: Plugins }).plugins;
        const getCtx = (
            plugins as unknown as {
                getServiceContext: (s: string) => { plugins: unknown[] };
            }
        ).getServiceContext.bind(plugins);

        getCtx("transact").plugins.push({
            id: { service: "transact", plugin: "admin" },
            instantiate: async () => {},
            dispose,
            getJson: () => "{}",
            call: async (_intf: string, method: string) => {
                if (method === "finish-tx") {
                    finishTxDisposed = dispose.mock.calls.length > 0;
                }
                return null;
            },
            resourceCall: () => null,
        });
        getCtx("caller").plugins.push({
            id: { service: "caller", plugin: "plugin" },
            instantiate: async () => {},
            dispose,
            getJson: () => "{}",
            call: async () => {
                signalCallStarted();
                await callPaused;
                return "resumed-ok";
            },
            resourceCall: () => null,
        });

        vi.spyOn(
            supervisor as unknown as { doPreload: () => Promise<void> },
            "doPreload",
        ).mockResolvedValue(undefined);

        const entryPromise = supervisor.entry(TEST_ORIGIN, "pagehide-1", {
            service: "caller",
            plugin: "plugin",
            intf: "api",
            method: "go",
            params: [],
        });

        // Wait until entry() actually enters and suspends inside the plugin call.
        await pluginStarted;

        window.dispatchEvent(new Event("pagehide"));
        expect(dispose).not.toHaveBeenCalled();

        resumeCall();
        await entryPromise;

        expect(finishTxDisposed).toBe(false);
        expect(replies.get("pagehide-1")).toBe("resumed-ok");
        expect(dispose).toHaveBeenCalled();
    });
});
