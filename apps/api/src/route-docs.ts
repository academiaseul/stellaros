/**
 * What the routes cannot say about themselves: what each is for, who may call it, what it answers
 * and which errors it can answer with. Keyed by "METHOD path" exactly as registered in app.ts.
 *
 * Tests (test/openapi.test.ts) fail when a registered route has no entry here, when an entry has
 * no route, and when an entry names an error code that is not in ERRORS (openapi.ts).
 */
export type AuthKind = 'public' | 'session' | 'session-only' | 'fresh-session' | 'session-or-key' | 'session-or-ticket' | 'registration-link' | 'setup-link';

export interface RouteDoc {
  group: (typeof GROUPS)[number]['id'];
  summary: string;
  description?: string;
  auth: AuthKind;
  /** For `session-or-key`: the scope an API key needs. */
  scope?: 'propose' | 'read';
  /** Which roles may call it, as a sentence. */
  roles?: string;
  headers?: { name: string; required: boolean; description: string }[];
  success: { status: number[]; description: string; fields?: Record<string, string>; list?: boolean };
  /** Error codes the route answers with, besides the ones any route can (see ERRORS). */
  errors: string[];
  /** Registered only with development authentication; left out of the reference. */
  dev?: boolean;
}

export const GROUPS = [
  { id: 'payments', title: 'Payments', description: 'Propose a payment and follow it. These are the routes a program uses with an API key.' },
  { id: 'vaults', title: 'Vaults', description: 'The multisig accounts payments leave from, and the organisation’s audit log.' },
  { id: 'signing', title: 'Signing rounds', description: 'Used by the console and the signing page. People approve here; an API key never can.' },
  { id: 'api-keys', title: 'API keys', description: 'Managed from the console by an owner or admin. A key can never create, list or revoke keys.' },
  { id: 'webhooks', title: 'Webhooks', description: 'Addresses the server tells about payments, with a signature on every request. Managed from the console by an owner or admin. How to verify a request: [WEBHOOKS.md](WEBHOOKS.md).' },
  { id: 'vault-setup', title: 'Creating a vault', description: 'The console plans a vault; the signing page funds, builds and submits its one setup transaction.' },
  { id: 'team', title: 'Team and signing keys', description: 'Members, and registering the keys they sign with.' },
  { id: 'session', title: 'Signing in', description: 'Sign-in by emailed link, for people using the console.' },
  { id: 'service', title: 'Service', description: 'Health and this reference.' },
] as const;

const SESSION = ['UNAUTHENTICATED', 'API_KEY_SCOPE', 'TICKET_SCOPE'];
const SESSION_WRITE = [...SESSION, 'BAD_ORIGIN', 'BAD_REQUEST'];
const KEY = ['UNAUTHENTICATED', 'API_KEY_SCOPE', 'TICKET_SCOPE', 'RATE_LIMITED', 'BAD_REQUEST'];
const ROLE = ['NOT_A_MEMBER', 'FORBIDDEN'];
const SETUP = ['UNAUTHENTICATED', 'API_KEY_SCOPE', 'SETUP_INVALID'];
const READERS = 'Owners, admins, approvers, preparers and viewers.';

