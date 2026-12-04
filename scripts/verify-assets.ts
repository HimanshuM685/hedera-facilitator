/**
 * Proves every allowlisted asset in lib/networks.ts against the mirror node:
 * a fungible HTS token with the decimals we quote in, no custom fees (which
 * would move more than `amount` and fail the exact scheme), not paused, not
 * deleted. HBAR is checked for its fixed id and 8 decimals.
 *
 * Run this before trusting anything else. Exits non-zero on any mismatch.
 */

import { checkAllAssets } from "../lib/chain";
import { NETWORKS } from "../lib/networks";

const checks = await checkAllAssets();

for (const check of checks) {
  const { net, asset, onChain } = check;
  console.log(`\n${NETWORKS[net].name}  ${asset.symbol}  ${asset.id}`);
  if (onChain) {
    console.log(`  type        ${onChain.type}`);
    console.log(`  symbol      ${onChain.symbol}`);
    console.log(`  decimals    ${onChain.decimals}`);
    console.log(`  custom fees ${onChain.customFees}`);
  } else {
    console.log("  native HBAR (tinybars, 8 decimals)");
  }
  console.log(`  verdict     ${check.ok ? "ok" : `MISMATCH — ${check.problems.join("; ")}`}`);
}

const bad = checks.filter((c) => !c.ok);
console.log(`\n${checks.length - bad.length}/${checks.length} assets verified.`);

if (bad.length > 0) {
  console.error(`\n${bad.length} asset(s) do not match lib/networks.ts. Fix the registry before deploying.`);
  process.exit(1);
}
