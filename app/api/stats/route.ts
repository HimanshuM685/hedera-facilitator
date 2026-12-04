import { NextResponse, type NextRequest } from "next/server";
import { isStatsRange, statsFor, type StatsWindow } from "@/lib/db";
import { formatHbar, formatUnits, isNetworkKey, NETWORK_KEYS, NETWORKS } from "@/lib/networks";

export const dynamic = "force-dynamic";

/**
 * USDC volume (6 decimals), HBAR volume (tinybars) and the HBAR fees we paid
 * are reported separately: they are different assets, and no price feed is
 * consulted to pretend otherwise.
 */
const format = (w: StatsWindow) => ({
  settled: w.settled,
  failed: w.failed,
  onchainTxs: w.onchainTxs,
  volume: formatUnits(w.volume, 6),
  volumeHbar: formatHbar(w.volumeHbar),
  feesSponsoredHbar: formatHbar(w.feesSponsoredTinybars),
  uniquePayers: w.uniquePayers,
  uniqueMerchants: w.uniqueMerchants,
  avgSettleMs: w.avgSettleMs,
});

/**
 * GET /api/stats?range=24h|7d|30d|all[&network=testnet|mainnet] — settlement
 * totals per network. `network` narrows it to one table, which is all a page needs.
 * `previous` is the equal-length window before `current` (null for "all").
 */
export async function GET(request: NextRequest) {
  const raw = request.nextUrl.searchParams.get("range") ?? "all";
  const range = isStatsRange(raw) ? raw : "all";
  const only = request.nextUrl.searchParams.get("network");
  const keys = isNetworkKey(only) ? [only] : NETWORK_KEYS;

  try {
    const networks = await Promise.all(
      keys.map(async (key) => {
        const stats = await statsFor(key, range);
        return {
          network: key,
          caip2: NETWORKS[key].caip2,
          name: NETWORKS[key].name,
          range,
          current: format(stats.current),
          previous: stats.previous ? format(stats.previous) : null,
          lastSettledAt: stats.lastSettledAt,
        };
      }),
    );
    return NextResponse.json({ range, networks });
  } catch (error) {
    console.error("[api/stats]", (error as Error).message);
    return NextResponse.json({ error: "db_unavailable", message: "Could not read stats." }, { status: 503 });
  }
}
