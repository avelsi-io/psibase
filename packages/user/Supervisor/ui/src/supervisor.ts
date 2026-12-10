import {
    QualifiedFunctionCallArgs,
    QualifiedPluginId,
    assertTruthy,
    buildFunctionCallResponse,
    siblingUrl,
} from "@psibase/common-lib";
import {
    PluginErrorObject,
    QualifiedDynCallArgs,
    QualifiedResourceCallArgs,
    RedirectErrorObject,
    getResourceCallArgs,
} from "@psibase/common-lib/messaging";
import {
    getCallArgs,
    toString,
} from "@psibase/common-lib/messaging/function-call-request";
import { pluginId } from "@psibase/common-lib/messaging/plugin-id";

import { AppInterface } from "./app-interface";
import { CallContext } from "./call-context";
import { getClientKeyBytes } from "./client-key";
import { isWasmJspiAvailable } from "./component-loading/loader";
import { HttpRequest } from "./host-interface";
import { HostDb, ReadOnlyMutationError } from "./hostdb";
import { PluginDownloadFailed, getRecoverableError } from "./plugin/errors";
import { invalidateHttpCache } from "./plugin/http-cache";
import { PluginInstance } from "./plugin/plugin";
import { PluginHost, PluginHostRuntime } from "./plugin/plugin-host";
import { PluginLoader } from "./plugin/plugin-loader";
import { Plugins } from "./plugin/plugins";
import { invalidateServiceMapFreshness } from "./plugin/service-context";
import { supervisorLock } from "./serialize";
import {
    OriginationData,
    assert,
    isEmbedded,
    networkName,
    networkNamePromise,
    readHint,
    serviceFromOrigin,
    setQueryToken,
    writeHint,
} from "./utils";

const rootDomain = siblingUrl();

// System plugins are always loaded, even if they are not used
//   in a given call context.
const systemPlugins: Array<QualifiedPluginId> = [
    pluginId("accounts", "plugin"),
    pluginId("accounts", "query"),
    pluginId("host", "accounts"),
    pluginId("host", "auth"),
    pluginId("host", "login"),
    pluginId("host", "prompt"),
    pluginId("transact", "plugin"),
    pluginId("transact", "admin"),
    pluginId("transact", "query-auth"),
    pluginId("clientdata", "plugin"),
    pluginId("webcrypto", "plugin"),
];

// The homepage is served from the network name's subdomain, but its plugins are
//   registered (e.g. in dyn-ld) under the "homepage" service.
const toHomepageAlias = async <T extends { service: string }>(
    id: T,
): Promise<T> => {
    const network = await networkNamePromise;
    return network && id.service === network
        ? { ...id, service: "homepage" }
        : id;
};

// Control-flow signal thrown to unwind out of a plugin call.
//
// It extends Error so that JCO-transpiled glue never intercepts it: JCO's
// getErrorPayload() re-throws Error instances rather than converting them into a
// component Result::Err. The one exception is an Error carrying its own "payload"
// property, so this class must NOT define one.
class PromptSignal extends Error {
    constructor(readonly kind: "prompt" | "embedded-error" | "preload-error") {
        super(`prompt-signal:${kind}`);
        this.name = "PromptSignal";
    }
}

// Control-flow signal thrown when a concurrent read-only entry attempts a
// stateful operation (host:db write, transaction action, signing, prompt, or
// non-GraphQL POST). Extends Error with no `payload` so JCO re-throws it
// directly out of WASM, allowing dispatchEntry() to transparently retry under
// the exclusive lock.
class RetryExclusiveSignal extends Error {
    constructor(reason: string) {
        super(`retry-exclusive:${reason}`);
        this.name = "RetryExclusiveSignal";
    }
}

// Plugins whose synchronous resource constructors or sync helpers may be called
// without JSPI suspension; pre-instantiated per read-only session (~1ms).
const SYNC_CORE_PLUGINS: Array<QualifiedPluginId> = [
    pluginId("host", "client"),
    pluginId("host", "db"),
    pluginId("host", "types"),
];

class ReadOnlyEntryRuntime implements PluginHostRuntime {
    readonly hostDb: HostDb;
    private readonly context: CallContext;
    private readonly pluginHost: PluginHost;
    private readonly instances = new Map<string, PluginInstance>();
    private readonly pendingInstances = new Map<
        string,
        Promise<PluginInstance>
    >();

    constructor(
        private readonly plugins: Plugins,
        hostDb: HostDb,
        app: string,
    ) {
        this.hostDb = hostDb;
        this.context = new CallContext(undefined, app);
        this.pluginHost = new PluginHost(this);
    }

    async initCorePlugins(): Promise<void> {
        await Promise.all(
            SYNC_CORE_PLUGINS.map((id) => this.ensureInstance(id)),
        );
    }

    private instanceKey(id: QualifiedPluginId): string {
        return `${id.service}:${id.plugin}`;
    }

    private ensureInstance(id: QualifiedPluginId): Promise<PluginInstance> {
        const key = this.instanceKey(id);
        const existing = this.instances.get(key);
        if (existing) return Promise.resolve(existing);
        let pending = this.pendingInstances.get(key);
        if (!pending) {
            const p = this.plugins.getAssertPlugin(id);
            pending = p
                .instantiateIsolated(this.pluginHost)
                .then((inst) => {
                    this.instances.set(key, inst);
                    return inst;
                })
                .finally(() => {
                    this.pendingInstances.delete(key);
                });
            this.pendingInstances.set(key, pending);
        }
        return pending;
    }

