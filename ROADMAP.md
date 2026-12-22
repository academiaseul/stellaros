# StellarOS roadmap

**Direction (decided 21 December 2026): a non-custodial payment backbone for developers on Stellar.** Any wallet, app or company system can send payments through StellarOS: someone proposes, everyone sees exactly what the transaction does, approvers sign on their own devices, the network enforces the rules, and every step is in a hash-chained audit log.

**What we will not become:** a bank or a custodian. StellarOS never holds a key that can move anyone's funds, and never holds customer money. Moving money between currencies and bank accounts is left to licensed partners (Stellar anchors); we connect to them, we don't replace them.

Status today: **testnet only, no security review yet.** Dates are targets, not promises.

## Phase 0: what exists (December 2026)

- Transaction Explainer: XDR, SEP-7 links and hashes, cross-checked between two servers; account checks; price guard with two oracles; command line for scripts and agents.
- Payment engine, vault rules (checker C0–C11), signing page on its own origin, API v1 with magic-link login, Treasury Console, audit log with an independent verifier, browser demo.

## Phase 1: open the API to developers (Q1 2027)

The flow the Treasury Console uses becomes a documented public API.

- **API keys for systems**, scoped per organisation and vault. Keys can propose and read; they can never sign (login is not signing).
- **OpenAPI description** of `/v1`, generated from the server's own routes, and reference docs. *Built (21 December 2026): [docs/API.md](docs/API.md), [docs/openapi.json](docs/openapi.json), and `GET /v1/openapi.json` on every server. A reference page on the website is still to come.*
- **TypeScript SDK** first (`propose`, `explain`, `status`, `audit`), then Python. *Built (22 December 2026): [docs/SDK.md](docs/SDK.md), in `packages/sdk`. Still to come: publishing it to npm, and Python.*
- **Signed webhooks**: proposal created, signature added, submitted, confirmed, failed, expired. Each delivery signed and retried; a delivery that is given up on is written to the audit log. *Built (21 December 2026): [docs/WEBHOOKS.md](docs/WEBHOOKS.md). Replacing an address's secret in place was built on 22 December 2026 ([docs/WEBHOOKS.md](docs/WEBHOOKS.md#replacing-a-secret)). The console's Developers screen for API keys and webhooks was built on 22 December 2026.*
- **Idempotency keys** so a retried request never makes a second payment.
- **Sandbox**: a hosted testnet instance anyone can try without talking to us.

Done when: a developer who has never met us can go from an API key to a confirmed testnet payment, approved on two devices, in under an hour.

## Phase 2: make it safe for real money (Q2 2027)

Nothing here is optional before mainnet.

- **Independent security review** of the signing page, the API and the vault rules, published.
- **Fee key in a hardware security module** (AWS KMS); `server.ts` keeps refusing mainnet until it exists.
- **Ledger signing** and **Stellar Wallets Kit** on the signing page (SPIKE-3, SPIKE-7).
- **Second-person check of key codes** and the signing page recomputing every vault plan with the policy compiler.
- **Out-of-band detection**: payments or signer changes made outside StellarOS are noticed and flagged.

## Phase 3: payments that cross wallets and systems (H2 2027)

- **Payout batches** (CSV or API): many payees, one approval round.
- **Claimable balances** for payees who can't receive the asset yet.
- **Anchor connections** (SEP-24, SEP-31) through licensed partners, so a team can pay someone's local bank account; the partner holds the licence and the money in transit.
- **Path payments with the price guard**: pay in one asset, deliver another, blocked if the rate is far from the oracles.
- **Reconciliation**: every on-chain movement matched to a proposal, an invoice reference or a flag.

## Later, only after the evals in the architecture document

- **Agents as proposers**: AI agents and scripts propose within policy limits; humans approve. Agents never sign and never change signers or rules.
- **Soroban smart accounts** as vaults, alongside classic multisig.

## What could stop this

- A security failure before the review: mitigated by testnet only, and by never holding a key that can move funds.
- Developers not adopting an approval step: the Explainer and the command line are free, standalone entry points.
- Anchor partners slow to integrate: Phases 1 and 2 stand on their own without them.

Contributions are welcome on any phase; see [CONTRIBUTING.md](CONTRIBUTING.md).
