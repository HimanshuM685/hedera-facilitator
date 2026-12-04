import { NextResponse } from "next/server";
import { facilitatorOperator, feePayerBalance, latestBlock } from "@/lib/chain";
import { dbHealthy } from "@/lib/db";
import { LIMITS } from "@/lib/guards";
import { explorerAddressUrl, formatHbar, NETWORK_KEYS, NETWORKS, servedNetworks, type NetworkKey } from "@/lib/networks";
import { safeErrorMessage } from "@/lib/redact";

export const dynamic = "force-dynamic";

/**
 * GET /health — operational state per network. Safe to expose publicly: it
 * reveals the fee payer accounts (on-ledger anyway) and balances, never a key.
 * Balances and block height come from the cache (30s), not a mirror call per
 * request. `503` when a served network is degraded.
 */
export async function GET() {
  const served = servedNetworks();
  const [networks, db] = await Promise.all([
    Promise.all(NETWORK_KEYS.map((net) => networkHealth(net, served.includes(net)))),
    dbHealthy(),
  ]);
  const degraded = networks.some((n) => n.status === "degraded");
  return NextResponse.json(
    { status: degraded ? "degraded" : "ok", db: db ? "ok" : "unreachable", networks },
    { status: degraded ? 503 : 200 },
  );
}

async function networkHealth(net: NetworkKey, served: boolean) {
  const base = { network: net, caip2: NETWORKS[net].caip2 };
  if (!served) {
    return {
      ...base,
      status: "not_configured" as const,
      detail: `${net} is not enabled. Set HEDERA_${net.toUpperCase()}_ACCOUNT_ID and redeploy to enable it; no migration needed.`,
    };
  }

  let feePayer: string;
  try {
    feePayer = facilitatorOperator(net).accountId;
  } catch (error) {
    return { ...base, status: "degraded" as const, detail: (error as Error).message };
  }

  const account = { feePayer, feePayerUrl: explorerAddressUrl(net, feePayer) };
  let balance: bigint, blockNumber: bigint;
  try {
    [balance, blockNumber] = await Promise.all([feePayerBalance(net), latestBlock(net)]);
  } catch (error) {
    return {
      ...base,
      ...account,
      status: "degraded" as const,
      detail: `Mirror node unreachable: ${safeErrorMessage(error, 160)}`,
    };
  }

  const low = balance < LIMITS.minSignerBalanceTinybars;
  return {
    ...base,
    ...account,
    status: low ? ("degraded" as const) : ("ok" as const),
    detail: low ? "Fee payer HBAR balance is below the operating floor." : undefined,
    blockNumber: blockNumber.toString(),
    balanceHbar: formatHbar(balance),
    estimatedSettlesLeft: Number(balance / LIMITS.typicalSettleFeeTinybars),
  };
}