    disposeAll(): void {
        for (const inst of this.instances.values()) {
            inst.dispose();
        }
        this.instances.clear();
        this.pendingInstances.clear();
    }

    getRootDomain(): string {
        return rootDomain;
    }

    getClientKey(): Uint8Array {
        return getClientKeyBytes();
    }

    getServiceStack(): string[] {
        return this.context.stack.export();
    }

    resetServiceStack(): void {
        this.context.stack.reset();
    }

    sign(): never {
        throw new RetryExclusiveSignal("sign");
    }

    signExplicit(): never {
        throw new RetryExclusiveSignal("sign-explicit");
    }

    importKey(): never {
        throw new RetryExclusiveSignal("import-key");
    }

    importKeyTransient(): never {
        throw new RetryExclusiveSignal("import-key-transient");
    }

    requestPrompt(): never {
        throw new RetryExclusiveSignal("prompt");
    }

    assertHttpAllowed(req: HttpRequest): void {
        const method = req.method.toString().toUpperCase();
        if (method === "GET" || method === "HEAD") return;
        if (method === "POST") {
            try {
                if (new URL(req.uri).pathname === "/graphql") return;
            } catch {
                // Fall through to retry-exclusive.
            }
        }
        throw new RetryExclusiveSignal(`http:${method}`);
    }

    call(args: QualifiedFunctionCallArgs): any {
        const { service, plugin, intf, method, params } = args;
        if (service === "transact") {
            throw new RetryExclusiveSignal(`transact:${plugin}/${method}`);
        }
        const key = this.instanceKey({ service, plugin });
        const ready = this.instances.get(key);
        if (ready) {
            this.context.stack.push(service, toString(args));
            try {
                const ret = ready.call(intf, method, params);
                if (
                    ret != null &&
                    typeof (ret as { then?: unknown }).then === "function"
                ) {
                    return (ret as Promise<unknown>).finally(() =>
                        this.context.stack.pop(),
                    );
                }
                this.context.stack.pop();
                return ret;
            } catch (e) {
                this.context.stack.pop();
                throw e;
            }
        }

        return this.ensureInstance({ service, plugin }).then((inst) => {
            this.context.stack.push(service, toString(args));
            try {
                const ret = inst.call(intf, method, params);
                if (
                    ret != null &&
                    typeof (ret as { then?: unknown }).then === "function"
                ) {
                    return (ret as Promise<unknown>).finally(() =>
                        this.context.stack.pop(),
                    );
                }
                this.context.stack.pop();
                return ret;
            } catch (e) {
                this.context.stack.pop();
                throw e;
            }
        });
    }

    callDyn(args: QualifiedDynCallArgs): any {
        const getField = (method: string) =>
            this.callResource(
                getResourceCallArgs(
                    "host",
                    "types",
                    "api",
                    "plugin-ref",
                    args.handle,
                    method,
                    [],
                ),
            );
        const service = getField("get-service");
        const plugin = getField("get-plugin");
        const intf = getField("get-intf");
        return this.call(
            getCallArgs(service, plugin, intf, args.method, args.params),
        );
    }

    callResource(args: QualifiedResourceCallArgs): any {
        const { service, plugin, intf, type, handle, method, params } = args;
        if (
            service === "host" &&
            plugin === "db" &&
            (method === "set" || method === "delete")
        ) {
            throw new RetryExclusiveSignal(`host:db/${method}`);
        }
        const key = this.instanceKey({ service, plugin });
        const ready = this.instances.get(key);
        if (ready) {
            this.context.stack.push(service, toString(args));
            try {
                const ret = ready.resourceCall(
                    intf,
                    type,
                    handle,
                    method,
                    params,
                );
                if (
                    ret != null &&
                    typeof (ret as { then?: unknown }).then === "function"
                ) {
                    return (ret as Promise<unknown>).finally(() =>
                        this.context.stack.pop(),
                    );
                }
                this.context.stack.pop();
                return ret;
            } catch (e) {
                this.context.stack.pop();
                throw e;
            }
        }
        return this.ensureInstance({ service, plugin }).then((inst) => {
            this.context.stack.push(service, toString(args));
            try {
                const ret = inst.resourceCall(
                    intf,
                    type,
                    handle,
                    method,
                    params,
                );
                if (
                    ret != null &&
                    typeof (ret as { then?: unknown }).then === "function"
                ) {
                    return (ret as Promise<unknown>).finally(() =>
                        this.context.stack.pop(),
                    );
                }
                this.context.stack.pop();
                return ret;
            } catch (e) {
                this.context.stack.pop();
                throw e;
            }
        });
    }
}

const AUTH_SERVICES_TTL_MS = 300_000;
const MAX_TRACKED_CALLS = 64;
const MAX_PATHS_PER_CALL = 16;
const MAX_MUTATING_CALL_KEYS = 64;
const HOSTDB_PRELOAD_PATHS_KEY = "supervisor.hint.hostdbPreloadPaths";
const HOSTDB_CALL_PATHS_KEY = "supervisor.hint.hostdbCallPaths";
const MUTATING_CALL_KEYS_HINT = "mutatingCallKeys";
const STORAGE_PATH_RE = /^(?:persistent|session)\/[0-9a-f]{64}$/;

