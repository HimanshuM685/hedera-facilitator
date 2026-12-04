# Deploying hedera-facilitator

This guide takes you from a fresh clone to a public facilitator that merchants can point `HTTPFacilitatorClient` at. Every step is the same for testnet and mainnet. Mainnet only adds a real-money checklist at the end.

- [1. What you need](#1-what-you-need)
- [2. Create the fee-payer accounts](#2-create-the-fee-payer-accounts)
- [3. Create the database](#3-create-the-database)
- [4. Configure the environment](#4-configure-the-environment)
- [5. Check it locally](#5-check-it-locally)
- [6. Deploy](#6-deploy) ([Vercel](#option-a-vercel) · [long-running server](#option-b-a-long-running-server-railway-fly-a-vm))
- [7. After the first deploy](#7-after-the-first-deploy)
- [8. Going to mainnet](#8-going-to-mainnet)
- [9. Running it](#9-running-it)
- [10. Troubleshooting](#10-troubleshooting)

---

## 1. What you need

- Node 22+ and pnpm.
- A Hedera account for each network you serve, funded with HBAR for fees. Testnet accounts and HBAR are free.
- A Postgres database. It's optional, but without it there is no public log, no stats, no Bazaar and no HCS registry. [Neon](https://neon.tech) works out of the box.
- A public HTTPS URL for the deployment.
- Optional: a WalletConnect project id ([cloud.reown.com](https://cloud.reown.com)) for HashPack on the `/test` page.

## 2. Create the fee-payer accounts

The facilitator signs every settlement as the **fee payer**. Its account pays each payment's network fee, a fraction of a cent. Its key **cannot move customer funds**. The payer signs the transfer, and any change to it invalidates their signature. It is still a hot wallet: keep only the HBAR you're willing to spend on fees in it.

1. Generate **one** key pair. A raw 64-hex ECDSA key (the Hedera portal default) or a DER-encoded key both work. The DER form is required for ED25519.
2. Create a **testnet** account with that key at [portal.hedera.com](https://portal.hedera.com). The portal funds it with testnet HBAR.
3. For mainnet, create a **mainnet** account with the **same key** and fund it. Hedera accounts exist per network, so each network gets its own `0.0.x` id, but one `HEDERA_PRIVATE_KEY` signs for both.

The fee payer does **not** need to be associated with USDC. It never holds the payment.

How much HBAR to keep:

| | |
| --- | --- |
| A settle costs up to about | 0.01 HBAR (the estimate `/health` uses for "settles left"; the actual fee is stored with each payment) |
| `/settle` refuses below | **5 HBAR** (`503 signer_balance_low`) |
| Each HCS-2 registry message | about $0.0001, capped at 30 per minute |

Keep well above 5 HBAR. On testnet the portal's starting balance is plenty.

## 3. Create the database

Create an empty Postgres database and copy its connection string. On Neon, use the **pooled** connection string.

You don't need to create tables yourself. The app creates them on first use, with per-network tables for payments, the Bazaar and the cache (`*_testnet` / `*_mainnet`). To create them up front and confirm the connection works:

```bash
DATABASE_URL=postgres://... pnpm migrate
```

## 4. Configure the environment

Copy `.env.example` to `.env` for local runs. On a host, set the same variables in its dashboard.

| Variable | Required | Notes |
| --- | --- | --- |
| `HEDERA_PRIVATE_KEY` | **yes** | The one key for both fee-payer accounts. Secret. |
| `HEDERA_TESTNET_ACCOUNT_ID` | to serve testnet | `0.0.x`. If empty, testnet is not served. |
| `HEDERA_MAINNET_ACCOUNT_ID` | to serve mainnet | `0.0.x`. If empty, mainnet is not served. Real money. |
| `DATABASE_URL` | recommended | Log, stats, Bazaar, cache, registry topic ids. |
| `NEXT_PUBLIC_FACILITATOR_URL` | **yes in production** | Your public origin, e.g. `https://facilitator.example.com`, with no trailing slash. Docs snippets and HCS-2 entries use it. While it's unset, nothing is published to the registry, because those entries are permanent. |
| `NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID` | no | HashPack on `/test`. |

> **`NEXT_PUBLIC_*` values are inlined at build time.** Set them before you build, and rebuild (redeploy) after changing them. Changing them at runtime has no effect.

A network is served when its account id is set. Both can be served from one deployment and one URL. `/supported` lists each served network with its own `extra.feePayer`.

Guard thresholds (dust floors, fee cap, rate limits, balance floor) are not environment variables. They're the `LIMITS` constant in `lib/guards.ts`, so a value that fails to parse can't silently turn a guard off.

## 5. Check it locally

```bash
pnpm install
pnpm typecheck
pnpm test            # guard, decoding, Bazaar and HCS logic, no network needed
pnpm verify-assets   # the token allowlist against the mirror node
pnpm dev             # http://localhost:3000
```

```bash
curl -s localhost:3000/health | jq      # status "ok", fee account funded, mirror reachable
curl -s localhost:3000/supported | jq   # each served network with extra.feePayer
```

Optional end-to-end payment. It needs the three `SMOKE_*` variables: a USDC-holding payer and a different, associated receiver.

```bash
pnpm smoke                    # USDC on testnet
pnpm smoke -- --asset=hbar    # HBAR
```

It checks on the mirror node that the payer's USDC fell by exactly the amount, the receiver's rose by exactly the amount, the payer's HBAR did not move, and the fee account's did.

## 6. Deploy

Choose one of these options.

### Option A: Vercel

`vercel.json` sets everything the dashboard would: Next.js, `pnpm install --frozen-lockfile`, `pnpm build`, region `iad1` (US East; put your Neon database there too). `package.json` pins pnpm 9 and Node 22+. Leave the dashboard's build settings on their defaults. Environment variables are the only thing you enter there, because secrets never go in the repo.

No Git integration, or the clone fails? Deploy from your machine instead: `npx vercel --prod` uploads the working directory (`.vercelignore` keeps `.env` and local files out) and uses the same `vercel.json`.

1. Import the repository in Vercel. The framework is detected as Next.js.
2. Add the environment variables from step 4 for **Production**, and for Preview if you want preview deployments to work. Set `NEXT_PUBLIC_FACILITATOR_URL` to the production domain.
3. Deploy, then add your custom domain. If the domain differs from what you set in step 2, update `NEXT_PUBLIC_FACILITATOR_URL` and **redeploy**.

Notes:

- `/settle` declares `maxDuration = 60` because it waits for a consensus receipt, and `/discovery/register` declares 30. Your plan must allow 60-second functions.
- Logging, fee lookup and Bazaar recording run after the response, via `after()`. On Vercel the function stays alive until they finish.
- Rate-limit counters are in memory, **per instance**. With several concurrent instances the effective limits are looser than configured. The fee cap, allowlist, dust floor and balance floor are unaffected.
- The client IP comes from `x-vercel-forwarded-for`, which Vercel sets and a caller can't override.

### Option B: a long-running server (Railway, Fly, a VM)

```bash
pnpm install --frozen-lockfile
pnpm build           # NEXT_PUBLIC_* must already be set here
pnpm start           # listens on $PORT, default 3000
```

Put it behind a reverse proxy or load balancer that terminates TLS.

> **The client-IP header matters for rate limiting.** The facilitator trusts `x-vercel-forwarded-for`, `cf-connecting-ip` and `x-real-ip`, in that order, and only then falls back to `x-forwarded-for`. Your proxy must **set (overwrite)** one of the trusted headers with the real client address. If it passes a caller-supplied `x-real-ip` through unchanged, anyone can pick a fresh rate-limit bucket per request.
>
> nginx: `proxy_set_header X-Real-IP $remote_addr;` · Cloudflare in front sets `cf-connecting-ip` for you.

Run one instance if you can. Rate-limit counters live in process memory, so a single instance enforces the configured limits exactly.

## 7. After the first deploy

**1. Check health and discovery:**

```bash
URL=https://facilitator.example.com
curl -s $URL/health | jq        # "status": "ok"; 503 means a served network is degraded
curl -s $URL/supported | jq     # the networks you meant to serve, each with extra.feePayer
curl -s $URL/assets | jq        # allowlisted assets per network
```

**2. Run a real payment against it** (testnet):

```bash
pnpm smoke -- --url=$URL
```

**3. Publish the HCS-2 registry (optional).** This mirrors verified Bazaar endpoints onto a Hedera topic that anyone can read from a mirror node. Run it once per network, from a machine whose environment has `HEDERA_PRIVATE_KEY`, the account id, `DATABASE_URL` and the **production** `NEXT_PUBLIC_FACILITATOR_URL`:

```bash
pnpm hcs:init                         # testnet
pnpm hcs:init -- --network=mainnet    # mainnet
```

It creates the topic (memo `hcs-2:0:86400`), stores its id in that network's cache table, and registers the facilitator itself. There's nothing to add to the environment. Check it at `$URL/api/registry`.

**4. Point a merchant at it.** In a resource server: `new HTTPFacilitatorClient({ url: "https://facilitator.example.com" })`. The routes are at the bare origin (`/verify`, not `/api/verify`).

**5. List it (optional).** See [LISTING.md](LISTING.md) for the x402 ecosystem facilitator list.

## 8. Going to mainnet (later)

Start on testnet. Mainnet is the same deployment with `HEDERA_MAINNET_ACCOUNT_ID` set — no migration: mainnet's tables already exist (empty) and testnet's are not touched. Before you set it:

- [ ] `pnpm verify-assets` passes. Mainnet USDC is `0.0.456858`, and the allowlist must match the chain.
- [ ] The mainnet fee account is created with the same `HEDERA_PRIVATE_KEY` and holds a float you're comfortable losing to fees, well above the 5 HBAR floor.
- [ ] `NEXT_PUBLIC_FACILITATOR_URL` is the final production origin. Registry entries can't be edited later.
- [ ] `LIMITS` in `lib/guards.ts` reviewed: dust floors (0.01 USDC / 0.01 HBAR), fee cap (2 HBAR per transaction), rate limits (120 / 30 / 120 / 1200 per minute for IP / payer / pay-to / global).
- [ ] The proxy sets a trusted client-IP header (step 6, Option B), or you're on Vercel.
- [ ] Monitoring on `/health` (below).

Then set the variable and redeploy. `/supported` will list `hedera:mainnet` with its fee payer. Optionally run `pnpm hcs:init -- --network=mainnet`.

## 9. Running it

- **Monitor `/health`.** It returns `503` when a served network is degraded: the fee account is below the floor, or the mirror node is unreachable. It reports the balance and an estimate of settles left. Alert on non-200.
- **Top up** the fee account by sending HBAR to it. Nothing needs restarting.
- **Rotate the key.** Update the key on both fee-payer accounts on-chain (`AccountUpdateTransaction`), then set the new `HEDERA_PRIVATE_KEY` and redeploy.
- **Change limits or the asset list** in `lib/guards.ts` / `lib/networks.ts`, then `pnpm test`, `pnpm verify-assets` and redeploy.
- **Logs.** Errors are written to stdout with a `[component]` prefix (`[preflight]`, `[bazaar]`, `[hcs]`, `[db]`). Error text is redacted before it's stored or returned. The public log at `/logs` never contains signatures or transaction bytes.

## 10. Troubleshooting

| Symptom | Cause / fix |
| --- | --- |
| `/supported` is missing a network | Its `HEDERA_<NET>_ACCOUNT_ID` is unset or not `0.0.x`. |
| `/settle` → `503 signer_unavailable` | The key doesn't parse, or the mirror node is unreachable. Check `/health` and the server log. |
| `/settle` → `503 signer_balance_low` | The fee account is below 5 HBAR. Top it up. |
| `400 unsupported_network` | The request names a network this deployment doesn't serve. |
| `400` "`payTo` must be a Hedera account id" | The merchant's `payTo` isn't `0.0.x`. Aliases are refused. |
| `invalid_payload` | `payload.transaction` isn't a decodable `TransferTransaction` under 16KB debiting exactly one `0.0.x` account. |
| `429 rate_limited` from one machine | Expected under load. If every caller shares a bucket, the proxy isn't setting a trusted client-IP header. |
| `/logs` and `/bazaar` are empty | `DATABASE_URL` is unset or unreachable. `/health` shows `"db"`. |
| Docs snippets show `localhost` | `NEXT_PUBLIC_FACILITATOR_URL` was set after the build. Redeploy. |
| Nothing appears on the HCS topic | `NEXT_PUBLIC_FACILITATOR_URL` is unset at runtime, `hcs:init` wasn't run for that network, or the 30 messages/minute cap was hit (it catches up at the endpoint's next check). |
| Vercel: "There was a permanent problem cloning the repo" | Vercel can't reach the repo; no file in it can fix this. Give the Vercel GitHub app access to the repo (GitHub → Settings → Applications → Vercel → Configure), or reconnect it under Project → Settings → Git. Or deploy with `npx vercel --prod`. |
| A Bazaar endpoint stays `mismatch` | Its live `402` doesn't pay the registered `payTo` on a served network. Fix the `402`, then register again. |
