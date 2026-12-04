# hedera-facilitator

**Let your API charge per request in USDC or HBAR on Hedera, without your customers ever paying a network fee.**

This is an [x402](https://docs.x402.org) v2 facilitator for [Hedera](https://docs.hedera.com). Your API asks for payment, the customer's wallet signs a transfer, and we co-sign it as the fee payer, submit it, and pay the HBAR fee out of our own account. A USDC payer never needs any HBAR.

It is built on [`@x402/hedera`](https://www.npmjs.com/package/@x402/hedera), the x402 Foundation's own Hedera implementation, unmodified. It ships with a documentation site, a public log of every payment, a marketplace of verified x402 APIs (the Bazaar) mirrored to an HCS-2 registry on Hedera, and a HashPack test page at `/test`.

| | |
| --- | --- |
| **Assets** | USDC (Circle, HTS) and HBAR. |
| **Networks** | Hedera testnet (`hedera:testnet`) today. Mainnet (`hedera:mainnet`) is built in and turned on by setting `HEDERA_MAINNET_ACCOUNT_ID` — no migration, no data loss. |
| **Integration** | The official `@x402/*` packages, unchanged. You only change the facilitator URL. |
| **Custody** | None. Money moves straight from the payer to you in one transfer. |

---

## Contents

- [How a payment works](#how-a-payment-works)
- [Architecture](#architecture)
- [Accept payments (merchants)](#accept-payments-merchants)
- [Pay for an API (agents and scripts)](#pay-for-an-api-agents-and-scripts)
- [Run your own facilitator](#run-your-own-facilitator) · full guide: [DEPLOY.md](DEPLOY.md)
- [API endpoints](#api-endpoints)
- [Listings: ecosystem, Bazaar, HCS-2](#listings-ecosystem-bazaar-hcs-2)
- [Supported assets](#supported-assets)
- [Safety limits](#safety-limits)
- [Project layout](#project-layout)
- [Testing](#testing)

---

## How a payment works

```mermaid
sequenceDiagram
    autonumber
    participant P as Payer<br/>(wallet or agent)
    participant M as Your API<br/>(x402 middleware)
    participant F as This facilitator
    participant H as Hedera

    P->>M: GET /api/report
    M-->>P: 402 Payment Required<br/>price, asset, payTo, extra.feePayer

    Note over P: Builds a TransferTransaction whose<br/>transaction id names our feePayer, signs it

    P->>M: GET /api/report<br/>PAYMENT-SIGNATURE: signed transaction
    M->>F: POST /verify
    F->>H: mirror: payer key, balance, association
    F-->>M: isValid: true

    Note over M: Your handler runs

    M->>F: POST /settle
    F->>H: co-sign as fee payer, submit<br/>(we pay the HBAR fee)
    H-->>F: receipt
    F-->>M: transaction id
    M-->>P: 200 OK + content<br/>PAYMENT-RESPONSE: transaction id
```

1. **Your API names a price.** An unpaid request gets `402` with the terms, including our fee payer account (copied automatically from our `/supported`).
2. **The payer signs, but submits nothing.** Their wallet signs a `TransferTransaction`: −amount from them, +amount to you, and a transaction id generated from **our** account — which on Hedera is what makes us the fee payer.
3. **We check it, then submit it.** `@x402/hedera` checks the transaction is a plain transfer that credits you exactly the amount, that we are never debited, and that the payer's signature matches their on-chain key. We co-sign, submit, and the network charges the fee to us.
4. **The money goes straight to you.** It never passes through us, and we cannot change it: any edit invalidates the payer's signature.

The proof is arithmetic: **after a USDC payment, the payer's HBAR balance has not moved by a single tinybar.** That is what `pnpm smoke` asserts and what `/test` displays.

---

## Architecture

```mermaid
flowchart LR
    subgraph Clients
        A[Payer<br/>@x402/fetch · HashPack]
        B[Merchant API<br/>@x402/express · hono · next]
    end

    subgraph App["hedera-facilitator (Next.js)"]
        direction TB
        R["x402 routes<br/>/verify · /settle · /supported<br/>/assets · /health · /discovery/*"]
        G["guards.ts<br/>allowlist · dust floors · fee cap<br/>rate limits · fee-account balance"]
        X["facilitator.ts<br/>@x402/core + @x402/hedera<br/>one instance per network"]
        S["chain.ts<br/>operator, signer, mirror reads"]
        Z["bazaar.ts + hcs.ts<br/>marketplace + HCS-2 registry"]
        L["db.ts<br/>payment log"]
        W["Website<br/>/docs · /logs · /bazaar · /test"]
        N[("networks.ts<br/>networks + allowed assets")]
    end

    DB[("Postgres")]
    HH(("Hedera<br/>consensus + mirror"))

    A -- "402 → sign → retry" --> B
    B -- "HTTPFacilitatorClient" --> R
    R --> G --> X --> S --> HH
    X -- "lifecycle hooks" --> L --> DB
    X -- "on settle" --> Z --> DB
    Z -- "register / delete" --> HH
    W --> L
    N -.-> G
    N -.-> X
    N -.-> W
```

- **Routes** sit at the bare origin (`/verify`, not `/api/verify`), because that is the URL `HTTPFacilitatorClient` calls.
- **Guards** run first, cheapest first: string checks, the decoded transaction (it must decode, under 16KB, debiting exactly one account) and its fee cap, then in-memory rate limits. For `/settle` only, one read of the fee account's balance follows. A rejected request never reaches the library or the network.
- **Facilitator.** All protocol work is `@x402/hedera`. None of it is written here.
- **Testnet now, mainnet ready, kept apart.** A network is served when its fee-payer account id is set, so today it is testnet; mainnet switches on with `HEDERA_MAINNET_ACCOUNT_ID`. Hedera accounts exist per network, so each has its own fee payer (one shared key) and its own facilitator instance. Every table is per network and created up front, so enabling mainnet needs no migration — `payments_*`, `bazaar_*`, `cache_*` — so testnet and mainnet data never mix.
- **The database is a cache.** Ledger data is read once and kept: settlement fees are stored with the payment, balances and block height are cached 30s. Pages read Postgres, not the mirror node.
- **Logging and listings** hang off the lifecycle hooks and run after the response is sent (`after()`), so the mirror fee lookup and database writes never delay or fail a `/settle`.
- **`networks.ts`** is the one place token ids live.

---

## Accept payments (merchants)

```bash
npm install @x402/core @x402/hedera @x402/express
```

```ts
import express from "express";
import { paymentMiddleware, x402ResourceServer } from "@x402/express";
import { HTTPFacilitatorClient } from "@x402/core/server";
import { ExactHederaScheme } from "@x402/hedera/exact/server";

const app = express();

const facilitatorClient = new HTTPFacilitatorClient({ url: "https://your-facilitator.example" });
const resourceServer = new x402ResourceServer(facilitatorClient)
  .register("hedera:testnet", new ExactHederaScheme());

app.use(
  paymentMiddleware(
    {
      "GET /api/report": {
        accepts: {
          scheme: "exact",
          network: "hedera:testnet",
          payTo: "0.0.YourAccount", // associated with USDC
          price: "$0.01",           // 0.01 USDC
        },
        description: "One generated report",
      },
    },
    resourceServer,
  ),
);

app.get("/api/report", (_req, res) => res.json({ report: "the paid content" }));
app.listen(3000);
```

To charge in HBAR, or to be explicit: `price: { asset: "0.0.0", amount: "5000000" }` (0.05 HBAR in tinybars) or `price: { asset: "0.0.429274", amount: "10000" }` (0.01 testnet USDC). No `extra` to copy: the resource server fills `extra.feePayer` from our `/supported`.

Your `payTo` must be a `0.0.x` account, associated with USDC to receive it. Hono (`@x402/hono`) and Next.js (`@x402/next`) work the same way — see [the merchant guide](content/docs/quickstart-merchant.mdx).

---

## Pay for an API (agents and scripts)

```bash
npm install @x402/fetch @x402/hedera
```

```ts
import { wrapFetchWithPaymentFromConfig } from "@x402/fetch";
import { createClientHederaSigner, PrivateKey } from "@x402/hedera";
import { ExactHederaScheme } from "@x402/hedera/exact/client";

const signer = createClientHederaSigner(
  process.env.AGENT_ACCOUNT_ID!,
  PrivateKey.fromStringECDSA(process.env.AGENT_PRIVATE_KEY!),
  { network: "hedera:testnet" },
);

const fetchWithPayment = wrapFetchWithPaymentFromConfig(fetch, {
  schemes: [{ network: "hedera:testnet", client: new ExactHederaScheme(signer) }],
  spendControls: {
    allowedAssets: [
      { network: "hedera:testnet", asset: "0.0.429274", maxAmountPerPayment: "50000" }, // 0.05 USDC
      { network: "hedera:testnet", asset: "0.0.0", maxAmountPerPayment: "10000000" },   // 0.1 HBAR
    ],
  },
});

const response = await fetchWithPayment("https://api.example.com/api/report");
```

A USDC-paying agent needs USDC and an association with the token — no HBAR for fees. Full guide: [content/docs/quickstart-agent.mdx](content/docs/quickstart-agent.mdx).

---

## Run your own facilitator

**You need:** Node 22+, pnpm, and a Hedera account per network with some HBAR for fees — on testnet, free from [portal.hedera.com](https://portal.hedera.com). Postgres is optional but recommended.

```bash
pnpm install
cp .env.example .env     # set HEDERA_PRIVATE_KEY and the account ids
pnpm test                # guard logic, no network needed
pnpm verify-assets       # checks the token list against the mirror node
pnpm dev                 # http://localhost:3000
```

Then open `/health`, `/supported`, `/test` (needs `NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID`), `/logs`, `/bazaar`.

| Variable | Required | Notes |
| --- | --- | --- |
| `HEDERA_PRIVATE_KEY` | yes | One key for both fee-payer accounts (create both with it). Hex (ECDSA) or DER. It cannot move customer funds. |
| `HEDERA_TESTNET_ACCOUNT_ID` | for testnet | `0.0.x`, testnet fee payer. Empty = testnet not served. |
| `HEDERA_MAINNET_ACCOUNT_ID` | later | `0.0.x`, mainnet fee payer. Leave empty for testnet only; set it (and redeploy) to enable mainnet. |
| `DATABASE_URL` | recommended | Postgres: log, stats, Bazaar, cache, HCS topic ids. Tables are created on first use. |
| `NEXT_PUBLIC_FACILITATOR_URL` | yes in production | Your public origin, no trailing slash. Docs snippets and HCS-2 entries use it; nothing is published to the registry while it is unset. Inlined at build time. |
| `NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID` | no | HashPack on `/test`. Inlined at build time. |

That's the whole list (plus three `SMOKE_*` vars for `pnpm smoke`), annotated in [`.env.example`](.env.example). Guard thresholds live in code: `LIMITS` in `lib/guards.ts`.

**Deploying:** [DEPLOY.md](DEPLOY.md) walks through accounts, database, Vercel or a long-running server (`pnpm build && pnpm start` behind a proxy that *sets* a trusted client-IP header), the HCS-2 registry, the mainnet checklist, monitoring and troubleshooting.

---

## API endpoints

| Route | What it does |
| --- | --- |
| `POST /verify` | Checks a payment. Read-only, costs nothing. |
| `POST /settle` | Co-signs as fee payer, submits, pays the HBAR fee. |
| `GET /supported` | Both networks and the scheme, `extra.feePayer` per network, the `bazaar` extension. |
| `GET /assets` | Allowed assets: token id, decimals, association, fee payer. |
| `GET /health` | Fee account balance, mirror reachability, settles left. `503` when degraded. |
| `GET /discovery/resources`, `/discovery/search` | The Bazaar, in the official discovery shape. |
| `POST /discovery/register` | A merchant registers its pay-to and endpoints (GET or POST, up to 25); each listed only if its live 402 pays that account. |
| `GET /api/logs`, `/api/stats?range=&network=` | Payment log and totals (`network` narrows stats to one network). |
| `GET /api/bazaar`, `/api/bazaar/:payTo` | Merchant cards and merchant pages: endpoints, uses, turnover, average ticket, recent payments. |
| `GET /api/registry` | The HCS-2 registry topics. |

Full shapes: [content/docs/api-reference.mdx](content/docs/api-reference.mdx).

---

## Listings: ecosystem, Bazaar, HCS-2

- **x402 ecosystem.** Facilitators are listed in `docs/dev-tools/facilitators.md` of [x402-foundation/x402](https://github.com/x402-foundation/x402). The compliance checklist and the row to propose are in [LISTING.md](LISTING.md).
- **Bazaar.** `/bazaar` lists merchants and their endpoints, shown only after we call each endpoint and its live `402` pays that same account on a network we serve. Re-checked every 10 payments or daily. Agents read it with `withBazaar(client)`.
  - Listing text (name, description, tags, icon, input schema) comes **only from the merchant's own `402`** — never from a payment payload or a registration body. Registration accepts `website` only as the origin of an endpoint that verified in the same call.
  - A listing moves to a different `payTo` only when the endpoint's live `402` pays that account, and a verified listing is never re-pointed. Failures a stranger can provoke (a `429`, `403`, DNS blip) never delist a merchant on registration.
- **HCS-2 registry.** Every verified endpoint is also registered on an [HCS-2](https://hol.org/docs/standards/hcs-2/) topic (memo `hcs-2:0:86400`) and deleted when it stops verifying, so the marketplace is readable from any mirror node. `pnpm hcs:init [-- --network=mainnet]` creates the topic, stores its id in the database, and registers the facilitator itself. Entries are permanent, so nothing is published without `NEXT_PUBLIC_FACILITATOR_URL`; messages are capped at 30 a minute.

---

## Supported assets

| Asset | Network | `asset` | Decimals |
| --- | --- | --- | --- |
| USDC | testnet | `0.0.429274` | 6 |
| USDC | mainnet | `0.0.456858` | 6 |
| HBAR | both | `0.0.0` | 8 (tinybars) |

HTS tokens need **association**: payer and `payTo` must both be associated with USDC before a USDC payment, or `/verify` rejects it. Tokens are allowlisted, not auto-detected — a fee payer that co-signs any token is a free fee faucet. Tokens with custom fees are refused (they would move more than `amount`). Add a token in `lib/networks.ts`, then `pnpm verify-assets`.

---

## Safety limits

These run before `@x402/hedera` sees the request. The balance check applies to `/settle` only.

| Check | Default |
| --- | --- |
| Asset allowlisted on that network | USDC, HBAR (`lib/networks.ts`) |
| Payer transaction decodes: a `TransferTransaction`, ≤16KB, exactly one debited `0.0.x` account | refused as `invalid_payload` otherwise |
| Minimum payment | 0.01 USDC / 0.01 HBAR |
| Largest `maxTransactionFee` we co-sign | 2 HBAR |
| Rate limits / min: IP / payer / merchant / global | 120 / 30 / 120 / 1200 (narrowest first; a refused request never counts toward global) |
| Refuse to settle when the fee account is low | below 5 HBAR |
| Network must have a configured fee account | `HEDERA_<NET>_ACCOUNT_ID` |
| Pay-to must be a `0.0.x` account | `400` before the guards; alias policy `reject` |

All thresholds are the `LIMITS` constant in `lib/guards.ts`.

Operational refusals return `429`/`503` with `Retry-After`. Invalid payments return `200` with `isValid: false`. Nothing is submitted in either case. The public log stores account ids, amounts, results, transaction ids and fees — never signatures or transaction bytes; error text is redacted.

---

## Project layout

```
lib/
  networks.ts          networks + allowed assets — the only place token ids live (client-safe)
  chain.ts             fee-payer operator, x402 signer, mirror-node reads, asset checks
  hedera-tx.ts         decodes the payer-built transaction for guards and the log
  facilitator.ts       one x402 facilitator per network, plus logging hooks
  cache.ts             ledger reads cached in Postgres (per network)
  facilitator-http.ts  request parsing shared by /verify and /settle
  guards.ts            allowlist, dust floors, fee cap, rate limits, fee-account balance
  bazaar.ts            the marketplace: verified merchant endpoints
  hcs.ts               HCS-2 registry mirror of the Bazaar
  db.ts / schema.ts    payment log and Bazaar tables, created on first use
  redact.ts            scrubs error text before it's stored or returned

app/
  (facilitator)/       x402 API at the bare origin
  api/                 logs, stats, bazaar, registry JSON
  docs/ logs/ bazaar/ test/   website pages

content/docs/          the documentation (MDX)
DEPLOY.md              deployment and operations guide
.env.example           every environment variable, annotated
scripts/               verify-assets, smoke, hcs-init, migrate, guards.test
```

---

## Testing

```bash
pnpm typecheck
pnpm test            # guard, decoding, bazaar and HCS logic — no network needed
pnpm verify-assets   # token list vs. the mirror node
pnpm smoke           # real end-to-end payment (needs funded testnet accounts)
pnpm smoke -- --asset=hbar
```

`pnpm smoke` pays with the same `@x402/hedera` client an agent uses, then checks on the mirror node that the payer's USDC fell by exactly the amount, `payTo`'s rose by exactly the amount, **the payer's HBAR did not move**, and the facilitator's HBAR did; for `--asset=hbar`, that the payer's HBAR fell by exactly the amount. It needs `SMOKE_PAYER_ACCOUNT_ID`, `SMOKE_PAYER_PRIVATE_KEY` and `SMOKE_PAY_TO` (a different account). Against a deployment: `pnpm smoke -- --url=https://your-facilitator.example`.

---

## License

Apache-2.0.

Hedera, HBAR, HashPack, Circle and USDC are trademarks of their owners. This project is not affiliated with or endorsed by Hedera, Hashgraph, Circle, Coinbase, or the x402 Foundation.