const readRememberedMutatingKeys = (): Set<string> => {
    const out = new Set<string>();
    const raw = readHint<unknown>(MUTATING_CALL_KEYS_HINT);
    if (Array.isArray(raw)) {
        for (const k of raw) {
            if (typeof k === "string" && k.length > 0 && k.length <= 160) {
                out.add(k);
                if (out.size >= MAX_MUTATING_CALL_KEYS) break;
            }
        }
    }
    return out;
};

const writeRememberedMutatingKeys = (keys: Set<string>): void => {
    const arr = [...keys].slice(-MAX_MUTATING_CALL_KEYS);
    writeHint(MUTATING_CALL_KEYS_HINT, arr);
};

const readRememberedPreloadPaths = (): Set<string> => {
    const out = new Set<string>();
    try {
        const raw = window.sessionStorage.getItem(HOSTDB_PRELOAD_PATHS_KEY);
        if (!raw) return out;
        const parsed: unknown = JSON.parse(raw);
        if (Array.isArray(parsed)) {
            for (const p of parsed) {
                if (typeof p === "string" && STORAGE_PATH_RE.test(p)) {
                    out.add(p);
                    if (out.size >= MAX_PATHS_PER_CALL) break;
                }
            }
        }
    } catch {
        // Storage unavailable; optimization only.
    }
    return out;
};

const writeRememberedPreloadPaths = (paths: Set<string>): void => {
    try {
        window.sessionStorage.setItem(
            HOSTDB_PRELOAD_PATHS_KEY,
            JSON.stringify([...paths]),
        );
    } catch {
        // Storage unavailable; optimization only.
    }
};

const readRememberedCallPaths = (): Map<string, Set<string>> => {
    const out = new Map<string, Set<string>>();
    try {
        const raw = window.sessionStorage.getItem(HOSTDB_CALL_PATHS_KEY);
        if (!raw) return out;
        const parsed: unknown = JSON.parse(raw);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            for (const [k, v] of Object.entries(
                parsed as Record<string, unknown>,
            )) {
                if (typeof k !== "string" || k.length === 0 || k.length > 160) {
                    continue;
                }
                if (!Array.isArray(v)) continue;
                const set = new Set<string>();
                for (const p of v) {
                    if (typeof p === "string" && STORAGE_PATH_RE.test(p)) {
                        set.add(p);
                        if (set.size >= MAX_PATHS_PER_CALL) break;
                    }
                }
                if (set.size > 0) {
                    out.set(k, set);
                    if (out.size >= MAX_TRACKED_CALLS) break;
                }
            }
        }
    } catch {
        // Storage unavailable; optimization only.
    }
    return out;
};

const writeRememberedCallPaths = (map: Map<string, Set<string>>): void => {
    try {
        const obj: Record<string, string[]> = {};
        for (const [k, set] of map.entries()) {
            obj[k] = [...set];
        }
        window.sessionStorage.setItem(
            HOSTDB_CALL_PATHS_KEY,
            JSON.stringify(obj),
        );
    } catch {
        // Storage unavailable; optimization only.
    }
};

interface AuthServicesCache {
    user: string | undefined;
    checkedAt: number;
    snapshot: Map<string, Uint8Array | null>;
}

const bytesEqual = (a: Uint8Array | null, b: Uint8Array | null): boolean => {
    if (a === b) return true;
    if (!a || !b || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
        if (a[i] !== b[i]) return false;
    }
    return true;
};

interface PreloadOptions {
    callKey?: string;
    skipAuthServicesIfUnused?: boolean;
}

// The supervisor facilitates all communication
export class Supervisor implements AppInterface {
    private plugins: Plugins;

    private loader: PluginLoader;

    private context: CallContext | undefined;

    private embedder: string | undefined;

    private inPreload = false;

    private systemPluginsLoaded = false;

    private preloadReadPaths = readRememberedPreloadPaths();

    private callReadPaths = readRememberedCallPaths();

    private authServicesCache: AuthServicesCache | undefined;

    private authServicesDirty = false;

    private mutatingCallKeys = readRememberedMutatingKeys();

    private bootPromise: Promise<void> | undefined;

    readonly hostDb = new HostDb();

    parentOrigination: OriginationData | undefined;

    private getCallContext(): CallContext {
        assertTruthy(this.parentOrigination, "Parent origination corrupted");
        assertTruthy(this.parentOrigination.app, "Root app unrecognized");

        if (!this.context) {
            this.context = new CallContext(
                this.embedder,
                this.parentOrigination.app,
            );
        }
        return this.context;
    }

    private setParentOrigination(callerOrigin: string) {
        assert(
            this.parentOrigination === undefined ||
                this.parentOrigination.origin === callerOrigin,
            "Redundant setting parent origination",
        );

        const service = serviceFromOrigin(callerOrigin);

        if (service === networkName) {
            this.parentOrigination = {
                app: "homepage",
                origin: callerOrigin,
            };
        } else {
            this.parentOrigination = {
                app: service,
                origin: callerOrigin,
            };
        }
    }

