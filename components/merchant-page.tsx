"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { motion } from "motion/react";
import {
  explorerAddressUrl,
  explorerTokenUrl,
  explorerTxUrl,
  findAsset,
  formatAmount,
  formatUnits,
  networkByCaip2,
  NETWORKS,
  type NetworkKey,
} from "@/lib/networks";
import { MerchantIcon } from "./merchant-icon";
import { EASE, Stagger, StaggerItem } from "./motion";
import { CopyButton } from "./net";
import { useNetwork } from "./network-provider";

type Accept = { scheme: string; network: string; asset: string; amount: string; payTo: string };
type BazaarInfo = {
  info?: {
    input?: { type?: string; method?: string; queryParams?: unknown; body?: unknown; bodyType?: string };
    output?: { type?: string; example?: unknown; schema?: unknown };
  };
  schema?: unknown;
};
type Endpoint = {
  resource: string;
  method: string;
  description?: string;
  mimeType?: string;
  serviceName?: string;
  tags?: string[];
  accepts: Accept[];
  extensions?: { bazaar?: BazaarInfo };
  verifiedAt: string | null;
  stats: { uses: number; turnover: Turnover[]; lastPaidAt: string | null };
};
type Turnover = { asset: string; symbol: string | null; volume: string; payments: number; avgTicket: string };
type Merchant = {
  payTo: string;
  name: string | null;
  website: string | null;
  iconUrl: string | null;
  endpointCount: number;
  payments: number;
  uniquePayers: number;
  turnover: Turnover[];
  lastPaidAt: string | null;
};
type Recent = {
  txId: string;
  payer: string | null;
  asset: string | null;
  symbol: string | null;
  amount: string | null;
  resource: string | null;
  createdAt: string;
};

/** Path of a payer-supplied URL; shown verbatim if it does not parse (a throw would blank the page). */
const pathOf = (url: string | null) => {
  if (!url) return "—";
  try {
    return new URL(url).pathname;
  } catch {
    return url;
  }
};

const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString() : "never");

/** One labelled figure in the merchant header. */
function Figure({ label, value, note }: { label: string; value: string; note?: string }) {
  return (
    <div className="glass px-4 py-3">
      <div className="text-[11px] tracking-wide text-chalk-dim uppercase">{label}</div>
      <div className="mt-1 font-mono text-[15px] text-white">{value}</div>
      {note && <div className="mt-0.5 text-[11px] text-chalk-dim">{note}</div>}
    </div>
  );
}

/** "1.20 USDC · 0.5 HBAR": per-asset values, never summed across assets. */
const perAsset = (rows: Turnover[], pick: (t: Turnover) => string) =>
  rows.length ? rows.map((t) => formatAmount(pick(t), t.symbol)).join(" · ") : "—";

const host = (website: string | null) => {
  try {
    return website ? new URL(website).host : null;
  } catch {
    return null;
  }
};

/**
 * "0.01 USDC on Hedera Testnet" from an x402 accepts entry.
 *
 * `accepts` is copied from a merchant's own 402 header, so every field here is a
 * stranger's string. `BigInt("12.5")` throws, and an uncaught throw in render
 * blanks the whole merchant page — so an amount that will not parse is shown
 * verbatim instead of formatted.
 */
function price(a: Accept): string {
  const net = networkByCaip2(a.network);
  const asset = net ? findAsset(net.key, a.asset) : undefined;
  let value = String(a.amount ?? "");
  if (asset) {
    try {
      value = formatUnits(BigInt(a.amount), asset.decimals);
    } catch {
      return `${value} base units${net ? ` on ${net.name}` : ""}`;
    }
  }
  return `${value} ${asset?.symbol ?? "units"}${net ? ` on ${net.name}` : ""}`;
}

const json = (v: unknown) => JSON.stringify(v, null, 2);
/** A JS string literal for untrusted text: JSON.stringify escapes quotes, backslashes and newlines. */
const lit = (v: unknown) => JSON.stringify(String(v));

function Block({ label, code }: { label: string; code: string }) {
  return (
    <div className="glass overflow-hidden">
      <div className="flex items-center justify-between border-b border-ink-line px-3 py-1.5">
        <span className="font-mono text-[11px] text-chalk-dim">{label}</span>
        <CopyButton text={code} />
      </div>
      <pre className="max-h-72 overflow-auto px-4 py-3 font-mono text-[12px] leading-relaxed text-chalk">
        <code>{code}</code>
      </pre>
    </div>
  );
}

