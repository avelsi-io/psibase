import { QualifiedPluginId, isEqual, pluginString } from "@psibase/common-lib";

import { pluginWasmUrl, prefetchWasm, readHint, writeHint } from "../utils";
import { Plugins } from "./plugins";
import { prefetchServiceMap } from "./service-context";

// Dependencies are only known once a plugin has been downloaded and parsed, so
//   a plugin tree loads one level per network round trip. The trees seen on
//   earlier page loads are remembered, keyed by their roots, so the next load
//   can request the whole tree at once.
//
// A remembered tree is only a hint. It starts downloads; what is loaded is
//   still decided by parsing each plugin. A stale entry costs a wasted
//   request, and a missing one costs the round trip it always did.
type DependencyHints = Record<string, QualifiedPluginId[]>;
const DEPENDENCY_HINTS = "pluginDependencies";
const MAX_DEPENDENCY_HINTS = 64;
const NAME = /^[a-z0-9-]+$/;

const hintKey = (roots: QualifiedPluginId[]): string =>
    roots.map(pluginString).sort().join(",");

const isPluginId = (id: unknown): id is QualifiedPluginId => {
    const { service, plugin } = (id ?? {}) as Partial<QualifiedPluginId>;
    return (
        typeof service === "string" &&
        typeof plugin === "string" &&
        NAME.test(service) &&
        NAME.test(plugin)
    );
};

let cachedHints: DependencyHints | undefined;

const readDependencyHints = (): DependencyHints => {
    if (!cachedHints) {
        const hints = readHint<DependencyHints>(DEPENDENCY_HINTS);
        cachedHints = hints && typeof hints === "object" ? hints : {};
    }
    return cachedHints;
};

const prefetchPlugin = (id: QualifiedPluginId): void => {
    if (id.service === "wasi" || id.service === "supervisor") return;
    if (!isPluginId(id)) return;
    prefetchServiceMap(id.service);
    prefetchWasm(pluginWasmUrl(id.service, id.plugin));
};

const prefetchRemembered = (key: string): void => {
    const remembered = readDependencyHints()[key];
    if (!Array.isArray(remembered)) return;
    for (const id of remembered.filter(isPluginId)) {
        prefetchPlugin(id);
    }
};

const remember = (key: string, tree: QualifiedPluginId[]): void => {
    const hints = readDependencyHints();
    if (JSON.stringify(hints[key]) === JSON.stringify(tree)) return;

    // Re-inserting moves the key to the end, so the oldest are dropped first.
    delete hints[key];
    hints[key] = tree;
    const keys = Object.keys(hints);
    for (const old of keys.slice(0, keys.length - MAX_DEPENDENCY_HINTS)) {
        delete hints[old];
    }
    writeHint(DEPENDENCY_HINTS, hints);
};

// Exposed for unit tests only.
export const resetDependencyHintsCacheForTest = (): void => {
    cachedHints = undefined;
};

class PluginIdSet {
    private items: Set<string> = new Set<string>();

    add(item: QualifiedPluginId): void {
        const key = JSON.stringify(item);
        this.items.add(key);
    }

    has(item: QualifiedPluginId): boolean {
        const key = JSON.stringify(item);
        return this.items.has(key);
    }

    delete(item: QualifiedPluginId): boolean {
        const key = JSON.stringify(item);
        return this.items.delete(key);
    }

    clear(): void {
        this.items.clear();
    }

    values(): QualifiedPluginId[] {
        return Array.from(this.items).map((item) => JSON.parse(item));
    }

    size(): number {
        return this.items.size;
    }
}
export class PluginLoader {
    private plugins: Plugins;
    private allLoadedPlugins: PluginIdSet = new PluginIdSet();
    private currentPlugins: QualifiedPluginId[] = [];

    private reset() {
        this.allLoadedPlugins.clear();
        this.currentPlugins = [];
    }

    private async getAllDependencies(): Promise<QualifiedPluginId[]> {
        if (this.currentPlugins.length === 0) {
            return [];
        }

        const imports = await Promise.all(
            this.currentPlugins.map(async (pluginId) => {
                // Download and parse the plugin, read its imports to determine dependencies
                const p = this.plugins.getPlugin(pluginId).plugin;
                return await p.getDependencies();
            }),
        );

        // Flatten and deduplicate
        const dependencies = imports
            .flat()
            .reduce((acc: QualifiedPluginId[], current: QualifiedPluginId) => {
                if (!acc.some((obj) => isEqual(obj, current))) {
                    acc.push(current);
                }
                return acc;
            }, []);

        return dependencies;
    }

    private removeHostPlugins() {
        // Plugins at these namespace are built into the supervisor host itself and
        //  are not pulled from the chain.
        this.currentPlugins = this.currentPlugins.filter(
            (id) => id.service !== "wasi" && id.service !== "supervisor",
        );
    }

    private removeAlreadyAddedPlugins() {
        this.currentPlugins = this.currentPlugins.filter(
            (plugin) => !this.allLoadedPlugins.has(plugin),
        );
    }

    constructor(plugins: Plugins) {
        this.plugins = plugins;
    }

    public trackPlugins(plugins: QualifiedPluginId[]) {
        this.reset();
        this.currentPlugins = plugins;
    }

    public prefetch(plugins: QualifiedPluginId[]) {
        for (const id of plugins) {
            prefetchPlugin(id);
        }
        const roots = hintKey(plugins);
        if (roots) prefetchRemembered(roots);
    }

    public loadedPlugins(): QualifiedPluginId[] {
        return this.allLoadedPlugins.values();
    }

    public async processPlugins() {
        const roots = hintKey(this.currentPlugins);
        if (roots) prefetchRemembered(roots);

        let incomplete = false;
        while (this.currentPlugins.length > 0) {
            // Prune the currentPlugins list
            this.removeHostPlugins();
            this.removeAlreadyAddedPlugins();

            // Load the plugins
            for (const p of this.currentPlugins) {
                this.plugins.getPlugin(p);
                this.allLoadedPlugins.add(p);
            }

            const batch = this.currentPlugins;
            // Prepare to load all dependencies
            this.currentPlugins = await this.getAllDependencies();
            for (const id of batch) {
                try {
                    await this.plugins.getPlugin(id).plugin.fetched;
                } catch {
                    incomplete = true;
                }
            }
        }

        if (roots && !incomplete) remember(roots, this.allLoadedPlugins.values());
    }

    public async awaitReady() {
        await Promise.all(
            this.allLoadedPlugins
                .values()
                .map((p) => this.plugins.getPlugin(p).plugin.ready),
        );
    }
}
