import { NextResponse, type NextRequest } from "next/server";
import { listMerchants, refreshStale } from "@/lib/bazaar";
import { isNetworkKey } from "@/lib/networks";

export const dynamic = "force-dynamic";

/**
 * GET /api/bazaar?network=testnet|mainnet — merchant cards for one network's
 * catalog (default testnet), each with turnover from that network's payment log.
 */
export async function GET(request: NextRequest) {
  const key = request.nextUrl.searchParams.get("network");
  const net = isNetworkKey(key) ? key : "testnet";
  try {
    const merchants = await listMerchants(net);
    refreshStale();
    return NextResponse.json({ network: net, merchants });
  } catch (error) {
    console.error("[api/bazaar]", (error as Error).message);
    return NextResponse.json({ error: "db_unavailable", message: "Could not read the Bazaar." }, { status: 503 });
  }
}
