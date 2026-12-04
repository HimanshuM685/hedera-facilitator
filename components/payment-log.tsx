"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { AnimatePresence, motion } from "motion/react";
import { EASE } from "./motion";
import { formatHbar, formatUnits } from "@/lib/networks";
import { useNetwork } from "./network-provider";

type LogRow = {
  id: string;
  created_at: string;
  ok: boolean;
  error_reason: string | null;
  asset_symbol: string | null;
  payer: string | null;
  pay_to: string | null;
  amount: string | null;
  resource: string | null;
  tx_hash: string | null;
  fee_tinybars: string | null;
  latency_ms: number | null;
  txUrl: string | null;
  payerUrl: string | null;
  payToUrl: string | null;
  assetUrl: string | null;
};

// Account ids are short already; only a transaction id (0.0.x@seconds.nanos) needs trimming.
const short = (id: string | null) => (!id ? "—" : id.length > 18 ? `${id.slice(0, 14)}…` : id);

const relative = (iso: string) => {
  const seconds = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 1000));
  if (seconds < 60) return `${seconds}s ago`;
  if (seconds < 3600) return `${Math.round(seconds / 60)}m ago`;
  if (seconds < 86_400) return `${Math.round(seconds / 3600)}h ago`;
  return `${Math.round(seconds / 86_400)}d ago`;
};

// USDC is 6 decimals, HBAR 8 (tinybars); `asset_symbol` says which.
const amount = (base: string | null, symbol: string | null) =>
  base ? formatUnits(base, symbol === "HBAR" ? 8 : 6) : "—";

// The network fee we paid, from the mirror record, in tinybars.
const fee = (tinybars: string | null) => (tinybars ? `${formatHbar(tinybars)} ℏ` : "—");

/** An explorer link, or plain text when there is nothing to link to. */
function Ext({ href, children }: { href: string | null; children: React.ReactNode }) {
  if (!href) return <>{children}</>;
  return (
    <a href={href} target="_blank" rel="noreferrer" className="underline decoration-white/20 underline-offset-4 hover:text-white hover:decoration-white">
      {children}
    </a>
  );
}

