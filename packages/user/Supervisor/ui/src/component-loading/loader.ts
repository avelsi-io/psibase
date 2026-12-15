import { generate } from "@bytecodealliance/jco/component";
import * as cliNs from "@bytecodealliance/preview2-shim/cli";
import * as clocksNs from "@bytecodealliance/preview2-shim/clocks";
import * as filesystemNs from "@bytecodealliance/preview2-shim/filesystem";
import * as ioNs from "@bytecodealliance/preview2-shim/io";
import * as randomNs from "@bytecodealliance/preview2-shim/random";

import { kebabToCamel, kebabToPascal } from "../case.js";
import { CallstackImports, HostInterface } from "../host-interface.js";
import { assert, composer } from "../utils.js";
import { ComponentAPI, Functions, Interface } from "../wit-extraction.js";

type GenerateOptions = Parameters<typeof generate>[1];

type PluginImports = Record<string, Record<string, unknown>>;

const cli = cliNs as any;
const clocks = clocksNs as any;
const filesystem = filesystemNs as any;
const io = ioNs as any;
const random = randomNs as any;

// Whitelisted WASI imports. Each entry maps a WIT interface to its shim object.
// As we discover that plugins need additional WASI imports, we can add them,
// but each added shim should be validated.
function getWasiImports(): PluginImports {
    return {
        "wasi:cli/environment": cli.environment,
        "wasi:cli/exit": cli.exit,
        "wasi:cli/stderr": cli.stderr,
        "wasi:cli/stdin": cli.stdin,
        "wasi:cli/stdout": cli.stdout,
        "wasi:clocks/wall-clock": clocks.wallClock,
        "wasi:clocks/monotonic-clock": clocks.monotonicClock,
        "wasi:filesystem/types": filesystem.types,
        "wasi:filesystem/preopens": filesystem.preopens,
        "wasi:io/error": io.error,
        "wasi:io/streams": io.streams,
        "wasi:random/random": random.random,
    };
}
export function isWasmJspiAvailable(): boolean {
    return (
        typeof WebAssembly !== "undefined" &&
        typeof (WebAssembly as typeof WebAssembly & { Suspending?: unknown })
            .Suspending === "function"
    );
}

// Bridge functions that may fetch or call back into a plugin.
const JSPI_BRIDGE_FUNCS = new Set([
    "send-request",
    "sign",
    "sign-explicit",
    "import-key",
    "import-key-transient",
]);

function collectJspiImportNames({ interfaces }: Functions): string[] {
    const names: string[] = [];
    for (const intf of interfaces) {
        if (intf.namespace === "wasi") continue;
        const id = `${intf.namespace}:${intf.package}/${intf.name}`;
        for (const func of intf.funcs) {
            if (
                intf.namespace === "supervisor" &&
                !(intf.package === "bridge" && JSPI_BRIDGE_FUNCS.has(func.name))
            ) {
                continue;
            }
            names.push(`${id}#${func.name}`);
        }
    }
    return names;
}

// The callstack leaf's exports stay synchronous: the Supervisor mirrors
//   frames onto it from synchronous code.
function collectJspiExportNames({ interfaces, funcs }: Functions): string[] {
    const names: string[] = [];
    for (const intf of interfaces) {
        if (intf.namespace === "wasi" || intf.namespace === "supervisor") {
            continue;
        }
        const id = `${intf.namespace}:${intf.package}/${intf.name}`;
        for (const func of intf.funcs) {
            names.push(`${id}#${func.name}`, `${intf.name}#${func.name}`);
        }
    }
    for (const func of funcs) {
        names.push(func.name);
    }
    return names;
}

// Under JSPI every plugin export is promising, because jco makes any export
//   that may reach a suspending import promising. Proxies return the callee's
//   promise, and the caller's import suspends on it.
function jspiNames(api: ComponentAPI): JspiNames | undefined {
    if (!isWasmJspiAvailable()) return undefined;
    return {
        imports: collectJspiImportNames(api.importedFuncs),
        exports: collectJspiExportNames(api.exportedFuncs),
    };
}

interface JspiNames {
    imports: string[];
    exports: string[];
}

export interface ServiceMap {
    [key: string]: string;
}

export function getPluginService(
    services: ServiceMap | null,
    namespace: string,
): string {
    if (services) {
        if (namespace in services) {
            return services[namespace];
        } else {
            throw new Error(`Cannot find service for ${namespace}`);
        }
    } else {
        return namespace;
    }
}

