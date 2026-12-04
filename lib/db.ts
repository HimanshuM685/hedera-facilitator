/**
 * Neon Postgres: the payment log, the Bazaar, and the ledger cache. Settlement
 * never depends on it. Every table exists once per network — `payments_testnet`
 * and `payments_mainnet`, and so on — so testnet and mainnet data never mix.
 * Raw SQL via the Neon HTTP driver.
 *
 * Table names are interpolated as identifiers, which is only safe because they
 * come from `TABLES` (a closed set of literals) and never from request input.
 */

import { neon, type NeonQueryFunction } from "@neondatabase/serverless";
import { NETWORK_KEYS, type NetworkKey } from "./networks";
import { bazaarSchemaFor, cacheSchemaFor, schemaFor } from "./schema";

let cached: NeonQueryFunction<false, false> | undefined;

export function db(): NeonQueryFunction<false, false> {
  if (!cached) {
    const url = process.env.DATABASE_URL;
    if (!url) throw new Error("DATABASE_URL is not set");
    cached = neon(url);
  }
  return cached;
}

let schemaReady: Promise<void> | undefined;

/**
 * Creates the log tables if they are missing, once per process. Means a fresh
 * database works without anyone remembering `pnpm migrate`. A failure is not
 * cached, so the next request retries.
 */
export function ensureSchema(): Promise<void> {
  schemaReady ??= (async () => {
    for (const net of NETWORK_KEYS) {
      const t = TABLES[net];
      for (const statement of [
        ...schemaFor(t.payments),
        ...bazaarSchemaFor(t.endpoints, t.merchants),
        ...cacheSchemaFor(t.cache),
      ]) {
        await db().query(statement);
      }
    }
  })().catch((error) => {
    schemaReady = undefined;
    throw error;
  });
  return schemaReady;
}

/** Every table, per network. The only source of table names in SQL. */
export const TABLES = {
  testnet: {
    payments: "payments_testnet",
    endpoints: "bazaar_endpoints_testnet",
    merchants: "bazaar_merchants_testnet",
    cache: "cache_testnet",
  },
  mainnet: {
    payments: "payments_mainnet",
    endpoints: "bazaar_endpoints_mainnet",
    merchants: "bazaar_merchants_mainnet",
    cache: "cache_mainnet",
  },
} as const satisfies Record<NetworkKey, Record<string, string>>;

export const tableFor = (net: NetworkKey): string => TABLES[net].payments;

export type PaymentRow = {
  id: string;
  created_at: string;
  kind: "verify" | "settle";
  ok: boolean;
  error_reason: string | null;
  network: string;
  scheme: string;
  asset: string | null;
  asset_symbol: string | null;
  payer: string | null;
  pay_to: string | null;
  amount: string | null;
  resource: string | null;
  /** Hedera transaction id (`0.0.x@seconds.nanos`). Column name kept generic. */
  tx_hash: string | null;
  /** Network fee the facilitator paid, tinybars, from the mirror record. */
  fee_tinybars: string | null;
  latency_ms: number | null;
  /** Opaque pagination cursor; pass back as `before`. */
  cursor: string;
};

export type PaymentInsert = Omit<PaymentRow, "id" | "created_at" | "cursor">;

/**
 * Keyset cursor for the log: `<created_at as Postgres text>_<id>`. The
 * timestamp alone is not unique (rows can share a microsecond, and a JS Date
 * would truncate it to milliseconds anyway), so `id` breaks ties. A bare
 * timestamp is still accepted from older clients.
 */
export function parseCursor(before: string): { ts: string; id: string | null } {
  const cut = before.lastIndexOf("_");
  const id = cut === -1 ? "" : before.slice(cut + 1);
  return /^\d+$/.test(id) ? { ts: before.slice(0, cut), id } : { ts: before, id: null };
}

