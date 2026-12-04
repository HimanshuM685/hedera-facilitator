import { NextResponse, type NextRequest } from "next/server";
import { facilitatorFor } from "@/lib/facilitator";
import { parseFacilitatorRequest, preflightResponse, errorResponse } from "@/lib/facilitator-http";
import { preflight } from "@/lib/guards";
import { safeErrorMessage } from "@/lib/redact";

export const dynamic = "force-dynamic";

/**
 * POST /verify — x402 v2 facilitator verification. Read-only: inspects the
 * payer-built TransferTransaction (fee payer, exact credit to payTo, no extra
 * transfers), checks the payer's signature against their on-chain key, and
 * preflights balance and token association. Never submits, so it spends nothing.
 */
export async function POST(request: NextRequest) {
  const parsed = await parseFacilitatorRequest(request);
  if ("error" in parsed) return parsed.error;
  const { net, payload, requirements, ip, payer, tx } = parsed;

  const gate = await preflight({
    net,
    phase: "verify",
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
      NextResponse.json({ isValid: false, invalidReason: reason, invalidMessage: message }),
    );
  }

  try {
    const result = await facilitatorFor(net).verify(payload, requirements);
    // The library can copy raw SDK errors into `invalidMessage` — RPC URL included.
    return NextResponse.json(result.invalidMessage ? { ...result, invalidMessage: safeErrorMessage(result.invalidMessage) } : result);
  } catch (error) {
    return errorResponse("verify", error, (reason, message) =>
      NextResponse.json({ isValid: false, invalidReason: reason, invalidMessage: message }, { status: 500 }),
    );
  }
}
