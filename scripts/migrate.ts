/**
 * Applies every table (lib/schema.ts) for every network: payments, Bazaar and
 * cache, each suffixed _testnet / _mainnet. The app also does this on first
 * use; this is for doing it up front. Idempotent.
 */

import { ensureSchema, TABLES } from "../lib/db";
import { NETWORK_KEYS, NETWORKS } from "../lib/networks";

await ensureSchema();
for (const net of NETWORK_KEYS) console.log(`${NETWORKS[net].name.padEnd(16)} ${Object.values(TABLES[net]).join(", ")}`);
console.log("\nMigration complete.");
