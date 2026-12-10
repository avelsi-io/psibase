import { pluginString, postGraphQLGetJson, siblingUrl } from "@psibase/common-lib";

import { ServiceMap } from "../component-loading/loader";
import { HostInterface } from "../host-interface";
import { readHint, writeHint } from "../utils";
import { Plugin } from "./plugin";

export interface LoadedPlugin {
    plugin: Plugin;
    new: boolean;
}

type ServiceDepEntry = {
    deps: {
        name: string;
        service: string;
    }[];
} | null;

type BatchedServiceUiDeps = {
    data?: Record<string, ServiceDepEntry>;
    errors?: unknown[];
};

function toServiceMap(entry: ServiceDepEntry | undefined): ServiceMap | null {
    if (!entry) return null;
    const map = {} as ServiceMap;
    for (const { name, service } of entry.deps) {
        map[name] = service;
    }
    return map;
}

async function fetchSingleServiceMap(
    service: string,
): Promise<ServiceMap | null> {
    const url = siblingUrl(null, "dyn-ld", `/graphql`);
    const query = `query { depsFor(service: ${JSON.stringify(service)}) { deps { name service }}}`;
    const result = await postGraphQLGetJson<BatchedServiceUiDeps>(url, query);
    if (!result?.data || result.errors?.length) {
        throw new Error(`Failed to fetch service map for ${service}`);
    }
    return toServiceMap(result.data.depsFor);
}

interface PendingLookup {
    service: string;
    resolve: (map: ServiceMap | null) => void;
    reject: (err: unknown) => void;
}

interface ServiceMapHintEntry {
    map: ServiceMap | null;
    fetchedAt: number;
}

type ServiceMapHints = Record<string, ServiceMapHintEntry>;
const SERVICE_MAP_HINTS = "serviceMaps";
const MAX_SERVICE_MAP_HINTS = 128;
const SERVICE_MAP_FRESH_MS = 5 * 60 * 1000;
const NAME = /^[a-z0-9_+-]+$/;

let cachedHints: ServiceMapHints | undefined;

function isValidServiceMap(value: unknown): value is ServiceMap | null {
    if (value === null) return true;
    if (!value || typeof value !== "object" || Array.isArray(value)) {
        return false;
    }
    return Object.entries(value).every(
        ([k, v]) =>
            typeof k === "string" &&
            typeof v === "string" &&
            NAME.test(k) &&
            NAME.test(v),
    );
}

function parseHintEntry(raw: unknown): ServiceMapHintEntry | undefined {
    if (
        raw &&
        typeof raw === "object" &&
        !Array.isArray(raw) &&
        "map" in raw &&
        "fetchedAt" in raw
    ) {
        const entry = raw as { map: unknown; fetchedAt: unknown };
        if (
            isValidServiceMap(entry.map) &&
            typeof entry.fetchedAt === "number" &&
            Number.isFinite(entry.fetchedAt)
        ) {
            return { map: entry.map, fetchedAt: entry.fetchedAt };
        }
        return undefined;
    }
    // Backwards-compatible with older un-timestamped hint format: treat as stale.
    if (isValidServiceMap(raw)) {
        return { map: raw, fetchedAt: 0 };
    }
    return undefined;
}

function readServiceMapHints(): ServiceMapHints {
    if (!cachedHints) {
        const raw = readHint<Record<string, unknown>>(SERVICE_MAP_HINTS);
        const clean: ServiceMapHints = {};
        if (raw && typeof raw === "object" && !Array.isArray(raw)) {
            for (const [service, value] of Object.entries(raw)) {
                if (!NAME.test(service)) continue;
                const entry = parseHintEntry(value);
                if (entry) {
                    clean[service] = entry;
                }
            }
        }
        cachedHints = clean;
    }
    return cachedHints;
}

function rememberServiceMaps(updates: Array<[string, ServiceMap | null]>): void {
    if (updates.length === 0) return;
    const hints = readServiceMapHints();
    const now = Date.now();
    let changed = false;
    for (const [service, map] of updates) {
        if (!NAME.test(service)) continue;
        delete hints[service];
        hints[service] = { map, fetchedAt: now };
        changed = true;
    }
    if (!changed) return;
    const keys = Object.keys(hints);
    for (const old of keys.slice(0, keys.length - MAX_SERVICE_MAP_HINTS)) {
        delete hints[old];
    }
    writeHint(SERVICE_MAP_HINTS, hints);
}

export function invalidateServiceMapFreshness(): void {
    const hints = readServiceMapHints();
    let changed = false;
    for (const service of Object.keys(hints)) {
        if (hints[service].fetchedAt !== 0) {
            hints[service] = { map: hints[service].map, fetchedAt: 0 };
            changed = true;
        }
    }
    if (changed) {
        writeHint(SERVICE_MAP_HINTS, hints);
    }
    serviceMaps.clear();
}

// One lookup per service per page. Concurrent misses in the same tick are
//   coalesced into a single aliased GraphQL query to dyn-ld. Previously seen
//   maps are served from localStorage immediately and refreshed in the
//   background (stale-while-revalidate).
const serviceMaps = new Map<string, Promise<ServiceMap | null>>();
let pendingBatch: PendingLookup[] = [];
let batchScheduled = false;

