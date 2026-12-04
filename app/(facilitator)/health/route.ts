import { NextResponse } from "next/server";
import { facilitatorOperator, hbarBalance, latestBlock } from "@/lib/chain";
import { dbHealthy } from "@/lib/db";
import { LIMITS } from "@/lib/guards";
import { formatHbar, NETWORKS, servedNetwork } from "@/lib/networks";
import { safeErrorMessage } from "@/lib/redact";

export const dynamic = "force-dynamic";

/**
 * GET /health — operational state of the served network. Safe to expose
 * publicly: it reveals the fee payer account (on-ledger anyway) and its
 * balance, never a key. `503` when degraded, so it works as an uptime check.
 */
export async function GET() {
  const [network, db] = await Promise.all([networkHealth(), dbHealthy()]);
  const degraded = network.status === "degraded";
  return NextResponse.json(
    { status: degraded ? "degraded" : "ok", db: db ? "ok" : "unreachable", network },
    { status: degraded ? 503 : 200 },
  );
}

async function networkHealth() {
  const net = servedNetwork();
  const base = { network: net, caip2: NETWORKS[net].caip2 };

  let feePayer: string;
  try {
    feePayer = facilitatorOperator().accountId;
  } catch (error) {
    return { ...base, status: "degraded" as const, detail: (error as Error).message };
  }

  let balance: bigint, blockNumber: bigint;
  try {
    [balance, blockNumber] = await Promise.all([hbarBalance(net, feePayer), latestBlock(net)]);
  } catch (error) {
    return {
      ...base,
      feePayer,
      status: "degraded" as const,
      detail: `Mirror node unreachable: ${safeErrorMessage(error, 160)}`,
    };
  }

  const low = balance < LIMITS.minSignerBalanceTinybars;
  return {
    ...base,
    feePayer,
    status: low ? ("degraded" as const) : ("ok" as const),
    detail: low ? "Fee payer HBAR balance is below the operating floor." : undefined,
    blockNumber: blockNumber.toString(),
    balanceHbar: formatHbar(balance),
    estimatedSettlesLeft: Number(balance / LIMITS.typicalSettleFeeTinybars),
  };
}
