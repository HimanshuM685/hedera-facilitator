/**
 * The Bazaar: a directory of merchants (pay-to accounts) and their x402
 * endpoints, served in the official @x402/extensions/bazaar discovery shape.
 *
 * One catalog per network, in its own tables (`bazaar_*_testnet`,
 * `bazaar_*_mainnet`): a testnet listing never shares a row with a mainnet one.
 *
 * An endpoint gets into the catalog two ways:
 *   - a payment for it settles through this facilitator (recordSettle), or
 *   - the merchant's own code registers it (registerMerchant).
 *
 * Either way it is shown only while VERIFIED: we call the URL ourselves and its
 * live 402 response must name that same pay-to on a network we serve. Claims in
 * a payment payload or a registration body are never trusted on their own.
 * Re-verified every 10 settles, or once a day, whichever comes first.
 */

import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import { after } from "next/server";
import type { PaymentPayload, PaymentRequired, PaymentRequirements } from "@x402/core/types";
import { decodePaymentRequiredHeader } from "@x402/core/http";
import {
  extractDiscoveryInfo,
  isValidServiceName,
  sanitizeResourceServiceMetadata,
  type DiscoveryResource,
} from "@x402/extensions/bazaar";
import { db, ensureSchema, TABLES } from "./db";
import { syncRegistry } from "./hcs";
import { isEntityId, isNetworkKey, NETWORKS, networkByCaip2, servedNetworks, type NetworkKey } from "./networks";

export type EndpointStatus = "pending" | "verified" | "mismatch" | "unreachable";

const RECHECK_EVERY_SETTLES = 10;
const RECHECK_AFTER_MS = 24 * 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 5_000;
export const MAX_REGISTER_ENDPOINTS = 25;
/** Most endpoints returned for one merchant (`GET /api/bazaar/:payTo`, the merchant page). */
export const MAX_MERCHANT_ENDPOINTS = 100;

/** Under `next dev` only, so a merchant on http://localhost can be tested. Never in a production build. */
const ALLOW_PRIVATE = process.env.NODE_ENV === "development";

/* ------------------------------------------------------------------ *
 * Outbound-call safety (we fetch URLs supplied by strangers)
 * ------------------------------------------------------------------ */

/**
 * Addresses we refuse to call.
 *
 * `net.BlockList` rather than hand-rolled string matching, because it normalises
 * IPv4-mapped IPv6 before applying the IPv4 rules: `::ffff:127.0.0.1` and its
 * hex form `::ffff:7f00:1` both match `127.0.0.0/8` here. A regex on the dotted
 * form only caught the first, which is a one-line bypass straight to loopback
 * and to cloud metadata at 169.254.169.254.
 */
const BLOCKED = new BlockList();
BLOCKED.addSubnet("0.0.0.0", 8, "ipv4"); // "this network"
BLOCKED.addSubnet("10.0.0.0", 8, "ipv4"); // private
BLOCKED.addSubnet("100.64.0.0", 10, "ipv4"); // CGNAT
BLOCKED.addSubnet("127.0.0.0", 8, "ipv4"); // loopback
BLOCKED.addSubnet("169.254.0.0", 16, "ipv4"); // link-local / cloud metadata
BLOCKED.addSubnet("172.16.0.0", 12, "ipv4"); // private
BLOCKED.addSubnet("192.0.0.0", 16, "ipv4"); // IETF assignments, TEST-NET-1
BLOCKED.addSubnet("192.168.0.0", 16, "ipv4"); // private
BLOCKED.addSubnet("198.18.0.0", 15, "ipv4"); // benchmarking
BLOCKED.addSubnet("224.0.0.0", 3, "ipv4"); // multicast and reserved (224-255)
// Inside global unicast, but able to carry an embedded IPv4 address.
BLOCKED.addSubnet("2001::", 32, "ipv6"); // Teredo
BLOCKED.addSubnet("2001:db8::", 32, "ipv6"); // documentation
BLOCKED.addSubnet("2002::", 16, "ipv6"); // 6to4

/**
 * Global unicast, the only IPv6 we will call. An allowlist rather than a
 * blocklist on purpose: loopback, link-local, ULA, NAT64 and every spelling of
 * an IPv4-mapped address sit outside 2000::/3, so they are refused without
 * having to be enumerated.
 */
const GLOBAL_UNICAST_V6 = new BlockList();
GLOBAL_UNICAST_V6.addSubnet("2000::", 3, "ipv6");

/** True for addresses on the public internet; false for loopback, private, link-local, CGNAT, etc. */
export function isPublicIp(ip: string): boolean {
  const kind = isIP(ip);
  if (kind === 4) return !BLOCKED.check(ip, "ipv4");
  if (kind === 6) return !BLOCKED.check(ip, "ipv6") && GLOBAL_UNICAST_V6.check(ip, "ipv6");
  return false;
}

