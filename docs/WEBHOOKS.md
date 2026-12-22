# Signed webhooks

A webhook is an https address of yours that the server calls when something happens to one of your organisation's payments: proposed, signed, submitted, confirmed, failed, expired. Each call carries a signature, so your server can tell it came from here and was not changed on the way.

This is the third step of the developer API in the [roadmap](../ROADMAP.md). Testnet only, like the rest of the server. Every route is in the [API reference](API.md#webhooks).

## What a webhook is not

- **It is a notice, not the truth.** Every payment event names the audit record it was read from (`audit.seq` and `audit.hash`) and the payment (`data.proposalId`). Before you act on an event (ship goods, mark an invoice paid), read the payment back with `GET /v1/orgs/{orgId}/proposals/{id}` or check the record in `GET /v1/orgs/{orgId}/audit`.
- **The signing secret is not a Stellar key.** It signs these notices and nothing else. It cannot sign a transaction, approve a payment or change a vault. Someone who steals it can send your server false notices, which is the reason for the point above.
- **An API key cannot manage webhooks.** Addresses are added and deleted from a console session by an owner or admin, so a leaked key cannot point your payment events at someone else's server.

## Adding an address

From a console session (the session cookie, sent from the console's origin), with a sign-in less than 15 minutes old:

```
POST /v1/orgs/{orgId}/webhooks
{ "url": "https://hooks.example-pay.com/stellaros", "events": ["transaction.confirmed", "transaction.failed"] }
```

Leave `events` out to receive every type. The answer holds the signing secret, `whsec_…`, **once**. The server does not store it: it is worked out again from the server's own signing key each time a request is signed, so a copy of the database holds no webhook secret. If you lose it, or it may have leaked, replace it (below).

Rules for the address:

- `https://` and a public host name. No IP address, no `localhost`, no internal names, no user name or password in the address.
- When sending, the server looks up where the name points and refuses to connect if any of its addresses is private, loopback, link-local or otherwise not on the public internet. It connects to the address it checked.
- Redirects are not followed. A `3xx` answer counts as a failure.
- An organisation can have 5 addresses.

An address hears only what happens after it was added. Deleting it (`POST …/webhooks/{id}/delete`) stops everything at once: deliveries that were waiting are marked `cancelled` and never sent. A deleted address stays in the list, but only its origin (`https://host/`) is kept; the rest of the address is erased, because a path or query can hold a token. While an address is live, owners and admins see it in full.

## Replacing a secret

```
POST /v1/orgs/{orgId}/webhooks/{id}/rotate-secret
```

From a console session with a sign-in less than 15 minutes old, as an owner or admin; never with an API key. The answer holds the new secret **once**: `{ id, secret, secretRotatedAt }`.

- **It is immediate.** Every attempt that starts after the change is signed with the new secret, including deliveries that were waiting or being retried. There is no period in which both are accepted, because the reason to replace a secret is that someone else may hold the old one. One request that was already on its way when you replaced the secret can still arrive signed with the old one, within about ten seconds.
- **While you switch, deliveries are retried, within the usual limit.** Until your server has the new secret, its signature check fails on what arrives. Answer those requests with an error status, as for any bad signature, and the server tries them again later on the usual schedule (below): 8 attempts in all over about 21 hours, counted from each delivery's first attempt. Replacing the secret does not give a delivery more attempts, so one that uses its last attempt before your server has the new secret is given up on and recorded in the audit log as `webhook.delivery_failed`.
- Each call makes another new secret. The address, its events and its delivery history stay as they are.
- The audit log records that the secret was replaced and by whom, never the secret. `GET /v1/orgs/{orgId}/webhooks` shows `secretRotatedAt`.

## The events

| Type | When |
| --- | --- |
| `proposal.created` | A payment was proposed (by a person or an API key). |
| `round.opened` | The transaction is ready and is collecting signatures. |
| `signature.added` | An approver's signature was accepted. |
| `round.submitted` | Enough signatures: the server sent the transaction, or tried to. With `"outcome": "unknown"` in `data` the server does not know yet whether it reached the network. Either way the result follows as `transaction.confirmed`, `transaction.failed`, `round.expired` or `round.stale`. |
| `transaction.confirmed` | The network applied the payment. |
| `transaction.failed` | The network included the transaction and it failed. |
| `round.failed` | The network refused the transaction when the server sent it, before including it. It comes instead of `round.submitted`, not after it. |
| `round.rejected` | An approver rejected the payment. |
| `round.cancelled` | The payment was cancelled. |
| `round.expired` | The time limit passed before the payment went through. |
| `round.stale` | The vault's sequence number was used by another transaction. |
| `webhook.test` | You asked for a test (`POST …/webhooks/{id}/test`). It has `"audit": null` and an empty `data`. |

The body is JSON:

```json
{
  "id": "evt_5f0c1b7e3a9d4c2f8e6b1a0d9c7f4e21",
  "type": "transaction.confirmed",
  "createdAt": "2026-12-22T12:00:03.000Z",
  "orgId": "…",
  "audit": { "seq": 41, "hash": "5f0c1b7e…" },
  "actor": "system:submitter",
  "data": { "proposalId": "…", "proposalState": "CONFIRMED", "txHash": "…", "ledger": 1234567 }
}
```

`data` holds only ids (`proposalId` on every payment event, `roundId` on round events), `proposalState`, the transaction hash, the ledger number, a failure `code`, `outcome` (see `round.submitted`) and, for `signature.added`, the signer's public key. It never holds an amount, a destination, a memo, a name or an email: read the payment through the API, where the caller is checked, to get those. `actor` is `person:<id>`, `apikey:<prefix>` or `system:<service>`.

Tell events apart by `type`, not by `proposalState`: the state is `FAILED_ONCHAIN` both for `transaction.failed` (included by the network, then failed) and for `round.failed` (refused before it was included: no fee paid, no sequence number used).

## Checking the signature

Every request has these headers:

| Header | Value |
| --- | --- |
| `StellarOS-Signature` | `t=<unix seconds>,v1=<hex>` |
| `StellarOS-Event-Id` | The event's `id`. The same on every retry. |
| `StellarOS-Event-Type` | The event's `type`. |
| `StellarOS-Delivery-Id` | Id of this delivery (one event to one address). |
| `StellarOS-Delivery-Attempt` | `1` for the first attempt, up to `8`. |

Header names are sent in lower case (`stellaros-signature`); read them without regard to case.

`v1` is HMAC-SHA256, keyed with your `whsec_…` secret (the whole string, prefix included), over the text `<t>.<raw request body>`. To check a request:

1. Take the **raw** body, exactly as it arrived, before any JSON parsing.
2. Compute the HMAC and compare it with `v1` in constant time.
3. Refuse the request if `t` is more than 5 minutes from your clock. This stops an old request being replayed.

In Node:

```js
import { createHmac, timingSafeEqual } from 'node:crypto';

function verify(secret, header, rawBody) {
  const parts = Object.fromEntries(header.split(',').map((p) => p.split('=')));
  const t = Number(parts.t);
  if (!Number.isSafeInteger(t) || !/^[0-9a-f]{64}$/.test(parts.v1 ?? '')) return false;
  if (Math.abs(Date.now() / 1000 - t) > 300) return false;
  const expected = createHmac('sha256', secret).update(`${t}.${rawBody}`).digest();
  return timingSafeEqual(expected, Buffer.from(parts.v1, 'hex'));
}
```

The server's own version of this check, `verifyWebhookSignature` in `apps/api/src/webhooks.ts`, is what the tests use. From TypeScript, `verifyWebhook` in the [SDK](SDK.md#verify-a-webhook) does this and returns the typed event.

## Delivery, retries and order

- Answer with any `2xx` within 5 seconds, counted from before the server looks your host name up. Only the status counts: the delivery is done when your status line and headers arrive. Do the real work after answering.
- Anything else (another status, a timeout, a connection error) is retried: up to 8 attempts over about 21 hours, with waits of at least 30 seconds, 2 minutes, 10 minutes, 30 minutes, 2 hours, 6 hours and 12 hours. While an address is failing it gets one attempt per pass of the worker, whatever number of events is waiting for it, so with a backlog the later events take longer. An attempt that was cut off because the server stopped counts as one of the 8.
- After the last attempt the delivery is marked `failed` and a `webhook.delivery_failed` record is written to your organisation's audit log. Successful deliveries are not written to the audit log; `GET …/webhooks/{id}/deliveries` shows the latest 50 deliveries with their attempts and last result. Finished deliveries are deleted 30 days after they finished.
- **An event can arrive more than once.** Use `StellarOS-Event-Id` to ignore one you have already handled.
- **Events can arrive out of order** when one is being retried. Use `audit.seq` to order them: it only grows.
- Each address gets one request at a time from a server process. Different addresses are sent to at the same time: a failing address costs the others nothing, and a slow one can delay them by up to about 10 seconds per pass.
- The answer's body is never read or stored.

## Limits of this version

- The pilot server runs on a free plan that sleeps when nobody visits it. While it sleeps nothing is sent; deliveries go out when it wakes.
- Webhooks are on only when the server has a `WEBHOOK_SIGNING_KEY` (see the top of `apps/api/src/server.ts`). Changing that key changes every address's secret.
- The console's Developers screen (owners and admins) adds, tests, deletes and lists addresses, replaces a secret and shows the latest deliveries; the same routes can be called from a console session.
- For local development, `npm run demo -w @stellaros/api` accepts `http://127.0.0.1` and `http://localhost` addresses. The production server never does.
