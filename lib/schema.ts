/**
 * Payment-log DDL, one table per network. Kept in TypeScript (not a .sql file)
 * so it ships inside the server bundle: the app applies it itself on first use,
 * and `pnpm migrate` applies the same statements by hand.
 *
 * Templated per network on purpose: the stats and log queries assume both
 * tables have an identical shape, so they must not be able to drift.
 *
 * Nothing replayable is stored: no signatures, no authorization nonces.
 * Every statement is idempotent, so re-running is always safe.
 */

export const schemaFor = (table: string): string[] => [
  `create table if not exists ${table} (
    id            bigserial primary key,
    created_at    timestamptz not null default now(),
    kind          text        not null check (kind in ('verify', 'settle')),
    ok            boolean     not null,
    error_reason  text,
    network       text        not null,
    scheme        text        not null,
    asset         text,
    asset_symbol  text,
    payer         text,
    pay_to        text,
    amount        numeric(78, 0),
    resource      text,
    tx_hash       text,
    fee_tinybars  numeric(30, 0),
    latency_ms    integer
  )`,
  // Keyset pagination for the public log orders by (created_at, id).
  `create index if not exists ${table}_created_id_idx on ${table} (created_at desc, id desc)`,
  `create index if not exists ${table}_payer_idx on ${table} (payer)`,
  `create index if not exists ${table}_payto_idx on ${table} (pay_to)`,
  // A retried settle that re-logs an already-broadcast transaction hits this
  // instead of producing a duplicate row.
  `create unique index if not exists ${table}_tx_idx on ${table} (tx_hash) where tx_hash is not null`,
  // Superseded indexes from earlier versions.
  `drop index if exists ${table}_created_idx`,
  `drop index if exists ${table}_settle_day_idx`,
  `drop index if exists ${table}_settle_spend_idx`,
];

/**
 * Bazaar catalog, one pair of tables per network — a testnet listing and a
 * mainnet listing never share a row.
 *
 * A merchant is a pay-to account (0.0.x). Endpoints are listed only while `status` is
 * 'verified': we called the URL ourselves and its live 402 named that pay-to.
 */
export const bazaarSchemaFor = (endpoints: string, merchants: string): string[] => [
  `create table if not exists ${merchants} (
    pay_to      text primary key,
    name        text,
    website     text,
    created_at  timestamptz not null default now(),
    updated_at  timestamptz not null default now()
  )`,
  `create table if not exists ${endpoints} (
    id                   bigserial primary key,
    resource_url         text        not null,
    method               text        not null default 'GET',
    pay_to               text        not null,
    network              text,
    origin               text        not null,
    service_name         text,
    description          text,
    mime_type            text,
    tags                 text[],
    icon_url             text,
    accepts              jsonb,
    discovery            jsonb,
    status               text        not null default 'pending'
                         check (status in ('pending', 'verified', 'mismatch', 'unreachable')),
    status_detail        text,
    verified_at          timestamptz,
    last_checked_at      timestamptz,
    settle_count         integer     not null default 0,
    settles_since_check  integer     not null default 0,
    source               text        not null check (source in ('settle', 'register')),
    -- Sequence number of this endpoint's HCS-2 register message (lib/hcs.ts).
    hcs_seq              bigint,
    created_at           timestamptz not null default now(),
    updated_at           timestamptz not null default now()
  )`,
  `create unique index if not exists ${endpoints}_url_method_idx on ${endpoints} (resource_url, method)`,
  `create index if not exists ${endpoints}_payto_status_idx on ${endpoints} (pay_to, status)`,
];

/**
 * Ledger data cached per network, so page views read Postgres instead of the
 * mirror node. `expires_at` null = immutable (a transaction record never
 * changes); otherwise a short TTL (balances, latest block). Also holds the
 * HCS-2 registry topic id (`hcs_topic`).
 */
export const cacheSchemaFor = (cache: string): string[] => [
  `create table if not exists ${cache} (
    key         text primary key,
    value       jsonb       not null,
    expires_at  timestamptz,
    updated_at  timestamptz not null default now()
  )`,
];