/**
 * A route template such as `/items/{id}`, which `new URL()` leaves as
 * `/items/%7Bid%7D`. Such a URL can never answer a 402, so storing it would
 * create a row that is permanently unverifiable and points nowhere.
 */
export const isTemplatedUrl = (url: URL): boolean => /%7b|%7d|[{}]/i.test(`${url.pathname}${url.search}`);

/** Parses a merchant-supplied URL and refuses anything we should not call. */
export async function safeTarget(raw: string): Promise<{ url: URL } | { error: string }> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { error: "not a valid URL" };
  }
  if (url.username || url.password) return { error: "URL must not carry credentials" };
  if (isTemplatedUrl(url)) return { error: "URL is a route template, not a concrete endpoint" };
  if (url.protocol !== "https:" && !(ALLOW_PRIVATE && url.protocol === "http:")) {
    return { error: "only https:// endpoints can be listed" };
  }
  if (ALLOW_PRIVATE) return { url };

  const host = url.hostname.replace(/^\[|\]$/g, "");
  // ponytail: DNS is resolved here and again by fetch, leaving a rebinding window.
  // Pin the resolved IP into the request if this ever needs to be airtight.
  const addresses = isIP(host) ? [{ address: host }] : await lookup(host, { all: true }).catch(() => []);
  if (addresses.length === 0) return { error: "host does not resolve" };
  if (!addresses.every((a) => isPublicIp(a.address))) return { error: "host resolves to a private address" };
  return { url };
}

/* ------------------------------------------------------------------ *
 * Verification
 * ------------------------------------------------------------------ */

export type CheckResult = {
  status: Exclude<EndpointStatus, "pending">;
  detail: string;
  paymentRequired?: PaymentRequired;
  network?: string;
};

/** The `accepts` entries on one network. */
const acceptsOn = (accepts: PaymentRequirements[] | undefined, net: NetworkKey) =>
  (accepts ?? []).filter((a) => a.network === NETWORKS[net].caip2);

/** The core rule: does this 402 pay `payTo` on `net`? Pure, so it is tested directly. */
export function matchPayTo(paymentRequired: PaymentRequired, payTo: string, net: NetworkKey): CheckResult {
  const wanted = payTo.toLowerCase();
  const ours = acceptsOn(paymentRequired.accepts, net);
  if (ours.length === 0) {
    return { status: "mismatch", detail: `402 offers no ${NETWORKS[net].caip2} payment`, paymentRequired };
  }
  const hit = ours.find((a) => a.payTo?.toLowerCase() === wanted);
  if (!hit) {
    return { status: "mismatch", detail: "402 pays a different account than the one claimed", paymentRequired };
  }
  return { status: "verified", detail: "live 402 pays the claimed account", paymentRequired, network: hit.network };
}

/** One request: the endpoint's live PAYMENT-REQUIRED, or why there is none. */
async function probe(url: URL, method: string): Promise<{ fetched: PaymentRequired } | CheckResult> {
  let response: Response;
  try {
    response = await fetch(url, {
      method,
      redirect: "manual",
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      headers: { accept: "application/json", "user-agent": "x402-hedera-facilitator-bazaar/1" },
      cache: "no-store",
    });
  } catch (error) {
    const timedOut = (error as Error).name === "TimeoutError";
    return { status: "unreachable", detail: timedOut ? "timed out after 5s" : "request failed" };
  }
  // We only need the headers; never read a stranger's body.
  void response.body?.cancel().catch(() => {});

  if (response.status !== 402) {
    return { status: "unreachable", detail: `expected HTTP 402, got ${response.status}` };
  }
  const header = response.headers.get("payment-required");
  if (!header) return { status: "unreachable", detail: "402 has no PAYMENT-REQUIRED header" };

  try {
    return { fetched: decodePaymentRequiredHeader(header) };
  } catch {
    return { status: "unreachable", detail: "PAYMENT-REQUIRED header is not valid x402" };
  }
}

/**
 * Outcomes worth a second attempt. A timeout, a dropped connection or a 5xx says
 * something about this moment, not about the endpoint — and a verified merchant
 * should not be delisted by one of them. A `mismatch`, a 404 or a malformed
 * header is a verdict, and repeating the call would only waste a request.
 */
const RETRYABLE = /timed out|request failed|got 5\d\d/;
/**
 * Failures a third party can provoke or that say nothing about the endpoint:
 * the transient ones, plus rate limiting, a WAF block and a DNS hiccup. They
 * never demote a listing on an unauthenticated caller's say-so.
 */
const NOT_A_VERDICT = /timed out|request failed|got 5\d\d|got 429|got 403|does not resolve/;
const RETRY_DELAY_MS = 1_000;

/** True when an `unreachable` verdict is about this moment rather than the endpoint. */
export const isTransientFailure = (result: CheckResult): boolean =>
  result.status === "unreachable" && RETRYABLE.test(result.detail);

