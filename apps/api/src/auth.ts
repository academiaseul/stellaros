/**
 * Authentication for the testnet pilot (ADR 019): email magic links → session cookie; per-round
 * signing tickets for the separate signing origin. Login is never signing (trust invariant T3).
 *
 * - Tokens are 32 random bytes (base64url). Only SHA-256 hashes are stored.
 * - Requesting a link never reveals whether the email exists (always "sent if registered"), not
 *   even through timing: the lookup and the email run in the background.
 * - Links are single-use and expire after 15 minutes; at most 5 per person per hour.
 * - Sessions last 12 hours; signing tickets 15 minutes, one round only, and only while the console
 *   session that issued them is live. A ticket allows one write (a signature or a rejection).
 */
import { createHash, randomBytes } from 'node:crypto';
import type { Db } from '@stellaros/db';
import { ServiceError } from './service.js';

export interface Mailer {
  /**
   * Whether this mailer really sends email. False for the log mailer (ConsoleMailer, also used in
   * production with ALLOW_LOG_MAILER=1): callers must then not tell people that an email is on its way.
   */
  readonly emails: boolean;
  sendLoginLink(to: string, link: string): Promise<void>;
  /** A plain-text notice with no link or token in it (e.g. "a new signing key was registered"). */
  sendNotice(to: string, subject: string, text: string): Promise<void>;
}

/**
 * Log mailer (development, and production with ALLOW_LOG_MAILER=1): prints sign-in links and notices
 * in full to the server log instead of sending email.
 */
export class ConsoleMailer implements Mailer {
  readonly emails = false;
  readonly sent: { to: string; link: string }[] = [];
  readonly notices: { to: string; subject: string; text: string }[] = [];
  async sendLoginLink(to: string, link: string) {
    this.sent.push({ to, link });
    console.log(`[dev mailer] login link for ${to}: ${link}`);
  }
  async sendNotice(to: string, subject: string, text: string) {
    this.notices.push({ to, subject, text });
    console.log(`[dev mailer] notice for ${to} (not emailed): ${subject}\n${text}`);
  }
}

/**
 * Resend (https://resend.com) mailer. Used only when RESEND_API_KEY and MAIL_FROM are configured.
 * A request that takes longer than `timeoutMs` (10 s) is aborted, so a hung provider cannot pile up
 * open connections.
 */