export function agentSnippet(e: Endpoint): string {
  const a = e.accepts[0];
  const input = e.extensions?.bazaar?.info?.input;
  const query = input?.queryParams && typeof input.queryParams === "object" ? (input.queryParams as Record<string, unknown>) : null;
  const target = query
    ? `${lit(`${e.resource}?`)} + new URLSearchParams(${json(Object.fromEntries(Object.entries(query).map(([k, v]) => [k, String(v)])))})`
    : lit(e.resource);
  const body = input?.body;
  // Encode the example body the way the endpoint declared it takes it.
  const encoded =
    input?.bodyType === "form-data"
      ? `Object.entries(${json(body ?? {}).replace(/\n/g, "\n  ")}).reduce((form, [k, v]) => (form.append(k, String(v)), form), new FormData())`
      : input?.bodyType === "text"
        ? JSON.stringify(typeof body === "string" ? body : JSON.stringify(body ?? ""))
        : `JSON.stringify(${body ? json(body).replace(/\n/g, "\n  ") : "{}"})`;
  const contentType =
    input?.bodyType === "form-data" ? "" : input?.bodyType === "text" ? "text/plain" : "application/json";
  const init =
    e.method === "GET"
      ? ""
      : `, {\n  method: ${lit(e.method)},\n${contentType ? `  headers: { "content-type": "${contentType}" },\n` : ""}  body: ${encoded},\n}`;
  // Every value below comes from a merchant's 402 and lands in code the reader
  // runs with their private key loaded, so each is a JSON string literal, never
  // raw text inside quotes.
  const network = lit(a?.network ?? NETWORKS.testnet.caip2);
  const asset = lit(a?.asset ?? NETWORKS.testnet.assets[0]!.id);
  const amount = lit(a?.amount ?? "10000");
  return `import { wrapFetchWithPaymentFromConfig } from "@x402/fetch";
import { createClientHederaSigner, PrivateKey } from "@x402/hedera";
import { ExactHederaScheme } from "@x402/hedera/exact/client";

const signer = createClientHederaSigner(
  process.env.AGENT_ACCOUNT_ID!, // 0.0.x — must be associated with the token being paid
  PrivateKey.fromStringECDSA(process.env.AGENT_PRIVATE_KEY!),
  { network: ${network} },
);

const fetchWithPayment = wrapFetchWithPaymentFromConfig(fetch, {
  schemes: [{ network: ${network}, client: new ExactHederaScheme(signer) }],
  spendControls: {
    allowedAssets: [{ network: ${network}, asset: ${asset}, maxAmountPerPayment: ${amount} }],
  },
});

const response = await fetchWithPayment(${target}${init});
console.log(await response.json());`;
}

