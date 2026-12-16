import { QualifiedPluginId, pluginString } from "@psibase/common-lib";

import { CompiledPlugin, compileComposite } from "../component-loading";
import { ServiceMap } from "../component-loading/loader";
import { HostInterface } from "../host-interface";
import { composer, parser } from "../utils";
import { ComponentAPI } from "../wit-extraction";
import { Plugin } from "./plugin";
import { Plugins } from "./plugins";

interface Composite {
    members: QualifiedPluginId[];
    compiled: CompiledPlugin;
}

async function mergedServiceMap(
    members: Plugin[],
    api: ComponentAPI,
): Promise<ServiceMap> {
    const merged: ServiceMap = {};
    for (const map of await Promise.all(members.map((p) => p.services))) {
        for (const [namespace, service] of Object.entries(map ?? {})) {
            if (namespace in merged && merged[namespace] !== service) {
                throw new Error(
                    `Composite members map ${namespace} to both ${merged[namespace]} and ${service}`,
                );
            }
            merged[namespace] = service;
        }
    }
    // A member without a service map resolves namespaces to themselves.
    for (const intf of api.importedFuncs.interfaces) {
        merged[intf.namespace] ??= intf.namespace;
    }
    return merged;
}

// Composes an entry plugin's loaded import closure into one component and
//   routes every member's calls to a single shared instance of it.
export class Composites {
    private cache = new Map<string, Promise<Composite | null>>();

    constructor(
        private plugins: Plugins,
        private host: HostInterface,
    ) {}

    // Returns the composite's members, or none when the entry is not composed.
    async attach(entry: QualifiedPluginId): Promise<QualifiedPluginId[]> {
        const loaded = this.plugins
            .allPlugins()
            .filter((p) => p.getBytes() !== undefined);
        const isEntry = (p: Plugin) =>
            p.id.service === entry.service && p.id.plugin === entry.plugin;
        if (!loaded.some(isEntry)) return [];

        const key = [
            pluginString(entry),
            ...loaded.map((p) => pluginString(p.id)).sort(),
        ].join(",");
        let composite = this.cache.get(key);
        if (!composite) {
            composite = this.build(entry, loaded);
            this.cache.set(key, composite);
            composite.catch(() => this.cache.delete(key));
        }
        const built = await composite;
        if (!built) return [];

        let instance: Promise<{ exports: Record<string, unknown> }> | undefined;
        const instantiate = () => (instance ??= built.compiled.instantiate());
        for (const id of built.members) {
            this.plugins.getAssertPlugin(id).attachShared(instantiate);
        }
        return built.members;
    }

    private async build(
        entry: QualifiedPluginId,
        loaded: Plugin[],
    ): Promise<Composite | null> {
        const c = await composer();
        let result: {
            wasm: Uint8Array;
            composeSet: QualifiedPluginId[];
        };
        try {
            result = c.compose(
                entry,
                loaded.map((p) => ({
                    service: p.id.service,
                    plugin: p.id.plugin,
                    wasm: p.getBytes()!,
                })),
            );
        } catch (e: any) {
            const detail = e?.payload ?? (e instanceof Error ? e.message : e);
            throw new Error(
                `Failed to compose ${pluginString(entry)}: ${detail}`,
            );
        }
        // A lone member is already tracer-wrapped by its own compile.
        if (result.composeSet.length < 2) return null;

        const api = (await parser()).parse(
            "composite",
            result.wasm,
        ) as ComponentAPI;
        const members = result.composeSet.map((id) =>
            this.plugins.getAssertPlugin(id),
        );
        const compiled = await compileComposite(
            result.wasm,
            this.host,
            api,
            await mergedServiceMap(members, api),
            `${entry.service}.composite.js`,
        );
        return { members: result.composeSet, compiled };
    }
}
