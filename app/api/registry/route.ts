import { NextResponse } from "next/server";
import { registryInfo } from "@/lib/hcs";

export const dynamic = "force-dynamic";

/**
 * GET /api/registry — where the Bazaar is mirrored on Hedera: one HCS-2 topic
 * per served network, readable from any mirror node at `messages`.
 */
export async function GET() {
  return NextResponse.json({ registries: await registryInfo() });
}