    // Starts downloading system plugins, their remembered dependencies, and
    //   remembered hostdb preload keys during supervisor boot.
    public prefetchSystemPlugins(): void {
        this.loader.prefetch([...systemPlugins]);
        if (this.preloadReadPaths.size > 0) {
            void this.hostDb.prefetch(this.preloadReadPaths);
        }
    }

    // Starts downloading plugins for a queued incoming request before it
    //   reaches the front of the serialized execution queue.
    public hintPlugins(plugins: QualifiedPluginId[]): void {
        if (plugins.length === 0) return;
        void networkNamePromise
            .then(() => Promise.all(plugins.map(toHomepageAlias)))
            .then((resolved) => {
                this.loader.prefetch(resolved);
            })
            .catch(() => {});
    }

    private recordCallReadPaths(callKey: string, paths: Set<string>): void {
        if (paths.size === 0) return;
        const limited = new Set<string>();
        for (const p of paths) {
            if (limited.size >= MAX_PATHS_PER_CALL) break;
            limited.add(p);
        }
        const prev = this.callReadPaths.get(callKey);
        const unchanged =
            prev !== undefined &&
            prev.size === limited.size &&
            [...limited].every((p) => prev.has(p));
        this.callReadPaths.delete(callKey);
        this.callReadPaths.set(callKey, limited);
        if (this.callReadPaths.size > MAX_TRACKED_CALLS) {
            const oldest = this.callReadPaths.keys().next().value;
            if (oldest !== undefined) {
                this.callReadPaths.delete(oldest);
            }
        }
        if (!unchanged) {
            writeRememberedCallPaths(this.callReadPaths);
        }
    }

    private recordPreloadReadPaths(paths: Set<string>): void {
        let added = false;
        for (const p of paths) {
            if (this.preloadReadPaths.size >= MAX_PATHS_PER_CALL) break;
            if (!this.preloadReadPaths.has(p)) {
                this.preloadReadPaths.add(p);
                added = true;
            }
        }
        if (added) {
            writeRememberedPreloadPaths(this.preloadReadPaths);
        }
    }

    private phase1NeedsAuthServices(): boolean {
        return this.loader.loadedPlugins().some((id) => {
            if (id.service === "transact") return true;
            const { plugin } = this.plugins.getPlugin(id);
            return plugin.hasDynamicLink();
        });
    }

    private canReuseAuthServices(user: string | undefined): boolean {
        const cached = this.authServicesCache;
        if (!cached || this.authServicesDirty) return false;
        if (cached.user !== user) return false;
        if (Date.now() - cached.checkedAt > AUTH_SERVICES_TTL_MS) return false;
        if (cached.snapshot.size === 0) return false;
        for (const [path, prevBytes] of cached.snapshot) {
            const current = this.hostDb.peek(path);
            if (current === undefined || !bytesEqual(current, prevBytes)) {
                return false;
            }
        }
        return true;
    }

    // This step loads the full plugin tree (downloading + parsing + JCO transpiling)
    //
    // This does not instantiate wasms, with the exception of core system plugin wasms,
    //   which are instantiated as they are required to be executed during the preloading
    //   of all other plugins.
    //
    // The caller should dispose of all instantiated plugins after the entry function
    //  finishes.
    private preload(
        plugins: QualifiedPluginId[],
        options?: PreloadOptions,
    ): Promise<void> {
        return this.doPreload(plugins, options);
    }

