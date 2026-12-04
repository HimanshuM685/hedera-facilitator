/**
 * End-to-end proof against a running facilitator: a payer settles a real
 * payment and is charged nothing but the amount it authorized.
 *
 * On Hedera the network fee is HBAR, and this facilitator is the transaction's
 * fee payer, so the proof is exact arithmetic on the mirror node:
 *
 *   USDC payment: the payer's HBAR does not move at all, its USDC falls by
 *                 exactly `amount`, and payTo's USDC rises by exactly `amount`.
 *   HBAR payment: the payer's HBAR falls by exactly `amount` and not one
 *                 tinybar more.
 *
 * Any fee charged to the payer would show up as that extra tinybar.
 *
 * The payload is built with the same @x402/hedera client a real agent uses,
 * then posted straight to /verify and /settle — so this exercises the
 * facilitator itself rather than any particular merchant integration.
 *
 *   pnpm smoke
 *   pnpm smoke -- --asset=hbar --amount=1000000
 *   pnpm smoke -- --network=mainnet --url=https://mainnet-facilitator.example
 *
 * Required:
 *   SMOKE_PAYER_ACCOUNT_ID   0.0.x account holding the asset (associated with
 *                            USDC for a USDC run). Needs no HBAR for a USDC run.
 *   SMOKE_PAYER_PRIVATE_KEY  its key (hex ECDSA, or DER)
 *   SMOKE_PAY_TO             0.0.x account that receives it, associated with USDC
 */

import assert from "node:assert/strict";
import { x402Client } from "@x402/core/client";
import type { PaymentRequired, PaymentRequirements } from "@x402/core/types";
import { createClientHederaSigner } from "@x402/hedera";
import { ExactHederaScheme } from "@x402/hedera/exact/client";
import { hbarBalance, parsePrivateKey, tokenBalance } from "../lib/chain";
import { formatHbar, formatUnits, isEntityId, isNetworkKey, NETWORKS, type NetworkKey } from "../lib/networks";

const arg = (name: string, fallback: string): string =>
  process.argv.find((a) => a.startsWith(`--${name}=`))?.split("=")[1] ?? fallback;

const network = arg("network", process.env.HEDERA_NETWORK?.trim() || "testnet");
assert.ok(isNetworkKey(network), `--network must be one of: ${Object.keys(NETWORKS).join(", ")}`);
const net: NetworkKey = network;

const symbol = arg("asset", "usdc").toUpperCase();
const asset = NETWORKS[net].assets.find((a) => a.symbol === symbol);
assert.ok(asset, `--asset must be one of: ${NETWORKS[net].assets.map((a) => a.symbol.toLowerCase()).join(", ")}`);

const baseUrl = arg("url", process.env.NEXT_PUBLIC_FACILITATOR_URL ?? "http://localhost:3000").replace(/\/$/, "");
const amount = arg("amount", asset.native ? "1000000" : "10000");

const payer = process.env.SMOKE_PAYER_ACCOUNT_ID?.trim();
const key = process.env.SMOKE_PAYER_PRIVATE_KEY?.trim();
const payTo = process.env.SMOKE_PAY_TO?.trim();
assert.ok(isEntityId(payer), "SMOKE_PAYER_ACCOUNT_ID must be a 0.0.x account (see .env.example)");
assert.ok(key, "SMOKE_PAYER_PRIVATE_KEY is not set (see .env.example)");
assert.ok(isEntityId(payTo), "SMOKE_PAY_TO must be a 0.0.x account you control");
// A self-payment nets to zero and would pass every assertion while proving nothing.
assert.notEqual(payTo, payer, "SMOKE_PAY_TO must differ from the payer; paying yourself proves nothing");

const fmt = (v: bigint) => formatUnits(v, asset.decimals);
console.log(`network     ${NETWORKS[net].name} (${NETWORKS[net].caip2})`);
console.log(`payer       ${payer}`);
console.log(`payTo       ${payTo}`);
console.log(`amount      ${fmt(BigInt(amount))} ${asset.symbol}`);
console.log(`facilitator ${baseUrl}\n`);

const post = async (path: string, body: unknown) => {
  const response = await fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
};

/* 1. The facilitator must advertise this network and its fee payer. */

const supported = (await (await fetch(`${baseUrl}/supported`)).json()) as {
  kinds: { scheme: string; network: string; extra?: { feePayer?: string } }[];
};
const kind = supported.kinds.find((k) => k.network === NETWORKS[net].caip2 && k.scheme === "exact");
assert.ok(kind, `/supported does not advertise exact on ${NETWORKS[net].caip2}`);
const feePayer = kind.extra?.feePayer;
assert.ok(isEntityId(feePayer), "/supported publishes no extra.feePayer for this network");
console.log(`ok  /supported advertises this network, fee payer ${feePayer}`);

/* 2. /assets must list the asset under the same id. */

const assets = (await (await fetch(`${baseUrl}/assets`)).json()) as {
  networks: { network: string; feePayer: string | null; assets: { asset: string; decimals: number }[] }[];
};
const listed = assets.networks.find((n) => n.network === net);
const published = listed?.assets.find((a) => a.asset === asset.id);
assert.ok(published, `/assets does not list ${asset.symbol} on ${net}`);
assert.equal(published.decimals, asset.decimals, "/assets publishes the wrong decimals");
assert.equal(listed?.feePayer, feePayer, "/assets and /supported disagree on the fee payer");
console.log(`ok  /assets lists ${asset.symbol} ${asset.id} (${asset.decimals} decimals)`);

/* 3. Starting balances, so step 6 can attribute every unit that moved. */

