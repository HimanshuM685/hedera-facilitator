/**
 * Single source of truth for Hedera networks and the assets this facilitator
 * will pay fees for. Everything else — the Hiero clients, guards, docs
 * components, the /assets endpoint — reads from here. DB table names live in lib/db.ts.
 *
 * Two assets are served: Circle's USDC (an HTS fungible token) and native HBAR.
 * Either way the facilitator is the transaction's fee payer: the payer signs a
 * `TransferTransaction` whose transaction id names our account, so the network
 * fee comes out of our HBAR and the payer's balance moves by exactly `amount`.
 * A USDC payer never needs any HBAR at all.
 *
 * Tokens are allowlisted, not auto-detected. A facilitator that pays fees for
 * any token it is handed is a free fee tap. `scripts/verify-assets.ts` proves
 * every entry below against the mirror node.
 */

// Mirrors @x402/hedera's exported constants. Inlined rather than imported so
// this module stays light enough for client components (importing
// @x402/hedera drags the whole Hiero SDK into every page). `pnpm test`
// asserts these still equal the library's values.
export const HBAR_ASSET_ID = "0.0.0";
export const HEDERA_TESTNET_CAIP2 = "hedera:testnet";
export const HEDERA_MAINNET_CAIP2 = "hedera:mainnet";
export const HEDERA_TESTNET_MIRROR_NODE_URL = "https://testnet.mirrornode.hedera.com";
export const HEDERA_MAINNET_MIRROR_NODE_URL = "https://mainnet-public.mirrornode.hedera.com";
export const HEDERA_TESTNET_USDC = "0.0.429274";
export const HEDERA_MAINNET_USDC = "0.0.456858";
export const HEDERA_USDC_DECIMALS = 6;

export type NetworkKey = "testnet" | "mainnet";

export type AssetDef = {
  symbol: string;
  /** Human label for the UI and docs. */
  label: string;
  /** `0.0.x` HTS token id, or `0.0.0` for native HBAR. What goes in `accepts.asset`. */
  id: string;
  /**
   * Decimals a payment `amount` is denominated in: 6 for USDC, 8 for HBAR
   * (tinybars). Proven against the mirror node by `verify-assets.ts`.
   */
  decimals: number;
  /** HBAR rather than an HTS token: no association needed, amount in tinybars. */
  native: boolean;
};

export type NetworkDef = {
  key: NetworkKey;
  /** CAIP-2 identifier used on the wire by x402. */
  caip2: typeof HEDERA_TESTNET_CAIP2 | typeof HEDERA_MAINNET_CAIP2;
  name: string;
  /** Mirror node REST base: balances, keys, records. */
  mirror: string;
  explorer: string;
  faucet: string | null;
  assets: AssetDef[];
};

const usdc = (id: string): AssetDef => ({
  symbol: "USDC",
  label: "USD Coin",
  id,
  decimals: HEDERA_USDC_DECIMALS,
  native: false,
});

const HBAR: AssetDef = { symbol: "HBAR", label: "HBAR", id: HBAR_ASSET_ID, decimals: 8, native: true };

export const NETWORKS: Record<NetworkKey, NetworkDef> = {
  testnet: {
    key: "testnet",
    caip2: HEDERA_TESTNET_CAIP2,
    name: "Hedera Testnet",
    mirror: HEDERA_TESTNET_MIRROR_NODE_URL,
    explorer: "https://hashscan.io/testnet",
    faucet: "https://portal.hedera.com",
    // Index 0 is what `price: "$0.01"` resolves to in @x402/hedera's DEFAULT_ASSETS.
    assets: [usdc(HEDERA_TESTNET_USDC), HBAR],
  },
  mainnet: {
    key: "mainnet",
    caip2: HEDERA_MAINNET_CAIP2,
    name: "Hedera",
    mirror: HEDERA_MAINNET_MIRROR_NODE_URL,
    explorer: "https://hashscan.io/mainnet",
    faucet: null,
    assets: [usdc(HEDERA_MAINNET_USDC), HBAR],
  },
};

export const NETWORK_KEYS = Object.keys(NETWORKS) as NetworkKey[];

/** `0.0.1234` — shard.realm.num. Checksums and aliases are not accepted as a pay-to. */
export const ENTITY_ID = /^0\.0\.\d{1,19}$/;

