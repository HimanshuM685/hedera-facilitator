/**
 * One x402Facilitator per served network.
 *
 * Hedera accounts exist per network, so each network has its own fee payer
 * (HEDERA_<NET>_ACCOUNT_ID) and its own instance. Requests are dispatched on
 * the payment's `network`; both are served from one URL.
 *
 * All verification and settlement logic lives in @x402/hedera — transaction
 * inspection, the exact-credit and fee-payer rules, payer signature checks
 * against the mirror node (KeyList and threshold keys included), balance and
 * association preflight, and submission. None of it is reimplemented here; this
 * file wires it to a signer and hangs logging off the lifecycle hooks.
 */

import { x402Facilitator } from "@x402/core/facilitator";
import type {
  PaymentPayload,
  PaymentRequirements,
  SettleResponse,
  SupportedResponse,
  VerifyResponse,
} from "@x402/core/types";
import { ExactHederaScheme } from "@x402/hedera/exact/facilitator";
import { background, recordSettle } from "./bazaar";
import { chargedFee, facilitatorSignerFor } from "./chain";
import { logPayment } from "./db";
import { decodePayment, transactionOf } from "./hedera-tx";
import { findAsset, NETWORKS, networkByCaip2, servedNetworks, type NetworkKey } from "./networks";
import { safeErrorMessage } from "./redact";

/** Shared fields pulled out of a payload for the log, minus anything replayable. */
function describe(payload: PaymentPayload, requirements: PaymentRequirements, net: NetworkKey) {
  return {
    network: requirements.network,
    scheme: requirements.scheme,
    asset: requirements.asset,
    asset_symbol: findAsset(net, requirements.asset)?.symbol ?? null,
    pay_to: requirements.payTo,
    amount: requirements.amount,
    // Caller-chosen text on a public log: capped.
    resource: payload.resource?.url?.slice(0, 2048) ?? null,
  };
}

function build(net: NetworkKey): x402Facilitator {
  // Advertise the Bazaar discovery extension in /supported; the catalog itself is lib/bazaar.ts.
  const facilitator = new x402Facilitator().registerExtension({ key: "bazaar" }).register(
    // A concrete network, never "hedera:*": resource servers match /supported
    // kinds by exact network, and the scheme advertises a per-network feePayer.
    NETWORKS[net].caip2,
    // `reject` (the library default, stated for the reader): a pay-to must be an
    // existing 0.0.x account. Paying an alias would auto-create an account at
    // our expense.
    new ExactHederaScheme(facilitatorSignerFor(net), { aliasPolicy: "reject" }),
  );

  const started = new WeakMap<object, number>();
  const elapsed = (key: object) => {
    const at = started.get(key);
    return at === undefined ? null : Date.now() - at;
  };

  // Only settlements are logged. Verification spends nothing and moves no
  // money, so it would only add noise to the public log.
  return facilitator
    .onBeforeSettle(async (ctx) => {
      started.set(ctx.paymentPayload, Date.now());
    })
    .onAfterSettle(async ({ paymentPayload, requirements, result }) => {
      // Measured here, so it is the settle itself.
      const latency = elapsed(paymentPayload);
      // x402Facilitator.settle awaits this hook before returning, so the mirror
      // fee lookup (up to 8s) and the database writes run after the response
      // instead of holding the merchant's /settle call open.
      background(async () => {
        const fee = result.transaction ? await chargedFee(net, result.transaction) : null;
        await logPayment(net, {
          kind: "settle",
          ok: result.success,
          error_reason: result.errorReason ?? null,
          payer: result.payer ?? decodePayment(transactionOf(paymentPayload))?.payer ?? null,
          tx_hash: result.transaction || null,
          latency_ms: latency,
          fee_tinybars: fee?.toString() ?? null,
          ...describe(paymentPayload, requirements, net),
        });
        // A real settled payment lists the paid endpoint in the Bazaar (once verified).
        if (result.success) await recordSettle(paymentPayload, requirements);
      });
    })
    .onSettleFailure(async ({ paymentPayload, requirements, error }) => {
      background(() => logPayment(net, {
        kind: "settle",
        ok: false,
        // Redacted: this row is served publicly by /api/logs.
        error_reason: safeErrorMessage(error),
        // Account id read from the transaction body; nothing replayable.
        payer: decodePayment(transactionOf(paymentPayload))?.payer ?? null,
        tx_hash: null,
        latency_ms: elapsed(paymentPayload),
        fee_tinybars: null,
        ...describe(paymentPayload, requirements, net),
      }));
    });
}

const instances = new Map<NetworkKey, x402Facilitator>();

export function facilitatorFor(net: NetworkKey): x402Facilitator {
  let instance = instances.get(net);
  if (!instance) {
    instance = build(net);
    instances.set(net, instance);
  }
  return instance;
}

/** Maps a CAIP-2 identifier off the wire to a served network, or undefined. */
export function networkKeyForCaip2(caip2: unknown): NetworkKey | undefined {
  const net = typeof caip2 === "string" ? networkByCaip2(caip2)?.key : undefined;
  return net !== undefined && servedNetworks().includes(net) ? net : undefined;
}

export type { PaymentPayload, PaymentRequirements, SettleResponse, VerifyResponse };

/**
 * The merged `/supported` body: every served network from one URL, since the
 * network travels inside the payload. Each kind carries its own network's
 * fee payer in `extra.feePayer`.
 */
export function supported(): SupportedResponse {
  const kinds: SupportedResponse["kinds"] = [];
  const signers: Record<string, string[]> = {};
  const extensions = new Set<string>();
  for (const net of servedNetworks()) {
    const caip2 = NETWORKS[net].caip2;
    const result = facilitatorFor(net).getSupported();
    // Re-stating `network` keeps it the CAIP-2 literal type rather than `string`.
    kinds.push(...result.kinds.filter((kind) => kind.network === caip2).map((kind) => ({ ...kind, network: caip2 })));
    // @x402/core keys signers by CAIP family ("hedera:*"), while the spec
    // describes them as CAIP-2 keyed. Publish both.
    for (const [key, accounts] of Object.entries(result.signers)) {
      signers[key] = [...new Set([...(signers[key] ?? []), ...accounts])];
      signers[caip2] = [...new Set([...(signers[caip2] ?? []), ...accounts])];
    }
    for (const extension of result.extensions) extensions.add(extension);
  }
  return { kinds, extensions: [...extensions], signers };
}

/** The fee payer for a network, for UI and docs. Undefined when not served or not configured. */
export function feePayerFor(net: NetworkKey): string | undefined {
  if (!servedNetworks().includes(net)) return undefined;
  try {
    return facilitatorSignerFor(net).getAddresses()[0];
  } catch {
    return undefined;
  }
}
