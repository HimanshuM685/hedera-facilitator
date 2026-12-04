import { NextResponse } from "next/server";
import { getMerchant, toDiscoveryResource } from "@/lib/bazaar";
import { isEntityId } from "@/lib/networks";

export const dynamic = "force-dynamic";

/** GET /api/bazaar/0.0.x — one merchant and its verified endpoints. */
export async function GET(_request: Request, { params }: { params: Promise<{ payTo: string }> }) {
  const { payTo } = await params;
  if (!isEntityId(payTo)) {
    return NextResponse.json({ error: "bad_request", message: "Not a Hedera account id (0.0.x)." }, { status: 400 });
  }
  try {
    const found = await getMerchant(payTo);
    if (!found) return NextResponse.json({ error: "not_found", message: "No verified endpoints for this account." }, { status: 404 });
    return NextResponse.json({
      merchant: found.merchant,
      endpoints: found.endpoints.map((row) => ({
        ...toDiscoveryResource(row),
        method: row.method,
        settleCount: row.settle_count,
        verifiedAt: row.verified_at,
      })),
    });
  } catch (error) {
    console.error("[api/bazaar/payTo]", (error as Error).message);
    return NextResponse.json({ error: "db_unavailable", message: "Could not read the Bazaar." }, { status: 503 });
  }
}
