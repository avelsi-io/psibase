import type { generate as JcoGenerate } from "@bytecodealliance/jco/component";
import * as cliNs from "@bytecodealliance/preview2-shim/cli";
import * as clocksNs from "@bytecodealliance/preview2-shim/clocks";
import * as filesystemNs from "@bytecodealliance/preview2-shim/filesystem";
import * as ioNs from "@bytecodealliance/preview2-shim/io";
import * as randomNs from "@bytecodealliance/preview2-shim/random";

import { kebabToCamel, kebabToPascal } from "../case.js";
import { CallstackImports, HostInterface } from "../host-interface.js";
import { assert } from "../utils.js";
import { ComponentAPI, Functions, Interface } from "../wit-extraction.js";
import {
    getCachedTranspiled,
    hashWasmBytes,
    setCachedTranspiled,
} from "./cache.js";

type GenerateOptions = Parameters<typeof JcoGenerate>[1];

let jcoGeneratePromise: Promise<typeof JcoGenerate> | undefined;
function getJcoGenerate(): Promise<typeof JcoGenerate> {
    if (!jcoGeneratePromise) {
        jcoGeneratePromise = import("@bytecodealliance/jco/component").then(
            (mod) => mod.generate,
        );
    }
    return jcoGeneratePromise;
}

type PluginImports = Record<string, Record<string, unknown>>;

export function isWasmJspiAvailable(): boolean {
    return (
        typeof WebAssembly !== "undefined" &&
        typeof (WebAssembly as typeof WebAssembly & { Suspending?: unknown })
            .Suspending === "function"
    );
}

/** Bridge imports whose host functions may return a Promise under JSPI. */
const JSPI_BRIDGE_FUNCS = new Set([
    "supervisor:bridge/intf#send-request",
    "supervisor:bridge/intf#sign",
    "supervisor:bridge/intf#sign-explicit",
    "supervisor:bridge/intf#import-key",
    "supervisor:bridge/intf#import-key-transient",
    "supervisor:bridge/database#get",
]);

export function collectJspiImportNames(importedFuncs: Functions): string[] {
    const names: string[] = [];
    for (const intf of importedFuncs.interfaces) {
        if (intf.namespace === "wasi") continue;
        const id = `${intf.namespace}:${intf.package}/${intf.name}`;
        if (intf.namespace === "supervisor") {
            for (const func of intf.funcs) {
                const name = `${id}#${func.name}`;
                if (JSPI_BRIDGE_FUNCS.has(name)) names.push(name);
            }
            continue;
        }
        // Any cross-plugin call (except resource constructors, which must stay
        // synchronous in JS) may transitively reach an async host:http or
        // host:db operation and return a Promise under JSPI.
        for (const func of intf.funcs) {
            if (isConstructorFunc(func.name)) continue;
            names.push(`${id}#${func.name}`);
            names.push(`${intf.name}#${func.name}`);
        }
    }
    return names;
}

function isConstructorFunc(name: string): boolean {
    return isResourceMethod(name) && name.includes("[constructor]");
}

