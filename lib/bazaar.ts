/**
 * The Bazaar: a directory of merchants (pay-to addresses) and their x402
 * endpoints, served in the official @x402/extensions/bazaar discovery shape.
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
import { db, ensureSchema } from "./db";
import { syncRegistry } from "./hcs";
import { isEntityId, NETWORKS, servedNetwork } from "./networks";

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

/** The `accepts` entries on the one network this deployment serves (HEDERA_NETWORK). */
const servedAccepts = (accepts: PaymentRequirements[] | undefined) =>
  (accepts ?? []).filter((a) => a.network === NETWORKS[servedNetwork()].caip2);

/** The core rule: does this 402 pay `payTo` on a network we serve? Pure, so it is tested directly. */
export function matchPayTo(paymentRequired: PaymentRequired, payTo: string): CheckResult {
  const wanted = payTo.toLowerCase();
  const ours = servedAccepts(paymentRequired.accepts);
  if (ours.length === 0) {
    return { status: "mismatch", detail: "402 offers no network this facilitator serves", paymentRequired };
  }
  const hit = ours.find((a) => a.payTo?.toLowerCase() === wanted);
  if (!hit) {
    return { status: "mismatch", detail: "402 pays a different account than the one claimed", paymentRequired };
  }
  return { status: "verified", detail: "live 402 pays the claimed account", paymentRequired, network: hit.network };
}