export const isEntityId = (value: unknown): value is string => typeof value === "string" && ENTITY_ID.test(value);

/**
 * The networks this facilitator serves: each one whose fee-payer account is
 * configured (HEDERA_TESTNET_ACCOUNT_ID / HEDERA_MAINNET_ACCOUNT_ID). Both is
 * the normal case — one URL, the network chosen per payment. Server-only: the
 * browser never sees these variables.
 */
export function servedNetworks(): NetworkKey[] {
  return NETWORK_KEYS.filter((net) => Boolean(process.env[`HEDERA_${net.toUpperCase()}_ACCOUNT_ID`]?.trim()));
}

/** Narrows an untrusted string to a NetworkKey. */
export function isNetworkKey(value: unknown): value is NetworkKey {
  // hasOwn, not `in`: "constructor" and "toString" are `in` every object.
  return typeof value === "string" && Object.hasOwn(NETWORKS, value);
}

/** Resolves a CAIP-2 identifier from the wire to a network, or undefined. */
export function networkByCaip2(caip2: string): NetworkDef | undefined {
  return NETWORK_KEYS.map((k) => NETWORKS[k]).find((n) => n.caip2 === caip2);
}

/**
 * Looks up an allowlisted asset by id within a single network. USDC has a
 * different token id on each network, so a mainnet token presented as a
 * testnet payment is simply not found. HBAR is `0.0.0` on both, which is why
 * `preflight` checks the CAIP-2 network first.
 */
export function findAsset(net: NetworkKey, id: string): AssetDef | undefined {
  return NETWORKS[net].assets.find((a) => a.id === id);
}

export function explorerTxUrl(net: NetworkKey, txId: string): string {
  return `${NETWORKS[net].explorer}/transaction/${encodeURIComponent(txId)}`;
}

export function explorerAddressUrl(net: NetworkKey, account: string): string {
  return `${NETWORKS[net].explorer}/account/${encodeURIComponent(account)}`;
}

/** HashScan page for a token; HBAR (`0.0.0`) has none, so it links to the network home. */
export function explorerTokenUrl(net: NetworkKey, tokenId: string): string {
  return tokenId === HBAR_ASSET_ID ? NETWORKS[net].explorer : `${NETWORKS[net].explorer}/token/${encodeURIComponent(tokenId)}`;
}

export function explorerTopicUrl(net: NetworkKey, topicId: string): string {
  return `${NETWORKS[net].explorer}/topic/${encodeURIComponent(topicId)}`;
}

/** "1.25 USDC" from base units; HBAR is 8 decimals, every allowlisted token 6. */
export function formatAmount(base: string | bigint | null | undefined, symbol: string | null | undefined): string {
  if (base === null || base === undefined) return "—";
  try {
    return `${formatUnits(base, symbol === "HBAR" ? 8 : HEDERA_USDC_DECIMALS)} ${symbol ?? ""}`.trim();
  } catch {
    return `${base} ${symbol ?? ""}`.trim();
  }
}

/** Formats base units as a decimal string, trimming trailing zeros. */
export function formatUnits(value: bigint | string, decimals: number): string {
  const v = BigInt(value);
  const neg = v < 0n;
  const abs = neg ? -v : v;
  const base = 10n ** BigInt(decimals);
  const frac = (abs % base).toString().padStart(decimals, "0").replace(/0+$/, "");
  return `${neg ? "-" : ""}${abs / base}${frac ? `.${frac}` : ""}`;
}

/** Parses a decimal string into base units. Throws on malformed input or too many decimals. */
export function parseUnits(value: string, decimals: number): bigint {
  const m = /^(-?)(\d*)(?:\.(\d*))?$/.exec(value.trim());
  if (!m || (m[2] === "" && !m[3])) throw new Error(`"${value}" is not a number`);
  const frac = m[3] ?? "";
  if (frac.length > decimals) throw new Error(`"${value}" has more than ${decimals} decimals`);
  const units = BigInt(m[2] || "0") * 10n ** BigInt(decimals) + BigInt(frac.padEnd(decimals, "0") || "0");
  return m[1] ? -units : units;
}

/** 1 HBAR = 10^8 tinybars. */
export const formatHbar = (tinybars: bigint | string) => formatUnits(tinybars, 8);
export const parseHbar = (hbar: string) => parseUnits(hbar, 8);