function scheduleBatchLookup(service: string): Promise<ServiceMap | null> {
    return new Promise<ServiceMap | null>((resolve, reject) => {
        pendingBatch.push({ service, resolve, reject });
        if (!batchScheduled) {
            batchScheduled = true;
            queueMicrotask(() => {
                void flushServiceMapBatch();
            });
        }
    });
}

async function flushServiceMapBatch(): Promise<void> {
    const batch = pendingBatch;
    pendingBatch = [];
    batchScheduled = false;
    if (batch.length === 0) return;

    if (batch.length === 1) {
        const item = batch[0];
        try {
            const map = await fetchSingleServiceMap(item.service);
            rememberServiceMaps([[item.service, map]]);
            item.resolve(map);
        } catch (err) {
            item.reject(err);
        }
        return;
    }

    const url = siblingUrl(null, "dyn-ld", `/graphql`);
    const fields = batch
        .map(
            (item, i) =>
                `s${i}: depsFor(service: ${JSON.stringify(item.service)}) { deps { name service } }`,
        )
        .join(" ");
    const query = `query { ${fields} }`;

    try {
        const result = await postGraphQLGetJson<BatchedServiceUiDeps>(
            url,
            query,
        );
        if (!result?.data || result.errors?.length) {
            throw new Error("Batched dyn-ld query failed");
        }
        const data = result.data;
        const updates: Array<[string, ServiceMap | null]> = [];
        batch.forEach((item, i) => {
            const map = toServiceMap(data[`s${i}`]);
            updates.push([item.service, map]);
            item.resolve(map);
        });
        rememberServiceMaps(updates);
    } catch {
        // Isolate a single bad service (e.g. from a stale hint) from the rest.
        const updates: Array<[string, ServiceMap | null]> = [];
        await Promise.all(
            batch.map(async (item) => {
                try {
                    const map = await fetchSingleServiceMap(item.service);
                    updates.push([item.service, map]);
                    item.resolve(map);
                } catch (err) {
                    item.reject(err);
                }
            }),
        );
        rememberServiceMaps(updates);
    }
}

export function serviceMapOnce(service: string): Promise<ServiceMap | null> {
    let map = serviceMaps.get(service);
    if (!map) {
        const hints = readServiceMapHints();
        if (Object.prototype.hasOwnProperty.call(hints, service)) {
            const entry = hints[service];
            const remembered = entry.map;
            map = Promise.resolve(remembered ? { ...remembered } : null);
            serviceMaps.set(service, map);
            // Refresh in the background once older than SERVICE_MAP_FRESH_MS so
            // relinked packages are picked up without hitting dyn-ld on every reload.
            if (Date.now() - entry.fetchedAt >= SERVICE_MAP_FRESH_MS) {
                scheduleBatchLookup(service).catch(() => {});
            }
            return map;
        }
        map = scheduleBatchLookup(service);
        serviceMaps.set(service, map);
        // A failed lookup is not kept: the next caller tries again.
        map.catch(() => {
            if (serviceMaps.get(service) === map) {
                serviceMaps.delete(service);
            }
        });
    }
    return map;
}

// Starts the lookup for a service that is expected to be loaded soon.
export function prefetchServiceMap(service: string): void {
    serviceMapOnce(service).catch(() => {});
}

// Exposed for unit tests only.
export function resetServiceMapCacheForTest(): void {
    serviceMaps.clear();
    pendingBatch = [];
    batchScheduled = false;
    cachedHints = undefined;
}

// A service can serve multiple plugins, but each plugin does not have a meaninful identity
//   outside of the service that serves the plugin. This class is given a single host interface
//   from the supervisor, and facilitates loading that interface into each plugin served by the
//   service.
export class ServiceContext {
    private service: string;
    private plugins: Plugin[] = [];
    private hostInterface: HostInterface;
    private services: Promise<ServiceMap | null>;

    constructor(service: string, hostInterface: HostInterface) {
        this.service = service;
        this.hostInterface = hostInterface;
        this.services = serviceMapOnce(service);
    }

    loadPlugin(plugin: string): LoadedPlugin {
        let p: Plugin | undefined = this.plugins.find(
            (p) => p.id.service == this.service && p.id.plugin == plugin,
        );
        if (p) {
            return { plugin: p, new: false };
        }

        p = new Plugin(
            { service: this.service, plugin },
            this.hostInterface,
            this.services,
        );
        this.plugins.push(p);
        // Evict a plugin if fetch/parse/compile fails so subsequent calls retry
        // cleanly instead of reusing a permanently rejected Plugin instance.
        const evict = () => {
            const idx = this.plugins.indexOf(p);
            if (idx !== -1) {
                this.plugins.splice(idx, 1);
            }
        };
        p.fetched.catch(evict);
        p.parsed.catch(evict);
        p.ready.catch(evict);
        return { plugin: p, new: true };
    }

    hasLoaded(plugin: Plugin): boolean {
        return this.plugins.some(
            (p) =>
                p.id.plugin === plugin.id.plugin &&
                p.id.service === plugin.id.service,
        );
    }

    async instantiateAll(): Promise<void> {
        await Promise.all(this.plugins.map((p) => p.instantiate()));
    }

    disposeAll(): string[] {
        const disposed: string[] = [];
        for (const plugin of this.plugins) {
            if (plugin.dispose()) {
                disposed.push(pluginString(plugin.id));
            }
        }
        return disposed;
    }
}
