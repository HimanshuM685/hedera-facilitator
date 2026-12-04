import { NextResponse, type NextRequest } from "next/server";
import { facilitatorFor } from "@/lib/facilitator";
import { parseFacilitatorRequest, preflightResponse, errorResponse } from "@/lib/facilitator-http";
import { preflight } from "@/lib/guards";
import { safeErrorMessage } from "@/lib/redact";
import { NETWORKS } from "@/lib/networks";

export const dynamic = "force-dynamic";
// A settle waits for a receipt. Hedera reaches finality in ~3-5s, so this is
// headroom for a slow node or mirror rather than for consensus.
export const maxDuration = 60;

/**
 * POST /settle — co-signs the payer's transfer as fee payer and submits it,
 * paying the HBAR network fee. The payer's funds move directly to `payTo`; this
 * service never holds them and can only submit the signed transfer or decline to.
 */
export async function POST(request: NextRequest) {
  const parsed = await parseFacilitatorRequest(request);
  if ("error" in parsed) return parsed.error;
  const { net, payload, requirements, ip, payer, tx } = parsed;

  const gate = await preflight({
    net,
    phase: "settle",
    ip,
    scheme: requirements.scheme,
    network: requirements.network,
    asset: requirements.asset,
    amount: requirements.amount,
    payTo: requirements.payTo,
    payer,
    tx,
  });

  if (gate.kind !== "ok") {
    return preflightResponse(gate, (reason, message) =>
      NextResponse.json({
        success: false,
        errorReason: reason,
        errorMessage: message,
        transaction: "",
        network: NETWORKS[net].caip2,
      }),
    );
  }

  try {
    const result = await facilitatorFor(net).settle(payload, requirements);
    // The library can copy raw SDK errors into `errorMessage` — RPC URL included.
    return NextResponse.json(result.errorMessage ? { ...result, errorMessage: safeErrorMessage(result.errorMessage) } : result);
  } catch (error) {
    return errorResponse("settle", error, (reason, message) =>
      NextResponse.json(
        { success: false, errorReason: reason, errorMessage: message, transaction: "", network: NETWORKS[net].caip2 },
        { status: 500 },
      ),
    );
  }
}
