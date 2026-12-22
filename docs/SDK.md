# TypeScript SDK

`@stellaros/sdk` (in [`packages/sdk`](../packages/sdk)) is a small client for the developer API. With an [API key](API_KEYS.md) a program can propose payments, read each proposal with its plain-language explanation, list vaults, read the audit log and check its hash chain on its own machine, and verify [signed webhooks](WEBHOOKS.md).

This is the fourth step of the developer API in the [roadmap](../ROADMAP.md). Testnet only, like the server.

## What it cannot do

- **It cannot approve, sign or submit a payment.** An API key can propose and read; approvers sign on their own devices. No Stellar key ever passes through this code.
- **It is for servers.** It needs Node 22 or later, and an API key does not belong in a browser.
- **It is not on npm yet.** Use it from this repository (`packages/sdk/src`). It is TypeScript source, so run it the way this repository does, with `tsx` or a bundler; plain `node` cannot import it yet. It has no dependencies.

## Start

```ts
import { StellarOS } from '@stellaros/sdk';

const stellaros = new StellarOS({
  baseUrl: 'https://your-server.example.com', // https only; http is accepted for localhost
  apiKey: process.env.STELLAROS_API_KEY!,     // sos_test_…, from your secret store
  orgId: '…',                                 // your organisation's id
});
```

Printing or logging the client shows the key's prefix only. No error the client throws holds the key, even if something in front of the API echoes it back. A redirect is never followed, so the key is not sent on to another host; the call fails with `UNEXPECTED_RESPONSE`.

To try it on your own computer, `npm run demo -w @stellaros/api` starts a server with a made-up chain and the console at `http://127.0.0.1:8788` (sign-in links are printed to its log; no Stellar network is contacted). Sign in as an owner or admin and open **Developers**: it shows the organisation's id and creates an API key. Use `baseUrl: 'http://127.0.0.1:8788'`.

## Propose a payment and follow it

```ts
const vaults = await stellaros.vaults.list();

const payment = await stellaros.payments.propose({
  walletId: vaults[0].walletId,
  destination: 'G…',
  asset: { code: 'XLM' },          // or { code: 'USDC', issuer: 'G…' }
  amount: '12.5',                  // a decimal string, never a number
  memo: 'INV-1042',
  idempotencyKey: 'invoice-1042',  // your own id for this payment
});

for (const op of payment.explanation.operations) console.log(op.summary);
for (const w of payment.explanation.warnings) console.log(w.severity, w.message);

const done = await stellaros.payments.waitUntilFinal(payment.proposalId, {
  onChange: (p) => console.log(p.state, p.roundState),
});
if (done.state === 'CONFIRMED') console.log('paid');
```

- **`amount` is a string.** A JavaScript number is refused before anything is sent: floats cannot hold money exactly.
- **`idempotencyKey` is required**, 8 to 128 characters. Sending the same key again with the same payment, from the same API key, answers with the same proposal and never makes a second payment. The same key with a different payment or vault, or from another API key or a person, is refused with `409 IDEMPOTENCY_KEY_REUSED`. Use an id your system already has (an invoice or payout id) and store it before you call, so a crash and a retry reuse it. `newIdempotencyKey()` makes a random one when you have none.
- **One open payment per vault.** While a payment is collecting signatures on a vault, proposing another one there is refused with `409 LANE_FULL`. An API key cannot clear it: approvers finish or reject the first payment, an owner or admin cancels it in the console, or it expires (72 hours unless the server is set otherwise).
- **`memo` is at most 28 characters and at most 28 bytes**: a letter with an accent takes 2 bytes. Over 28 characters is refused with `BAD_REQUEST`; within 28 characters but over 28 bytes, with `MEMO_TOO_LONG`.
- **Proposing moves nothing.** The answer is the proposal and what its transaction would do. The payment happens only when enough approvers have signed.
- **`waitUntilFinal`** reads the proposal every 3 seconds until it is `CONFIRMED`, `FAILED_ONCHAIN`, `BLOCKED`, `REJECTED`, `EXPIRED`, `CANCELLED` or `STALE`, and returns it; check `state`. Only `CONFIRMED` means paid. `STALE` means the vault's sequence number was used by another transaction: this payment's transaction can no longer run and nothing was paid, so propose it again with a new idempotency key. A read that fails for a passing reason (no answer, a `429`, a `502`, `503` or `504`) does not end the wait; any other error does. After 10 minutes (or `timeoutMs`) it throws `StellarOSWaitTimeoutError`. That cancels nothing: people may still be signing. With webhooks you do not need to wait like this.

Other reads: `payments.get(id)`, `stellaros.openapi()`.

## List payments

```ts
// Every proposal, newest first. Pages are read as you go; stop reading and it stops asking.
for await (const p of stellaros.payments.all()) console.log(p.proposalId, p.state, p.amount, p.asset);

// Or one page at a time: 50 unless you say otherwise, at most 100.
const first = await stellaros.payments.list({ limit: 20 });
const next = await stellaros.payments.list({ limit: 20, before: first.at(-1)?.proposalId });
```