function EndpointCard({ e, net }: { e: Endpoint; net: NetworkKey }) {
  const info = e.extensions?.bazaar?.info;
  const input = info?.input;
  const inputExample = input?.body ?? input?.queryParams;
  const path = (() => {
    try {
      return new URL(e.resource).pathname;
    } catch {
      return e.resource;
    }
  })();

  return (
    <article className="glass p-6">
      <div className="flex flex-wrap items-center gap-3">
        <span className="rounded border border-white/20 px-2 py-0.5 font-mono text-[11px] text-white">{e.method}</span>
        <h3 className="font-mono text-[15px] tracking-[-0.01em] text-white">{path}</h3>
        <span className="ml-auto rounded-full border border-mainnet/40 px-2 py-0.5 text-[10.5px] text-mainnet">
          verified
        </span>
      </div>

      {e.description && <p className="mt-3 max-w-2xl text-sm text-[#cfcfcf]">{e.description}</p>}

      <dl className="mt-4 grid gap-x-8 gap-y-2 text-sm sm:grid-cols-[auto_1fr]">
        <dt className="text-chalk-dim">URL</dt>
        <dd className="flex min-w-0 items-center gap-2">
          <code className="truncate font-mono text-[12px] text-white">{e.resource}</code>
          <CopyButton text={e.resource} />
        </dd>
        <dt className="text-chalk-dim">Price</dt>
        <dd className="flex flex-wrap gap-x-3 text-white">
          {e.accepts.length === 0
            ? "—"
            : e.accepts.map((a) => (
                <a
                  key={`${a.network}-${a.asset}`}
                  href={explorerTokenUrl(net, a.asset)}
                  target="_blank"
                  rel="noreferrer"
                  className="underline decoration-white/20 underline-offset-4 hover:decoration-white"
                >
                  {price(a)}
                </a>
              ))}
        </dd>
        {e.mimeType && (
          <>
            <dt className="text-chalk-dim">Returns</dt>
            <dd className="font-mono text-[12px] text-white">{e.mimeType}</dd>
          </>
        )}
        <dt className="text-chalk-dim">Uses</dt>
        <dd className="text-white">
          {e.stats.uses} paid call{e.stats.uses === 1 ? "" : "s"} · last {when(e.stats.lastPaidAt)}
        </dd>
        <dt className="text-chalk-dim">Turnover</dt>
        <dd className="font-mono text-[12px] text-white">{perAsset(e.stats.turnover, (t) => t.volume)}</dd>
        <dt className="text-chalk-dim">Avg ticket</dt>
        <dd className="font-mono text-[12px] text-white">{perAsset(e.stats.turnover, (t) => t.avgTicket)}</dd>
      </dl>

      {e.tags && e.tags.length > 0 && (
        <div className="mt-4 flex flex-wrap gap-1.5">
          {e.tags.map((t) => (
            <span key={t} className="rounded-full border border-white/15 px-2 py-0.5 text-[11px] text-chalk-dim">
              {t}
            </span>
          ))}
        </div>
      )}

      <div className="mt-5 grid gap-4 lg:grid-cols-2">
        {inputExample !== undefined && <Block label={`Input · ${input?.bodyType ?? "query"}`} code={json(inputExample)} />}
        {info?.output?.example !== undefined && <Block label="Output example" code={json(info.output.example)} />}
        {info?.output?.schema !== undefined && <Block label="Output schema" code={json(info.output.schema)} />}
      </div>

      <details className="mt-5">
        <summary className="cursor-pointer text-sm text-chalk-dim transition-colors hover:text-white">
          Call it from an agent
        </summary>
        <div className="mt-3">
          <Block label="agent.ts" code={agentSnippet(e)} />
        </div>
      </details>
    </article>
  );
}