/** True when a result says something about the endpoint itself, not about this moment or about us. */
export const isVerdict = (result: CheckResult): boolean =>
  result.status !== "unreachable" || !NOT_A_VERDICT.test(result.detail);

/**
 * Calls the endpoint (one retry on a transient failure) and returns its live
 * PAYMENT-REQUIRED, or the failure. One fetch serves every network check.
 */
export async function fetchPaymentRequired(
  rawUrl: string,
  method: string,
): Promise<{ fetched: PaymentRequired } | CheckResult> {
  const target = await safeTarget(rawUrl);
  if ("error" in target) return { status: "unreachable", detail: target.error };

  const first = await probe(target.url, method);
  if ("fetched" in first || !isTransientFailure(first)) return first;
  await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
  return probe(target.url, method);
}

/** Calls the endpoint and checks its live 402 against the claimed pay-to on `net`. */
export async function verifyEndpoint(rawUrl: string, method: string, payTo: string, net: NetworkKey): Promise<CheckResult> {
  const got = await fetchPaymentRequired(rawUrl, method);
  return "fetched" in got ? matchPayTo(got.fetched, payTo, net) : got;
}

/* ------------------------------------------------------------------ *
 * Catalog writes
 * ------------------------------------------------------------------ */

type EndpointRow = {
  id: string;
  resource_url: string;
  method: string;
  pay_to: string;
  status: EndpointStatus;
  last_checked_at: string | null;
  settles_since_check: number;
};

const inFlight = new Set<string>();

/** Writes a check outcome onto one row. Throws only if the database does. */
async function storeCheck(net: NetworkKey, id: string, result: CheckResult): Promise<void> {
  const pr = result.paymentRequired;
  const meta = pr?.resource ? sanitizeResourceServiceMetadata(pr.resource) : {};
  const discovery = (pr?.extensions as Record<string, unknown> | undefined)?.bazaar ?? null;

  await db().query(
    `update ${TABLES[net].endpoints} set
       status = $2,
       status_detail = $3,
       last_checked_at = now(),
       settles_since_check = 0,
       verified_at = case when $2 = 'verified' then now() else verified_at end,
       network = coalesce($4, network),
       accepts = coalesce($5::jsonb, accepts),
       -- A verified 402 is the only source of listing text: it replaces, never
       -- merges, so nothing written earlier outlives the merchant's own 402.
       service_name = case when $2 = 'verified' then $6 else service_name end,
       icon_url = case when $2 = 'verified' then $7 else icon_url end,
       tags = case when $2 = 'verified' then $8::text[] else tags end,
       description = case when $2 = 'verified' then $9 else description end,
       mime_type = case when $2 = 'verified' then $10 else mime_type end,
       discovery = case when $2 = 'verified' then $11::jsonb else discovery end,
       updated_at = now()
     where id = $1`,
    [
      id,
      result.status,
      result.detail,
      result.network ?? null,
      result.status === "verified" && pr ? JSON.stringify(acceptsOn(pr.accepts, net)) : null,
      meta.serviceName ?? null,
      meta.iconUrl ?? null,
      meta.tags ?? null,
      pr?.resource?.description?.slice(0, 500) ?? null,
      pr?.resource?.mimeType?.slice(0, 100) ?? null,
      discovery ? JSON.stringify(discovery) : null,
    ],
  );
  // Mirror the new status onto the network's HCS-2 registry topic. Off the
  // request path and never throws: the ledger copy is a courtesy, the database
  // row is the catalog.
  background(() => syncRegistry(net, id));
}

/** Runs a check and stores the outcome. Never throws. */
async function checkAndStore(
  net: NetworkKey,
  id: string,
  url: string,
  method: string,
  payTo: string,
): Promise<CheckResult | null> {
  const key = `${net}:${id}`;
  if (inFlight.has(key)) return null;
  inFlight.add(key);
  try {
    const result = await verifyEndpoint(url, method, payTo, net);
    await storeCheck(net, id, result);
    return result;
  } catch (error) {
    console.error("[bazaar] check failed:", (error as Error).message);
    return null;
  } finally {
    inFlight.delete(key);
  }
}

/** Defers work until the response is sent when inside a request; otherwise just runs it. */
export function background(task: () => Promise<unknown>): void {
  try {
    after(task);
  } catch {
    void task();
  }
}

const needsCheck = (row: EndpointRow | undefined, payTo: string) =>
  !row ||
  row.status === "pending" ||
  row.pay_to !== payTo ||
  row.settles_since_check + 1 >= RECHECK_EVERY_SETTLES ||
  !row.last_checked_at ||
  Date.now() - new Date(row.last_checked_at).getTime() > RECHECK_AFTER_MS;

