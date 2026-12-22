# API keys

An API key lets a program (a billing system, a payout script, an agent) **propose payments and read** for one organisation. People still approve every payment on their own devices.

Status: testnet only, like the rest of the project. Keys start with `sos_test_`.

## What a key can and cannot do

| A key can | A key can never |
| --- | --- |
| propose a payment (scope `propose`) | sign, reject or cancel a signing round |
| read proposals, vaults and the audit log (scope `read`) | get a signing ticket or register a signing key |
| be limited to some vaults | create or import a vault, or change signers |
| | invite members, or create, list or revoke API keys |
| | reach another organisation |

This follows the project's third invariant, *login is not signing*. A route accepts a key only if it names a scope for it; every other route that needs a caller refuses keys with `403 API_KEY_SCOPE`. A leaked key can fill the inbox with proposals; it cannot move money. Fields in a request body can never set the organisation, the person or the key a request acts for: those come only from the URL and the key.

A key acts for the owner or admin who created it. It stops working at once when it is revoked, and when that person is no longer an owner or admin.

## Creating a key

From a console session (owner or admin, signed in less than 15 minutes ago):

```
POST /v1/orgs/{orgId}/api-keys
{ "name": "billing", "scopes": ["propose", "read"], "walletIds": ["<vault id>"] }
```

`walletIds` is optional: leave it out for every vault. The answer holds the key **once**:

```
201 { "id": "…", "prefix": "3fa9c1d2", "key": "sos_test_3fa9c1d2_…", "scopes": ["propose","read"], "walletIds": null }
```

Only a SHA-256 hash of the key is stored. If you lose it, revoke it and create another. An organisation can have 10 active keys.

- `GET /v1/orgs/{orgId}/api-keys` lists them (never the key itself), with `lastUsedAt` to the minute.
- `POST /v1/orgs/{orgId}/api-keys/{id}/revoke` revokes one.

Creating and revoking are in the audit log (`api_key.created`, `api_key.revoked`).

## Using a key

Send it as a Bearer token.

```sh
curl -X POST https://<api>/v1/orgs/$ORG/proposals \
  -H "Authorization: Bearer $STELLAROS_API_KEY" \
  -H "Idempotency-Key: invoice-0042" \
  -H "Content-Type: application/json" \
  -d '{"walletId":"<vault id>","destination":"G…","asset":{"code":"XLM"},"amount":"3","memo":"INV-42"}'
```

- **`Idempotency-Key` is required** (8 to 128 characters). Sending the same request again with the same API key returns the same proposal; it never makes a second payment. An `Idempotency-Key` already used for another payment or vault, by another API key or by a person answers `409 IDEMPOTENCY_KEY_REUSED` and shows nothing of that proposal.
- Amounts are decimal strings, never numbers.
- The answer has `proposalId`, `state`, the plain-language `explanation` and `roundId`. Approvers then sign in the console.

Routes that accept a key:

| Route | Scope |
| --- | --- |
| `POST /v1/orgs/{orgId}/proposals` | `propose` |
| `GET /v1/orgs/{orgId}/proposals` (a page at a time: `limit`, `before`) and `/proposals/{id}` | `read` |
| `GET /v1/orgs/{orgId}/wallets` | `read` |
| `GET /v1/orgs/{orgId}/audit` (whole, or a page at a time: `after`, `limit`) | `read` (not for a key limited to some vaults: the log covers the whole organisation) |

In the audit log, a proposal made with a key has the actor `apikey:<prefix>` and names the person the key acts for (`onBehalfOf`).

## Errors

| Status | Code | Meaning |
| --- | --- | --- |
| 401 | `UNAUTHENTICATED` | the key is unknown, malformed or revoked |
| 403 | `API_KEY_SCOPE` | the key lacks the scope, is for another organisation or vault, the route never accepts keys, or its creator lost the role |
| 409 | `IDEMPOTENCY_KEY_REUSED` | the `Idempotency-Key` belongs to another request |
| 429 | `RATE_LIMITED` | more than 120 requests in one clock minute with this key (refused requests count too). The `Retry-After` header gives the seconds left in that minute. |

Every route, its request fields and every error code: [API.md](API.md), and the same as an OpenAPI 3.1 document in [openapi.json](openapi.json).

## In the console, and related guides

Keys are created, listed and revoked on the console's Developers screen (owners and admins), which calls the routes above. To be told when a payment moves instead of asking, see [signed webhooks](WEBHOOKS.md). From TypeScript, the [SDK](SDK.md) wraps all of this.