/**
 * Appends one log entry. Deliberately never throws: a logging failure must not
 * turn a settled on-chain payment into an HTTP error for the merchant.
 *
 * Upserts on the unique partial index on tx_hash: a settle first logged as
 * `settlement_pending` (ok=false) and later confirmed by a retry with the same
 * hash updates that row instead of being dropped, so the success is recorded.
 */
export async function logPayment(net: NetworkKey, row: PaymentInsert): Promise<void> {
  const table = tableFor(net);
  try {
    await ensureSchema();
    await db().query(
      `insert into ${table}
         (kind, ok, error_reason, network, scheme, asset, asset_symbol, payer, pay_to,
          amount, resource, tx_hash, fee_tinybars, latency_ms)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
       on conflict (tx_hash) where tx_hash is not null do update set
         ok           = excluded.ok or ${table}.ok,
         error_reason = case when excluded.ok or ${table}.ok then null else excluded.error_reason end,
         fee_tinybars = coalesce(excluded.fee_tinybars, ${table}.fee_tinybars),
         latency_ms   = coalesce(excluded.latency_ms, ${table}.latency_ms)`,
      [
        row.kind,
        row.ok,
        row.error_reason,
        row.network,
        row.scheme,
        row.asset,
        row.asset_symbol,
        row.payer,
        row.pay_to,
        row.amount,
        row.resource,
        row.tx_hash,
        row.fee_tinybars,
        row.latency_ms,
      ],
    );
  } catch (error) {
    console.error(`[db] failed to log ${row.kind} on ${net}:`, (error as Error).message);
  }
}

export type LogQuery = {
  net: NetworkKey;
  limit: number;
  before?: string;
  payer?: string;
  payTo?: string;
  /**
   * Match an address in either role. This is what the log page's single search
   * box wants — combining `payer` and `payTo` instead would require the same
   * address to be both sides of the payment, which matches nothing.
   */
  address?: string;
};

export async function listPayments(query: LogQuery): Promise<PaymentRow[]> {
  await ensureSchema();
  const table = tableFor(query.net);
  // Settlements only. Older deployments also logged verify attempts; this hides them.
  const clauses: string[] = [`kind = 'settle'`];
  const params: unknown[] = [];

  if (query.before) {
    const { ts, id } = parseCursor(query.before);
    params.push(ts);
    if (id === null) {
      clauses.push(`created_at < $${params.length}::timestamptz`);
    } else {
      params.push(id);
      clauses.push(`(created_at, id) < ($${params.length - 1}::timestamptz, $${params.length}::bigint)`);
    }
  }
  // Plain equality so the payer / pay_to indexes apply. Both columns hold 0.0.x
  // ids, which have no case; the input is lowercased for anything else.
  if (query.address) {
    params.push(query.address.toLowerCase());
    clauses.push(`(payer = $${params.length} or pay_to = $${params.length})`);
  }
  if (query.payer) {
    params.push(query.payer.toLowerCase());
    clauses.push(`payer = $${params.length}`);
  }
  if (query.payTo) {
    params.push(query.payTo.toLowerCase());
    clauses.push(`pay_to = $${params.length}`);
  }

  params.push(Math.min(Math.max(query.limit, 1), 200));
  const where = clauses.length > 0 ? `where ${clauses.join(" and ")}` : "";

  return (await db().query(
    `select id::text, created_at, kind, ok, error_reason, network, scheme, asset, asset_symbol,
            payer, pay_to, amount::text, resource, tx_hash, fee_tinybars::text, latency_ms,
            created_at::text || '_' || id::text as cursor
       from ${table}
       ${where}
      order by created_at desc, id desc
      limit $${params.length}`,
    params,
  )) as PaymentRow[];
}

export const STATS_RANGES = { "24h": "24 hours", "7d": "7 days", "30d": "30 days", all: null } as const;
export type StatsRange = keyof typeof STATS_RANGES;

export const isStatsRange = (value: unknown): value is StatsRange =>
  typeof value === "string" && Object.hasOwn(STATS_RANGES, value);

