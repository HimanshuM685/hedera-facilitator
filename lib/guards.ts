/**
 * Everything that can stop a payment before it costs us a network fee.
 *
 * The facilitator's HBAR is the only asset at risk, and only for network fees —
 * but on mainnet it is real money. A fee payer that co-signs anything it's handed
 * is a fee faucet for spam. So every request runs `preflight` before the x402
 * libraries are touched.
 *
 * Two distinct kinds of refusal, kept separate on purpose:
 *   - `reject`  a protocol-level verdict ("this payment is not acceptable").
 *               Returned as a normal x402 VerifyResponse/SettleResponse.
 *   - `http`    an operational refusal (rate limited, signer empty, degraded).
 *               Returned as 429/503 so callers can back off and retry later.
 */

import { facilitatorOperator, hbarBalance } from "./chain";
import { findAsset, formatUnits, NETWORKS, type AssetDef, type NetworkKey } from "./networks";

/**
 * Every guard threshold, in one place. Constants rather than environment
 * variables: they rarely change, and a value that does not parse cannot
 * silently switch a guard off. Mutable only so the tests can lower limits.
 */
export const LIMITS = {
  // Dust floors per asset, in the asset's base units. Below these the network
  // fee we pay (a fraction of a cent per crypto transfer) stops being small
  // next to the payment. USDC: 10000 = 0.01 USDC. HBAR: 1000000 = 0.01 HBAR.
  minAmount: { USDC: 10_000n, HBAR: 1_000_000n } as Record<string, bigint>,
  // The payer builds the transaction, so the payer chooses `maxTransactionFee`
  // — the most the network may charge *us*. Refuse to co-sign above 2 HBAR.
  maxTxFeeTinybars: 200_000_000n,
  // Requests per 60-second window. 0 = off.
  rateLimit: { ip: 120, payer: 30, payTo: 120, global: 1200 },
  // Below 5 HBAR, /settle returns 503 instead of submitting.
  minSignerBalanceTinybars: 500_000_000n,
  // A typical settle fee, only for /health's "settles left" estimate.
  typicalSettleFeeTinybars: 1_000_000n,
};

/* ------------------------------------------------------------------ *
 * Rate limiting
 * ------------------------------------------------------------------ */

type Bucket = { count: number; resetAt: number };

const WINDOW_MS = 60_000;
// ponytail: per-process counters. Correct for a single instance; if we ever run
// more than one replica, move these to a Postgres counter or Redis.
const buckets = new Map<string, Bucket>();

/** Returns seconds until reset when the key is over its limit, else null. */
export function hit(key: string, limit: number): number | null {
  if (limit <= 0) return null;
  const now = Date.now();
  const existing = buckets.get(key);

  if (!existing || existing.resetAt <= now) {
    buckets.set(key, { count: 1, resetAt: now + WINDOW_MS });
    if (buckets.size > 10_000) prune(now);
    return null;
  }
  existing.count += 1;
  return existing.count > limit ? Math.ceil((existing.resetAt - now) / 1000) : null;
}

function prune(now: number): void {
  for (const [key, bucket] of buckets) {
    if (bucket.resetAt <= now) buckets.delete(key);
  }
}

/** Test seam — resets all rate-limit state. */
export function resetRateLimits(): void {
  buckets.clear();
}

/**
 * Client IP for rate-limit bucketing.
 *
 * Order matters for correctness, not preference. The first three headers are
 * written by the platform and overwrite whatever the caller sent, so they are
 * trustworthy. `x-forwarded-for` is last because a caller can send their own —
 * and if we read it first, anyone could mint a fresh bucket per request by
 * varying it. It is only safe when a proxy you control rewrites it.
 *
 * The per-payer and per-payTo limits are unaffected either way: those accounts
 * come from the signed payload, not from a header.
 */
const TRUSTED_IP_HEADERS = ["x-vercel-forwarded-for", "cf-connecting-ip", "x-real-ip"] as const;

export function clientIp(headers: Headers): string {
  for (const header of TRUSTED_IP_HEADERS) {
    const value = headers.get(header);
    if (value) return value.split(",")[0]!.trim();
  }
  const forwarded = headers.get("x-forwarded-for");
  return forwarded ? forwarded.split(",")[0]!.trim() : "unknown";
}

/* ------------------------------------------------------------------ *
 * Preflight
 * ------------------------------------------------------------------ */

export type PreflightInput = {
  net: NetworkKey;
  phase: "verify" | "settle";
  ip: string;
  scheme: string;
  network: string;
  asset: string;
  amount: string;
  payTo: string;
  payer?: string;
  /**
   * From the decoded payer-built transaction (lib/hedera-tx.ts). Required: a
   * payload we cannot decode would skip the fee cap and the per-payer limit,
   * so it is refused here rather than handed to @x402/hedera.
   */
  tx?: { feePayer: string; maxFeeTinybars: bigint };
};