/**
 * Who is allowed to write to an existing catalog row.
 *
 * `payTo` comes from a registration body or a settlement's requirements, and
 * the resource URL in both is chosen by the caller. So a row is re-pointed to a
 * different pay-to only when that pay-to has just been `proved` by the
 * endpoint's live 402 — never on an unproven claim, or anyone could take over
 * a temporarily unreachable listing and leave it parked on `mismatch`. A
 * verified row is never re-pointed: its owner's 402 has to stop naming it first.
 */
export function mayClaim(
  row: { pay_to: string; status: EndpointStatus } | undefined,
  payTo: string,
  proved: boolean,
): boolean {
  if (!row || row.pay_to === payTo) return true;
  return proved && row.status !== "verified";
}

/**
 * Creates or touches a row. Listing text (name, description, schema, ...) is
 * never taken from here: only storeCheck writes it, from the endpoint's own 402.
 */
async function upsertEndpoint(net: NetworkKey, fields: {
  url: string;
  method: string;
  payTo: string;
  source: "settle" | "register";
  countSettle: boolean;
  /** `payTo` was just proved by this endpoint's live 402. */
  proved: boolean;
}): Promise<{ id: string; check: boolean } | { conflict: string; owned: boolean }> {
  await ensureSchema();
  const table = TABLES[net].endpoints;
  const existing = (await db().query(
    `select id::text, resource_url, method, pay_to, status, last_checked_at::text, settles_since_check
       from ${table} where resource_url = $1 and method = $2`,
    [fields.url, fields.method],
  )) as EndpointRow[];
  const row = existing[0];
  if (!mayClaim(row, fields.payTo, fields.proved)) {
    return { conflict: "another pay-to is already verified for this endpoint", owned: row!.status === "verified" };
  }
  const check = needsCheck(row, fields.payTo);

  const rows = (await db().query(
    `insert into ${table}
       (resource_url, method, pay_to, network, origin, source, settle_count, settles_since_check)
     values ($1, $2, $3, $7, $4, $5, $6, $6)
     on conflict (resource_url, method) do update set
       pay_to = excluded.pay_to,
       -- A different pay-to claim must be re-verified before it is shown.
       status = case when ${table}.pay_to = excluded.pay_to then ${table}.status else 'pending' end,
       settle_count = ${table}.settle_count + $6,
       settles_since_check = ${table}.settles_since_check + $6,
       updated_at = now()
     returning id::text`,
    [
      fields.url,
      fields.method,
      fields.payTo,
      new URL(fields.url).origin,
      fields.source,
      fields.countSettle ? 1 : 0,
      NETWORKS[net].caip2,
    ],
  )) as { id: string }[];
  return { id: rows[0]!.id, check };
}

/**
 * Called after every successful settlement. Catalogs the paid resource and
 * schedules a (re-)check when due. Never throws, never delays the settle.
 */
export async function recordSettle(payload: PaymentPayload, requirements: PaymentRequirements): Promise<void> {
  try {
    const net = networkByCaip2(requirements.network)?.key;
    if (!net) return;
    const discovered = extractDiscoveryInfo(payload, requirements);
    const rawUrl = discovered?.resourceUrl ?? payload.resource?.url;
    if (!rawUrl) return;
    const url = new URL(rawUrl);
    if (url.protocol !== "https:" && !ALLOW_PRIVATE) return;
    // A paid resource declared as a route template (`/items/{id}`) is not an
    // address we can call, so there is nothing here worth cataloguing.
    if (isTemplatedUrl(url)) return;

    const payTo = requirements.payTo.toLowerCase();
    // The method comes from the payer's payload, so it gets the same allowlist
    // as a registration: we never aim PUT/PATCH/DELETE at a stranger's URL.
    const method = String((discovered && "method" in discovered && discovered.method) || "GET").toUpperCase();
    if (!PROBE_METHODS.includes(method)) return;
    const endpoint = `${url.origin}${url.pathname}`;

    // Payer-supplied metadata (resource description, bazaar extension) is not
    // stored: the payer is not the merchant. The listing text comes from the
    // endpoint's own 402 when it is checked.
    const stored = await upsertEndpoint(net, { url: endpoint, method, payTo, source: "settle", countSettle: true, proved: false });
    if ("conflict" in stored) {
      // A verified listing for someone else: the payment stands, it just does
      // not re-label their listing.
      if (stored.owned) return;
      // The row names a different pay-to but is not verified for it. Move it
      // only if the live 402 proves this one.
      background(async () => {
        const result = await verifyEndpoint(endpoint, method, payTo, net);
        if (result.status !== "verified") return;
        const claimed = await upsertEndpoint(net, { url: endpoint, method, payTo, source: "settle", countSettle: true, proved: true });
        if ("id" in claimed) await storeCheck(net, claimed.id, result);
      });
      return;
    }
    if (stored.check) background(() => checkAndStore(net, stored.id, endpoint, method, payTo));
  } catch (error) {
    console.error("[bazaar] could not record settle:", (error as Error).message);
  }
}

