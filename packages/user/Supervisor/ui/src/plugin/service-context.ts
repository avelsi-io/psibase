import { pluginString, postGraphQLGetJson, siblingUrl } from "@psibase/common-lib";

import { ServiceMap } from "../component-loading/loader";
import { HostInterface } from "../host-interface";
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

// One lookup per service per page. Concurrent misses in the same tick are
//   coalesced into a single aliased GraphQL query to dyn-ld.
const serviceMaps = new Map<string, Promise<ServiceMap | null>>();
let pendingBatch: PendingLookup[] = [];
let batchScheduled = false;

async function flushServiceMapBatch(): Promise<void> {
    const batch = pendingBatch;
    pendingBatch = [];
    batchScheduled = false;
    if (batch.length === 0) return;

    if (batch.length === 1) {
        const item = batch[0];
        try {
            item.resolve(await fetchSingleServiceMap(item.service));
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
        batch.forEach((item, i) => {
            item.resolve(toServiceMap(data[`s${i}`]));
        });
    } catch {
        // Isolate a single bad service (e.g. from a stale hint) from the rest.
        await Promise.all(
            batch.map(async (item) => {
                try {
                    item.resolve(await fetchSingleServiceMap(item.service));
                } catch (err) {
                    item.reject(err);
                }
            }),
        );
    }
}

export function serviceMapOnce(service: string): Promise<ServiceMap | null> {
    let map = serviceMaps.get(service);
    if (!map) {
        map = new Promise<ServiceMap | null>((resolve, reject) => {
            pendingBatch.push({ service, resolve, reject });
            if (!batchScheduled) {
                batchScheduled = true;
                queueMicrotask(() => {
                    void flushServiceMapBatch();
                });
            }
        });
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