export function collectJspiExportNames(exportedFuncs: Functions): string[] {
    const names: string[] = [];
    for (const intf of exportedFuncs.interfaces) {
        if (intf.namespace === "wasi") continue;
        const id = `${intf.namespace}:${intf.package}/${intf.name}`;
        for (const func of intf.funcs) {
            if (isConstructorFunc(func.name)) continue;
            names.push(`${id}#${func.name}`);
            names.push(`${intf.name}#${func.name}`);
        }
    }
    for (const func of exportedFuncs.funcs) {
        if (isConstructorFunc(func.name)) continue;
        names.push(func.name);
    }
    return names;
}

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
                host.syncCallDyn({
                    handle: pluginRef.handle,
                    method: func.name,
                    params: args,
                });
        } else {
            const service = getPluginService(services, intf.namespace);
            proxy[kebabToCamel(func.name)] = (...args: unknown[]) =>
                host.syncCall({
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
        host.syncCallResource({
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
                this.handle = callResource(undefined, ...args) as number;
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
    instantiate: (
        importsOverride?: PluginImports,
    ) => Promise<InstantiateResult>;
}

// Transpile a WASM component via jco (or reuse cached output from IndexedDB)
// and pre-compile all core modules. Returns a handle whose instantiate()
// allocates Memory and produces exports.
async function compileWasmComponent(
    wasmBytes: Uint8Array,
    imports: PluginImports,
    debugFileName: string,
    wasmHash?: string,
    jspi?: { imports: string[]; exports: string[] },
): Promise<CompiledPlugin> {
    const useJspi =
        jspi !== undefined &&
        (jspi.imports.length > 0 || jspi.exports.length > 0);
    if (useJspi && !isWasmJspiAvailable()) {
        throw new Error(
            `Cannot load ${debugFileName}: this browser cannot run plugins that need WebAssembly JSPI (WebAssembly.Suspending).`,
        );
    }

    const mode = useJspi ? "jspi" : "sync";
    const hash = wasmHash ?? (await hashWasmBytes(wasmBytes));
    let coreWasmFiles: Array<[string, Uint8Array]> = [];
    let jsSource: string | null = null;

    const cached = await getCachedTranspiled(hash, mode);
    if (cached) {
        coreWasmFiles = cached.coreWasmFiles;
        jsSource = cached.jsSource;
    } else {
        const name = "component";
        const opts: GenerateOptions = {
            name,
            noTypescript: true,
            instantiation: { tag: "async" },
            noNodejsCompat: true,
            tlaCompat: false,
            validLiftingOptimization: false,
            noNamespacedExports: true,
            tracing: false,
            ...(useJspi
                ? {
                      asyncMode: {
                          tag: "jspi" as const,
                          val: {
                              imports: jspi.imports,
                              exports: jspi.exports,
                          },
                      },
                  }
                : {}),
        };

        const generate = await getJcoGenerate();
        const { files: transpiledFiles } = await generate(wasmBytes, opts);

        for (const [fileName, content] of transpiledFiles) {
            if (fileName.endsWith(".wasm")) {
                coreWasmFiles.push([fileName, content]);
            } else if (fileName.endsWith(".js")) {
                jsSource = new TextDecoder().decode(content);
            }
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

    if (!cached) {
        void setCachedTranspiled(hash, { jsSource, coreWasmFiles }, mode);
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
        instantiate: async (importsOverride?: PluginImports) => ({
            exports: await jcoModule.instantiate(
                getCoreModule,
                importsOverride ?? imports,
            ),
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

export function bindCallstackImports(
    service: string,
    plugin: string,
    importedFuncs: Functions,
    callstack: CallstackImports,
): PluginImports {
    const callstackIntfs = importedFuncs.interfaces.filter(
        (intf) =>
            intf.namespace === "supervisor" &&
            intf.package === "callstack" &&
            intf.funcs.length > 0,
    );
    if (callstackIntfs.length === 0) {
        return {};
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
        "supervisor:callstack/read": callstack["supervisor:callstack/read"],
    };
}

export function buildPluginImports(
    service: string,
    plugin: string,
    privileged: boolean,
    pluginHost: HostInterface,
    api: ComponentAPI,
    services: ServiceMap | null,
): PluginImports {
    const imports: PluginImports = {
        ...getWasiImports(),
        ...(privileged ? pluginHost.bridge : {}),
        ...bindCallstackImports(
            service,
            plugin,
            api.importedFuncs,
            pluginHost.callstack,
        ),
        ...buildProxiedImports(api.importedFuncs, pluginHost, services),
    };
    assertSupervisorImportsSatisfied(
        service,
        privileged,
        api.importedFuncs,
        imports,
    );
    return imports;
}

export async function compilePlugin(
    service: string,
    plugin: string,
    privileged: boolean,
    wasmBytes: Uint8Array,
    pluginHost: HostInterface,
    api: ComponentAPI,
    services: ServiceMap | null,
    wasmHash?: string,
): Promise<CompiledPlugin> {
    const imports = buildPluginImports(
        service,
        plugin,
        privileged,
        pluginHost,
        api,
        services,
    );
    const jspiImports = collectJspiImportNames(api.importedFuncs);
    const jspi =
        isWasmJspiAvailable() && jspiImports.length > 0
            ? {
                  imports: jspiImports,
                  exports: collectJspiExportNames(api.exportedFuncs),
              }
            : undefined;
    return compileWasmComponent(
        wasmBytes,
        imports,
        `${service}.plugin.js`,
        wasmHash,
        jspi,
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