    private async doPreload(
        plugins: QualifiedPluginId[],
        options?: PreloadOptions,
    ) {
        this.inPreload = true;
        try {
            if (plugins.length === 0) {
                return;
            }

            // Start downloading app plugins + their remembered deps right away,
            // in parallel with Phase 0 and hostdb prefetching. Any private plugin
            // that requires a query token retries automatically in Phase 1.
            this.loader.prefetch(plugins);

            // Prefetch known hostdb keys in parallel with Phase 0 loading so
            // getSession(), get-auth-services, and the entry call avoid
            // sequential blocking XHRs.
            const pathsToPrefetch = new Set(this.preloadReadPaths);
            if (options?.callKey) {
                for (const p of this.callReadPaths.get(options.callKey) ?? []) {
                    pathsToPrefetch.add(p);
                }
            }
            const hostDbPrefetch = this.hostDb.prefetch(pathsToPrefetch);

            // Phase 0: Loads systemPlugins, including those needed to get current user (host:accounts)
            if (!this.systemPluginsLoaded) {
                this.loader.trackPlugins([...systemPlugins]);
                await this.loader.processPlugins();
                await this.loader.awaitReady();
                this.systemPluginsLoaded = true;
            }

            // Required to instantiate system plugins to execute the plugin calls below
            await Promise.all([this.plugins.instantiateAll(), hostDbPrefetch]);

            if (isEmbedded) {
                const promptDetails = await this.supervisorCall(
                    getCallArgs(
                        "host",
                        "prompt",
                        "admin",
                        "get-active-prompt",
                        [],
                    ),
                );
                if (promptDetails) {
                    this.embedder = promptDetails.activeApp;
                    delete this.context; // A new one will be created with the embedder
                }
            }

            const { result: session, paths: sessionPaths } =
                await this.hostDb.trackReadsAsync(() => this.getSession());
            this.recordPreloadReadPaths(sessionPaths);
            setQueryToken(session.token);

            // Phase 1: Compile app plugins (NO instantiation yet — Memory deferred).
            // The call to getAuthServices below only touches Phase 0 plugins.
            this.loader.trackPlugins([...plugins]);
            await this.loader.processPlugins();
            await this.loader.awaitReady();

            // Phase 2: Load the auth services for all connected accounts.
            // This call uses accounts:plugin (Phase 0, already instantiated).
            // Skipped when the session has expired: host:http refuses the lookup,
            //  and nothing can be signed until the user reconnects.
            // Also skipped for entry calls whose transitive plugin graph cannot
            //  submit transactions or dynamically link, or when connected accounts
            //  in hostdb are unchanged since a recent check.
            const sessionExpired = !!session.user && !session.token;
            const skipAuthServices =
                sessionExpired ||
                (options?.skipAuthServicesIfUnused &&
                    !this.phase1NeedsAuthServices()) ||
                this.canReuseAuthServices(session.user);

            if (!skipAuthServices) {
                const { result: auth_services, paths: authPaths } =
                    await this.hostDb.trackReadsAsync(
                        async () =>
                            (await Promise.resolve(
                                this.supervisorCall(
                                    getCallArgs(
                                        "accounts",
                                        "plugin",
                                        "admin",
                                        "get-auth-services",
                                        [],
                                    ),
                                ),
                            )) as string[],
                    );
                this.recordPreloadReadPaths(authPaths);

                const addtl_plugins: QualifiedPluginId[] = [];
                for (const service of auth_services) {
                    if (!service) continue;

                    // Current limitation: an auth service plugin must be called "plugin" ("<service>:plugin")
                    addtl_plugins.push(pluginId(service, "plugin"));
                }
                this.loader.trackPlugins(addtl_plugins);

                await this.loader.processPlugins();
                await this.loader.awaitReady();

                const snapshot = new Map<string, Uint8Array | null>();
                for (const path of authPaths) {
                    const observed = this.hostDb.peek(path);
                    if (observed !== undefined) {
                        snapshot.set(
                            path,
                            observed === null ? null : observed.slice(),
                        );
                    }
                }
                this.authServicesCache = {
                    user: session.user,
                    checkedAt: Date.now(),
                    snapshot,
                };
                this.authServicesDirty = false;
            }
        } finally {
            this.inPreload = false;
        }
    }

    private replyToParent(id: string, result: any) {
        assertTruthy(this.parentOrigination, "Unknown reply target");
        window.parent.postMessage(
            buildFunctionCallResponse(id, result),
            this.parentOrigination.origin,
        );
    }

    // Flush queued host:db writes to the node before replying to the app.
    private async flushAndReply(
        id: string,
        result: any,
        txSubmitted: boolean,
    ) {
        try {
            await this.hostDb.flushAndClear();
        } catch (e) {
            const detail = e instanceof Error ? e.message : String(e);
            result = new PluginErrorObject(
                { service: "host", plugin: "db" },
                `Failed to store client data (${detail}). ${
                    txSubmitted
                        ? "This call's transaction, if any, was already submitted."
                        : "This call submitted no transaction."
                }`,
            );
        }
        this.replyToParent(id, result);
    }

    private supervisorCall(callArgs: QualifiedFunctionCallArgs): any {
        const context = this.getCallContext();
        context.stack.push("supervisor", "callFunction");
        try {
            const ret = this.call(callArgs);
            if (
                ret != null &&
                typeof (ret as { then?: unknown }).then === "function"
            ) {
                return (ret as Promise<unknown>).finally(() =>
                    context.stack.pop(),
                );
            }
            context.stack.pop();
            return ret;
        } catch (e) {
            context.stack.pop();
            throw e;
        }
    }

    private supervisorResourceCall(callArgs: QualifiedResourceCallArgs): any {
        const context = this.getCallContext();
        context.stack.push("supervisor", "callResource");
        try {
            const ret = this.callResource(callArgs);
            if (
                ret != null &&
                typeof (ret as { then?: unknown }).then === "function"
            ) {
                return (ret as Promise<unknown>).finally(() =>
                    context.stack.pop(),
                );
            }
            context.stack.pop();
            return ret;
        } catch (e) {
            context.stack.pop();
            throw e;
        }
    }

    private async getSession(): Promise<{ user?: string; token?: string }> {
        assertTruthy(this.parentOrigination, "Parent origination corrupted");
        assertTruthy(this.parentOrigination.app, "Root app unrecognized");

        const user = (await Promise.resolve(
            this.supervisorCall(
                getCallArgs("host", "accounts", "api", "get-current-user", []),
            ),
        )) as string | undefined;

        if (!user) {
            return {};
        }

        const token = (await Promise.resolve(
            this.supervisorCall(
                getCallArgs("host", "auth", "api", "get-active-query-token", [
                    this.parentOrigination.app,
                    user,
                ]),
            ),
        )) as string | undefined;
        return { user, token };
    }

    // Cleanly tear down the supervisor, free any resources, etc.
    private shutdown(): string[] {
        return this.plugins.disposeAll();
    }

    constructor() {
        this.plugins = new Plugins(this);
        this.loader = new PluginLoader(this.plugins);

        // Without this, in some browsers (e.g. chromium), stale supervisor iframes persist
        //  after navigation events. This ensures that after navigations, dev tools look
        //  clean.
        window.addEventListener("pagehide", () => this.shutdown());
    }

    getRootDomain(): string {
        return rootDomain;
    }