export type PreflightResult =
  | { kind: "ok"; asset: AssetDef }
  | { kind: "reject"; reason: string; message: string }
  | { kind: "http"; status: 429 | 503; reason: string; message: string; retryAfter?: number };

/**
 * Runs every cheap check, in rising order of cost: string comparisons first,
 * then in-memory counters, then (settle only) RPC and database reads.
 */
export async function preflight(input: PreflightInput): Promise<PreflightResult> {
  const net = NETWORKS[input.net];

  if (input.network !== net.caip2) {
    return {
      kind: "reject",
      reason: "unsupported_network",
      message: `This facilitator serves ${net.caip2}, not ${input.network}.`,
    };
  }

  if (input.scheme !== "exact") {
    return {
      kind: "reject",
      reason: "unsupported_scheme",
      message: `Only the "exact" scheme is supported, got "${input.scheme}".`,
    };
  }

  // An asset is matched within one network only, so a mainnet token id presented
  // as a testnet payment (or vice versa) is not allowlisted.
  const asset = findAsset(input.net, input.asset);
  if (!asset) {
    return {
      kind: "reject",
      reason: "unsupported_asset",
      message:
        `${input.asset} is not allowlisted on ${net.name}. ` +
        `Allowed: ${net.assets.map((a) => `${a.symbol} ${a.id}`).join(", ")}.`,
    };
  }

  let amount: bigint;
  try {
    amount = BigInt(input.amount);
  } catch {
    return { kind: "reject", reason: "invalid_amount", message: `Amount "${input.amount}" is not an integer.` };
  }

  // Independent of the floor, which an operator can set to 0: zero or negative
  // is not a payment at all, whatever the configuration says.
  if (amount <= 0n) {
    return { kind: "reject", reason: "invalid_amount", message: `Amount "${input.amount}" is not a positive integer.` };
  }

  const floor = LIMITS.minAmount[asset.symbol] ?? 0n;
  if (amount < floor) {
    return {
      kind: "reject",
      reason: "amount_below_minimum",
      message: `Minimum sponsored payment is ${formatUnits(floor, asset.decimals)} ${asset.symbol}; the network fee would outweigh the transfer.`,
    };
  }

  // Fail closed: an oversized or undecodable transaction, or one debiting more
  // than one account, would otherwise slip past the fee cap and the per-payer
  // limit below, which both read from the decoded body.
  if (!input.tx || !input.payer) {
    return {
      kind: "reject",
      reason: "invalid_payload",
      message: "payload.transaction must be a TransferTransaction (at most 16KB base64) debiting exactly one 0.0.x account.",
    };
  }

  if (input.tx.maxFeeTinybars > LIMITS.maxTxFeeTinybars) {
    return {
      kind: "reject",
      reason: "max_transaction_fee_too_high",
      message:
        `The transaction allows a network fee of up to ${formatUnits(input.tx.maxFeeTinybars, 8)} HBAR, ` +
        `charged to the facilitator. This facilitator co-signs at most ${formatUnits(LIMITS.maxTxFeeTinybars, 8)} HBAR.`,
    };
  }

  // Narrowest buckets first, global last: `??` stops at the first refusal, so a
  // request one IP or payer is not allowed never counts toward the shared budget.
  // Otherwise one IP could spend the global limit and lock everyone else out.
  const limited =
    hit(`ip:${input.ip}`, LIMITS.rateLimit.ip) ??
    hit(`payer:${input.payer}`, LIMITS.rateLimit.payer) ??
    hit(`payto:${input.payTo}`, LIMITS.rateLimit.payTo) ??
    hit(`global`, LIMITS.rateLimit.global);

  if (limited !== null) {
    return {
      kind: "http",
      status: 429,
      reason: "rate_limited",
      message: "Too many requests. Nothing was submitted.",
      retryAfter: limited,
    };
  }

  // Verification is read-only and spends no fees, so the remaining checks —
  // all of which are about our ability to pay — only apply to settlement.
  if (input.phase === "verify") return { kind: "ok", asset };

  // One mirror read so an empty fee account is a clear 503 rather than a
  // failed submission. No fee budget: settlement is capped only by what the
  // fee-paying account holds.
  let balance: bigint;
  try {
    balance = await hbarBalance(input.net, facilitatorOperator(input.net).accountId);
  } catch (error) {
    console.error(`[preflight] fee payer balance unreadable on ${input.net}:`, (error as Error).message);
    return {
      kind: "http",
      status: 503,
      reason: "signer_unavailable",
      message: "The facilitator's fee account or mirror node is unavailable, so settlement is refused. Nothing was submitted. See /health.",
      retryAfter: 30,
    };
  }

  if (balance < LIMITS.minSignerBalanceTinybars) {
    return {
      kind: "http",
      status: 503,
      reason: "signer_balance_low",
      message: `Facilitator HBAR balance on ${net.name} is below the operating floor. Nothing was submitted.`,
      retryAfter: 300,
    };
  }

  return { kind: "ok", asset };
}