A page with fewer proposals than you asked for is the last one. A payment proposed while you are paging does not shift the pages and nothing is returned twice, because each page continues from a proposal, not from a position. Paging needs a server that has it (22 December 2026 or later); against an older one `payments.all()` stops with an error instead of repeating itself.

## Errors and retries

| Error | When |
| --- | --- |
| `StellarOSApiError` | The server answered with an error. It has `status` and `code`; the codes are in the [reference](API.md#error-codes). `UNEXPECTED_RESPONSE` means the answer was not the API's JSON, or was a redirect (usually a wrong `baseUrl`). |
| `StellarOSConnectionError` | No answer: the network failed, or the time limit passed (`timeout` is then `true`). |
| `StellarOSWaitTimeoutError` | `waitUntilFinal` gave up. |
| `StellarOSWebhookError` | A webhook request that must not be trusted. |
| `StellarOSError` | The parent of all four, and what the client throws for input it can see is wrong before sending. |

A request is sent again, up to 2 more times (`maxRetries`), after no answer, a `429`, or a `502`, `503` or `504`. That is safe for reads, and for a proposal because the idempotency key is the same each time. Other errors are never retried. The client waits as long as the answer's `Retry-After` header asks, at most 30 seconds, and otherwise about half a second, then a second. The limit is 120 requests a minute per key, and the server's `429` says how many seconds are left in that minute, so a call that meets the limit waits for the next minute (up to a minute in all) and then goes through, unless the key is over its limit again. One request may take 30 seconds (`timeoutMs`), the answer's body included; a server on a free plan that sleeps can need longer to wake.

## Check the audit log yourself

```ts
const { check, records } = await stellaros.audit.verify();
if (!check.ok) throw new Error(`audit chain broken at record ${check.brokenAt}: ${check.reason}`);
saveSomewhere({ count: check.count, head: check.head });

// Next time: read only what is new, and check that it continues the history seen before.
const next = await stellaros.audit.verify({ after: loadFromSomewhere() });
```

`audit.verify()` reads the log up to 1000 records at a time and checks it on your machine, so you do not take the server's word: each record's hash must cover its content and the hash before it, and the records read must end where the server says the chain ends. Without `after` it reads the whole log and `records` is all of it. With `after` it asks again for the record you saw last, which must still have the same hash, then reads and checks only what follows; `records` then holds only the new ones. That shows the log still continues the history you checked before: one replaced by another history, or cut short, fails. It does not read the earlier records again, so it does not show the server still stores them unchanged; `audit.verify({ after, full: true })` reads and checks the whole log again. One call reads at most 1,000,000 records (`maxRecords`); a longer log fails the check. It needs a server that pages the audit log (22 December 2026 or later) and fails the check, saying so, against one that does not.

`audit.read()` returns the whole log in one answer with the server's own check of it, and `audit.page({ after, limit })` returns one page (at most 1000 records) without that check.

What this shows and does not show:

- It shows the records you were given are consistent: none altered, none missing in the middle, all of your organisation. An answer with no list of records fails the check; it is not read as an empty log.
- On its own it cannot show that the newest records were not held back, or that the whole history was not replaced by another consistent one. Passing the `count` and `head` of an earlier check as `after` closes that gap for everything you had seen by then.
- A key limited to some vaults cannot read the audit log.

`verifyAuditChain(records, { after })` checks a whole chain you already hold, and `verifyAuditChain(newRecords, { from })` checks only a continuation of one. A reference that is not the `{ count, head }` of an earlier check fails the check too, so a lost or damaged reference is never taken for "nothing to compare".

## Verify a webhook

```ts
import { verifyWebhook, StellarOSWebhookError } from '@stellaros/sdk';

// The RAW body, exactly as it arrived (a string or bytes), not a parsed object.
app.post('/stellaros', express.raw({ type: 'application/json' }), async (req, res) => {
  let event;
  try {
    event = verifyWebhook({ secret: process.env.STELLAROS_WEBHOOK_SECRET!, signature: req.headers['stellaros-signature'], body: req.body });
  } catch (e) {
    if (e instanceof StellarOSWebhookError) return res.status(400).end();
    throw e;
  }
  res.status(200).end(); // answer first, work after

  if (event.type === 'transaction.confirmed') {
    const payment = await stellaros.payments.get(event.data.proposalId!); // read it back before acting
    if (payment.state === 'CONFIRMED') markPaid(payment.proposalId);
  }
});
```

`verifyWebhook` checks the signature against the exact bytes, refuses a timestamp more than 5 minutes from your clock, and returns the typed event. Anything else, a body that is not the raw bytes included, throws `StellarOSWebhookError`. An event can arrive more than once (`event.id` stays the same) and out of order (`event.audit.seq` only grows). Express is only the example here; the SDK does not depend on it.

## How it is tested

- `packages/sdk/test`: the client against a scripted `fetch` (what it refuses, what it sends, when it retries, that the key never leaks).
- `apps/api/test/sdk.test.ts`: the client against the real server code, with no network: a payment from proposal to confirmation, every answer's fields against the client's types (the lists are tied to the types by the compiler), the server's error codes, the rate limit, two identical proposals at the same moment, paging through proposals and the audit log, the audit check against the server's own verifier and against a server that lies, and real signed webhook deliveries.
