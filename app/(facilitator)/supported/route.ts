import { NextResponse } from "next/server";
import { supported } from "@/lib/facilitator";

export const dynamic = "force-dynamic";

/**
 * GET /supported — scheme/network discovery: the one network this deployment
 * serves (HEDERA_NETWORK), with the fee payer account in `extra.feePayer`.
 */
export async function GET() {
  try {
    return NextResponse.json(supported());
  } catch (error) {
    // Reaching here means the service is misconfigured — building the response
    // needs the fee account, so a missing HEDERA_ACCOUNT_ID or key lands here. Say so
    // plainly instead of returning an opaque 500 that looks like an outage.
    console.error("[supported] cannot build response:", (error as Error).message);
    return NextResponse.json(
      {
        error: "not_configured",
        message: "This facilitator is not fully configured. See /health.",
      },
      { status: 503 },
    );
  }
}
