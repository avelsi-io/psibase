// JSON the bridge's query service (`btcbridge+1`) returns. 64-bit numbers arrive as numbers
// below 2^53; event rows may carry them as strings.

export type Policy = {
    network: string;
    xpubs: string[];
    fee_rate: number;
    max_fee_rate: number;
    service_fee: number;
    min_withdrawal: number;
    min_deposit: number;
    dust: number;
    batch_seconds: number;
    batch_size: number;
    max_inputs: number;
    report_blocks?: number;
};

export type Config = {
    policy: string;
    token: number;
    treasury: string;
    next_address: number;
    next_request: number;
    next_batch: number;
    reserve: number;
    liability: number;
    escrow: number;
    paused: boolean;
    reason: string;
};

export type Relay = {
    network: string;
    checkpoint: string;
    checkpoint_height: number;
    tip: string;
    height: number;
    required: number;
    protected_height: number;
    paused: boolean;
    reason: string;
};

export type HeaderRow = {
    id: string;
    parent: string;
    height: number;
    raw: string;
    chainwork: string;
    times: number[];
    epoch_start: number;
};

export type DepositAddress = {
    index: number;
    owner: string;
    address: string;
    script: string;
};

/// Withdrawal request states: 0 queued, 1 in a batch, 2 complete, 3 cancelled, 4 fee cap too
/// low, 5 waiting for the reserve.
export type WithdrawalRequest = {
    id: number;
    owner: string;
    address: string;
    amount: number;
    max_fee: number;
    service_fee: number;
    paid_fee: number;
    status: number;
    batch: number;
    created: number;
    txid: string;
};

export type Batch = {
    id: number;
    status: number;
    requests: number[];
    current_revision: number;
    created: number;
    txid: string;
};

export type Revision = {
    batch: number;
    revision: number;
    plan: string;
    raw: string;
    policy: string;
    created: number;
    authorized_block: number;
};

export type SigningLink = {
    batch: number;
    revision: number;
    signer: number;
    input: number;
    request: number;
};

export type HashRequest = {
    id: number;
    key: number;
    provider: string;
    hash: string;
    signature: string;
    complete: boolean;
};

export type Utxo = {
    id: string;
    txid: string;
    vout: number;
    value: number;
    height: number;
    block: string;
    status: number;
    branch: number;
    index: number;
    batch: number;
};

export type FeeTerms = { fee_bps: number; publisher_bps: number };

export type CustodyKey = { signer: number; key: number; provider: string };

export type Snapshot = {
    config: Config | null;
    policy: Policy | null;
    relay: Relay | null;
    tip_header: HeaderRow | null;
    token: {
        issued_supply: number | { value: number };
        burned_supply: number | { value: number };
    } | null;
    wallet: { balance: number; incoming: number } | null;
    deposit_fee_terms: FeeTerms;
    deposit_fee_policy: {
        current: FeeTerms;
        pending: FeeTerms | null;
        activates_at: number;
    } | null;
    window: { frontier: number } | null;
    block_num: number;
    commit_num: number;
    now: number;
    addresses: DepositAddress[];
    requests: WithdrawalRequest[];
    batches: Batch[];
    revisions: Revision[];
    signatures: { batch: number; revision: number; signer: number }[];
    signing_links: SigningLink[];
    hash_requests: HashRequest[];
    custody_keys: CustodyKey[];
    utxos: Utxo[];
};

/// A bridge that has a policy, a relay and a token: what the user pages need.
export type LiveSnapshot = Snapshot & {
    config: Config;
    policy: Policy;
    relay: Relay;
    tip_header: HeaderRow;
};
export const isLive = (s: Snapshot | undefined): s is LiveSnapshot =>
    !!s?.config && !!s.policy && !!s.relay && !!s.tip_header;

export type CustodyKeyStatus = CustodyKey & {
    owner: string;
    public_root: string;
    requested_block: number;
    published_block: number;
};

export type SigningConfig = {
    deployment: string;
    providers: string[];
};

export type Page<T> = { rows: T[]; next: string | null };

export type TransactionSummary = {
    published_signers: number[];
    batch: number;
    revision: number;
    txid: string;
    fee: number;
    change: number;
    input_count: number;
    output_count: number;
    fee_rate: number;
    gathered: number[];
    ready: boolean;
    created: number;
    authorized_block: number;
};

export type BatchSummary = {
    batch: Batch;
    transaction: TransactionSummary;
    revisions: { revision: number; txid: string; ready: boolean }[];
};

export type BatchDetail = {
    batch: Batch;
    transaction: TransactionSummary;
    raw: string;
    unsigned: string;
    providers: {
        signer: number;
        provider: string;
        requested: number;
        signed: number;
        total: number;
        gathered: boolean;
    }[];
    inputs: {
        input: { txid: string; vout: number; value: number; branch: number; index: number };
        signatures: { signer: number; request: number; published: boolean; hash: string | null }[];
    }[];
    withdrawals: WithdrawalRequest[];
    revisions: TransactionSummary[];
};

/// A 64-bit number from the event log, which may carry it as a string.
export type U64 = number | string;

/// A `depositCredited` event's record.
export type DepositReceipt = {
    id: string;
    txid: string;
    vout: number;
    height: number;
    owner: string;
    value: U64;
    credited: U64;
    fee: U64;
    bounty: U64;
    publisher: string | null;
    fee_bps: number;
    credited_at: U64;
    legacy: boolean;
};

/// A `withdrawalRetired` event: the request as it was, with why and when.
export type RetiredRequest = {
    id: U64;
    owner: string;
    address: string;
    amount: U64;
    max_fee: U64;
    service_fee: U64;
    reason: string;
    retired: U64;
};
