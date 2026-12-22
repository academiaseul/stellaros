/**
 * Checking a signed webhook request (docs/WEBHOOKS.md).
 *
 * The header `stellaros-signature` is `t=<unix seconds>,v1=<hex>`, where v1 is HMAC-SHA256, keyed
 * with the address's `whsec_…` secret, over `<t>.<raw body>`. Give this function the body exactly
 * as it arrived, as a string or bytes: a body that was parsed and written out again will not match.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { StellarOSWebhookError } from './errors.js';
import type { WebhookEvent } from './types.js';

export interface VerifyWebhookInput {
  /** The address's current signing secret, `whsec_…`: shown once when the address was added, or when its secret was last replaced. */
  secret: string;
  /** The value of the `stellaros-signature` header. */
  signature: string | string[] | undefined | null;
  /** The raw request body. */
  body: string | Uint8Array;
  /** How far the timestamp may be from your clock, in seconds. Default 300. */
  toleranceSeconds?: number;
  /** Your clock, for tests. */
  now?: Date;
}

/**
 * Returns the event when the signature is right and recent; throws `StellarOSWebhookError`
 * otherwise. Answer the request with 2xx only after this returns.
 *
 * A valid event is still a notice, not the truth: before acting on it, read the payment back
 * with `payments.get(event.data.proposalId)`.
 */
export function verifyWebhook(input: VerifyWebhookInput): WebhookEvent {
  if (!input || typeof input !== 'object') throw new StellarOSWebhookError('verifyWebhook needs { secret, signature, body }');
  const { secret, signature } = input;
  if (typeof secret !== 'string' || !secret.startsWith('whsec_') || secret.length < 20) throw new StellarOSWebhookError('the webhook secret must be the whsec_… value shown when the address was added or its secret last replaced');
  if (typeof signature !== 'string') throw new StellarOSWebhookError('missing or repeated stellaros-signature header');
  if (typeof input.body !== 'string' && !(input.body instanceof Uint8Array)) throw new StellarOSWebhookError('the body must be the raw request body, a string or bytes, not a parsed object');
  const body = typeof input.body === 'string' ? Buffer.from(input.body, 'utf8') : Buffer.from(input.body);
  const tolerance = input.toleranceSeconds ?? 300;
  const nowSeconds = Math.floor((input.now ?? new Date()).getTime() / 1000);
  // A setting that is not a number must not switch the check off.
  if (!Number.isFinite(tolerance) || tolerance < 0 || !Number.isFinite(nowSeconds)) throw new StellarOSWebhookError('toleranceSeconds must be a number of seconds, and now a valid date');

  let t: string | undefined;
  const v1: string[] = [];
  for (const part of signature.split(',')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    const k = part.slice(0, eq).trim();
    const v = part.slice(eq + 1).trim();
    if (k === 't') t = v;
    else if (k === 'v1') v1.push(v);
  }
  if (t === undefined || !/^[0-9]{1,12}$/.test(t) || !v1.length) throw new StellarOSWebhookError('malformed stellaros-signature header');

  const expected = createHmac('sha256', secret).update(`${t}.`).update(body).digest();
  const matches = v1.some((hex) => /^[0-9a-f]{64}$/.test(hex) && timingSafeEqual(expected, Buffer.from(hex, 'hex')));
  if (!matches) throw new StellarOSWebhookError('the signature does not match: wrong secret, or the body is not exactly what was sent');

  // Only now is the timestamp known to be the sender's.
  if (!(Math.abs(nowSeconds - Number(t)) <= tolerance)) throw new StellarOSWebhookError(`the request is more than ${tolerance} seconds old (or your clock is off): refused as a possible replay`);

  let event: unknown;
  try {
    event = JSON.parse(body.toString('utf8'));
  } catch {
    throw new StellarOSWebhookError('the body is not JSON');
  }
  const e = event as Partial<WebhookEvent> | null;
  if (!e || typeof e !== 'object' || typeof e.id !== 'string' || typeof e.type !== 'string' || typeof e.orgId !== 'string' || typeof e.data !== 'object' || e.data === null) throw new StellarOSWebhookError('the body is not a webhook event');
  return e as WebhookEvent;
}