/** One request: does this URL answer with a 402 that pays `payTo`? */
async function probe(url: URL, method: string, payTo: string): Promise<CheckResult> {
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

  let paymentRequired: PaymentRequired;
  try {
    paymentRequired = decodePaymentRequiredHeader(header);
  } catch {
    return { status: "unreachable", detail: "PAYMENT-REQUIRED header is not valid x402" };
  }
  return matchPayTo(paymentRequired, payTo);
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

/** Calls the endpoint and checks its live 402 against the claimed pay-to. */
export async function verifyEndpoint(rawUrl: string, method: string, payTo: string): Promise<CheckResult> {
  const target = await safeTarget(rawUrl);
  if ("error" in target) return { status: "unreachable", detail: target.error };

  const first = await probe(target.url, method, payTo);
  if (!isTransientFailure(first)) return first;
  await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
  return probe(target.url, method, payTo);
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
async function storeCheck(id: string, result: CheckResult): Promise<void> {
  const pr = result.paymentRequired;
  const meta = pr?.resource ? sanitizeResourceServiceMetadata(pr.resource) : {};
  const discovery = (pr?.extensions as Record<string, unknown> | undefined)?.bazaar ?? null;

  await db().query(
    `update bazaar_endpoints set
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
      result.status === "verified" && pr ? JSON.stringify(servedAccepts(pr.accepts)) : null,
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
  background(() => syncRegistry(id));
}

/** Runs a check and stores the outcome. Never throws. */
async function checkAndStore(id: string, url: string, method: string, payTo: string): Promise<CheckResult | null> {
  if (inFlight.has(id)) return null;
  inFlight.add(id);
  try {
    const result = await verifyEndpoint(url, method, payTo);
    await storeCheck(id, result);
    return result;
  } catch (error) {
    console.error("[bazaar] check failed:", (error as Error).message);
    return null;
  } finally {
    inFlight.delete(id);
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
async function upsertEndpoint(fields: {
  url: string;
  method: string;
  payTo: string;
  source: "settle" | "register";
  countSettle: boolean;
  /** `payTo` was just proved by this endpoint's live 402. */
  proved: boolean;
}): Promise<{ id: string; check: boolean } | { conflict: string; owned: boolean }> {
  await ensureSchema();
  const existing = (await db().query(
    `select id::text, resource_url, method, pay_to, status, last_checked_at::text, settles_since_check
       from bazaar_endpoints where resource_url = $1 and method = $2`,
    [fields.url, fields.method],
  )) as EndpointRow[];
  const row = existing[0];
  if (!mayClaim(row, fields.payTo, fields.proved)) {
    return { conflict: "another pay-to is already verified for this endpoint", owned: row!.status === "verified" };
  }
  const check = needsCheck(row, fields.payTo);

  const rows = (await db().query(
    `insert into bazaar_endpoints
       (resource_url, method, pay_to, origin, source, settle_count, settles_since_check)
     values ($1, $2, $3, $4, $5, $6, $6)
     on conflict (resource_url, method) do update set
       pay_to = excluded.pay_to,
       -- A different pay-to claim must be re-verified before it is shown.
       status = case when bazaar_endpoints.pay_to = excluded.pay_to then bazaar_endpoints.status else 'pending' end,
       settle_count = bazaar_endpoints.settle_count + $6,
       settles_since_check = bazaar_endpoints.settles_since_check + $6,
       updated_at = now()
     returning id::text`,
    [fields.url, fields.method, fields.payTo, new URL(fields.url).origin, fields.source, fields.countSettle ? 1 : 0],
  )) as { id: string }[];
  return { id: rows[0]!.id, check };
}

/**
 * Called after every successful settlement. Catalogs the paid resource and
 * schedules a (re-)check when due. Never throws, never delays the settle.
 */
export async function recordSettle(payload: PaymentPayload, requirements: PaymentRequirements): Promise<void> {
  try {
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
    const stored = await upsertEndpoint({ url: endpoint, method, payTo, source: "settle", countSettle: true, proved: false });
    if ("conflict" in stored) {
      // A verified listing for someone else: the payment stands, it just does
      // not re-label their listing.
      if (stored.owned) return;
      // The row names a different pay-to but is not verified for it. Move it
      // only if the live 402 proves this one.
      background(async () => {
        const result = await verifyEndpoint(endpoint, method, payTo);
        if (result.status !== "verified") return;
        const claimed = await upsertEndpoint({ url: endpoint, method, payTo, source: "settle", countSettle: true, proved: true });
        if ("id" in claimed) await storeCheck(claimed.id, result);
      });
      return;
    }
    if (stored.check) background(() => checkAndStore(stored.id, endpoint, method, payTo));
  } catch (error) {
    console.error("[bazaar] could not record settle:", (error as Error).message);
  }
}

/** The only methods we will send to a stranger's URL. */
export const PROBE_METHODS: readonly string[] = ["GET", "POST"];

export type RegisterInput = {
  payTo: string;
  name?: string;
  website?: string;
  endpoints: (string | { url: string; method?: string })[];
};

export type RegisterResult = {
  merchant: { payTo: string; name: string | null; website: string | null };
  endpoints: { url: string; method: string; status: EndpointStatus; detail: string }[];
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
  return { input: { payTo: b.payTo.toLowerCase(), name, website, endpoints } };
}

/**
 * Records a check outcome on a row this pay-to already holds. A no-op otherwise,
 * and a no-op for failures that say nothing about the endpoint: registration is
 * unauthenticated, so anyone can trigger this — and anyone can make a merchant's
 * rate limiter answer 429 for a moment. The scheduled sweep handles real outages.
 */
async function refreshOwnEndpoint(url: string, method: string, payTo: string, result: CheckResult): Promise<void> {
  if (!isVerdict(result)) return;
  const rows = (await db().query(
    `select id::text from bazaar_endpoints where resource_url = $1 and method = $2 and pay_to = $3`,
    [url, method, payTo],
  )) as { id: string }[];
  if (rows[0]) await storeCheck(rows[0].id, result);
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

  const endpoints = await Promise.all(
    unique.map(async (entry) => {
      const { url: raw, method } = entry;
      const target = await safeTarget(raw);
      if ("error" in target) return { url: raw, method: method!, status: "unreachable" as const, detail: target.error };
      const url = `${target.url.origin}${target.url.pathname}`;

      const result = await verifyEndpoint(url, method!, input.payTo);
      if (result.status !== "verified") {
        // An unproven claim gets no row of its own and may not touch anyone
        // else's; the merchant's own rows are still refreshed, so a listing that
        // has stopped answering correctly drops out.
        await refreshOwnEndpoint(url, method!, input.payTo, result);
        return { url, method: method!, status: result.status, detail: result.detail };
      }

      const stored = await upsertEndpoint({
        url,
        method: method!,
        payTo: input.payTo,
        source: "register",
        countSettle: false,
        proved: true,
      });
      if ("conflict" in stored) return { url, method: method!, status: "mismatch" as const, detail: stored.conflict };
      await storeCheck(stored.id, result);
      return { url, method: method!, status: result.status, detail: result.detail };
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
  const verifiedOrigins = new Set(endpoints.filter((e) => e.status === "verified").map((e) => new URL(e.url).origin));
  const website = verifiedOrigins.has(input.website) ? input.website : "";
  if (website) {
    await db().query(
      `insert into bazaar_merchants (pay_to, website) values ($1, $2)
       on conflict (pay_to) do update set website = $2, updated_at = now()`,
      [input.payTo, website],
    );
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
    const rows = (await db().query(
      `select id::text, resource_url, method, pay_to from bazaar_endpoints
        where (status = 'verified' and (last_checked_at is null or last_checked_at < now() - interval '1 day'))
           or (status in ('unreachable', 'pending')
               and (last_checked_at is null or last_checked_at < now() - interval '1 hour'))
        order by last_checked_at nulls first limit $1`,
      [limit],
    )) as Pick<EndpointRow, "id" | "resource_url" | "method" | "pay_to">[];
    await Promise.all(rows.map((r) => checkAndStore(r.id, r.resource_url, r.method, r.pay_to)));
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

export async function listVerified(f: ListFilters): Promise<{ rows: Row[]; total: number }> {
  await ensureSchema();
  const where = ["status = 'verified'"];
  const params: unknown[] = [];
  if (f.type && f.type !== "http") return { rows: [], total: 0 };
  if (f.payTo) {
    params.push(f.payTo.toLowerCase());
    where.push(`pay_to = $${params.length}`);
  }
  if (f.network) {
    params.push(f.network);
    where.push(`network = $${params.length}`);
  }
  if (f.query) {
    params.push(`%${f.query.replace(/[%_\\]/g, (c) => `\\${c}`)}%`);
    const p = `$${params.length}`;
    where.push(
      `(resource_url ilike ${p} or service_name ilike ${p} or description ilike ${p} or array_to_string(tags, ' ') ilike ${p})`,
    );
  }
  const clause = where.join(" and ");
  const [rows, count] = await Promise.all([
    db().query(
      `select ${COLUMNS} from bazaar_endpoints where ${clause}
        order by settle_count desc, verified_at desc limit $${params.length + 1} offset $${params.length + 2}`,
      [...params, f.limit, f.offset],
    ),
    db().query(`select count(*)::int as total from bazaar_endpoints where ${clause}`, params),
  ]);
  return { rows: rows as Row[], total: Number(count[0]?.total ?? 0) };
}

export type MerchantSummary = {
  payTo: string;
  name: string | null;
  website: string | null;
  iconUrl: string | null;
  /** Every network this merchant has a verified endpoint on. */
  networks: string[];
  endpointCount: number;
  settleCount: number;
  lastVerifiedAt: string | null;
};

/**
 * One card per merchant (pay-to) with at least one verified endpoint.
 * `payTo` narrows it to a single merchant in SQL, so the 200 cap never hides one.
 */
export async function listMerchants(filter: { network?: string; payTo?: string } = {}): Promise<MerchantSummary[]> {
  await ensureSchema();
  const where = ["e.status = 'verified'"];
  const params: unknown[] = [];
  if (filter.network) {
    params.push(filter.network);
    where.push(`e.network = $${params.length}`);
  }
  if (filter.payTo) {
    params.push(filter.payTo.toLowerCase());
    where.push(`e.pay_to = $${params.length}`);
  }
  const rows = (await db().query(
    `select e.pay_to,
            coalesce(m.name, max(e.service_name))       as name,
            coalesce(m.website, min(e.origin))          as website,
            max(e.icon_url)                             as icon_url,
            array_agg(distinct e.network) filter (where e.network is not null) as networks,
            count(*)::int                               as endpoint_count,
            sum(e.settle_count)::int                    as settle_count,
            max(e.verified_at)                          as last_verified_at
       from bazaar_endpoints e
       left join bazaar_merchants m on m.pay_to = e.pay_to
      where ${where.join(" and ")}
      group by e.pay_to, m.name, m.website
      order by sum(e.settle_count) desc, max(e.verified_at) desc
      limit 200`,
    params,
  )) as Record<string, unknown>[];
  return rows.map((r) => ({
    payTo: String(r.pay_to),
    name: (r.name as string | null) ?? null,
    website: (r.website as string | null) ?? null,
    iconUrl: (r.icon_url as string | null) ?? null,
    networks: (r.networks as string[] | null) ?? [],
    endpointCount: Number(r.endpoint_count ?? 0),
    settleCount: Number(r.settle_count ?? 0),
    lastVerifiedAt: (r.last_verified_at as string | null) ?? null,
  }));
}

export async function getMerchant(payTo: string): Promise<{ merchant: MerchantSummary; endpoints: Row[] } | null> {
  const wanted = payTo.toLowerCase();
  const [merchants, { rows }] = await Promise.all([
    listMerchants({ payTo: wanted }),
    listVerified({ payTo: wanted, limit: MAX_MERCHANT_ENDPOINTS, offset: 0 }),
  ]);
  if (!merchants[0] || rows.length === 0) return null;
  return { merchant: merchants[0], endpoints: rows };
}

export type { Row as BazaarRow };
