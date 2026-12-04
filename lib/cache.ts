/**
 * Ledger reads, cached so page views hit Postgres instead of the mirror node.
 *
 * Settled data on Hedera never changes, so a transaction record is fetched once
 * and kept forever (`ttlMs: null`). Live values — a balance, the latest block —
 * get a short TTL. Lookup order: process memory, then `cache_<net>`, then the
 * fetcher. Without DATABASE_URL it is memory only. A cache failure never fails
 * the caller: it falls through to the fetcher.
 */

import { db, ensureSchema, TABLES } from "./db";
import type { NetworkKey } from "./networks";

type Entry = { value: unknown; expiresAt: number | null };
const memory = new Map<string, Entry>();
const MAX_MEMORY_ENTRIES = 5_000;

const fresh = (e: Entry | undefined, now = Date.now()): e is Entry =>
  e !== undefined && (e.expiresAt === null || e.expiresAt > now);

const hasDb = () => Boolean(process.env.DATABASE_URL);

/** Reads `key` on `net` from cache, or runs `fetch` and stores its result. JSON-serialisable values only. */
export async function cached<T>(
  net: NetworkKey,
  key: string,
  ttlMs: number | null,
  fetch: () => Promise<T>,
): Promise<T> {
  const id = `${net}:${key}`;
  const hot = memory.get(id);
  if (fresh(hot)) return hot.value as T;

  if (hasDb()) {
    try {
      await ensureSchema();
      const rows = (await db().query(
        `select value, extract(epoch from expires_at) * 1000 as expires_at from ${TABLES[net].cache}
          where key = $1 and (expires_at is null or expires_at > now())`,
        [key],
      )) as { value: T; expires_at: number | null }[];
      if (rows[0]) {
        remember(id, rows[0].value, rows[0].expires_at === null ? null : Number(rows[0].expires_at));
        return rows[0].value;
      }
    } catch (error) {
      console.error("[cache] read failed:", (error as Error).message);
    }
  }

  const value = await fetch();
  if (value !== undefined && value !== null) await put(net, key, value, ttlMs);
  return value;
}

/** Stores a value directly (e.g. the HCS topic id written by `pnpm hcs:init`). */
export async function put(net: NetworkKey, key: string, value: unknown, ttlMs: number | null): Promise<void> {
  const expiresAt = ttlMs === null ? null : Date.now() + ttlMs;
  remember(`${net}:${key}`, value, expiresAt);
  if (!hasDb()) return;
  try {
    await ensureSchema();
    await db().query(
      `insert into ${TABLES[net].cache} (key, value, expires_at) values ($1, $2::jsonb, to_timestamp($3 / 1000.0))
       on conflict (key) do update set value = excluded.value, expires_at = excluded.expires_at, updated_at = now()`,
      [key, JSON.stringify(value), expiresAt],
    );
  } catch (error) {
    console.error("[cache] write failed:", (error as Error).message);
  }
}

/** Reads a stored value without fetching; undefined when absent or expired. */
export async function peek<T>(net: NetworkKey, key: string): Promise<T | undefined> {
  const hot = memory.get(`${net}:${key}`);
  if (fresh(hot)) return hot.value as T;
  if (!hasDb()) return undefined;
  try {
    await ensureSchema();
    const rows = (await db().query(
      `select value from ${TABLES[net].cache} where key = $1 and (expires_at is null or expires_at > now())`,
      [key],
    )) as { value: T }[];
    return rows[0]?.value;
  } catch (error) {
    console.error("[cache] read failed:", (error as Error).message);
    return undefined;
  }
}

function remember(id: string, value: unknown, expiresAt: number | null): void {
  // Undefined means "nothing there": never pin it, so a later write is seen.
  if (value === undefined) return;
  if (memory.size >= MAX_MEMORY_ENTRIES) memory.delete(memory.keys().next().value!);
  memory.set(id, { value, expiresAt });
}

/** Test seam. */
export function clearMemoryCache(): void {
  memory.clear();
}
