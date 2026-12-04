# Facilitator listing

How this facilitator is listed, in three places. Full detail: [content/docs/listing.mdx](content/docs/listing.mdx).

## 1. x402 ecosystem (x402-foundation/x402)

Production facilitators are listed in
[`docs/dev-tools/facilitators.md`](https://github.com/x402-foundation/x402/blob/main/docs/dev-tools/facilitators.md),
one table row each, added by pull request. Curated: a listing is a request.

Checklist before opening the PR:

- [ ] Deployed at a stable public HTTPS URL
- [ ] `GET /supported` lists `hedera:testnet` (plus `hedera:mainnet` once enabled), each with its `extra.feePayer`, and `extensions: ["bazaar"]`
- [ ] `GET /health` is `ok`
- [ ] `pnpm smoke -- --url=<url>` passes on testnet (USDC and `--asset=hbar`)
- [ ] Mainnet (once enabled): `HEDERA_MAINNET_ACCOUNT_ID` set to a funded account; `pnpm smoke -- --network=mainnet` passes

Row to propose (replace the URL):

```markdown
| [Hedera x402 Facilitator](https://your-facilitator.example) | Open-source x402 v2 facilitator for Hedera (testnet, mainnet-ready): `exact` payments in USDC and HBAR, settled as fee payer so payers need no HBAR, with a verified Bazaar mirrored to an HCS-2 registry |
```

## 2. Bazaar (this facilitator's marketplace)

Merchants: `POST /discovery/register` with your `0.0.x` pay-to and endpoint URLs, or just take a payment. Listed once the live 402 pays that account. See [content/docs/bazaar.mdx](content/docs/bazaar.mdx).

## 3. Hedera (HCS-2 registry)

`pnpm hcs:init` creates the registry topic and registers the facilitator; verified Bazaar endpoints are registered and deleted automatically. See [content/docs/hcs-registry.mdx](content/docs/hcs-registry.mdx).