    getClientKey(): Uint8Array {
        return getClientKeyBytes();
    }

    getServiceStack(): string[] {
        assertTruthy(this.context, "Uninitialized call context");
        return this.context.stack.export();
    }

    resetServiceStack(): void {
        assertTruthy(this.context, "Uninitialized call context");
        this.context.stack.reset();
    }

    importKey(privateKey: string): string {
        // future: call out to SubtleCrypto
        // future: store privateKey, indexed by pubKey
        return this.supervisorCall(
            getCallArgs("webcrypto", "plugin", "api", "import-key", [
                privateKey,
            ]),
        );
    }

    importKeyTransient(privateKey: string): string {
        return this.supervisorCall(
            getCallArgs("webcrypto", "plugin", "api", "import-key-transient", [
                privateKey,
            ]),
        );
    }

    signExplicit(msg: Uint8Array, privateKey: string): Uint8Array {
        // future: call out to SubtleCrypto
        return this.supervisorCall(
            getCallArgs("webcrypto", "plugin", "api", "sign-explicit", [
                msg,
                privateKey,
            ]),
        );
    }

    sign(msg: Uint8Array, publicKey: string): Uint8Array {
        // future: call out to SubtleCrypto
        return this.supervisorCall(
            getCallArgs("webcrypto", "plugin", "api", "sign", [msg, publicKey]),
        );
    }

    requestPrompt(): never {
        if (this.inPreload) {
            throw new PromptSignal("preload-error");
        }
        throw new PromptSignal(isEmbedded ? "embedded-error" : "prompt");
    }

    call(args: QualifiedFunctionCallArgs): any {
        assertTruthy(this.context, "Uninitialized call context");

        const { service, plugin, intf, method, params } = args;
        const p = this.plugins.getAssertPlugin({ service, plugin });

        this.context.stack.push(args.service, toString(args));
        try {
            const ret = p.call(intf, method, params);
            // JSPI promising exports return a Promise; keep the call stack
            // until it settles. Sync exports pop immediately.
            if (
                ret != null &&
                typeof (ret as { then?: unknown }).then === "function"
            ) {
                return (ret as Promise<unknown>).finally(() =>
                    this.context!.stack.pop(),
                );
            }
            this.context.stack.pop();
            return ret;
        } catch (e) {
            this.context.stack.pop();
            throw e;
        }
    }

    callDyn(args: QualifiedDynCallArgs): any {
        const service = this.supervisorResourceCall(
            getResourceCallArgs(
                "host",
                "types",
                "api",
                "plugin-ref",
                args.handle,
                "get-service",
                [],
            ),
        );
        const plugin = this.supervisorResourceCall(
            getResourceCallArgs(
                "host",
                "types",
                "api",
                "plugin-ref",
                args.handle,
                "get-plugin",
                [],
            ),
        );
        const intf = this.supervisorResourceCall(
            getResourceCallArgs(
                "host",
                "types",
                "api",
                "plugin-ref",
                args.handle,
                "get-intf",
                [],
            ),
        );

        const isThenable = (v: unknown): v is Promise<string> =>
            v != null && typeof (v as { then?: unknown }).then === "function";

        if (isThenable(service) || isThenable(plugin) || isThenable(intf)) {
            return Promise.all([service, plugin, intf]).then(
                ([resolvedService, resolvedPlugin, resolvedIntf]) =>
                    this.call(
                        getCallArgs(
                            resolvedService,
                            resolvedPlugin,
                            resolvedIntf,
                            args.method,
                            args.params,
                        ),
                    ),
            );
        }

        return this.call(
            getCallArgs(service, plugin, intf, args.method, args.params),
        );
    }

    callResource(args: QualifiedResourceCallArgs): any {
        assertTruthy(this.context, "Uninitialized call context");
        const { service, plugin, intf, type, handle, method, params } = args;
        const p = this.plugins.getAssertPlugin({ service, plugin });

        this.context.stack.push(service, toString(args));
        try {
            const ret = p.resourceCall(intf, type, handle, method, params);
            if (
                ret != null &&
                typeof (ret as { then?: unknown }).then === "function"
            ) {
                return (ret as Promise<unknown>).finally(() =>
                    this.context!.stack.pop(),
                );
            }
            this.context.stack.pop();
            return ret;
        } catch (e) {
            this.context.stack.pop();
            throw e;
        }
    }

    private cleanupSessionState(): void {
        this.context = undefined;
        this.parentOrigination = undefined;
        this.embedder = undefined;
    }

    // This is an entrypoint that returns the JSON interface for a plugin.
    async getJson(callerOrigin: string, id: string, plugin: QualifiedPluginId) {
        let result: unknown;
        try {
            await networkNamePromise;
            plugin = await toHomepageAlias(plugin);
            this.setParentOrigination(callerOrigin);
            await this.preload([plugin]);
            result = this.plugins.getPlugin(plugin).plugin.getJson();
        } catch (e) {
            result = e;
        }
        try {
            await this.flushAndReply(id, result, false);
        } finally {
            this.plugins.disposeAll();
            this.cleanupSessionState();
        }
    }

