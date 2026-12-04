import { NextResponse } from "next/server";
import { feePayerFor } from "@/lib/facilitator";
import { NETWORK_KEYS, NETWORKS } from "@/lib/networks";

export const dynamic = "force-dynamic";

/**
 * GET /assets — the copy-paste answer to "what do I put in `accepts`?".
 *
 * USDC on both Hedera networks ships in @x402/hedera's DEFAULT_ASSETS, so
 * `price: "$0.01"` resolves on its own. This endpoint is for everyone who would
 * rather be explicit, and for HBAR, which a `$` price never selects. `extra` is
 * what the resource server copies from /supported: the fee payer the payer's
 * transaction must name. Token ids and decimals are proven against the mirror
 * node by `pnpm verify-assets`.
 */
export async function GET() {
  return NextResponse.json({
    networks: NETWORK_KEYS.map((key) => {
      const net = NETWORKS[key];
      const feePayer = feePayerFor(key) ?? null;
      return {
        network: key,
        caip2: net.caip2,
        name: net.name,
        explorer: net.explorer,
        feePayer,
        assets: net.assets.map((asset) => ({
          symbol: asset.symbol,
          label: asset.label,
          asset: asset.id,
          decimals: asset.decimals,
          native: asset.native,
          // HTS tokens must be associated with payer and payTo before a transfer.
          requiresAssociation: !asset.native,
          extra: feePayer ? { feePayer } : null,
        })),
      };
    }),
  });
}
