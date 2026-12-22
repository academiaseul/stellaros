/**
 * The event types a webhook address can ask for: the audit log's own names for what happens to a
 * payment. The server's list is WEBHOOK_EVENTS in apps/api/src/webhooks.ts; a test keeps the two equal.
 */
export const WEBHOOK_EVENT_NAMES = ['proposal.created', 'round.opened', 'signature.added', 'round.submitted', 'round.failed', 'round.rejected', 'round.cancelled', 'round.expired', 'round.stale', 'transaction.confirmed', 'transaction.failed'] as const;
