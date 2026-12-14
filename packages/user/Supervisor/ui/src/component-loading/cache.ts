import { ComponentAPI } from "../wit-extraction";

const DB_NAME = "supervisor-plugin-cache";
const DB_VERSION = 1;
const STORE_NAME = "artifacts";

// Bump when the parser output shape or jco transpile options/version change.
const PARSE_SCHEMA_VERSION = "parse-v1";
const TRANSPILE_SCHEMA_VERSION = "jco-1.41.0-v2";
const MAX_ENTRIES = 200;

export type TranspileMode = "sync" | "jspi";

export interface TranspiledArtifact {
    jsSource: string;
    coreWasmFiles: Array<[string, Uint8Array]>;
}

interface StoredRecord<T> {
    value: T;
    updatedAt: number;
}

let dbPromise: Promise<IDBDatabase> | undefined;

function openDb(): Promise<IDBDatabase> | undefined {
    if (typeof indexedDB === "undefined") {
        return undefined;
    }
    if (!dbPromise) {
        dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
            try {
                const request = indexedDB.open(DB_NAME, DB_VERSION);
                request.onupgradeneeded = () => {
                    const db = request.result;
                    if (!db.objectStoreNames.contains(STORE_NAME)) {
                        db.createObjectStore(STORE_NAME);
                    }
                };
                request.onsuccess = () => resolve(request.result);
                request.onerror = () => reject(request.error);
            } catch (err) {
                reject(err);
            }
        });
        dbPromise.catch(() => {
            dbPromise = undefined;
        });
    }
    return dbPromise;
}

export async function hashWasmBytes(bytes: Uint8Array): Promise<string> {
    const digest = await crypto.subtle.digest("SHA-256", bytes as BufferSource);
    return [...new Uint8Array(digest)]
        .map((byte) => byte.toString(16).padStart(2, "0"))
        .join("");
}

async function readRecord<T>(key: string): Promise<T | undefined> {
    const opening = openDb();
    if (!opening) return undefined;
    try {
        const db = await opening;
        return await new Promise<T | undefined>((resolve) => {
            const tx = db.transaction(STORE_NAME, "readonly");
            const req = tx.objectStore(STORE_NAME).get(key) as IDBRequest<
                StoredRecord<T> | undefined
            >;
            tx.oncomplete = () => resolve(req.result?.value);
            tx.onabort = () => resolve(undefined);
            tx.onerror = () => resolve(undefined);
        });
    } catch {
        return undefined;
    }
}

async function writeRecord<T>(key: string, value: T): Promise<void> {
    const opening = openDb();
    if (!opening) return;
    try {
        const db = await opening;
        await new Promise<void>((resolve) => {
            const tx = db.transaction(STORE_NAME, "readwrite");
            const store = tx.objectStore(STORE_NAME);
            store.put({ value, updatedAt: Date.now() } as StoredRecord<T>, key);

            const countReq = store.count();
            countReq.onsuccess = () => {
                if (countReq.result <= MAX_ENTRIES) return;
                const toDelete = countReq.result - MAX_ENTRIES;
                const entries: Array<{ key: IDBValidKey; updatedAt: number }> =
                    [];
                const cursorReq = store.openCursor();
                cursorReq.onsuccess = () => {
                    const cursor = cursorReq.result;
                    if (cursor) {
                        const rec = cursor.value as StoredRecord<unknown>;
                        entries.push({
                            key: cursor.key,
                            updatedAt: rec?.updatedAt ?? 0,
                        });
                        cursor.continue();
                    } else {
                        entries.sort((a, b) => a.updatedAt - b.updatedAt);
                        for (const old of entries.slice(0, toDelete)) {
                            store.delete(old.key);
                        }
                    }
                };
            };

            tx.oncomplete = () => resolve();
            tx.onabort = () => resolve();
            tx.onerror = () => resolve();
        });
    } catch {
        // Cache writes are best-effort only.
    }
}

function isValidComponentAPI(value: unknown): value is ComponentAPI {
    if (!value || typeof value !== "object") return false;
    const api = value as Partial<ComponentAPI>;
    return (
        !!api.importedFuncs &&
        Array.isArray(api.importedFuncs.interfaces) &&
        Array.isArray(api.importedFuncs.funcs) &&
        !!api.exportedFuncs &&
        Array.isArray(api.exportedFuncs.interfaces) &&
        Array.isArray(api.exportedFuncs.funcs) &&
        typeof api.debug === "string" &&
        typeof api.wit === "string"
    );
}

function isValidTranspiled(value: unknown): value is TranspiledArtifact {
    if (!value || typeof value !== "object") return false;
    const art = value as Partial<TranspiledArtifact>;
    if (typeof art.jsSource !== "string" || !Array.isArray(art.coreWasmFiles)) {
        return false;
    }
    return art.coreWasmFiles.every(
        (entry) =>
            Array.isArray(entry) &&
            entry.length === 2 &&
            typeof entry[0] === "string" &&
            entry[1] instanceof Uint8Array,
    );
}

export async function getCachedComponentAPI(
    wasmHash: string,
): Promise<ComponentAPI | undefined> {
    const raw = await readRecord<unknown>(
        `parse:${PARSE_SCHEMA_VERSION}:${wasmHash}`,
    );
    return isValidComponentAPI(raw) ? raw : undefined;
}

export async function setCachedComponentAPI(
    wasmHash: string,
    api: ComponentAPI,
): Promise<void> {
    await writeRecord(`parse:${PARSE_SCHEMA_VERSION}:${wasmHash}`, api);
}

export async function getCachedTranspiled(
    wasmHash: string,
    mode: TranspileMode = "sync",
): Promise<TranspiledArtifact | undefined> {
    const raw = await readRecord<unknown>(
        `transpile:${TRANSPILE_SCHEMA_VERSION}:${mode}:${wasmHash}`,
    );
    return isValidTranspiled(raw) ? raw : undefined;
}

export async function setCachedTranspiled(
    wasmHash: string,
    artifact: TranspiledArtifact,
    mode: TranspileMode = "sync",
): Promise<void> {
    await writeRecord(
        `transpile:${TRANSPILE_SCHEMA_VERSION}:${mode}:${wasmHash}`,
        artifact,
    );
}

// Exposed for unit tests only.
export function resetPluginCacheForTest(): void {
    dbPromise = undefined;
}