/** One merchant (pay-to account): who they are, and documentation for each verified endpoint. */
export function MerchantPage({ payTo }: { payTo: string }) {
  const { key: netKey, net: selected } = useNetwork();
  const [data, setData] = useState<{ merchant: Merchant; endpoints: Endpoint[]; recent: Recent[] } | null>(null);
  const [state, setState] = useState<"loading" | "ready" | "missing" | "error">("loading");

  // Each network has its own catalog: the header toggle picks which one is shown.
  useEffect(() => {
    setState("loading");
    setData(null);
    fetch(`/api/bazaar/${payTo}?network=${netKey}`, { cache: "no-store" })
      .then(async (r) => {
        if (r.status === 404 || r.status === 400) return setState("missing");
        if (!r.ok) throw new Error(String(r.status));
        setData(await r.json());
        setState("ready");
      })
      .catch(() => setState("error"));
  }, [payTo, netKey]);

  if (state !== "ready" || !data) {
    return (
      <div className="glass px-5 py-12 text-center text-sm text-chalk-dim">
        {state === "loading" && "Loading…"}
        {state === "error" && "Could not read the Bazaar."}
        {state === "missing" && (
          <>
            No verified endpoints for {payTo} on {selected.name}.{" "}
            <a
              href={explorerAddressUrl(netKey, payTo)}
              target="_blank"
              rel="noreferrer"
              className="underline underline-offset-4 hover:text-white"
            >
              View the account on HashScan
            </a>
            {" · "}
            <Link href="/bazaar" className="underline underline-offset-4 hover:text-white">
              Back to the Bazaar
            </Link>
          </>
        )}
      </div>
    );
  }

  const { merchant, endpoints, recent } = data;
  const name = merchant.name ?? host(merchant.website) ?? `${merchant.payTo.slice(0, 6)}…${merchant.payTo.slice(-4)}`;

  return (
    <div>
      <Stagger gap={0.1} className="mb-10">
        <StaggerItem>
          <Link href="/bazaar" className="text-xs text-chalk-dim transition-colors hover:text-white">
            ← Bazaar
          </Link>
        </StaggerItem>
        <StaggerItem className="mt-5 flex flex-wrap items-center gap-4">
          <MerchantIcon iconUrl={merchant.iconUrl} website={merchant.website} name={name} size={56} />
          <div className="min-w-0">
            <h1 className="page-title">{name}</h1>
            <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-sm text-chalk-dim">
              {merchant.website && (
                <a href={merchant.website} target="_blank" rel="noreferrer" className="transition-colors hover:text-white">
                  {host(merchant.website)} ↗
                </a>
              )}
              <a
                href={explorerAddressUrl(netKey, merchant.payTo)}
                target="_blank"
                rel="noreferrer"
                className="font-mono text-[12px] transition-colors hover:text-white"
              >
                pay-to {merchant.payTo} ↗
              </a>
              <span className="text-[12px]">{selected.name}</span>
            </div>
          </div>
        </StaggerItem>
        <StaggerItem className="mt-6 grid grid-cols-2 gap-3 md:grid-cols-4">
          <Figure label="Turnover" value={perAsset(merchant.turnover, (t) => t.volume)} note="settled here, per asset" />
          <Figure label="Payments" value={String(merchant.payments)} note={`last ${when(merchant.lastPaidAt)}`} />
          <Figure label="Avg ticket" value={perAsset(merchant.turnover, (t) => t.avgTicket)} />
          <Figure label="Unique payers" value={String(merchant.uniquePayers)} />
        </StaggerItem>
        <StaggerItem>
          <p className="page-lede">
            {endpoints.length} verified x402 endpoint{endpoints.length === 1 ? "" : "s"}. Each one was checked by calling it:
            its live 402 pays this account. Re-checked every 10 payments or daily.
          </p>
        </StaggerItem>
      </Stagger>

      <motion.div
        className="space-y-6"
        initial="hidden"
        animate="show"
        variants={{ hidden: {}, show: { transition: { staggerChildren: 0.08, delayChildren: 0.2 } } }}
      >
        {endpoints.map((e) => (
          <motion.div
            key={`${e.method} ${e.resource}`}
            variants={{
              hidden: { opacity: 0, y: 16, filter: "blur(6px)" },
              show: { opacity: 1, y: 0, filter: "blur(0px)", transition: { duration: 0.6, ease: EASE } },
            }}
          >
            <EndpointCard e={e} net={netKey} />
          </motion.div>
        ))}
      </motion.div>

      <section className="mt-12">
        <h2 className="eyebrow mb-3">Recent payments</h2>
        {recent.length === 0 ? (
          <p className="glass px-5 py-6 text-sm text-chalk-dim">No payments settled through this facilitator yet.</p>
        ) : (
          <div className="glass overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="text-left text-[11px] tracking-wide text-chalk-dim uppercase">
                <tr>
                  <th className="px-3 py-2.5 font-normal">When</th>
                  <th className="px-3 py-2.5 font-normal">Payer</th>
                  <th className="px-3 py-2.5 font-normal">Endpoint</th>
                  <th className="px-3 py-2.5 text-right font-normal">Amount</th>
                  <th className="px-3 py-2.5 font-normal">Transaction</th>
                </tr>
              </thead>
              <tbody>
                {recent.map((p) => (
                  <tr key={p.txId} className="border-t border-ink-line">
                    <td className="px-3 py-2 whitespace-nowrap text-chalk-dim">{when(p.createdAt)}</td>
                    <td className="px-3 py-2 font-mono text-xs">
                      {p.payer ? (
                        <a href={explorerAddressUrl(netKey, p.payer)} target="_blank" rel="noreferrer" className="hover:text-white hover:underline">
                          {p.payer}
                        </a>
                      ) : (
                        "—"
                      )}
                    </td>
                    <td className="max-w-[16rem] truncate px-3 py-2 font-mono text-xs text-chalk-dim">
                      {pathOf(p.resource)}
                    </td>
                    <td className="px-3 py-2 text-right font-mono text-xs whitespace-nowrap">
                      {p.asset ? (
                        <a href={explorerTokenUrl(netKey, p.asset)} target="_blank" rel="noreferrer" className="hover:underline">
                          {formatAmount(p.amount, p.symbol)}
                        </a>
                      ) : (
                        formatAmount(p.amount, p.symbol)
                      )}
                    </td>
                    <td className="px-3 py-2 font-mono text-xs">
                      <a href={explorerTxUrl(netKey, p.txId)} target="_blank" rel="noreferrer" className="text-mainnet hover:underline">
                        {p.txId.length > 18 ? `${p.txId.slice(0, 14)}…` : p.txId} ↗
                      </a>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