    // This is an entrypoint for apps to preload plugins.
    // Intended to be used on pageload to prepare the plugins that an app requires,
    //   which accelerates the responsiveness of the plugins for subsequent calls.
    async preloadPlugins(
        callerOrigin: string,
        id: string,
        plugins: QualifiedPluginId[],
    ) {
        let result: unknown = null;
        try {
            await networkNamePromise;
            this.setParentOrigination(callerOrigin);
            await this.preload(await Promise.all(plugins.map(toHomepageAlias)));
        } catch (e) {
            result = e;
        } finally {
            this.plugins.disposeAll();
            await this.flushAndReply(id, result, false);
            this.cleanupSessionState();
        }
    }

    private rememberMutatingCallKey(callKey: string): void {
        if (this.mutatingCallKeys.has(callKey)) return;
        this.mutatingCallKeys.add(callKey);
        if (this.mutatingCallKeys.size > MAX_MUTATING_CALL_KEYS) {
            const oldest = this.mutatingCallKeys.values().next().value;
            if (oldest !== undefined) {
                this.mutatingCallKeys.delete(oldest);
            }
        }
        writeRememberedMutatingKeys(this.mutatingCallKeys);
    }

    // Loads systemPlugins and initializes the session (current user + query
    // token) once under the exclusive lock without fetching auth services, so
    // all concurrent read-only calls arriving at boot can run in parallel
    // immediately after bootstrap completes.
    private ensureBootstrapped(callerOrigin: string): Promise<void> {
        if (this.systemPluginsLoaded) {
            return Promise.resolve();
        }
        if (!this.bootPromise) {
            this.bootPromise = supervisorLock
                .runExclusive(async () => {
                    if (this.systemPluginsLoaded) return;
                    this.inPreload = true;
                    try {
                        this.setParentOrigination(callerOrigin);
                        const hostDbPrefetch = this.hostDb.prefetch(
                            this.preloadReadPaths,
                        );
                        this.loader.trackPlugins([...systemPlugins]);
                        await this.loader.processPlugins();
                        await this.loader.awaitReady();
                        await Promise.all([
                            this.plugins.instantiateAll(),
                            hostDbPrefetch,
                        ]);

                        const { result: session, paths: sessionPaths } =
                            await this.hostDb.trackReadsAsync(() =>
                                this.getSession(),
                            );
                        this.recordPreloadReadPaths(sessionPaths);
                        setQueryToken(session.token);
                        this.systemPluginsLoaded = true;
                    } finally {
                        this.inPreload = false;
                        await this.hostDb.flushAndClear();
                        this.plugins.disposeAll();
                        this.cleanupSessionState();
                    }
                })
                .catch((err) => {
                    this.bootPromise = undefined;
                    throw err;
                });
        }
        return this.bootPromise;
    }

    // Dispatches an incoming app function call, running read-only calls
    // concurrently under JSPI (up to supervisorLock's shared limit) and
    // transparently retrying under the exclusive lock if a call attempts any
    // stateful mutation, prompt, transaction action, or non-GraphQL POST.
    async dispatchEntry(
        callerOrigin: string,
        id: string,
        args: QualifiedFunctionCallArgs,
    ): Promise<void> {
        await networkNamePromise;
        const resolved = await toHomepageAlias(args);
        const callKey = `${resolved.service}:${resolved.plugin}/${resolved.intf ?? ""}/${resolved.method}`;

        const sharedEligible =
            isWasmJspiAvailable() &&
            !isEmbedded &&
            !this.mutatingCallKeys.has(callKey) &&
            resolved.service !== "transact";

        if (!sharedEligible) {
            await supervisorLock.runExclusive(() =>
                this.entry(callerOrigin, id, args),
            );
            return;
        }

        try {
            await this.ensureBootstrapped(callerOrigin);
        } catch {
            // Fall back to exclusive entry so errors are reported via normal path.
            await supervisorLock.runExclusive(() =>
                this.entry(callerOrigin, id, args),
            );
            return;
        }

        if (this.mutatingCallKeys.has(callKey)) {
            await supervisorLock.runExclusive(() =>
                this.entry(callerOrigin, id, args),
            );
            return;
        }

        let needsExclusive = false;
        await supervisorLock.runShared(async () => {
            const service = serviceFromOrigin(callerOrigin);
            const app = service === networkName ? "homepage" : service;
            assertTruthy(app, "Root app unrecognized");
            const entryHostDb = this.hostDb.forkReadOnly();

            // Load/compile the target plugin tree using a local loader cursor
            // (this.plugins deduplicates downloads/compiles safely across calls).
            const pathsToPrefetch = new Set(this.preloadReadPaths);
            for (const p of this.callReadPaths.get(callKey) ?? []) {
                pathsToPrefetch.add(p);
            }
            const hostDbPrefetch = entryHostDb.prefetch(pathsToPrefetch);

            const localLoader = new PluginLoader(this.plugins);
            localLoader.trackPlugins([
                { service: resolved.service, plugin: resolved.plugin },
            ]);
            try {
                await localLoader.processPlugins();
                await localLoader.awaitReady();
            } catch (e) {
                if (e instanceof PluginDownloadFailed) {
                    needsExclusive = true;
                    return;
                }
                window.parent.postMessage(
                    buildFunctionCallResponse(id, e),
                    callerOrigin,
                );
                return;
            }

            const runtime = new ReadOnlyEntryRuntime(
                this.plugins,
                entryHostDb,
                app,
            );
            let result: any;
            try {
                await Promise.all([runtime.initCorePlugins(), hostDbPrefetch]);
                const { result: callResult, paths: callPaths } =
                    await entryHostDb.trackReadsAsync(async () =>
                        Promise.resolve(runtime.call(resolved)),
                    );
                this.recordCallReadPaths(callKey, callPaths);
                result = callResult;
            } catch (e) {
                if (
                    e instanceof RetryExclusiveSignal ||
                    e instanceof ReadOnlyMutationError
                ) {
                    this.rememberMutatingCallKey(callKey);
                    needsExclusive = true;
                    return;
                }
                const err = getRecoverableError(e);
                if (err) {
                    result = new PluginErrorObject(err.producer, err.message);
                } else {
                    console.error(
                        `[Supervisor] Read-only call failed (${resolved.service}:${resolved.plugin}/${resolved.intf ?? ""}->${resolved.method}):`,
                        e,
                    );
                    result = e;
                }
            } finally {
                runtime.disposeAll();
            }

            window.parent.postMessage(
                buildFunctionCallResponse(id, result),
                callerOrigin,
            );
        });

        if (needsExclusive) {
            await supervisorLock.runExclusive(() =>
                this.entry(callerOrigin, id, args),
            );
        }
    }

