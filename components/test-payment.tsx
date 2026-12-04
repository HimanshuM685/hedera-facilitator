"use client";

/**
 * Browser version of `pnpm smoke`: a Hedera wallet (HashPack, Kabila, Blade —
 * anything speaking WalletConnect with the Hedera JSON-RPC methods) signs the
 * payer's half of a TransferTransaction, built by the same @x402/hedera client
 * an agent uses, and the payload is posted straight to this facilitator's
 * /verify and /settle.
 *
 * The transaction names this facilitator as fee payer (its transaction id is
 * generated from our account), so the wallet signs but never submits and
 * never pays a fee. Pay in USDC and the proof is plain: the payer's HBAR does
 * not move by a single tinybar.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import type { PaymentPayload, PaymentRequired, PaymentRequirements } from "@x402/core/types";
import { explorerAddressUrl, explorerTxUrl, formatHbar, formatUnits, isEntityId, parseUnits } from "@/lib/networks";
import { EASE } from "./motion";
import { useNetwork } from "./network-provider";

// One entrance for everything that appears in the results panel.
const appear = {
  initial: { opacity: 0, y: 10, filter: "blur(4px)" },
  animate: { opacity: 1, y: 0, filter: "blur(0px)" },
  exit: { opacity: 0, y: -6 },
  transition: { duration: 0.5, ease: EASE },
} as const;
const panel = {
  hidden: { opacity: 0, y: 18, filter: "blur(6px)" },
  show: { opacity: 1, y: 0, filter: "blur(0px)", transition: { duration: 0.7, ease: EASE } },
};

const PROJECT_ID = process.env.NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID;

/**
 * The wallet signs the transaction body for one node only (HIP-820 signs a
 * single TransactionBody), so the transaction is pinned to one node. Node
 * 0.0.3 exists on both testnet and mainnet.
 */
const NODE_ACCOUNT_ID = "0.0.3";

/** HBAR in tinybars and the selected token in its base units, from the mirror node. */
type Balances = { hbar: bigint; token: bigint };
type Step = { label: string; status: number | null; ms: number; body: unknown };
/** Just what this page needs from the wallet's DAppSigner. */
type WalletSigner = { accountId: string; signTransaction: <T>(tx: T) => Promise<T> };

const field = "field";
const button = "btn btn-ghost";