function buildProxiedImports(
    { interfaces: allInterfaces, funcs: freeFunctions }: Functions,
    host: HostInterface,
    services: ServiceMap | null,
): PluginImports {
    assert(
        freeFunctions.length === 0,
        `TODO: Plugins may not import freestanding functions.`,
    );

    const imports: PluginImports = {};
    for (const intf of allInterfaces) {
        if (intf.namespace === "wasi" || intf.namespace === "supervisor")
            continue;

        const key = `${intf.namespace}:${intf.package}/${intf.name}`;

        if (intf.funcs.length === 0) {
            imports[key] = {};
        } else {
            imports[key] = buildInterfaceProxy(intf, host, services);
        }
    }
    return imports;
}

function buildInterfaceProxy(
    intf: Interface,
    host: HostInterface,
    services: ServiceMap | null,
): Record<string, unknown> {
    const proxy: Record<string, unknown> = {};
    for (const func of intf.funcs) {
        if (isResourceMethod(func.name)) {
            addResourceProxy(
                proxy,
                intf,
                func.name,
                func.dynamicLink,
                host,
                services,
            );
        } else if (func.dynamicLink) {
            proxy[kebabToCamel(func.name)] = (
                pluginRef: { handle: number },
                ...args: unknown[]
            ) =>
                host.callDyn({
                    handle: pluginRef.handle,
                    method: func.name,
                    params: args,
                });
        } else {
            const service = getPluginService(services, intf.namespace);
            proxy[kebabToCamel(func.name)] = (...args: unknown[]) =>
                host.call({
                    service,
                    plugin: intf.package,
                    intf: intf.name,
                    method: func.name,
                    params: args,
                });
        }
    }
    return proxy;
}

function isResourceMethod(name: string): boolean {
    return (
        name.includes("[constructor]") ||
        name.includes("[method]") ||
        name.includes("[static]")
    );
}

function addResourceProxy(
    proxy: Record<string, unknown>,
    intf: Interface,
    funcName: string,
    isDynamic: boolean,
    host: HostInterface,
    services: ServiceMap | null,
): void {
    if (isDynamic) {
        throw new Error(`Dynamic resource methods are not supported`);
    }

    const bracketIndex = funcName.indexOf("]");
    const dotIndex = funcName.indexOf(".", bracketIndex);
    const rawResourceName =
        dotIndex !== -1
            ? funcName.substring(bracketIndex + 1, dotIndex)
            : funcName.substring(bracketIndex + 1);

    // The component parser returns raw WIT kebab-case names; jco expects the
    //   resource class in PascalCase and methods in camelCase as JS identifiers.
    const className = kebabToPascal(rawResourceName);

    let resourceClass = proxy[className] as any;
    if (!resourceClass) {
        resourceClass = class {
            handle: number | undefined;
        };
        proxy[className] = resourceClass;
    }

    let rawMethodName: string;
    if (funcName.includes("[constructor]")) {
        rawMethodName = "constructor";
    } else if (funcName.includes("[method]") || funcName.includes("[static]")) {
        rawMethodName = funcName.split("]")[1].split(".")[1];
    } else {
        throw new Error(`Invalid resource method name: ${funcName}`);
    }
    const jsMethodName = kebabToCamel(rawMethodName);
    const service = getPluginService(services, intf.namespace);

    const callResource = (handle: number | undefined, ...args: unknown[]) =>
        host.callResource({
            service,
            plugin: intf.package,
            intf: intf.name,
            type: rawResourceName,
            handle,
            method: rawMethodName,
            params: args,
        });

    if (rawMethodName === "constructor") {
        const origProto = resourceClass.prototype;
        const newClass = class {
            handle: number | undefined;
            constructor(...args: unknown[]) {
                const handle = callResource(undefined, ...args);
                // Under JSPI the importer suspends on the constructed instance.
                if (handle instanceof Promise) {
                    return handle.then((h: number) => {
                        this.handle = h;
                        return this;
                    }) as any;
                }
                this.handle = handle as number;
            }
        };

        // WIT does not mandate that the constructor appears before static methods in the
        //   source, so a static method may already be attached to the placeholder class
        Object.assign(newClass, resourceClass);
        Object.assign(newClass.prototype, origProto);
        proxy[className] = newClass;
    } else if (funcName.includes("[static]")) {
        resourceClass[jsMethodName] = (...args: unknown[]) =>
            callResource(undefined, ...args);
    } else {
        resourceClass.prototype[jsMethodName] = function (
            this: { handle: number | undefined },
            ...args: unknown[]
        ) {
            return callResource(this.handle, ...args);
        };
    }
}

export interface InstantiateResult {
    exports: Record<string, unknown>;
}