export function PaymentLog() {
  const { key, net } = useNetwork();
  const [rows, setRows] = useState<LogRow[]>([]);
  const [state, setState] = useState<"loading" | "ready" | "error">("loading");
  const [filter, setFilter] = useState("");
  const [applied, setApplied] = useState("");

  const load = useCallback(async () => {
    const params = new URLSearchParams({ network: key, limit: "100" });
    // One box for both sides of a payment: `address` matches either role, so the
    // reader does not need to know whether what they have is the payer or the merchant.
    if (applied) params.set("address", applied);

    try {
      const response = await fetch(`/api/logs?${params}`, { cache: "no-store" });
      if (!response.ok) throw new Error(String(response.status));
      const body = (await response.json()) as { rows: LogRow[] };
      setRows(body.rows);
      setState("ready");
    } catch {
      setState("error");
    }
  }, [key, applied]);

  useEffect(() => {
    void load();
    const timer = setInterval(load, 10_000);
    return () => clearInterval(timer);
  }, [load]);

  return (
    <div className="mt-8">
      <div className="flex flex-wrap items-center gap-3">
        <form
          onSubmit={(event) => {
            event.preventDefault();
            setApplied(filter.trim());
          }}
          className="flex items-center gap-2"
        >
          <input
            value={filter}
            onChange={(event) => setFilter(event.target.value)}
            placeholder="Filter by payer or merchant account (0.0.x)"
            className="field w-72"
          />
          <button
            type="submit"
            className="btn btn-ghost"
          >
            Filter
          </button>
          {applied && (
            <button
              type="button"
              onClick={() => {
                setFilter("");
                setApplied("");
              }}
              className="text-xs text-chalk-dim hover:text-chalk"
            >
              Clear
            </button>
          )}
        </form>

      </div>

      <div className="glass mt-4 overflow-x-auto">
        <table className="w-full min-w-[56rem] text-left text-sm">
          <thead className="border-b border-ink-line font-mono text-[11px] tracking-wide text-chalk-dim uppercase">
            <tr>
              <th className="px-3 py-2.5 font-normal">When</th>
              <th className="px-3 py-2.5 font-normal">Payer</th>
              <th className="px-3 py-2.5 font-normal">Merchant</th>
              <th className="px-3 py-2.5 text-right font-normal">Amount</th>
              <th className="px-3 py-2.5 text-right font-normal">Fee paid by us</th>
              <th className="px-3 py-2.5 font-normal">Result</th>
            </tr>
          </thead>
          <tbody>
            {/* First load cascades in; each new settlement slides in at the top as it lands. */}
            <AnimatePresence initial={true}>
            {rows.map((row, index) => (
              <motion.tr
                key={row.id}
                layout="position"
                initial={{ opacity: 0, y: -8, backgroundColor: "rgba(255,255,255,0.06)" }}
                animate={{ opacity: 1, y: 0, backgroundColor: "rgba(255,255,255,0)" }}
                exit={{ opacity: 0 }}
                transition={{ duration: 0.5, ease: EASE, delay: Math.min(index * 0.03, 0.45), backgroundColor: { duration: 1.6 } }}
                whileHover={{ backgroundColor: "rgba(255,255,255,0.035)" }}
                className="border-t border-ink-line align-top"
              >
                <td className="px-3 py-2.5 whitespace-nowrap text-chalk-dim" title={row.created_at}>
                  {relative(row.created_at)}
                </td>
                <td className="px-3 py-2.5 font-mono text-xs" title={row.payer ?? undefined}>
                  <Ext href={row.payerUrl}>{short(row.payer)}</Ext>
                </td>
                <td className="px-3 py-2.5 font-mono text-xs" title={row.pay_to ?? undefined}>
                  <Ext href={row.payToUrl}>{short(row.pay_to)}</Ext>
                  {row.pay_to && (
                    <Link href={`/bazaar/${row.pay_to}`} className="ml-1.5 text-chalk-dim hover:text-white" title="Merchant page">
                      ⌂
                    </Link>
                  )}
                </td>
                <td className="px-3 py-2.5 text-right font-mono text-xs whitespace-nowrap">
                  {amount(row.amount, row.asset_symbol)} <Ext href={row.assetUrl}>{row.asset_symbol ?? ""}</Ext>
                </td>
                <td className="px-3 py-2.5 text-right font-mono text-xs whitespace-nowrap text-chalk-dim">
                  {fee(row.fee_tinybars)}
                </td>
                <td className="px-3 py-2.5">
                  {row.ok ? (
                    row.txUrl ? (
                      <a
                        href={row.txUrl}
                        target="_blank"
                        rel="noreferrer"
                        className="font-mono text-xs text-mainnet hover:underline"
                      >
                        {short(row.tx_hash)} ↗
                      </a>
                    ) : (
                      <span className="font-mono text-xs text-mainnet">settled</span>
                    )
                  ) : (
                    <span className="font-mono text-xs text-danger" title={row.error_reason ?? undefined}>
                      {row.error_reason ?? "failed"}
                    </span>
                  )}
                </td>
              </motion.tr>
            ))}
            </AnimatePresence>

            {rows.length === 0 && (
              <tr>
                <td colSpan={6} className="px-3 py-10 text-center text-sm text-chalk-dim">
                  {state === "loading" && "Loading…"}
                  {state === "error" && "Could not read the payment log."}
                  {state === "ready" &&
                    (applied
                      ? "No payments for that account on this network."
                      : `No payments on ${net.name} yet.`)}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      <p className="mt-3 text-xs text-chalk-dim">
        Showing the latest {rows.length} entries on {net.name}. Refreshes every 10s. Signatures and
        authorization nonces are never stored.
      </p>
    </div>
  );
}
