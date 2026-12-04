import { NextResponse, type NextRequest } from "next/server";
import { getMerchant, toDiscoveryResource } from "@/lib/bazaar";
import { explorerAddressUrl, explorerTxUrl, isEntityId, isNetworkKey } from "@/lib/networks";

export const dynamic = "force-dynamic";

/**
 * GET /api/bazaar/0.0.x?network=testnet|mainnet — one merchant on one network:
 * its verified endpoints with usage (uses, turnover, average ticket) and its
 * latest payments, all from the database. Default network: testnet.
 */
export async function GET(request: NextRequest, { params }: { params: Promise<{ payTo: string }> }) {
  const { payTo } = await params;
  if (!isEntityId(payTo)) {
    return NextResponse.json({ error: "bad_request", message: "Not a Hedera account id (0.0.x)." }, { status: 400 });
  }
  const key = request.nextUrl.searchParams.get("network");
  const net = isNetworkKey(key) ? key : "testnet";
  try {
    const found = await getMerchant(net, payTo);
    if (!found) {
      return NextResponse.json(
        { error: "not_found", message: `No verified endpoints for this account on ${net}.` },
        { status: 404 },
      );
    }
    return NextResponse.json({
      network: net,
      merchant: { ...found.merchant, explorer: explorerAddressUrl(net, found.merchant.payTo) },
      endpoints: found.endpoints.map((row) => ({
        ...toDiscoveryResource(row),
        method: row.method,
        verifiedAt: row.verified_at,
        stats: row.stats,
      })),
      recent: found.recent.map((p) => ({
        ...p,
        explorer: explorerTxUrl(net, p.txId),
        payerExplorer: p.payer ? explorerAddressUrl(net, p.payer) : null,
      })),
    });
  } catch (error) {
    console.error("[api/bazaar/payTo]", (error as Error).message);
    return NextResponse.json({ error: "db_unavailable", message: "Could not read the Bazaar." }, { status: 503 });
  }
}