export class ResendMailer implements Mailer {
  readonly emails = true;
  constructor(
    private readonly apiKey: string,
    private readonly from: string,
    private readonly timeoutMs = 10_000,
  ) {}
  async sendLoginLink(to: string, link: string) {
    await this.send(to, 'Your sign-in link', `Sign in to the treasury console:\n\n${link}\n\nThis link works once and expires in 15 minutes. If you did not ask for it, ignore this email.`);
  }
  async sendNotice(to: string, subject: string, text: string) {
    await this.send(to, subject, text);
  }
  private async send(to: string, subject: string, text: string) {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      signal: AbortSignal.timeout(this.timeoutMs),
      headers: { Authorization: `Bearer ${this.apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: this.from, to: [to], subject, text }),
    });
    if (!res.ok) throw new Error(`mail provider returned ${res.status}`);
  }
}

const LINK_TTL_MS = 15 * 60_000;
const SESSION_TTL_MS = 12 * 3600_000;
const TICKET_TTL_MS = 15 * 60_000;
const MAX_LINKS_PER_HOUR = 5;
/** Sign-in requests still running in the background; beyond this, new ones are dropped (and logged). */
const MAX_PENDING_LINKS = 100;
/** At most one "dropped" log line per this many milliseconds (with a count), so a flood cannot fill the log. */
const DROP_LOG_EVERY_MS = 60_000;

export const hashToken = (t: string) => createHash('sha256').update(t).digest('hex');
const newToken = () => randomBytes(32).toString('base64url');

export class AuthError extends Error {
  constructor(
    readonly code: 'INVALID_LINK' | 'UNAUTHENTICATED' | 'STEP_UP_REQUIRED' | 'TICKET_INVALID',
    message: string,
  ) {
    super(message);
    this.name = 'AuthError';
  }
}

/** Error text for logs, with `secret` (a raw token) cut out in case a mailer echoed the link. */
const errorText = (e: unknown, secret?: string) => {
  const text = e instanceof Error ? e.message : String(e);
  return secret ? text.split(secret).join('[token]') : text;
};

/**
 * The service refused the request (bad signature, wrong state, wrong role…) without writing anything
 * on the person's behalf, so the signing ticket is given back. Anything else (a crash, a database or
 * network failure) keeps the ticket used, because the write may have happened. Once a signature is
 * stored the kernel no longer refuses (submission problems come back as a state, not a
 * ServiceError), so a ticket is never given back after its write.
 */
const isRefusal = (e: unknown) => e instanceof AuthError || (e instanceof ServiceError && e.status < 500);

export class AuthService {
  private readonly pending = new Set<Promise<void>>();
  /** Addresses whose sign-in request is running now; a repeat in the meantime is ignored. */
  private readonly inFlight = new Set<string>();
  private dropped = 0;
  private lastDropLog = -Infinity;

  constructor(
    private readonly db: Db,
    private readonly mailer: Mailer,
    private readonly opts: { consoleOrigin: string; now?: () => Date; log?: (message: string) => void },
  ) {}

  private now() {
    return (this.opts.now ?? (() => new Date()))();
  }

  private log(message: string) {
    (this.opts.log ?? ((m: string) => console.error(m)))(message);
  }

  /**
   * Ask for a sign-in link. Returns at once and the same way whether or not the email belongs to a
   * member: the lookup, the rate limit and the email all run in the background, so neither the
   * extra work for a member nor a slow or failing mail provider shows in the answer or its timing.
   * Failures are logged without the link or its token. The returned promise never rejects; the API
   * does not wait for it (tests and shutdown use `settled()`).
   *
   * A request for an address whose request is still running is ignored before any database work
   * (the running one sends the link), so a flood of requests for one address costs one lookup at a
   * time: it cannot queue up database connections, crowd out other people's requests, or show
   * through the server's load whether the address is a member's.
   */
  requestLink(email: string): Promise<void> {
    const normalised = email.trim().toLowerCase();
    if (normalised.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalised)) return Promise.resolve();
    if (this.inFlight.has(normalised)) return Promise.resolve();
    if (this.pending.size >= MAX_PENDING_LINKS) {
      this.noteDropped();
      return Promise.resolve();
    }
    this.inFlight.add(normalised);
    const job: Promise<void> = this.sendLink(normalised)
      .catch((e: unknown) => this.log(`sign-in link request failed: ${errorText(e)}`))
      .finally(() => {
        this.pending.delete(job);
        this.inFlight.delete(normalised);
      });
    this.pending.add(job);
    return job;
  }

  /** Wait for every sign-in request still running in the background. */
  async settled(): Promise<void> {
    while (this.pending.size) await Promise.all([...this.pending]);
  }

  private noteDropped() {
    this.dropped++;
    const now = this.now().getTime();
    if (now - this.lastDropLog < DROP_LOG_EVERY_MS) return;
    this.log(`sign-in link requests dropped: ${this.dropped} (too many still in progress)`);
    this.dropped = 0;
    this.lastDropLog = now;
  }

  private async sendLink(normalised: string): Promise<void> {
    const person = (await this.db.query<{ id: string }>('SELECT id FROM persons WHERE lower(email) = $1', [normalised])).rows[0];
    if (!person) return;
    const token = newToken();
    // Rate limit and insert in one step, under the person row lock, so parallel requests (from
    // several API instances) cannot each count below the limit and all insert. SKIP LOCKED: if
    // another request for this person holds the lock, this one sends nothing rather than wait for
    // it (waiting would hold a pool connection). NO KEY UPDATE does not block inserts that refer
    // to the person (sessions, tickets, signatures).
    const issued = await this.db.tx(async (t) => {
      const locked = await t.query('SELECT id FROM persons WHERE id = $1 FOR NO KEY UPDATE SKIP LOCKED', [person.id]);
      if (!locked.rows.length) return false;
      const r = await t.query(
        `INSERT INTO login_tokens (token_hash, person_id, expires_at, created_at)
         SELECT $1::text, $2::uuid, $3::timestamptz, $4::timestamptz
          WHERE (SELECT count(*) FROM login_tokens WHERE person_id = $2::uuid AND created_at > $5::timestamptz) < $6::int
         RETURNING token_hash`,
        [hashToken(token), person.id, new Date(this.now().getTime() + LINK_TTL_MS).toISOString(), this.now().toISOString(), new Date(this.now().getTime() - 3600_000).toISOString(), MAX_LINKS_PER_HOUR],
      );
      return r.rows.length > 0;
    });
    if (!issued) return;
    // The token travels in the URL fragment (#), which browsers never send to servers or put in logs.
    try {
      await this.mailer.sendLoginLink(normalised, `${this.opts.consoleOrigin}/login#token=${token}`);
    } catch (e) {
      this.log(`sign-in email to person ${person.id} failed: ${errorText(e, token)}`);
    }
  }

  /** Exchange a link token for a session token (single use). */
  async verifyLink(token: string): Promise<{ sessionToken: string; personId: string; expiresAt: string }> {
    const h = hashToken(token);
    return this.db.tx(async (t) => {
      const row = (await t.query<{ person_id: string; expires_at: string | Date; used_at: string | null }>('SELECT person_id, expires_at, used_at FROM login_tokens WHERE token_hash = $1 FOR UPDATE', [h])).rows[0];
      if (!row || row.used_at || new Date(row.expires_at).getTime() < this.now().getTime()) throw new AuthError('INVALID_LINK', 'this sign-in link is invalid, used or expired; request a new one');
      await t.query('UPDATE login_tokens SET used_at = $2 WHERE token_hash = $1', [h, this.now().toISOString()]);
      const sessionToken = newToken();
      const expiresAt = new Date(this.now().getTime() + SESSION_TTL_MS).toISOString();
      await t.query('INSERT INTO sessions (token_hash, person_id, expires_at, last_auth_at, created_at) VALUES ($1, $2, $3, $4, $4)', [hashToken(sessionToken), row.person_id, expiresAt, this.now().toISOString()]);
      return { sessionToken, personId: row.person_id, expiresAt };
    });
  }

