/**
 * Hiero plumbing for both Hedera networks: the fee-paying operator account, the
 * x402 facilitator signer, and a few mirror-node reads.
 *
 * Server-only. It imports the Hiero SDK through @x402/hedera, which re-exports
 * it precisely so one SDK instance is shared — two copies break the SDK's
 * internal `instanceof` checks.
 */

import {
  AccountId,
  Client,
  PrivateKey,
  createHederaPreflightTransfer,
  createHederaSignAndSubmitTransaction,
  createHederaVerifyPayerSignature,
  type FacilitatorHederaSigner,
} from "@x402/hedera";
import { cached } from "./cache";
import { NETWORKS, networkByCaip2, type AssetDef, type NetworkKey } from "./networks";

/** Strips the quoting and whitespace dashboards like to add around secrets. */
const clean = (value: string | undefined) => value?.trim().replace(/^["']|["']$/g, "").trim() || undefined;

/**
 * Parses a private key. DER strings (what the Hedera portal shows, `302e…` for
 * ED25519 or `3030…` for ECDSA) carry their own type. A raw 32-byte hex key,
 * with or without `0x`, is read as ECDSA — the portal's default for new
 * accounts. An ED25519 key must be given in DER.
 */
export function parsePrivateKey(raw: string): PrivateKey {
  const key = raw.startsWith("0x") ? raw.slice(2) : raw;
  if (/^[0-9a-fA-F]{64}$/.test(key)) return PrivateKey.fromStringECDSA(key);
  if (/^[0-9a-fA-F]{90,}$/.test(key)) return PrivateKey.fromStringDer(key);
  throw new Error("private key must be 64 hex characters (ECDSA) or a DER-encoded hex key");
}

type Operator = { accountId: string; key: PrivateKey };
const operators = new Map<NetworkKey, Operator>();

/**
 * The fee-paying account on one network: HEDERA_<NET>_ACCOUNT_ID, signing with
 * the shared HEDERA_PRIVATE_KEY (create both accounts with the same key).
 * Hedera accounts exist per network, hence one id each.
 */
export function facilitatorOperator(net: NetworkKey): Operator {
  let op = operators.get(net);
  if (!op) {
    const name = `HEDERA_${net.toUpperCase()}_ACCOUNT_ID`;
    const id = clean(process.env[name]);
    const key = clean(process.env.HEDERA_PRIVATE_KEY);
    if (!id) throw new Error(`${name} is not set, so ${net} is not served`);
    if (!key) throw new Error("HEDERA_PRIVATE_KEY is not set");
    if (!/^0\.0\.\d+$/.test(id)) throw new Error(`${name} must look like 0.0.1234`);
    op = { accountId: id, key: parsePrivateKey(key) };
    operators.set(net, op);
  }
  return op;
}

/** A fresh SDK client for one network, with our account as operator. Callers close it. */
export function clientFor(net: NetworkKey): Client {
  const op = facilitatorOperator(net);
  const client = net === "mainnet" ? Client.forMainnet() : Client.forTestnet();
  return client.setOperator(AccountId.fromString(op.accountId), op.key);
}

const signers = new Map<NetworkKey, FacilitatorHederaSigner>();

/**
 * The signer @x402/hedera settles with, for one network. Verification (payer key
 * against the mirror node, balance and association preflight) and submission are
 * the library's own factories; nothing here reimplements them.
 */
export function facilitatorSignerFor(net: NetworkKey): FacilitatorHederaSigner {
  let signer = signers.get(net);
  if (!signer) {
    const op = facilitatorOperator(net);
    const mirror = { mirrorNodeUrl: NETWORKS[net].mirror };
    signer = {
      getAddresses: () => [op.accountId],
      signAndSubmitTransaction: createHederaSignAndSubmitTransaction((caip2) => {
        const target = networkByCaip2(caip2);
        if (target?.key !== net) throw new Error(`signer for ${NETWORKS[net].caip2} asked to submit on ${caip2}`);
        return clientFor(net);
      }, op.key),
      verifyPayerSignature: createHederaVerifyPayerSignature(mirror),
      preflightTransfer: createHederaPreflightTransfer(mirror),
    };
    signers.set(net, signer);
  }
  return signer;
}

/* ------------------------------------------------------------------ *
 * Mirror node reads
 * ------------------------------------------------------------------ */

const MIRROR_TIMEOUT_MS = 6_000;

/** GET a mirror-node path as JSON. Throws on non-2xx, with the status but never the URL. */
export async function mirror<T>(net: NetworkKey, path: string): Promise<T> {
  const response = await fetch(`${NETWORKS[net].mirror}${path}`, {
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(MIRROR_TIMEOUT_MS),
    cache: "no-store",
  });
  if (!response.ok) throw new Error(`mirror node returned ${response.status}`);
  return (await response.json()) as T;
}

type MirrorAccount = {
  account: string;
  balance: { balance: number; timestamp: string; tokens: { token_id: string; balance: number }[] };
};

/** An account's HBAR balance in tinybars, per the mirror node (a few seconds behind consensus). */
export async function hbarBalance(net: NetworkKey, account: string): Promise<bigint> {
  const data = await mirror<MirrorAccount>(net, `/api/v1/accounts/${encodeURIComponent(account)}?transactions=false`);
  return BigInt(data.balance.balance);
}

/** An account's balance of one HTS token, in base units. 0 when not associated. */
export async function tokenBalance(net: NetworkKey, account: string, tokenId: string): Promise<bigint> {
  const data = await mirror<{ tokens: { token_id: string; balance: number }[] }>(
    net,
    `/api/v1/accounts/${encodeURIComponent(account)}/tokens?token.id=${encodeURIComponent(tokenId)}`,
  );
  return BigInt(data.tokens.find((t) => t.token_id === tokenId)?.balance ?? 0);
}

/** How long a live value (balance, latest block) is served from cache. */
const LIVE_TTL_MS = 30_000;

/** Latest consensus block number (mirror-node record file index). Cached 30s. */
export async function latestBlock(net: NetworkKey): Promise<bigint> {
  const number = await cached(net, "latest_block", LIVE_TTL_MS, async () => {
    const data = await mirror<{ blocks: { number: number }[] }>(net, "/api/v1/blocks?limit=1&order=desc");
    return String(data.blocks[0]?.number ?? 0);
  });
  return BigInt(number);
}

/**
 * The fee payer's HBAR, cached 30s. Read by /health and by the settle
 * preflight's low-balance guard, so neither costs a mirror call per request.
 * Not for proofs: `hbarBalance` reads live.
 */
export async function feePayerBalance(net: NetworkKey): Promise<bigint> {
  const account = facilitatorOperator(net).accountId;
  return BigInt(await cached(net, `balance:${account}`, LIVE_TTL_MS, async () => String(await hbarBalance(net, account))));
}

/**
 * Fee actually charged for a transaction, in tinybars, from its mirror record.
 * Polls briefly: the mirror node lags consensus by a few seconds. Null if the
 * record never shows up in time.
 */
export async function chargedFee(net: NetworkKey, txId: string, timeoutMs = 8_000): Promise<bigint | null> {
  // A consensus record never changes: once found, it is cached forever.
  const fee = await cached(net, `tx_fee:${txId}`, null, async () => (await fetchChargedFee(net, txId, timeoutMs))?.toString());
  return fee === undefined ? null : BigInt(fee);
}

async function fetchChargedFee(net: NetworkKey, txId: string, timeoutMs: number): Promise<bigint | null> {
  // The mirror node wants `0.0.1-1700000000-000000000`, the SDK prints `0.0.1@1700000000.000000000`.
  const id = txId.replace("@", "-").replace(/\.(\d+)$/, "-$1");
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const data = await mirror<{ transactions: { charged_tx_fee: number }[] }>(net, `/api/v1/transactions/${id}`);
      const fee = data.transactions[0]?.charged_tx_fee;
      if (fee !== undefined) return BigInt(fee);
    } catch {
      // 404 until the mirror catches up.
    }
    await new Promise((r) => setTimeout(r, 1_000));
  }
  return null;
}