/** The only methods we will send to a stranger's URL. */
export const PROBE_METHODS: readonly string[] = ["GET", "POST"];

export type RegisterInput = {
  payTo: string;
  /** Which catalog: `testnet` or `mainnet`. Empty = every served network whose accepts pay `payTo`. */
  network?: NetworkKey | "";
  name?: string;
  website?: string;
  endpoints: (string | { url: string; method?: string })[];
};

export type RegisterResult = {
  merchant: { payTo: string; name: string | null; website: string | null };
  /** `networks`: the catalogs the endpoint is now listed in. */
  endpoints: { url: string; method: string; status: EndpointStatus; detail: string; networks: NetworkKey[] }[];
};

/** Validates a registration body. Returns an error message, or the normalised input. */
export function parseRegistration(body: unknown): { error: string } | { input: Required<RegisterInput> } {
  if (!body || typeof body !== "object") return { error: "Body must be a JSON object." };
  const b = body as Record<string, unknown>;
  if (!isEntityId(b.payTo)) return { error: "`payTo` must be a Hedera account id like 0.0.1234." };
  if (!Array.isArray(b.endpoints) || b.endpoints.length === 0) {
    return { error: "`endpoints` must be a non-empty array of URLs." };
  }
  if (b.endpoints.length > MAX_REGISTER_ENDPOINTS) {
    return { error: `At most ${MAX_REGISTER_ENDPOINTS} endpoints per registration.` };
  }
  const endpoints: { url: string; method: string }[] = [];
  for (const e of b.endpoints) {
    const url = typeof e === "string" ? e : (e as { url?: unknown })?.url;
    const method = typeof e === "object" && e && typeof (e as { method?: unknown }).method === "string"
      ? String((e as { method: string }).method).toUpperCase()
      : "GET";
    if (typeof url !== "string" || url.length > 2048) return { error: "Each endpoint needs a `url` string." };
    // Registration is unauthenticated and makes us call a URL a stranger chose,
    // so the verbs we are willing to send are limited to the two an x402 paid
    // route realistically uses. PUT/PATCH/DELETE would turn this endpoint into a
    // way to aim mutating requests at any host on the internet from our IP.
    if (!PROBE_METHODS.includes(method)) {
      return { error: `Only ${PROBE_METHODS.join(" and ")} endpoints can be registered, not ${method}.` };
    }
    endpoints.push({ url, method });
  }
  if (b.network !== undefined && b.network !== "" && !isNetworkKey(b.network)) {
    return { error: "`network` must be `testnet` or `mainnet` (or omitted for both)." };
  }
  const network = isNetworkKey(b.network) ? b.network : "";
  const name = typeof b.name === "string" && isValidServiceName(b.name) ? b.name : "";
  let website = "";
  if (typeof b.website === "string" && b.website) {
    try {
      const w = new URL(b.website);
      if (w.protocol === "https:" || w.protocol === "http:") website = w.origin;
    } catch {
      return { error: "`website` must be a URL." };
    }
  }
  return { input: { payTo: b.payTo.toLowerCase(), network, name, website, endpoints } };
}

/**
 * Records a check outcome on a row this pay-to already holds. A no-op otherwise,
 * and a no-op for failures that say nothing about the endpoint: registration is
 * unauthenticated, so anyone can trigger this — and anyone can make a merchant's
 * rate limiter answer 429 for a moment. The scheduled sweep handles real outages.
 */
async function refreshOwnEndpoint(
  net: NetworkKey,
  url: string,
  method: string,
  payTo: string,
  result: CheckResult,
): Promise<void> {
  if (!isVerdict(result)) return;
  const rows = (await db().query(
    `select id::text from ${TABLES[net].endpoints} where resource_url = $1 and method = $2 and pay_to = $3`,
    [url, method, payTo],
  )) as { id: string }[];
  if (rows[0]) await storeCheck(net, rows[0].id, result);
}

/**
 * The merchant's own code tells us: "this is my pay-to, these are my x402
 * endpoints".
 *
 * Nothing a registration claims is written before the endpoint's live 402 has
 * proved it. This endpoint is unauthenticated — there is no way to establish
 * that the caller controls `payTo`, so the endpoint itself has to be the proof.
 * A claim that does not verify leaves the catalog exactly as it was, including
 * every other merchant's listing.
 */
