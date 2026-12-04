import type { Metadata } from "next";
import { PageHero } from "@/components/page-hero";
import { TestPayment } from "@/components/test-payment";

export const metadata: Metadata = {
  title: "Test a payment",
  description: "Sign an x402 payment in HashPack (or any Hedera WalletConnect wallet) and run it through this facilitator's /verify and /settle.",
};

export default function TestPage() {
  return (
    <main className="relative z-[1] mx-auto max-w-6xl px-5 py-12">
      <PageHero
        badge="Live on Hedera Testnet"
        title={
          <>
            Test a <em className="serif-em">real payment</em> in your browser.
          </>
        }
        lede={
          <>
            Your wallet signs a transfer that names this facilitator as fee payer. It never submits anything.
            We run it through <code className="font-mono text-[0.9em] text-white">/verify</code> and{" "}
            <code className="font-mono text-[0.9em] text-white">/settle</code>, co-sign it and pay the HBAR
            network fee. The proof: pay in USDC and your HBAR balance does not move by a single tinybar.
          </>
        }
      />
      <TestPayment />
    </main>
  );
}