  async resolveSession(sessionToken: string | undefined, opts: { stepUpWithinMs?: number } = {}): Promise<string> {
    if (!sessionToken) throw new AuthError('UNAUTHENTICATED', 'sign in required');
    const row = (await this.db.query<{ person_id: string; expires_at: string | Date; revoked_at: string | null; last_auth_at: string | Date }>('SELECT person_id, expires_at, revoked_at, last_auth_at FROM sessions WHERE token_hash = $1', [hashToken(sessionToken)])).rows[0];
    if (!row || row.revoked_at || new Date(row.expires_at).getTime() < this.now().getTime()) throw new AuthError('UNAUTHENTICATED', 'session expired; sign in again');
    if (opts.stepUpWithinMs !== undefined && this.now().getTime() - new Date(row.last_auth_at).getTime() > opts.stepUpWithinMs)
      throw new AuthError('STEP_UP_REQUIRED', 'this action needs a fresh sign-in');
    return row.person_id;
  }

  async revokeSession(sessionToken: string): Promise<void> {
    await this.db.query('UPDATE sessions SET revoked_at = $2 WHERE token_hash = $1', [hashToken(sessionToken), this.now().toISOString()]);
  }

  /**
   * Issue a short-lived ticket for the signing origin, bound to one person, one round and the console
   * session that asked for it, so logging out kills it. `sessionToken` is null only in the browser
   * demo, which has no real sessions.
   */
  async issueSigningTicket(personId: string, roundId: string, sessionToken: string | null): Promise<{ ticket: string; expiresAt: string }> {
    const ticket = newToken();
    const expiresAt = new Date(this.now().getTime() + TICKET_TTL_MS).toISOString();
    await this.db.query('INSERT INTO signing_tickets (token_hash, person_id, round_id, session_hash, expires_at, created_at) VALUES ($1, $2, $3, $4, $5, $6)', [
      hashToken(ticket),
      personId,
      roundId,
      sessionToken === null ? null : hashToken(sessionToken),
      expiresAt,
      this.now().toISOString(),
    ]);
    return { ticket, expiresAt };
  }

  /**
   * A ticket authenticates only for its own round, until it expires, and only while its session is
   * live (not logged out, not expired). Reads keep working after the ticket's one write, because the
   * signing page re-reads the round to show the result.
   */
  async resolveTicket(ticket: string, roundId: string): Promise<string> {
    const row = (
      await this.db.query<{ person_id: string; round_id: string; expires_at: string | Date; session_hash: string | null; session_expires_at: string | Date | null; session_revoked_at: string | Date | null }>(
        `SELECT t.person_id, t.round_id, t.expires_at, t.session_hash, s.expires_at AS session_expires_at, s.revoked_at AS session_revoked_at
           FROM signing_tickets t LEFT JOIN sessions s ON s.token_hash = t.session_hash
          WHERE t.token_hash = $1`,
        [hashToken(ticket)],
      )
    ).rows[0];
    const now = this.now().getTime();
    const sessionLive = (r: NonNullable<typeof row>) => r.session_hash === null || (r.session_expires_at !== null && !r.session_revoked_at && new Date(r.session_expires_at).getTime() >= now);
    if (!row || row.round_id !== roundId || new Date(row.expires_at).getTime() < now || !sessionLive(row)) throw new AuthError('TICKET_INVALID', 'signing link is invalid or expired; open it again from the console');
    return row.person_id;
  }

  /**
   * A write on the round (a signature or a rejection) with a ticket. The ticket's one write is taken
   * in a single conditional UPDATE before `write` runs, so of two parallel requests only one gets
   * through; the other is refused. If the service refuses the write (a bad signature, say), the
   * ticket is given back so the person can try again; on any other failure it stays used.
   */
  async writeWithTicket<T>(ticket: string, roundId: string, write: (personId: string) => Promise<T>): Promise<T> {
    const h = hashToken(ticket);
    const usedAt = this.now().toISOString();
    const row = (
      await this.db.query<{ person_id: string }>(
        `UPDATE signing_tickets t SET used_at = $3
          WHERE t.token_hash = $1 AND t.round_id::text = $2 AND t.used_at IS NULL AND t.expires_at >= $3
            AND (t.session_hash IS NULL OR EXISTS (SELECT 1 FROM sessions s WHERE s.token_hash = t.session_hash AND s.revoked_at IS NULL AND s.expires_at >= $3))
          RETURNING t.person_id`,
        [h, roundId, usedAt],
      )
    ).rows[0];
    if (!row) throw new AuthError('TICKET_INVALID', 'this signing link is used, invalid or expired; open it again from the console');
    try {
      return await write(row.person_id);
    } catch (e) {
      if (isRefusal(e)) await this.db.query('UPDATE signing_tickets SET used_at = NULL WHERE token_hash = $1 AND used_at = $2', [h, usedAt]);
      throw e;
    }
  }
}