export async function registerMerchant(input: Required<RegisterInput>): Promise<RegisterResult> {
  await ensureSchema();

  // One probe per distinct endpoint: a list repeating the same URL would
  // otherwise hit one host many times at once and race on its row.
  const key = ({ url, method }: { url: string; method: string }) => {
    try {
      const u = new URL(url);
      return `${method} ${u.origin}${u.pathname}`;
    } catch {
      return `${method} ${url}`;
    }
  };
  const unique = [
    ...new Map(
      input.endpoints
        .map((e) => (typeof e === "string" ? { url: e, method: "GET" } : { method: "GET", ...e }))
        .map((e) => [key(e), e] as const),
    ).values(),
  ];

  const nets = input.network ? [input.network] : servedNetworks();

  const endpoints = await Promise.all(
    unique.map(async (entry) => {
      const method = entry.method ?? "GET";
      const target = await safeTarget(entry.url);
      if ("error" in target) {
        return { url: entry.url, method, status: "unreachable" as const, detail: target.error, networks: [] };
      }
      const url = `${target.url.origin}${target.url.pathname}`;

      // One call to the endpoint, then its 402 is matched per network: an
      // endpoint can sell on testnet and mainnet (two accepts, two accounts).
      const got = await fetchPaymentRequired(url, method);
      const listed: NetworkKey[] = [];
      let last: CheckResult = "fetched" in got ? { status: "mismatch", detail: "no network matched" } : got;
      for (const net of nets) {
        const result = "fetched" in got ? matchPayTo(got.fetched, input.payTo, net) : got;
        if (result.status !== "verified") {
          // An unproven claim gets no row of its own and may not touch anyone
          // else's; the merchant's own rows are still refreshed, so a listing
          // that has stopped answering correctly drops out.
          await refreshOwnEndpoint(net, url, method, input.payTo, result);
          if (listed.length === 0) last = result;
          continue;
        }
        const stored = await upsertEndpoint(net, {
          url,
          method,
          payTo: input.payTo,
          source: "register",
          countSettle: false,
          proved: true,
        });
        if ("conflict" in stored) {
          if (listed.length === 0) last = { status: "mismatch", detail: stored.conflict };
          continue;
        }
        await storeCheck(net, stored.id, result);
        listed.push(net);
        last = result;
      }
      return { url, method, status: last.status, detail: last.detail, networks: listed };
    }),
  );

  // A verified endpoint proves its 402 pays this address, not that the caller
  // runs it: anyone can register someone else's public endpoint. So nothing
  // free-form is taken from the body. The card's name comes from the 402's own
  // serviceName, and `website` is accepted only as the origin of one of the
  // merchant's verified endpoints, so it can never point anywhere they do not
  // already serve.
  // ponytail: no owner proof. Signed registrations (payTo's key) if merchants
  // need a custom name or an off-origin website.
  const verified = endpoints.filter((e) => e.status === "verified");
  const verifiedOrigins = new Set(verified.map((e) => new URL(e.url).origin));
  const website = verifiedOrigins.has(input.website) ? input.website : "";
  if (website) {
    for (const net of new Set(verified.flatMap((e) => e.networks))) {
      await db().query(
        `insert into ${TABLES[net].merchants} (pay_to, website) values ($1, $2)
         on conflict (pay_to) do update set website = $2, updated_at = now()`,
        [input.payTo, website],
      );
    }
  }

  return {
    merchant: { payTo: input.payTo, name: null, website: website || null },
    endpoints,
  };
}

/**
 * Re-checks a few endpoints that are due. Cheap; called on reads.
 *
 * Failures are picked up too, on a shorter interval. A verified endpoint knocked
 * to `unreachable` by one bad minute would otherwise never be looked at again,
 * because this sweep only considered verified rows — so a momentary blip delisted
 * a live merchant permanently. `mismatch` is left out on purpose: that is a
 * verdict about what the endpoint's own 402 says, and it is re-checked when the
 * merchant registers again or a payment for it settles.
 */
export function refreshStale(limit = 5): void {
  background(async () => {
    for (const net of servedNetworks()) {
      const rows = (await db().query(
        `select id::text, resource_url, method, pay_to from ${TABLES[net].endpoints}
          where (status = 'verified' and (last_checked_at is null or last_checked_at < now() - interval '1 day'))
             or (status in ('unreachable', 'pending')
                 and (last_checked_at is null or last_checked_at < now() - interval '1 hour'))
          order by last_checked_at nulls first limit $1`,
        [limit],
      )) as Pick<EndpointRow, "id" | "resource_url" | "method" | "pay_to">[];
      await Promise.all(rows.map((r) => checkAndStore(net, r.id, r.resource_url, r.method, r.pay_to)));
    }
  });
}

/* ------------------------------------------------------------------ *
 * Catalog reads (verified only)
 * ------------------------------------------------------------------ */

type Row = {
  resource_url: string;
  method: string;
  pay_to: string;
  network: string | null;
  origin: string;
  service_name: string | null;
  description: string | null;
  mime_type: string | null;
  tags: string[] | null;
  icon_url: string | null;
  accepts: PaymentRequirements[] | null;
  discovery: Record<string, unknown> | null;
  verified_at: string | null;
  settle_count: number;
};

const COLUMNS = `resource_url, method, pay_to, network, origin, service_name, description, mime_type, tags,
  icon_url, accepts, discovery, verified_at, settle_count`;