/* ------------------------------------------------------------------ *
 * Asset checks (verify-assets)
 * ------------------------------------------------------------------ */

export type AssetCheck = {
  net: NetworkKey;
  asset: AssetDef;
  onChain: { symbol: string; decimals: number; type: string; customFees: number } | null;
  ok: boolean;
  problems: string[];
};

type MirrorToken = {
  symbol: string;
  decimals: string;
  type: string;
  deleted: boolean;
  pause_status: string;
  custom_fees?: { fixed_fees?: unknown[]; fractional_fees?: unknown[]; royalty_fees?: unknown[] };
};

/**
 * Proves a registry entry against the mirror node. A wrong decimals value makes
 * every quoted price off by orders of magnitude; a token with custom fees moves
 * more than `amount` and fails the exact scheme's balance checks; a paused or
 * deleted token cannot settle at all.
 */
export async function checkAsset(net: NetworkKey, asset: AssetDef): Promise<AssetCheck> {
  if (asset.native) {
    const ok = asset.id === "0.0.0" && asset.decimals === 8;
    return { net, asset, onChain: null, ok, problems: ok ? [] : ["HBAR must be 0.0.0 with 8 decimals"] };
  }
  const token = await mirror<MirrorToken>(net, `/api/v1/tokens/${asset.id}`);
  const fees = token.custom_fees ?? {};
  const customFees =
    (fees.fixed_fees?.length ?? 0) + (fees.fractional_fees?.length ?? 0) + (fees.royalty_fees?.length ?? 0);
  const onChain = { symbol: token.symbol, decimals: Number(token.decimals), type: token.type, customFees };
  const problems: string[] = [];
  if (token.type !== "FUNGIBLE_COMMON") problems.push(`type is ${token.type}, not FUNGIBLE_COMMON`);
  if (onChain.decimals !== asset.decimals) problems.push(`decimals ${onChain.decimals} ≠ registry ${asset.decimals}`);
  if (customFees > 0) problems.push(`${customFees} custom fee(s): transfers would move more than the amount`);
  if (token.deleted) problems.push("token is deleted");
  if (token.pause_status === "PAUSED") problems.push("token is paused");
  return { net, asset, onChain, ok: problems.length === 0, problems };
}

export async function checkAllAssets(): Promise<AssetCheck[]> {
  const jobs = (Object.keys(NETWORKS) as NetworkKey[]).flatMap((net) =>
    NETWORKS[net].assets.map((asset) => checkAsset(net, asset)),
  );
  return Promise.all(jobs);
}
