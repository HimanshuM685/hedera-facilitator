"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useState } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { isNetworkKey, NETWORKS, type NetworkDef, type NetworkKey } from "@/lib/networks";

type NetworkContextValue = {
  key: NetworkKey;
  net: NetworkDef;
  setNetwork: (next: NetworkKey) => void;
  isMainnet: boolean;
  /** Networks this facilitator serves; the first is the default. */
  networks: NetworkKey[];
};

const NetworkContext = createContext<NetworkContextValue | null>(null);

const STORAGE_KEY = "hedera-facilitator:network";

/**
 * Site-wide mainnet/testnet selection.
 *
 * Resolution order is `?network=` → localStorage → the first served network,
 * and only ever among the networks this facilitator serves: on a testnet-only
 * deployment an old `?network=mainnet` link or a saved preference lands on
 * testnet. The query parameter is written back on every change, so any page is
 * shareable and lands the reader on the same network the author was looking at.
 */
export function NetworkProvider({ networks, children }: { networks: NetworkKey[]; children: React.ReactNode }) {
  const served = (candidate: unknown): candidate is NetworkKey =>
    isNetworkKey(candidate) && networks.includes(candidate);
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const fromUrl = searchParams.get("network");

  // Server and first client render must agree, so the stored preference is only
  // applied after mount. Without this the markup would mismatch for anyone whose
  // saved network differs from the default.
  const [stored, setStored] = useState<NetworkKey | null>(null);
  useEffect(() => {
    const saved = window.localStorage.getItem(STORAGE_KEY);
    if (isNetworkKey(saved)) setStored(saved);
  }, []);

  const key: NetworkKey = served(fromUrl) ? fromUrl : served(stored) ? stored : networks[0]!;

  const setNetwork = useCallback(
    (next: NetworkKey) => {
      window.localStorage.setItem(STORAGE_KEY, next);
      setStored(next);
      const params = new URLSearchParams(searchParams.toString());
      params.set("network", next);
      router.replace(`${pathname}?${params.toString()}`, { scroll: false });
    },
    [pathname, router, searchParams],
  );

  const value = useMemo<NetworkContextValue>(
    () => ({ key, net: NETWORKS[key], setNetwork, isMainnet: key === "mainnet", networks }),
    [key, setNetwork, networks],
  );

  return <NetworkContext.Provider value={value}>{children}</NetworkContext.Provider>;
}

export function useNetwork(): NetworkContextValue {
  const value = useContext(NetworkContext);
  if (!value) throw new Error("useNetwork must be used inside <NetworkProvider>");
  return value;
}
