import { siblingUrl } from "@psibase/common-lib";

import type { SignerProvider } from "./signer-roots";

import type {
    BatchDetail,
    BatchSummary,
    CustodyKeyStatus,
    DepositAddress,
    DepositReceipt,
    HeaderRow,
    Page,
    RetiredRequest,
    SigningConfig,
    Snapshot,
    Utxo,
    WithdrawalRequest,
} from "./types";

/// GET a JSON document; a non-2xx reply throws its `error` (or text) as the message.
export async function request<T>(url: string, init?: RequestInit): Promise<T> {
    const response = await fetch(url, init);
    const body = await response.text();
    let value: unknown;
    try {
        value = JSON.parse(body);
    } catch {
        value = body;
    }
    if (!response.ok) {
        const error =
            typeof value === "object" && value && "error" in value
                ? String((value as { error: unknown }).error)
                : String(value) || `Request failed (${response.status})`;
        throw Error(error);
    }
    return value as T;
}

const query = (params: Record<string, string | number | null | undefined>) => {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(params))
        if (v !== null && v !== undefined && v !== "") q.set(k, String(v));
    const s = q.toString();
    return s ? `?${s}` : "";
};

// The bridge's query service answers on this app's own origin.
export const bridge = {
    snapshot: (owner?: string | null) =>
        request<Snapshot>(`/snapshot${query({ owner })}`),
    header: (height: number) =>
        request<HeaderRow | null>(`/header${query({ height })}`),
    outpoint: (txid: string, vout: number) =>
        request<Utxo | null>(`/outpoint${query({ txid, vout })}`),
    depositAddress: (script: string) =>
        request<DepositAddress | null>(`/deposit-address${query({ script })}`),
    custody: () => request<{ keys: CustodyKeyStatus[] }>("/custody"),
    transaction: (txid: string) =>
        request<{ txid: string; batch: number; revision: number } | null>(
            `/explorer/transaction${query({ txid })}`,
        ),
    deposit: (txid: string, vout: number) =>
        request<DepositReceipt | null>(
            `/explorer/deposit${query({ outpoint: `${txid}-${vout.toString(16).padStart(8, "0")}` })}`,
        ),
    batch: (id: number) => request<BatchDetail>(`/explorer/batch${query({ id })}`),
    batches: (p: { cursor?: string | null; status?: string; limit?: number }) =>
        request<Page<BatchSummary>>(`/explorer/batches${query({ limit: 5, ...p })}`),
    utxos: (p: { cursor?: string | null; status?: string; limit?: number }) =>
        request<Page<{ utxo: Utxo; address: DepositAddress | null }>>(
            `/explorer/utxos${query({ limit: 25, ...p })}`,
        ),
    withdrawals: (p: { cursor?: string | null; owner?: string; limit?: number }) =>
        request<Page<{ withdrawal: WithdrawalRequest; batch: BatchSummary | null }>>(
            `/explorer/withdrawals${query({ limit: 25, ...p })}`,
        ),
    deposits: (p: { cursor?: string | null; owner?: string; limit?: number }) =>
        request<Page<DepositReceipt>>(`/explorer/deposits${query({ limit: 25, ...p })}`),
    addresses: (p: { cursor?: string | null; owner?: string; limit?: number }) =>
        request<Page<DepositAddress>>(`/explorer/addresses${query({ limit: 25, ...p })}`),
    retired: (p: { cursor?: string | null; owner?: string; limit?: number }) =>
        request<Page<RetiredRequest>>(`/explorer/retired${query({ limit: 10, ...p })}`),
};

/// The providers this node's x-signhash hosts and the roots they would publish for `keys`.
/// Fails when x-signhash does not run on this node.
export const signer = {
    roots: (keys: number[]) =>
        request<{ providers: SignerProvider[] }>(
            siblingUrl(null, "x-signhash", `/public/roots${query({ keys: keys.join(",") })}`),
        ).then((r) => r.providers),
};

/// The signing service's configuration, from its query service on its own origin.
export const signing = {
    config: () =>
        request<{ config: SigningConfig | null }>(
            siblingUrl(null, "signhash", "/snapshot?provider=signhash"),
        ).then((r) => r.config),
};