/** Maps a row to the official bazaar `DiscoveryResource`. */
export function toDiscoveryResource(row: Row): DiscoveryResource {
  return {
    resource: row.resource_url,
    type: "http",
    x402Version: 2,
    accepts: row.accepts ?? [],
    lastUpdated: row.verified_at ?? new Date(0).toISOString(),
    ...(row.description ? { description: row.description } : {}),
    ...(row.mime_type ? { mimeType: row.mime_type } : {}),
    ...(row.service_name ? { serviceName: row.service_name } : {}),
    ...(row.tags?.length ? { tags: row.tags } : {}),
    ...(row.icon_url ? { iconUrl: row.icon_url } : {}),
    ...(row.discovery ? { extensions: { bazaar: row.discovery } } : {}),
  };
}

export type ListFilters = { payTo?: string; network?: string; type?: string; limit: number; offset: number; query?: string };

/**
 * Verified endpoints in the official discovery shape. `network` (CAIP-2) reads
 * one network's catalog; without it, every served network's catalog is read
 * and merged — the tables stay separate, only this read combines them.
 */
export async function listVerified(f: ListFilters): Promise<{ rows: Row[]; total: number }> {
  await ensureSchema();
  if (f.type && f.type !== "http") return { rows: [], total: 0 };
  const only = f.network ? networkByCaip2(f.network)?.key : undefined;
  if (f.network && !only) return { rows: [], total: 0 };
  const nets = only ? [only] : servedNetworks();
  if (nets.length === 0) return { rows: [], total: 0 };

  const where = ["status = 'verified'"];
  const params: unknown[] = [];
  if (f.payTo) {
    params.push(f.payTo.toLowerCase());
    where.push(`pay_to = $${params.length}`);
  }
  if (f.query) {
    params.push(`%${f.query.replace(/[%_\\]/g, (c) => `\\${c}`)}%`);
    const p = `$${params.length}`;
    where.push(
      `(resource_url ilike ${p} or service_name ilike ${p} or description ilike ${p} or array_to_string(tags, ' ') ilike ${p})`,
    );
  }
  const clause = where.join(" and ");
  // Table names come from TABLES (literals), so the union is safe to build.
  const union = nets.map((net) => `select ${COLUMNS} from ${TABLES[net].endpoints} where ${clause}`).join(" union all ");
  const [rows, count] = await Promise.all([
    db().query(
      `select * from (${union}) all_endpoints
        order by settle_count desc, verified_at desc limit $${params.length + 1} offset $${params.length + 2}`,
      [...params, f.limit, f.offset],
    ),
    db().query(`select count(*)::int as total from (${union}) all_endpoints`, params),
  ]);
  return { rows: rows as Row[], total: Number(count[0]?.total ?? 0) };
}

/** Settled volume in one asset. Amounts are base units; the asset says which decimals. */
export type Turnover = { asset: string; symbol: string | null; volume: string; payments: number; avgTicket: string };

export type MerchantSummary = {
  payTo: string;
  network: NetworkKey;
  name: string | null;
  website: string | null;
  iconUrl: string | null;
  endpointCount: number;
  /** Successful payments to this merchant settled here, from the payment log. */
  payments: number;
  uniquePayers: number;
  /** Per asset: USDC and HBAR are never summed together. */
  turnover: Turnover[];
  lastPaidAt: string | null;
  lastVerifiedAt: string | null;
};

const turnoverOf = (rows: Record<string, unknown>[]): Turnover[] =>
  rows.map((r) => ({
    asset: String(r.asset),
    symbol: (r.asset_symbol as string | null) ?? null,
    volume: String(r.volume ?? "0"),
    payments: Number(r.payments ?? 0),
    avgTicket: String(r.avg_ticket ?? "0"),
  }));

/**
 * One card per merchant (pay-to) with at least one verified endpoint on `net`,
 * with turnover read from that network's payment log. `payTo` narrows it in
 * SQL, so the 200 cap never hides one.
 */