export interface CompiledPlugin {
    instantiate: () => Promise<InstantiateResult>;
}

// Transpile a WASM component via jco and pre-compile all core modules.
// Returns a handle whose instantiate() allocates Memory and produces exports.
async function compileWasmComponent(
    wasmBytes: Uint8Array,
    imports: PluginImports,
    debugFileName: string,
    namespacedExports = false,
    jspi?: JspiNames,
): Promise<CompiledPlugin> {
    const name = "component";
    const opts: GenerateOptions = {
        name,
        noTypescript: true,
        instantiation: { tag: "async" },
        noNodejsCompat: true,
        tlaCompat: false,
        validLiftingOptimization: false,
        noNamespacedExports: !namespacedExports,
        tracing: false,
        ...(jspi && { asyncMode: { tag: "jspi", val: jspi } }),
    };

    const { files: transpiledFiles } = await generate(wasmBytes, opts);

    const coreWasmFiles: Array<[string, Uint8Array]> = [];
    let jsSource: string | null = null;

    for (const [fileName, content] of transpiledFiles) {
        if (fileName.endsWith(".wasm")) {
            coreWasmFiles.push([fileName, content]);
        } else if (fileName.endsWith(".js")) {
            jsSource = new TextDecoder().decode(content);
        }
    }

    assert(jsSource !== null, "jco generate produced no JS file");

    // If a future jco version (or some adversarial input) ever caused it to emit a
    //   static `import`/`export ... from`, the browser would silently fetch it.
    //
    // Refuse to load anything we don't recognize.
    const staticImportRegex =
        /^[ \t]*(?:import\s+(?:['"]|[\w*${}\s,]+from\s+['"])|export\s+(?:\*|[\w*${}\s,]+)\s+from\s+['"])/m;
    if (staticImportRegex.test(jsSource)) {
        throw new Error(
            `Refusing to load ${debugFileName}: jco-generated JS contains unexpected module-level import/export-from statements`,
        );
    }

    // Pre-compile all core modules (cheap — no Memory allocated)
    const compiledModules = new Map<string, WebAssembly.Module>();
    await Promise.all(
        coreWasmFiles.map(async ([fileName, bytes]) => {
            const buffer = bytes.buffer.slice(
                bytes.byteOffset,
                bytes.byteOffset + bytes.byteLength,
            ) as ArrayBuffer;
            compiledModules.set(fileName, await WebAssembly.compile(buffer));
        }),
    );

    const getCoreModule = async (path: string): Promise<WebAssembly.Module> => {
        const mod = compiledModules.get(path);
        if (!mod) throw new Error(`Core module not found: ${path}`);
        return mod;
    };

    // Import the jco-generated JS module via blob URL
    const namedSource = `${jsSource}\n//# sourceURL=${debugFileName}`;
    const blob = new Blob([namedSource], { type: "text/javascript" });
    const url = URL.createObjectURL(blob);
    const jcoModule = await import(url);
    URL.revokeObjectURL(url);

    return {
        instantiate: async () => ({
            exports: await jcoModule.instantiate(getCoreModule, imports),
        }),
    };
}

function assertSupervisorImportsSatisfied(
    service: string,
    privileged: boolean,
    importedFuncs: Functions,
    imports: PluginImports,
): void {
    for (const intf of importedFuncs.interfaces) {
        if (intf.namespace !== "supervisor") continue;

        if (intf.funcs.length === 0) continue;

        const key = `${intf.namespace}:${intf.package}/${intf.name}`;

        // callstack grant is decided by bindCallstackImports, not host privilege.
        if (intf.package !== "callstack" && !privileged) {
            throw new Error(
                `Plugin ${service} imports ${key} but is not privileged`,
            );
        }

        const provided = imports[key];
        if (!provided) {
            throw new Error(
                `Plugin ${service} imports ${key}, but the host does not provide it`,
            );
        }

        for (const func of intf.funcs) {
            if (isResourceMethod(func.name)) continue;
            const jsName = kebabToCamel(func.name);
            if (typeof provided[jsName] !== "function") {
                throw new Error(
                    `Plugin ${service} imports ${key}.${func.name}, but the host does not provide it`,
                );
            }
        }
    }
}

// `importedFuncs` is always the authored plugin's API. `tracer` is true only
//   when the bytes being compiled are the Supervisor-generated wrapper.
export function bindCallstackImports(
    service: string,
    plugin: string,
    importedFuncs: Functions,
    callstack: CallstackImports,
    tracer: boolean,
): PluginImports {
    const bound: PluginImports = tracer
        ? {
              "supervisor:callstack/write":
                  callstack["supervisor:callstack/write"],
          }
        : {};

    const callstackIntfs = importedFuncs.interfaces.filter(
        (intf) =>
            intf.namespace === "supervisor" &&
            intf.package === "callstack" &&
            intf.funcs.length > 0,
    );
    if (callstackIntfs.length === 0) {
        return bound;
    }

    const id = `${service}:${plugin}`;
    const isHostClient = service === "host" && plugin === "client";

    for (const intf of callstackIntfs) {
        if (intf.name === "write") {
            throw new Error(
                `Plugin ${id} imports supervisor:callstack/write but is not a generated tracer`,
            );
        }
        if (intf.name !== "read") {
            throw new Error(
                `Plugin ${id} imports supervisor:callstack/${intf.name} but is not allowed to bind supervisor:callstack`,
            );
        }
        if (!isHostClient) {
            throw new Error(
                `Plugin ${id} imports supervisor:callstack/read but is not host:client`,
            );
        }
    }

    return {
        ...bound,
        "supervisor:callstack/read": callstack["supervisor:callstack/read"],
    };
}

function exportsFunctions({ interfaces, funcs }: Functions): boolean {
    return funcs.length > 0 || interfaces.some((intf) => intf.funcs.length > 0);
}

// Holds the frames tracers push, so it is never traced itself.
export function isCallstackLeaf(service: string, plugin: string): boolean {
    return service === "host" && plugin === "callstack";
}

async function wrapWithTracer(
    wasmBytes: Uint8Array,
    service: string,
    plugin: string,
): Promise<Uint8Array> {
    const c = await composer();
    try {
        return c.wrap(wasmBytes, service);
    } catch (e: any) {
        const detail = e?.payload ?? (e instanceof Error ? e.message : e);
        throw new Error(
            `Failed to wrap ${service}:${plugin} with its tracer: ${detail}`,
        );
    }
}

export interface PluginCompilation {
    compiled: CompiledPlugin;
    // The generated tracer pushes this plugin's call-stack frame, so the
    //   Supervisor must not push one for calls into it.
    stackManagedByTracer: boolean;
}

export async function compilePlugin(
    service: string,
    plugin: string,
    privileged: boolean,
    wasmBytes: Uint8Array,
    pluginHost: HostInterface,
    api: ComponentAPI,
    services: ServiceMap | null,
): Promise<PluginCompilation> {
    const traced =
        exportsFunctions(api.exportedFuncs) &&
        !isCallstackLeaf(service, plugin);
    const imports: PluginImports = {
        ...getWasiImports(),
        ...(privileged ? pluginHost.bridge : {}),
        ...bindCallstackImports(
            service,
            plugin,
            api.importedFuncs,
            pluginHost.callstack,
            traced,
        ),
        ...buildProxiedImports(api.importedFuncs, pluginHost, services),
    };
    assertSupervisorImportsSatisfied(
        service,
        privileged,
        api.importedFuncs,
        imports,
    );
    const bytes = traced
        ? await wrapWithTracer(wasmBytes, service, plugin)
        : wasmBytes;
    return {
        compiled: await compileWasmComponent(
            bytes,
            imports,
            `${service}.plugin.js`,
            false,
            jspiNames(api),
        ),
        stackManagedByTracer: traced,
    };
}

// Compiles a composite the composer generated in this session. The composer's
//   wiring policy already decided which members may import the bridge and
//   the callstack, so the composite binds all of them.
//   Exports stay namespaced because members' interface names collide.
export async function compileComposite(
    wasmBytes: Uint8Array,
    pluginHost: HostInterface,
    api: ComponentAPI,
    services: ServiceMap,
    debugFileName: string,
): Promise<CompiledPlugin> {
    const imports: PluginImports = {
        ...getWasiImports(),
        ...pluginHost.bridge,
        ...pluginHost.callstack,
        ...buildProxiedImports(api.importedFuncs, pluginHost, services),
    };
    assertSupervisorImportsSatisfied(
        debugFileName,
        true,
        api.importedFuncs,
        imports,
    );
    return compileWasmComponent(
        wasmBytes,
        imports,
        debugFileName,
        true,
        jspiNames(api),
    );
}

// Loads a utility WASM component (not a plugin) with only WASI imports.
// Compiles and immediately instantiates since utilities like the parser
// are always needed.
export async function loadBasic(
    wasmBytes: Uint8Array,
    debugFileName: string,
): Promise<InstantiateResult> {
    const compiled = await compileWasmComponent(
        wasmBytes,
        getWasiImports(),
        debugFileName,
    );
    return compiled.instantiate();
}