    // This is an entrypoint for apps to call into plugins.
    async entry(
        callerOrigin: string,
        id: string,
        args: QualifiedFunctionCallArgs,
    ): Promise<any> {
        let result: any;
        let txSubmitted = false;
        try {
            await networkNamePromise;
            args = await toHomepageAlias(args);
            this.setParentOrigination(callerOrigin);

            const callKey = `${args.service}:${args.plugin}/${args.intf ?? ""}/${args.method}`;

            // This is the time-intensive step. It includes: downloading, parsing, and transpiling the
            //   each plugin component. Everything needed to prepare for instantiation and execution.
            // UIs can use `preloadPlugins` to decouple this task from the actual call to the plugin.
            await this.preload(
                [
                    {
                        service: args.service,
                        plugin: args.plugin,
                    },
                ],
                { callKey, skipAuthServicesIfUnused: true },
            );

            await this.plugins.instantiateAll();

            this.context = this.getCallContext();

            // Starts the tx context.
            await Promise.resolve(
                this.supervisorCall(
                    getCallArgs("transact", "admin", "admin", "start-tx", []),
                ),
            );

            // Plugin call may return a Promise when the export is JSPI-promising.
            // Sync plugins still return values directly.
            const { result: callResult, paths: callPaths } =
                await this.hostDb.trackReadsAsync(async () =>
                    Promise.resolve(this.call(args)),
                );
            this.recordCallReadPaths(callKey, callPaths);

            // Closes the current tx context. If actions were added, tx is submitted.
            // Track hostdb reads during finish-tx (e.g. signing key lookup in auth-sig)
            // so future loads and transactions prefetch them in parallel.
            const { result: txResult, paths: finishPaths } =
                await this.hostDb.trackReadsAsync(async () =>
                    Promise.resolve(
                        this.supervisorCall(
                            getCallArgs(
                                "transact",
                                "admin",
                                "admin",
                                "finish-tx",
                                [],
                            ),
                        ),
                    ),
                );
            this.recordPreloadReadPaths(finishPaths);
            txSubmitted = true;
            if (txResult !== null && txResult !== undefined) {
                console.warn(txResult);
            }

            result = callResult;
        } catch (e) {
            if (e instanceof PromptSignal && e.kind === "prompt") {
                result = new RedirectErrorObject(
                    { service: "host", plugin: "prompt" },
                    "user_prompt_request",
                );
            } else if (
                e instanceof PromptSignal &&
                e.kind === "embedded-error"
            ) {
                result = new PluginErrorObject(
                    { service: "host", plugin: "prompt" },
                    "Cannot prompt in embedded mode",
                );
            } else if (
                e instanceof PromptSignal &&
                e.kind === "preload-error"
            ) {
                result = new PluginErrorObject(
                    { service: "host", plugin: "prompt" },
                    "Cannot trigger user prompt during plugin preload",
                );
            } else {
                const err = getRecoverableError(e);
                if (err) {
                    result = new PluginErrorObject(err.producer, err.message);
                } else {
                    console.error(
                        `[Supervisor] Call failed (${args.service}:${args.plugin}/${args.intf ?? ""}->${args.method}):`,
                        e,
                    );
                    result = e;
                }
            }
        }
        if (this.hostDb.hasQueuedWrites() || args.service === "accounts") {
            this.authServicesDirty = true;
            invalidateHttpCache({ services: ["accounts", "auth-sig"] });
        }
        if (txSubmitted) {
            if (
                args.service === "setcode" ||
                args.service === "packages" ||
                args.service === "dyn-ld"
            ) {
                invalidateHttpCache({ all: true });
                invalidateServiceMapFreshness();
            } else if (
                args.service === "accounts" ||
                args.service.startsWith("auth-") ||
                args.service === "staged-tx"
            ) {
                invalidateHttpCache({ services: ["accounts", "auth-sig"] });
            } else if (args.service === "vserver") {
                invalidateHttpCache({ services: ["vserver"] });
            }
        }
        try {
            await this.flushAndReply(id, result, txSubmitted);
        } finally {
            this.plugins.disposeAll();
            this.cleanupSessionState();
        }
    }
}