export async function listMerchants(net: NetworkKey, filter: { payTo?: string } = {}): Promise<MerchantSummary[]> {
  await ensureSchema();
  const t = TABLES[net];
  const params: unknown[] = [];
  let only = "";
  if (filter.payTo) {
    params.push(filter.payTo.toLowerCase());
    only = `and e.pay_to = $${params.length}`;
  }
  const merchants = (await db().query(
    `select e.pay_to,
            coalesce(m.name, max(e.service_name))  as name,
            coalesce(m.website, min(e.origin))     as website,
            max(e.icon_url)                        as icon_url,
            count(*)::int                          as endpoint_count,
            max(e.verified_at)                     as last_verified_at
       from ${t.endpoints} e
       left join ${t.merchants} m on m.pay_to = e.pay_to
      where e.status = 'verified' ${only}
      group by e.pay_to, m.name, m.website
      limit 200`,
    params,
  )) as Record<string, unknown>[];
  if (merchants.length === 0) return [];

  const payTos = merchants.map((m) => String(m.pay_to));
  const [totals, turnover] = (await Promise.all([
    db().query(
      `select pay_to, count(*)::int as payments, count(distinct payer)::int as unique_payers, max(created_at) as last_paid_at
         from ${t.payments} where kind = 'settle' and ok and pay_to = any($1) group by pay_to`,
      [payTos],
    ),
    db().query(
      `select pay_to, asset, max(asset_symbol) as asset_symbol, sum(amount)::text as volume,
              count(*)::int as payments, round(avg(amount))::text as avg_ticket
         from ${t.payments} where kind = 'settle' and ok and pay_to = any($1) group by pay_to, asset`,
      [payTos],
    ),
  ])) as [Record<string, unknown>[], Record<string, unknown>[]];

  return merchants
    .map((r) => {
      const payTo = String(r.pay_to);
      const tot = totals.find((x) => x.pay_to === payTo);
      return {
        payTo,
        network: net,
        name: (r.name as string | null) ?? null,
        website: (r.website as string | null) ?? null,
        iconUrl: (r.icon_url as string | null) ?? null,
        endpointCount: Number(r.endpoint_count ?? 0),
        payments: Number(tot?.payments ?? 0),
        uniquePayers: Number(tot?.unique_payers ?? 0),
        turnover: turnoverOf(turnover.filter((x) => x.pay_to === payTo)),
        lastPaidAt: (tot?.last_paid_at as string | null) ?? null,
        lastVerifiedAt: (r.last_verified_at as string | null) ?? null,
      };
    })
    .sort((a, b) => b.payments - a.payments || String(b.lastVerifiedAt).localeCompare(String(a.lastVerifiedAt)));
}

/** Per-endpoint usage: how often it was paid, in what, and the average ticket. */
export type EndpointStats = { uses: number; turnover: Turnover[]; lastPaidAt: string | null };

/** A settled payment, for the merchant page's recent list. */
export type RecentPayment = {
  txId: string;
  payer: string | null;
  asset: string | null;
  symbol: string | null;
  amount: string | null;
  resource: string | null;
  createdAt: string;
};

/**
 * One merchant on one network: card, verified endpoints with their usage, and
 * the latest payments. Everything comes from the database — the payment log is
 * the record of what settled here, so no mirror call is needed.
 */
export async function getMerchant(
  net: NetworkKey,
  payTo: string,
): Promise<{ merchant: MerchantSummary; endpoints: (Row & { stats: EndpointStats })[]; recent: RecentPayment[] } | null> {
  const wanted = payTo.toLowerCase();
  const [merchants, { rows }] = await Promise.all([
    listMerchants(net, { payTo: wanted }),
    listVerified({ payTo: wanted, network: NETWORKS[net].caip2, limit: MAX_MERCHANT_ENDPOINTS, offset: 0 }),
  ]);
  if (!merchants[0] || rows.length === 0) return null;

  const t = TABLES[net].payments;
  // A payment's `resource` is the URL the payer called, query string included;
  // an endpoint is catalogued without it, so they are matched on the path.
  const [usage, recent] = (await Promise.all([
    db().query(
      `select split_part(resource, '?', 1) as endpoint, asset, max(asset_symbol) as asset_symbol,
              sum(amount)::text as volume, count(*)::int as payments, round(avg(amount))::text as avg_ticket,
              max(created_at)::text as last_paid_at
         from ${t} where kind = 'settle' and ok and pay_to = $1
        group by 1, asset`,
      [wanted],
    ),
    db().query(
      `select tx_hash, payer, asset, asset_symbol, amount::text, resource, created_at
         from ${t} where kind = 'settle' and ok and pay_to = $1 and tx_hash is not null
        order by created_at desc limit 20`,
      [wanted],
    ),
  ])) as [Record<string, unknown>[], Record<string, unknown>[]];

  const endpoints = rows.map((row) => {
    const mine = usage.filter((u) => u.endpoint === row.resource_url);
    const last = mine.map((u) => String(u.last_paid_at)).sort().at(-1) ?? null;
    return {
      ...row,
      stats: { uses: mine.reduce((n, u) => n + Number(u.payments ?? 0), 0), turnover: turnoverOf(mine), lastPaidAt: last },
    };
  });

  return {
    merchant: merchants[0],
    endpoints,
    recent: recent.map((r) => ({
      txId: String(r.tx_hash),
      payer: (r.payer as string | null) ?? null,
      asset: (r.asset as string | null) ?? null,
      symbol: (r.asset_symbol as string | null) ?? null,
      amount: (r.amount as string | null) ?? null,
      resource: (r.resource as string | null) ?? null,
      createdAt: String(r.created_at),
    })),
  };
}

export type { Row as BazaarRow };