export const ROUTE_DOCS: Record<string, RouteDoc> = {
  // ---------------------------------------------------------------------------------------------
  'POST /v1/orgs/:orgId/proposals': {
    group: 'payments',
    summary: 'Propose a payment from a vault.',
    description:
      'Builds the transaction, explains it and opens a signing round. Nothing is signed or sent: approvers sign on their own devices. Sending the same request again with the same `Idempotency-Key` never makes a second payment: it answers `201` with that proposal as it stands now. `asset` is `{"code":"XLM"}` or a code with its `issuer`.',
    auth: 'session-or-key',
    scope: 'propose',
    roles: 'Owners, admins, preparers and approvers. A key limited to some vaults can only propose from those.',
    headers: [{ name: 'Idempotency-Key', required: true, description: '8 to 128 characters, unique per payment.' }],
    success: {
      status: [201],
      description: 'The proposal. `state` is `BLOCKED` and `roundId` is `null` when the transaction could not be explained in full.',
      fields: {
        proposalId: 'Id of the proposal.',
        state: 'State of the proposal.',
        explanation: 'What the transaction does, in structured plain language.',
        explanationHash: 'Hash of the explanation, which the signing page recomputes.',
        roundId: 'Id of the signing round, or `null`.',
        roundState: 'State of that round. Only when the request repeats an earlier one.',
      },
    },
    errors: [...KEY, 'BAD_ORIGIN', ...ROLE, 'IDEMPOTENCY_KEY_REQUIRED', 'IDEMPOTENCY_KEY_REUSED', 'NOT_FOUND', 'WALLET_NOT_ACTIVE', 'INVALID_DESTINATION', 'SELF_PAYMENT', 'AMOUNT_PRECISION', 'AMOUNT_NOT_POSITIVE', 'AMOUNT_OVERFLOW', 'INVALID_ASSET', 'MEMO_TOO_LONG', 'VAULT_ACCOUNT_GONE', 'LANE_FULL'],
  },
  'GET /v1/orgs/:orgId/proposals': {
    group: 'payments',
    summary: 'List proposals, newest first.',
    description: 'One page at a time: 50 proposals unless `limit` says otherwise, at most 100. For the next page, pass the `proposalId` of the last proposal you received as `before`; a page with fewer proposals than you asked for is the last one. A key limited to some vaults sees only their proposals.',
    auth: 'session-or-key',
    scope: 'read',
    roles: READERS,
    success: {
      status: [200],
      description: 'A list of proposals.',
      list: true,
      fields: {
        proposalId: 'Id of the proposal.',
        state: 'State of the proposal.',
        createdAt: 'When it was proposed.',
        walletId: 'Id of the vault.',
        vault: 'Address of the vault.',
        amount: 'Amount as a decimal string, or `null`.',
        asset: 'Asset code, or `null`.',
        destination: 'Destination address, or `null`.',
        memo: 'Memo, or `null`.',
        roundId: 'Id of the latest signing round, or `null`.',
        roundState: 'State of that round, or `null`.',
        signatures: 'Signatures collected in that round.',
        needsMe: 'Whether the caller holds a key that has not signed an open round.',
      },
    },
    errors: [...KEY, ...ROLE, 'NOT_FOUND'],
  },
  'GET /v1/orgs/:orgId/proposals/:id': {
    group: 'payments',
    summary: 'Read one proposal with its explanation.',
    auth: 'session-or-key',
    scope: 'read',
    roles: `${READERS} A key limited to some vaults can only read their proposals.`,
    success: {
      status: [200],
      description: 'The proposal.',
      fields: {
        proposalId: 'Id of the proposal.',
        state: 'State of the proposal.',
        explanation: 'What the transaction does, in structured plain language.',
        explanationHash: 'Hash of the explanation.',
        roundId: 'Id of the latest signing round, or `null`.',
        roundState: 'State of that round, or `null`.',
      },
    },
    errors: [...KEY, ...ROLE, 'NOT_FOUND'],
  },

  // ---------------------------------------------------------------------------------------------
  'GET /v1/orgs/:orgId/wallets': {
    group: 'vaults',
    summary: 'List the organisation’s vaults.',
    description: 'Each active vault is checked again against the safety rules, on its signers as last read from the network (see `ledger`) and with each key’s holder and kind as they are now. A key limited to some vaults sees only those.',
    auth: 'session-or-key',
    scope: 'read',
    roles: READERS,
    success: {
      status: [200],
      description: 'A list of vaults.',
      list: true,
      fields: {
        walletId: 'Id of the vault.',
        purpose: '`reserve`, `operating` or `ramp_gateway`.',
        address: 'The vault’s Stellar account.',
        status: '`active`, or `read_only` when it fails the safety rules now.',
        importedStatus: 'Its status when it was added.',
        thresholds: 'The account’s low, medium and high thresholds.',
        signers: 'Its signers: key, weight and who holds each.',
        ledger: 'The ledger this state was read at.',
        findings: 'What the safety rules found.',
        unknownKeys: 'Signer keys registered to nobody.',
        reliesOnDeclared: 'Holders of cold-backup keys that were only declared hardware.',
      },
    },
    errors: [...KEY, ...ROLE],
  },
  'POST /v1/orgs/:orgId/wallets/import': {
    group: 'vaults',
    summary: 'Add an existing multisig account as a vault.',
    description: 'The account is read from the network and checked against the safety rules. A vault that fails them is added as `read_only`.',
    auth: 'session',
    roles: 'Owners and admins.',
    success: {
      status: [201],
      description: 'The vault and what the safety rules found.',
      fields: { walletId: 'Id of the vault.', status: '`active` or `read_only`.', report: 'What the safety rules found.', unknownKeys: 'Signer keys registered to nobody.' },
    },
    errors: [...SESSION_WRITE, ...ROLE, 'INVALID_ADDRESS', 'ACCOUNT_NOT_FOUND', 'ALREADY_IMPORTED'],
  },
  'GET /v1/orgs/:orgId/audit': {
    group: 'vaults',
    summary: 'Read the audit log and its hash-chain check.',
    description: 'The log covers the whole organisation, so a key limited to some vaults cannot read it.',
    auth: 'session-or-key',
    scope: 'read',
    roles: 'Owners, admins and viewers.',
    success: {
      status: [200],
      description: 'Without `after` or `limit`: every audit record, oldest first, with the result of verifying the chain. With either: one page of records and no `verification` (checking the chain takes the whole log); each record names the hash of the one before it, so a caller checks a page against the page before.',
      fields: { records: 'The records: sequence number, event, subject, actor, payload, time, hash and previous hash.', head: 'Where the chain ends: `count`, the number of records, and `head`, the hash of the last one (64 zeros for an empty log).', verification: 'Whether the hash chain verifies, and where it breaks if it does not.' },
    },
    errors: [...KEY, ...ROLE],
  },

  // ---------------------------------------------------------------------------------------------
  'POST /v1/rounds/:id/ticket': {
    group: 'signing',
    summary: 'Get a signing link for one round.',
    description: 'The console hands this link to the signing page. It lasts 15 minutes, allows one write, and dies when the person signs out.',
    auth: 'session',
    roles: 'Owners, admins and approvers. An API key is refused; any other Bearer token is ignored: the session is what counts.',
    success: { status: [200], description: 'The link.', fields: { ticket: 'The signing link.', expiresAt: 'When it expires.' } },
    errors: ['UNAUTHENTICATED', 'API_KEY_SCOPE', 'BAD_ORIGIN', 'BAD_REQUEST', 'NOT_FOUND', ...ROLE],
  },
  'GET /v1/rounds/:id': {
    group: 'signing',
    summary: 'Read a signing round: the exact transaction and its explanation.',
    description: 'The signing page decodes `txXdr` itself, recomputes the explanation and stops if its hash differs from `explanationHash`.',
    auth: 'session-or-ticket',
    roles: READERS,
    success: {
      status: [200],
      description: 'The round.',
      fields: {
        roundId: 'Id of the round.',
        state: 'State of the round.',
        network: 'The network name.',
        networkPassphrase: 'The network passphrase the transaction is for.',
        txXdr: 'The unsigned transaction.',
        txHash: 'Its hash.',
        required: 'The threshold level it needs.',
        explanation: 'What the transaction does.',
        explanationHash: 'Hash of the explanation.',
        explainContext: 'What the explanation was computed from, so it can be recomputed.',
        signedBy: 'Public keys that have signed.',
      },
    },
    errors: ['UNAUTHENTICATED', 'API_KEY_SCOPE', 'TICKET_INVALID', 'BAD_REQUEST', 'NOT_FOUND', ...ROLE],
  },
  'POST /v1/rounds/:id/signatures': {
    group: 'signing',
    summary: 'Add one signature to a round.',
    description: 'The signature is verified against the transaction and the signer’s registered key. When the signatures collected meet the vault’s threshold, the vault is read again from the network and, if they still meet it, the transaction is submitted in the same request with exactly the signatures it needs. Otherwise the round stays open or goes stale; `state` and `submission` say which.',
    auth: 'session-or-ticket',
    roles: 'Owners, admins and approvers.',
    success: {
      status: [200],
      description: 'Where the round stands.',
      fields: {
        state: 'State of the round after this signature.',
        coverage: 'How far the signatures collected so far cover the threshold.',
        submission: 'Only once the signatures meet the threshold: what the submission did. Its `state`, and `txHash`, `outcome`, `code` or `reason` when they apply.',
      },
    },
    errors: ['UNAUTHENTICATED', 'API_KEY_SCOPE', 'TICKET_INVALID', 'BAD_ORIGIN', 'BAD_REQUEST', 'NOT_FOUND', ...ROLE, 'ROUND_NOT_OPEN', 'ROUND_EXPIRED', 'KEY_NOT_YOURS', 'SIGNATURE_REJECTED'],
  },
  'POST /v1/rounds/:id/reject': {
    group: 'signing',
    summary: 'Reject a round.',
    auth: 'session-or-ticket',
    roles: 'Owners, admins and approvers.',
    success: { status: [200], description: 'The round is rejected.', fields: { state: '`rejected`.' } },
    errors: ['UNAUTHENTICATED', 'API_KEY_SCOPE', 'TICKET_INVALID', 'BAD_ORIGIN', 'BAD_REQUEST', 'NOT_FOUND', ...ROLE, 'ROUND_NOT_OPEN'],
  },
  'POST /v1/rounds/:id/cancel': {
    group: 'signing',
    summary: 'Cancel an open round.',
    description: 'Signatures already given are kept in the record.',
    auth: 'session',
    roles: 'Owners and admins.',
    success: { status: [200], description: 'The round is cancelled.', fields: { state: '`cancelled`.' } },
    errors: [...SESSION_WRITE, 'NOT_FOUND', ...ROLE, 'ROUND_NOT_OPEN'],
  },

  // ---------------------------------------------------------------------------------------------
  'GET /v1/orgs/:orgId/api-keys': {
    group: 'api-keys',
    summary: 'List the organisation’s API keys.',
    description: 'Never the key itself. Revoked keys are included.',
    auth: 'session-only',
    roles: 'Owners and admins.',
    success: {
      status: [200],
      description: 'A list of keys, newest first.',
      list: true,
      fields: {
        id: 'Id of the key.',
        prefix: 'The 8 characters that identify it, as shown in the audit log.',
        name: 'Its name.',
        scopes: '`propose`, `read` or both.',
        walletIds: 'The vaults it is limited to, or `null` for every vault.',
        createdBy: 'The person who created it, and for whom it acts.',
        createdAt: 'When it was created.',
        lastUsedAt: 'When it was last used, to the minute, or `null`.',
        revokedAt: 'When it was revoked, or `null`.',
      },
    },
    errors: ['UNAUTHENTICATED', 'API_KEY_SCOPE', 'BAD_REQUEST', ...ROLE],
  },
  'POST /v1/orgs/:orgId/api-keys': {
    group: 'api-keys',
    summary: 'Create an API key.',
    description: 'The answer holds the key once. Only its SHA-256 hash is stored.',
    auth: 'fresh-session',
    roles: 'Owners and admins.',
    success: {
      status: [201],
      description: 'The new key.',
      fields: { id: 'Id of the key.', prefix: 'The 8 characters that identify it.', name: 'Its name.', scopes: 'Its scopes.', walletIds: 'The vaults it is limited to, or `null`.', createdAt: 'When it was created.', key: 'The key itself, `sos_test_…`. Shown this once.' },
    },
    errors: ['UNAUTHENTICATED', 'API_KEY_SCOPE', 'BAD_ORIGIN', 'BAD_REQUEST', 'STEP_UP_REQUIRED', ...ROLE, 'BAD_NAME', 'BAD_WALLETS', 'TOO_MANY_API_KEYS'],
  },
  'POST /v1/orgs/:orgId/api-keys/:id/revoke': {
    group: 'api-keys',
    summary: 'Revoke an API key.',
    description: 'It stops working at once. Revoking a revoked key changes nothing.',
    auth: 'session-only',
    roles: 'Owners and admins.',
    success: { status: [200], description: 'The key is revoked.', fields: { id: 'Id of the key.', revokedAt: 'When it was revoked.' } },
    errors: ['UNAUTHENTICATED', 'API_KEY_SCOPE', 'BAD_ORIGIN', 'BAD_REQUEST', ...ROLE, 'NOT_FOUND'],
  },

  // ---------------------------------------------------------------------------------------------
  'GET /v1/orgs/:orgId/webhooks': {
    group: 'webhooks',
    summary: 'List the organisation’s webhook addresses.',
    description: 'Never a signing secret. Deleted addresses are included, with only the origin of their address.',
    auth: 'session-only',
    roles: 'Owners and admins.',
    success: {
      status: [200],
      description: 'A list of addresses, newest first.',
      list: true,
      fields: { id: 'Id of the address.', url: 'The address; for a deleted one, only its origin.', events: 'The event types it receives, or `null` for every type.', createdBy: 'The person who added it.', createdAt: 'When it was added.', deletedAt: 'When it was deleted, or `null`.', secretRotatedAt: 'When its signing secret was last replaced, or `null` if it still has its first one.' },
    },
    errors: ['UNAUTHENTICATED', 'API_KEY_SCOPE', 'BAD_REQUEST', ...ROLE],
  },
  'POST /v1/orgs/:orgId/webhooks': {
    group: 'webhooks',
    summary: 'Add a webhook address.',
    description:
      'The answer holds the signing secret once; the server does not store it. The address hears only what happens from now on. `events` lists the event types wanted, or is left out for all: `proposal.created`, `round.opened`, `signature.added`, `round.submitted`, `round.failed`, `round.rejected`, `round.cancelled`, `round.expired`, `round.stale`, `transaction.confirmed`, `transaction.failed`.',
    auth: 'fresh-session',
    roles: 'Owners and admins.',
    success: {
      status: [201],
      description: 'The new address and its signing secret.',
      fields: { id: 'Id of the address.', url: 'The address.', events: 'The event types it receives, or `null`.', createdAt: 'When it was added.', secret: 'The signing secret, `whsec_…`. Shown this once.' },
    },
    errors: ['UNAUTHENTICATED', 'API_KEY_SCOPE', 'BAD_ORIGIN', 'BAD_REQUEST', 'STEP_UP_REQUIRED', ...ROLE, 'BAD_URL', 'BAD_EVENTS', 'TOO_MANY_WEBHOOKS'],
  },
  'POST /v1/orgs/:orgId/webhooks/:id/delete': {
    group: 'webhooks',
    summary: 'Delete a webhook address.',
    description: 'Nothing more is sent to it: deliveries still waiting are marked `cancelled`. Only the origin of the address is kept. Deleting a deleted address changes nothing.',
    auth: 'session-only',
    roles: 'Owners and admins.',
    success: { status: [200], description: 'The address is deleted.', fields: { id: 'Id of the address.', deletedAt: 'When it was deleted.' } },
    errors: ['UNAUTHENTICATED', 'API_KEY_SCOPE', 'BAD_ORIGIN', 'BAD_REQUEST', ...ROLE, 'NOT_FOUND'],
  },
  'POST /v1/orgs/:orgId/webhooks/:id/rotate-secret': {
    group: 'webhooks',
    summary: 'Replace a webhook address’s signing secret.',
    description:
      'For a secret that may have leaked. The answer holds the new secret once; the server does not store it. The change is immediate: every attempt that starts after it is signed with the new secret, deliveries still waiting or being retried included; a request already on its way can still arrive signed with the old one. Until your server has the new secret it will refuse what arrives; answer those requests with an error status and they are tried again within the usual 8 attempts, which replacing the secret does not extend. Each call makes another new secret.',
    auth: 'fresh-session',
    roles: 'Owners and admins.',
    success: { status: [200], description: 'The address has a new signing secret.', fields: { id: 'Id of the address.', secret: 'The new signing secret, `whsec_…`. Shown this once.', secretRotatedAt: 'When it was replaced.' } },
    errors: ['UNAUTHENTICATED', 'API_KEY_SCOPE', 'BAD_ORIGIN', 'BAD_REQUEST', 'STEP_UP_REQUIRED', ...ROLE, 'NOT_FOUND'],
  },
  'POST /v1/orgs/:orgId/webhooks/:id/test': {
    group: 'webhooks',
    summary: 'Send a test event to a webhook address.',
    description: 'Queues one `webhook.test` event, signed like any other. While one is still waiting, asking again answers that one.',
    auth: 'session-only',
    roles: 'Owners and admins.',
    success: { status: [202], description: 'The test is queued.', fields: { deliveryId: 'Id of the delivery.', eventId: 'Id of the test event.' } },
    errors: ['UNAUTHENTICATED', 'API_KEY_SCOPE', 'BAD_ORIGIN', 'BAD_REQUEST', ...ROLE, 'NOT_FOUND'],
  },
  'GET /v1/orgs/:orgId/webhooks/:id/deliveries': {
    group: 'webhooks',
    summary: 'List the latest deliveries to a webhook address.',
    description: 'The latest 50, newest first, for a live or a deleted address. A delivery is tried up to 8 times over about 21 hours. Finished deliveries are deleted 30 days after they finished.',
    auth: 'session-only',
    roles: 'Owners and admins.',
    success: {
      status: [200],
      description: 'A list of deliveries.',
      list: true,
      fields: {
        id: 'Id of the delivery.',
        eventId: 'Id of the event.',
        eventType: 'Type of the event.',
        status: '`pending`, `delivered`, `failed` (given up on) or `cancelled` (the address was deleted).',
        attempts: 'Attempts made so far.',
        lastStatus: 'HTTP status of the last attempt, or `null`.',
        lastError: 'A short code for why the last attempt failed, or `null`.',
        createdAt: 'When the event was queued.',
        deliveredAt: 'When it was delivered, or `null`.',
        nextAttemptAt: 'When the next attempt is due, or `null`.',
      },
    },
    errors: ['UNAUTHENTICATED', 'API_KEY_SCOPE', 'BAD_REQUEST', ...ROLE, 'NOT_FOUND'],
  },

  // ---------------------------------------------------------------------------------------------
  'POST /v1/orgs/:orgId/vaults/plan': {
    group: 'vault-setup',
    summary: 'Work out a vault’s signer setup from its members.',
    description: 'Computes weights and thresholds that keep the safety rules for the keys listed. Stores nothing.',
    auth: 'session',
    roles: 'Owners and admins.',
    success: {
      status: [200],
      description: 'The plan.',
      fields: { signers: 'Each key with its holder, role, device and weight.', thresholds: 'Low, medium and high thresholds.', tier: 'The shape of the setup.', summary: 'The plan in plain sentences.' },
    },
    errors: [...SESSION_WRITE, 'FORBIDDEN', 'KEY_NOT_REGISTERED', 'DUPLICATE_KEY', 'PLAN_IMPOSSIBLE'],
  },
  'POST /v1/orgs/:orgId/vaults/setup': {
    group: 'vault-setup',
    summary: 'Start creating a vault and get its setup link.',
    description: 'The same checks as the plan. The link lasts 30 minutes and is handed to the signing page.',
    auth: 'session',
    roles: 'Owners and admins.',
    success: { status: [201], description: 'The setup link and the plan.', fields: { ticket: 'The setup link. Shown once.', expiresAt: 'When it expires.', plan: 'The plan, as `vaults/plan` answers it.' } },
    errors: [...SESSION_WRITE, 'FORBIDDEN', 'KEY_NOT_REGISTERED', 'DUPLICATE_KEY', 'PLAN_IMPOSSIBLE'],
  },
  'GET /v1/vault-setup': {
    group: 'vault-setup',
    summary: 'Read a vault setup.',
    auth: 'setup-link',
    success: {
      status: [200],
      description: 'The setup.',
      fields: { purpose: 'What the vault is for.', plan: 'The plan.', network: 'The network name.', newAccount: 'The new account, once funded, or `null`.', completed: 'Whether the vault exists.', walletId: 'Id of the vault once it exists, or `null`.' },
    },
    errors: [...SETUP],
  },
  'POST /v1/vault-setup/fund': {
    group: 'vault-setup',
    summary: 'Fund the new vault account with test XLM.',
    description: 'Testnet only. The key is generated on the signing page and used once, to sign the setup transaction that removes it as a signer.',
    auth: 'setup-link',
    success: { status: [200], description: 'The account is funded.', fields: { funded: '`true`.' } },
    errors: [...SETUP, 'BAD_REQUEST', 'NOT_TESTNET', 'INVALID_KEY', 'ALREADY_DONE', 'FUNDING_FAILED'],
  },
  'POST /v1/vault-setup/build': {
    group: 'vault-setup',
    summary: 'Build and explain the one setup transaction.',
    description: 'It sets the planned signers, weights and thresholds on the new account. The plan is checked again against the safety rules first.',
    auth: 'setup-link',
    success: {
      status: [200],
      description: 'The unsigned transaction and its explanation.',
      fields: { txXdr: 'The unsigned transaction.', txHash: 'Its hash.', network: 'The network name.', networkPassphrase: 'The network passphrase.', explanation: 'What the transaction does.', explanationHash: 'Hash of the explanation.', explainContext: 'What the explanation was computed from.' },
    },
    errors: [...SETUP, 'BAD_REQUEST', 'NOT_FUNDED', 'ALREADY_DONE', 'ACCOUNT_NOT_READY', 'NOT_FRESH', 'PLAN_INVALID', 'SETUP_CHANGED'],
  },
  'POST /v1/vault-setup/submit': {
    group: 'vault-setup',
    summary: 'Submit the signed setup transaction and add the vault.',
    description: 'The transaction must be the one that was built, with exactly one signature, from the new account. Safe to send again: an applied transaction is not submitted twice.',
    auth: 'setup-link',
    success: { status: [200], description: 'The vault.', fields: { walletId: 'Id of the vault.', status: '`active` or `read_only`.', address: 'The vault’s Stellar account.' } },
    errors: [...SETUP, 'BAD_REQUEST', 'NOT_BUILT', 'XDR_INVALID', 'TX_CHANGED', 'SIGNATURE_INVALID', 'SETUP_FAILED', 'SUBMIT_REJECTED', 'SETUP_PENDING', ...ROLE, 'ACCOUNT_NOT_FOUND', 'ALREADY_IMPORTED', 'SETUP_NOT_APPLIED', 'ALREADY_DONE'],
  },

  // ---------------------------------------------------------------------------------------------
  'GET /v1/me': {
    group: 'team',
    summary: 'Who is signed in, and their organisations.',
    auth: 'session',
    success: {
      status: [200],
      description: 'The person.',
      fields: { personId: 'Id of the person.', displayName: 'Their name.', email: 'Their email, or `null`.', orgs: 'Their organisations: `orgId`, `name`, `role` and `network`.', keyAlertsEmailed: 'Whether this server really emails new-key alerts.' },
    },
    errors: [...SESSION],
  },
  'GET /v1/orgs/:orgId/members': {
    group: 'team',
    summary: 'List the organisation’s members and their signing keys.',
    auth: 'session',
    roles: READERS,
    success: {
      status: [200],
      description: 'A list of members.',
      list: true,
      fields: { personId: 'Id of the person.', displayName: 'Their name.', email: 'Their email, or `null`.', role: 'Their role.', signingKeys: 'Their public keys.', keys: 'Each key with its code, device class and when it was registered.' },
    },
    errors: [...SESSION, 'BAD_REQUEST', ...ROLE],
  },
  'POST /v1/orgs/:orgId/members': {
    group: 'team',
    summary: 'Add a member.',
    description: 'Adding an owner, admin or approver needs a sign-in less than 15 minutes old, because those roles can hold a signing key. Only an owner can add an owner.',
    auth: 'session',
    roles: 'Owners and admins.',
    success: { status: [201], description: 'The member.', fields: { personId: 'Id of the person.', email: 'Their email.', role: 'Their role.' } },
    errors: [...SESSION_WRITE, 'STEP_UP_REQUIRED', ...ROLE, 'INVALID_EMAIL', 'ALREADY_MEMBER'],
  },
  'POST /v1/orgs/:orgId/key-registration/ticket': {
    group: 'team',
    summary: 'Get a one-time link to register a signing key.',
    description: 'The console hands this link to the signing page. It lasts 15 minutes and dies when the person signs out. At most 5 links an hour and 5 keys per person.',
    auth: 'fresh-session',
    roles: 'Owners, admins and approvers.',
    success: { status: [201], description: 'The link.', fields: { ticket: 'The registration link.', expiresAt: 'When it expires.' } },
    errors: ['UNAUTHENTICATED', 'API_KEY_SCOPE', 'TICKET_SCOPE', 'BAD_ORIGIN', 'BAD_REQUEST', 'STEP_UP_REQUIRED', 'NETWORK_UNSUPPORTED', ...ROLE, 'KEY_LIMIT', 'RATE_LIMITED'],
  },
  'GET /v1/key-registration': {
    group: 'team',
    summary: 'Read what a registration link is for.',
    description: 'Does not use the link up.',
    auth: 'registration-link',
    success: {
      status: [200],
      description: 'Who the link is for and what to sign.',
      fields: {
        displayName: 'The person’s name.',
        email: 'Their email, or `null`.',
        orgName: 'The organisation.',
        personId: 'Id of the person.',
        network: 'The network name.',
        nonce: 'A value to include in the signed message.',
        expiresAt: 'When the link expires.',
        existingKeys: 'Keys the person already has.',
        declaredHardwareAllowed: 'Whether this server accepts declared hardware keys.',
      },
    },
    errors: ['UNAUTHENTICATED', 'API_KEY_SCOPE', 'REGISTRATION_INVALID', 'NETWORK_UNSUPPORTED', ...ROLE],
  },
  'POST /v1/key-registration': {
    group: 'team',
    summary: 'Register a signing key with a proof that the person holds it.',
    description: '`proof` is a signature, by the key, over a message built on the signing page that names the network, the person, the key, its kind and the link. Uses the link up. `201` for a new key, `200` when the person already had it.',
    auth: 'registration-link',
    success: {
      status: [201, 200],
      description: 'The key as stored.',
      fields: { status: '`registered` or `already_registered`.', publicKey: 'The key.', code: 'Its 16-character key code.', deviceClass: 'The kind of key.', declared: 'Whether it was declared hardware.', alertsEmailed: 'Whether alert emails were really sent.' },
    },
    errors: ['UNAUTHENTICATED', 'API_KEY_SCOPE', 'BAD_REQUEST', 'SECRET_KEY', 'INVALID_KEY', 'NETWORK_UNSUPPORTED', 'REGISTRATION_INVALID', ...ROLE, 'DECLARED_HARDWARE_IN_APP', 'DECLARED_HARDWARE_OFF', 'BAD_PROOF', 'KEY_TAKEN', 'KEY_LIMIT'],
  },

  // ---------------------------------------------------------------------------------------------
  'POST /v1/auth/magic-link': {
    group: 'session',
    summary: 'Email a sign-in link.',
    description: 'The answer and its timing are the same whether or not the address belongs to a member.',
    auth: 'public',
    success: { status: [202], description: 'Accepted.', fields: { status: 'A sentence saying a link is on its way if the address belongs to a member.' } },
    errors: ['BAD_REQUEST'],
  },
  'POST /v1/auth/verify': {
    group: 'session',
    summary: 'Exchange a sign-in link for a console session.',
    description: 'Sets the `sos_session` cookie (HttpOnly, SameSite=Strict) for 12 hours. The link works once, for 15 minutes. The request must come from the console’s origin.',
    auth: 'public',
    success: { status: [200], description: 'The session.', fields: { personId: 'Id of the person.', expiresAt: 'When the session expires.' } },
    errors: ['BAD_REQUEST', 'BAD_ORIGIN', 'INVALID_LINK'],
  },
  'POST /v1/auth/logout': {
    group: 'session',
    summary: 'Sign out.',
    description: 'Ends the session of the `sos_session` cookie, if one is sent, and with it every signing or registration link handed out from that session.',
    auth: 'public',
    success: { status: [200], description: 'Signed out.', fields: { ok: '`true`.' } },
    errors: ['API_KEY_SCOPE', 'BAD_REQUEST'],
  },

  // ---------------------------------------------------------------------------------------------
  'GET /healthz': {
    group: 'service',
    summary: 'Whether the server is up.',
    auth: 'public',
    success: { status: [200], description: 'Up.', fields: { ok: '`true`.' } },
    errors: [],
  },
  'GET /v1/openapi.json': {
    group: 'service',
    summary: 'This reference, as an OpenAPI 3.1 document.',
    description: 'Built from the routes this server registered, so it describes this server.',
    auth: 'public',
    success: { status: [200], description: 'The document.' },
    errors: [],
  },

  // ---------------------------------------------------------------------------------------------
  // Development only: registered with development authentication, never in production.
  'POST /v1/dev/orgs': { group: 'service', summary: 'Create an organisation (development).', auth: 'public', success: { status: [201], description: '' }, errors: [], dev: true },
  'POST /v1/signing-keys': { group: 'service', summary: 'Register a signing key without a link (development).', auth: 'session', success: { status: [201, 200], description: '' }, errors: [], dev: true },
  'POST /v1/rounds/:id/confirm': { group: 'service', summary: 'Confirm a round (development).', auth: 'session', success: { status: [200], description: '' }, errors: [], dev: true },
};