export function TestPayment() {
  const { key, net } = useNetwork();

  const [wallet, setWallet] = useState<WalletSigner | null>(null);
  const account = wallet?.accountId ?? null;
  const [feePayer, setFeePayer] = useState<string | null>(null);
  const [assetId, setAssetId] = useState(net.assets[0]?.id ?? "");
  const [amount, setAmount] = useState("0.01");
  const [payTo, setPayTo] = useState("");
  const [balances, setBalances] = useState<Balances | null>(null);
  const [before, setBefore] = useState<Balances | null>(null);
  const [payload, setPayload] = useState<{ payment: PaymentPayload; requirements: PaymentRequirements } | null>(null);
  const [steps, setSteps] = useState<Step[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const connector = useRef<{ disconnectAll(): Promise<void> } | null>(null);

  const asset = net.assets.find((a) => a.id === assetId) ?? net.assets[0];

  // Switching network invalidates the wallet session, asset choice and any signed payload.
  useEffect(() => {
    setAssetId(net.assets[0]?.id ?? "");
    setPayload(null);
    setSteps([]);
    setBefore(null);
    setWallet(null);
    void connector.current?.disconnectAll().catch(() => {});
    connector.current = null;
  }, [net]);

  // The fee payer the payer's transaction must name, as this facilitator advertises it.
  useEffect(() => {
    setFeePayer(null);
    fetch("/supported", { cache: "no-store" })
      .then((r) => r.json())
      .then((body: { kinds?: { network: string; extra?: { feePayer?: string } }[] }) =>
        setFeePayer(body.kinds?.find((k) => k.network === net.caip2)?.extra?.feePayer ?? null),
      )
      .catch(() => setFeePayer(null));
  }, [net.caip2]);

  const refresh = useCallback(async () => {
    if (!account || !asset) return null;
    const response = await fetch(`${net.mirror}/api/v1/accounts/${account}?transactions=false`, { cache: "no-store" });
    if (!response.ok) throw new Error(`mirror node returned ${response.status}`);
    const data = (await response.json()) as { balance: { balance: number; tokens: { token_id: string; balance: number }[] } };
    const hbar = BigInt(data.balance.balance);
    const token = asset.native ? hbar : BigInt(data.balance.tokens.find((t) => t.token_id === asset.id)?.balance ?? 0);
    const next = { hbar, token };
    setBalances(next);
    return next;
  }, [account, asset, net.mirror]);

  useEffect(() => {
    refresh().catch(() => setBalances(null));
  }, [refresh]);

  const run = async (label: string, task: () => Promise<void>) => {
    setBusy(label);
    setError(null);
    try {
      await task();
    } catch (e) {
      setError((e as Error).message ?? String(e));
    } finally {
      setBusy(null);
    }
  };

  const connect = () =>
    run("connect", async () => {
      if (!PROJECT_ID) throw new Error("NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID is not set on this deployment.");
      // Loaded on demand: WalletConnect and the Hiero SDK are heavy, and only this page needs them.
      const [{ DAppConnector, HederaChainId, HederaJsonRpcMethod, HederaSessionEvent }, { LedgerId }] = await Promise.all([
        import("@hashgraph/hedera-wallet-connect"),
        import("@hiero-ledger/sdk"),
      ]);
      const dapp = new DAppConnector(
        {
          name: "x402 Hedera Facilitator",
          description: "Test an x402 payment",
          url: window.location.origin,
          icons: [`${window.location.origin}/icon.svg`],
        },
        key === "mainnet" ? LedgerId.MAINNET : LedgerId.TESTNET,
        PROJECT_ID,
        Object.values(HederaJsonRpcMethod),
        [HederaSessionEvent.ChainChanged, HederaSessionEvent.AccountsChanged],
        [key === "mainnet" ? HederaChainId.Mainnet : HederaChainId.Testnet],
      );
      await dapp.init({ logger: "error" });
      await dapp.openModal();
      const signer = dapp.signers[0];
      if (!signer) throw new Error("Wallet returned no account.");
      connector.current = dapp;
      const accountId = signer.getAccountId().toString();
      setWallet({ accountId, signTransaction: (tx) => signer.signTransaction(tx as never) as never });
      setPayTo((current) => current || "");
    });

  const sign = () =>
    run("sign", async () => {
      if (!wallet || !asset) return;
      if (!feePayer) throw new Error(`This facilitator advertises no fee payer for ${net.caip2}. See /health.`);
      if (!isEntityId(payTo)) throw new Error("payTo must be a Hedera account id like 0.0.1234.");

      const requirements: PaymentRequirements = {
        scheme: "exact",
        network: net.caip2,
        asset: asset.id,
        amount: parseUnits(amount, asset.decimals).toString(),
        payTo,
        maxTimeoutSeconds: 120,
        extra: { feePayer },
      };
      const paymentRequired: PaymentRequired = {
        x402Version: 2,
        resource: { url: `${window.location.origin}/test`, description: "Facilitator test page", mimeType: "application/json" },
        accepts: [requirements],
      };

      const [{ x402Client }, { ExactHederaScheme }, sdk] = await Promise.all([
        import("@x402/core/client"),
        import("@x402/hedera/exact/client"),
        import("@hiero-ledger/sdk"),
      ]);
      const { AccountId, Client, Hbar, TokenId, TransactionId, TransferTransaction } = sdk;

      // Same transaction @x402/hedera's own `createClientHederaSigner` builds,
      // except the payer's key lives in the wallet instead of in this process.
      const clientSigner = {
        accountId: wallet.accountId,
        createPartiallySignedTransferTransaction: async (req: PaymentRequirements) => {
          const value = BigInt(req.amount);
          const from = AccountId.fromString(wallet.accountId);
          const to = AccountId.fromString(req.payTo);
          const tx = new TransferTransaction();
          if (req.asset === "0.0.0") {
            tx.addHbarTransfer(from, Hbar.fromTinybars((-value).toString()));
            tx.addHbarTransfer(to, Hbar.fromTinybars(value.toString()));
          } else {
            const token = TokenId.fromString(req.asset);
            tx.addTokenTransfer(token, from, -value);
            tx.addTokenTransfer(token, to, value);
          }
          tx.setTransactionId(TransactionId.generate(AccountId.fromString(String(req.extra?.feePayer))));
          tx.setNodeAccountIds([AccountId.fromString(NODE_ACCOUNT_ID)]);
          const client = key === "mainnet" ? Client.forMainnet() : Client.forTestnet();
          try {
            tx.freezeWith(client);
          } finally {
            client.close();
          }
          const signed = await wallet.signTransaction(tx);
          let binary = "";
          for (const byte of signed.toBytes()) binary += String.fromCharCode(byte);
          return btoa(binary);
        },
      };

      // The `allowedAssets` entry is a spend control: it caps what this payload
      // may authorize, and opts HBAR in (it is not a default `$` asset).
      const payment = await x402Client
        .fromConfig({
          schemes: [{ network: net.caip2, client: new ExactHederaScheme(clientSigner) }],
          spendControls: {
            allowedAssets: [{ network: net.caip2, asset: asset.id, maxAmountPerPayment: requirements.amount }],
          },
        })
        .createPaymentPayload(paymentRequired);

      setPayload({ payment, requirements });
      setSteps([]);
      setBefore(await refresh());
    });

  const post = (path: "/verify" | "/settle") =>
    run(path, async () => {
      if (!payload) return;
      const started = performance.now();
      const response = await fetch(path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ paymentPayload: payload.payment, paymentRequirements: payload.requirements }),
      });
      const body = await response.json().catch(() => null);
      setSteps((s) => [...s, { label: path, status: response.status, ms: Math.round(performance.now() - started), body }]);
      if (path === "/settle") {
        // The mirror node trails consensus by a few seconds.
        await new Promise((r) => setTimeout(r, 4_000));
        await refresh();
      }
    });

  const tx = [...steps].reverse().find((s) => s.label === "/settle")?.body as
    | { success?: boolean; transaction?: string }
    | undefined;

  return (
    <motion.div
      className="mt-8 grid gap-6 lg:grid-cols-2"
      initial="hidden"
      animate="show"
      variants={{ hidden: {}, show: { transition: { staggerChildren: 0.12, delayChildren: 0.25 } } }}
    >
      <motion.section variants={panel} className="glass space-y-4 p-6">
        <h2 className="eyebrow">1 · Wallet</h2>
        <AnimatePresence mode="wait" initial={false}>
          {account ? (
            <motion.div key="account" {...appear} className="space-y-1 font-mono text-xs">
              <a href={explorerAddressUrl(key, account)} target="_blank" rel="noreferrer" className="break-all hover:underline">
                {account} ↗
              </a>
              {balances && asset && (
                <div className="space-y-0.5 text-chalk-dim">
                  <div>{formatHbar(balances.hbar)} HBAR</div>
                  {!asset.native && (
                    <div>
                      {formatUnits(balances.token, asset.decimals)} {asset.symbol}{" "}
                      <span className="opacity-60">· token {asset.id}</span>
                    </div>
                  )}
                </div>
              )}
            </motion.div>
          ) : (
            <motion.div key="connect" {...appear} className="space-y-2">
              <motion.button whileTap={{ scale: 0.97 }} className="btn btn-solid" onClick={connect} disabled={busy !== null}>
                {busy === "connect" ? "Connecting…" : "Connect HashPack"}
              </motion.button>
              <p className="text-xs text-chalk-dim">
                Any Hedera wallet that supports WalletConnect works. The payer account must be associated
                with the token it pays in.
              </p>
            </motion.div>
          )}
        </AnimatePresence>

        <h2 className="pt-2 eyebrow">2 · Payment</h2>
        <label className="block space-y-1 text-xs text-chalk-dim">
          Asset
          <select className={field} value={assetId} onChange={(e) => setAssetId(e.target.value)}>
            {net.assets.map((a) => (
              <option key={a.id} value={a.id}>
                {a.symbol} · {a.id}
              </option>
            ))}
          </select>
        </label>
        <label className="block space-y-1 text-xs text-chalk-dim">
          Amount ({asset?.symbol})
          <input className={field} value={amount} onChange={(e) => setAmount(e.target.value)} inputMode="decimal" />
        </label>
        <label className="block space-y-1 text-xs text-chalk-dim">
          Pay to (an account other than yours, associated with the token)
          <input className={field} value={payTo} onChange={(e) => setPayTo(e.target.value.trim())} placeholder="0.0.1234" />
        </label>
        <p className="font-mono text-[11px] text-chalk-dim">
          Fee payer:{" "}
          {feePayer ? (
            <a href={explorerAddressUrl(key, feePayer)} target="_blank" rel="noreferrer" className="hover:text-white hover:underline">
              {feePayer} ↗
            </a>
          ) : (
            "not configured"
          )}
        </p>

        <div className="flex flex-wrap gap-2 pt-2">
          <motion.button whileTap={{ scale: 0.97 }} className={button} onClick={sign} disabled={!account || !asset || busy !== null}>
            {busy === "sign" ? "Signing…" : "Sign transfer"}
          </motion.button>
          <motion.button whileTap={{ scale: 0.97 }} className={button} onClick={() => post("/verify")} disabled={!payload || busy !== null}>
            {busy === "/verify" ? "Verifying…" : "Verify"}
          </motion.button>
          <motion.button whileTap={{ scale: 0.97 }} className="btn btn-solid" onClick={() => post("/settle")} disabled={!payload || busy !== null}>
            {busy === "/settle" ? "Settling…" : "Settle"}
          </motion.button>
        </div>

        {!PROJECT_ID && (
          <p className="text-xs text-testnet">
            Set <code>NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID</code> (free at cloud.reown.com) to enable wallet connect.
          </p>
        )}
        {account && payTo === account && (
          <p className="text-xs text-testnet">
            Paying yourself. The transfer nets to zero, so it cannot show that the fee was sponsored. Use a
            different <code>payTo</code>.
          </p>
        )}
        <AnimatePresence>
          {error && (
            <motion.p key={error} {...appear} className="text-xs break-words text-danger">
              {error}
            </motion.p>
          )}
        </AnimatePresence>
      </motion.section>

      <motion.section variants={panel} layout="size" className="glass space-y-4 p-6">
        <h2 className="eyebrow">3 · Results</h2>
        <AnimatePresence mode="popLayout">
          {!payload && (
            <motion.p key="empty" {...appear} className="text-xs text-chalk-dim">
              Sign a transfer to begin. Signing costs nothing and submits nothing.
            </motion.p>
          )}

          {payload && (
            <motion.details key="payload" {...appear} className="text-xs">
              <summary className="cursor-pointer text-chalk-dim">Signed payload</summary>
              <pre className="mt-2 max-h-64 overflow-auto rounded-lg border border-ink-line bg-black/60 p-3 font-mono text-[11px]">
                {JSON.stringify(payload.payment, null, 2)}
              </pre>
            </motion.details>
          )}

          {steps.map((step, i) => (
            <motion.div key={`step-${i}`} {...appear} className="text-xs">
              <div className="font-mono">
                <span className="text-white">{step.label}</span>{" "}
                <span className={step.status === 200 ? "text-mainnet" : "text-danger"}>{step.status}</span>{" "}
                <span className="text-chalk-dim">{step.ms}ms</span>
              </div>
              <pre className="mt-1 max-h-64 overflow-auto rounded-lg border border-ink-line bg-black/60 p-3 font-mono text-[11px]">
                {JSON.stringify(step.body, null, 2)}
              </pre>
            </motion.div>
          ))}

          {tx?.transaction && (
            <motion.a
              key="tx"
              {...appear}
              className="block font-mono text-xs break-all text-mainnet hover:underline"
              href={explorerTxUrl(key, tx.transaction)}
              target="_blank"
              rel="noreferrer"
            >
              {tx.transaction} ↗
            </motion.a>
          )}

          {tx?.success && before && balances && asset && payload && account && (() => {
            const value = BigInt(payload.requirements.amount);
            const hbarDelta = balances.hbar - before.hbar;
            const tokenDelta = balances.token - before.token;
            // If we paid the fee, an HBAR payment moves the payer's HBAR by
            // exactly -amount, and a token payment leaves it untouched.
            const expectedHbar = asset.native ? -value : 0n;
            const sponsored = hbarDelta === expectedHbar && (asset.native || tokenDelta === -value);
            return (
              <motion.div key="diff" {...appear} className="space-y-1 font-mono text-xs text-chalk-dim">
                {!asset.native && (
                  <div>
                    {asset.symbol}: {formatUnits(tokenDelta, asset.decimals)}
                  </div>
                )}
                <div className={sponsored ? "text-mainnet" : "text-danger"}>HBAR: {formatHbar(hbarDelta)}</div>
                <div className={sponsored ? "text-mainnet" : "text-danger"}>
                  {sponsored
                    ? asset.native
                      ? "moved by exactly the amount — the payer paid no network fee"
                      : "HBAR untouched — the payer paid no network fee"
                    : `expected HBAR change ${formatHbar(expectedHbar)}; the mirror node may still be catching up — refresh in a few seconds`}
                </div>
              </motion.div>
            );
          })()}
        </AnimatePresence>
      </motion.section>
    </motion.div>
  );
}