/** Totals for one time window. */
export type StatsWindow = {
  /** Successful settlements. */
  settled: number;
  failed: number;
  /** Settle transactions that reached the chain, successful or not. */
  onchainTxs: number;
  /** Sum of settled USDC amounts, base units (6 decimals). */
  volume: string;
  /** Sum of settled HBAR amounts, tinybars. Kept apart: the units differ. */
  volumeHbar: string;
  /** Network fees the facilitator paid, tinybars. */
  feesSponsoredTinybars: string;
  uniquePayers: number;
  uniqueMerchants: number;
  /** Mean /settle-to-confirmed-receipt time of successful settles, ms. */
  avgSettleMs: number | null;
};

export type NetworkStats = {
  range: StatsRange;
  current: StatsWindow;
  /** The equal-length window just before `current`; null for "all". */
  previous: StatsWindow | null;
  lastSettledAt: string | null;
};

const windowColumns = (prefix: string, where: string) => `
  count(*) filter (where ok and ${where})::int                                     as ${prefix}_settled,
  count(*) filter (where not ok and ${where})::int                                 as ${prefix}_failed,
  count(*) filter (where tx_hash is not null and ${where})::int                    as ${prefix}_onchain,
  coalesce(sum(amount) filter (where ok and asset_symbol = 'USDC' and ${where}), 0)::text as ${prefix}_volume,
  coalesce(sum(amount) filter (where ok and asset_symbol = 'HBAR' and ${where}), 0)::text as ${prefix}_volume_hbar,
  coalesce(sum(fee_tinybars) filter (where ${where}), 0)::text                     as ${prefix}_fees,
  count(distinct payer) filter (where ok and ${where})::int                        as ${prefix}_payers,
  count(distinct pay_to) filter (where ok and ${where})::int                       as ${prefix}_merchants,
  round(avg(latency_ms) filter (where ok and latency_ms is not null and ${where}))::int as ${prefix}_avg_ms`;

function readWindow(r: Record<string, unknown>, prefix: string): StatsWindow {
  const avg = r[`${prefix}_avg_ms`];
  return {
    settled: Number(r[`${prefix}_settled`] ?? 0),
    failed: Number(r[`${prefix}_failed`] ?? 0),
    onchainTxs: Number(r[`${prefix}_onchain`] ?? 0),
    volume: String(r[`${prefix}_volume`] ?? "0"),
    volumeHbar: String(r[`${prefix}_volume_hbar`] ?? "0"),
    feesSponsoredTinybars: String(r[`${prefix}_fees`] ?? "0"),
    uniquePayers: Number(r[`${prefix}_payers`] ?? 0),
    uniqueMerchants: Number(r[`${prefix}_merchants`] ?? 0),
    avgSettleMs: avg == null ? null : Number(avg),
  };
}

/**
 * Settlement stats for one network over a time window, plus the window before
 * it for change indicators. One scan: both windows are filtered aggregates.
 * The interval comes from the STATS_RANGES whitelist, never from request text.
 */
export async function statsFor(net: NetworkKey, range: StatsRange = "all"): Promise<NetworkStats> {
  await ensureSchema();
  const table = tableFor(net);
  const interval = STATS_RANGES[range];

  const current = interval ? `created_at >= now() - $1::interval` : "true";
  const previous = `created_at >= now() - 2 * $1::interval and created_at < now() - $1::interval`;

  const rows = (await db().query(
    `select ${windowColumns("cur", current)},
            ${interval ? `${windowColumns("prev", previous)},` : ""}
            max(created_at) filter (where ok) as last_settled_at
       from ${table}
      where kind = 'settle'`,
    interval ? [interval] : [],
  )) as Record<string, unknown>[];

  const r = rows[0] ?? {};
  return {
    range,
    current: readWindow(r, "cur"),
    previous: interval ? readWindow(r, "prev") : null,
    lastSettledAt: (r.last_settled_at as string | null) ?? null,
  };
}

export async function dbHealthy(): Promise<boolean> {
  try {
    await db().query("select 1");
    return true;
  } catch {
    return false;
  }
}