const balanceOf = (account: string) =>
  asset.native ? hbarBalance(net, account) : tokenBalance(net, account, asset.id);

const snapshot = async () => {
  const [payerHbar, payerToken, merchantToken, feePayerHbar] = await Promise.all([
    hbarBalance(net, payer),
    balanceOf(payer),
    balanceOf(payTo),
    hbarBalance(net, feePayer),
  ]);
  return { payerHbar, payerToken, merchantToken, feePayerHbar };
};

const before = await snapshot();
console.log(`    payer HBAR       ${formatHbar(before.payerHbar)}`);
if (!asset.native) console.log(`    payer ${asset.symbol}       ${fmt(before.payerToken)}`);
console.log(`    fee payer HBAR   ${formatHbar(before.feePayerHbar)}`);
assert.ok(before.payerToken >= BigInt(amount), `payer holds too little ${asset.symbol}; fund it first`);
assert.ok(before.feePayerHbar > 0n, "the facilitator's fee account holds no HBAR — fund it and retry");

/* 4. Build the payment the way a real agent would. */

const requirements: PaymentRequirements = {
  scheme: "exact",
  network: NETWORKS[net].caip2,
  asset: asset.id,
  amount,
  payTo,
  maxTimeoutSeconds: 60,
  extra: { feePayer },
};
const paymentRequired: PaymentRequired = {
  x402Version: 2,
  resource: { url: `${baseUrl}/smoke`, description: "Facilitator smoke test", mimeType: "application/json" },
  accepts: [requirements],
};

const signer = createClientHederaSigner(payer, parsePrivateKey(key), {
  network: NETWORKS[net].caip2,
});
// A spend control: caps what this payload may authorize, and opts HBAR in.
const payload = await x402Client
  .fromConfig({
    schemes: [{ network: NETWORKS[net].caip2, client: new ExactHederaScheme(signer) }],
    spendControls: { allowedAssets: [{ network: NETWORKS[net].caip2, asset: asset.id, maxAmountPerPayment: amount }] },
  })
  .createPaymentPayload(paymentRequired);
console.log("ok  signed the payer's half of a TransferTransaction (nothing submitted)");

/* 5. Verify, then settle. */

const verified = await post("/verify", { paymentPayload: payload, paymentRequirements: requirements });
assert.equal(verified.status, 200, `/verify returned ${verified.status}: ${JSON.stringify(verified.body)}`);
assert.equal(verified.body.isValid, true, `/verify rejected: ${JSON.stringify(verified.body)}`);
assert.equal(verified.body.payer, payer, "/verify reports a different payer");
console.log("ok  /verify accepted, payer correct");

const started = Date.now();
const settled = await post("/settle", { paymentPayload: payload, paymentRequirements: requirements });
const elapsed = Date.now() - started;
assert.equal(settled.status, 200, `/settle returned ${settled.status}: ${JSON.stringify(settled.body)}`);
assert.equal(settled.body.success, true, `/settle failed: ${JSON.stringify(settled.body)}`);
const txId = String(settled.body.transaction);
assert.match(txId, /^0\.0\.\d+@\d+\.\d+$/, "/settle returned no Hedera transaction id");
assert.ok(txId.startsWith(`${feePayer}@`), "the settled transaction was not paid for by the facilitator");
console.log(`ok  /settle confirmed in ${elapsed}ms`);
console.log(`    ${NETWORKS[net].explorer}/transaction/${txId}`);

/* 6. The assertions the service exists for. The mirror node trails consensus
      by a few seconds, so poll until the merchant's credit appears. */

let after = await snapshot();
for (let i = 0; i < 15 && after.merchantToken === before.merchantToken; i++) {
  await new Promise((r) => setTimeout(r, 1_000));
  after = await snapshot();
}

const value = BigInt(amount);
const payerHbarDelta = after.payerHbar - before.payerHbar;
if (asset.native) {
  assert.equal(
    payerHbarDelta,
    -value,
    `payer's HBAR moved by ${formatHbar(payerHbarDelta)}, authorized -${formatHbar(value)} — the difference is a fee charged to the payer`,
  );
} else {
  assert.equal(payerHbarDelta, 0n, `payer's HBAR moved by ${formatHbar(payerHbarDelta)} — it was charged a fee`);
  assert.equal(before.payerToken - after.payerToken, value, `payer's ${asset.symbol} did not fall by exactly the amount`);
}
assert.equal(after.merchantToken - before.merchantToken, value, "payTo did not receive exactly the authorized amount");
const feeSpent = before.feePayerHbar - after.feePayerHbar;
assert.ok(feeSpent > 0n, "the facilitator's HBAR did not decrease, so who paid the fee?");

console.log(`ok  payer charged exactly the amount — no network fee`);
console.log(`ok  ${fmt(value)} ${asset.symbol} moved payer -> payTo`);
console.log(`ok  facilitator paid ${formatHbar(feeSpent)} HBAR in fees`);

/* 7. And it should be in the public log (only when DATABASE_URL is set). */

const logs = (await (await fetch(`${baseUrl}/api/logs?network=${net}&limit=25`)).json()) as {
  rows?: { tx_hash: string | null; ok: boolean; fee_tinybars: string | null }[];
};
const logged = logs.rows?.find((row) => row.tx_hash === txId);
if (logs.rows) {
  assert.ok(logged, "settlement is missing from /api/logs");
  assert.equal(logged.ok, true);
  console.log(`ok  logged, fee recorded as ${logged.fee_tinybars ? formatHbar(logged.fee_tinybars) : "pending"} HBAR`);
} else {
  console.log("--  /api/logs unavailable (no DATABASE_URL); log check skipped");
}

console.log("\nAll smoke checks passed.");
