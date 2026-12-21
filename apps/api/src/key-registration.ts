/**
 * Production signing-key registration (ADR 023, pilot PR 2): how an approver adds their own signing
 * key in the live system.
 *
 *   console → POST /v1/orgs/:orgId/key-registration/ticket: session cookie from the console origin,
 *             a sign-in less than 15 minutes old (step-up), owner, admin or approver. Answer: a
 *             one-time registration link (15 minutes, dead after logout), at most 5 an hour.
 *   signer  → GET /v1/key-registration (Bearer <link>): whose account, the org, the nonce, the expiry
 *           → builds the v2 registration message ITSELF and has the key sign it (SEP-53)
 *           → POST /v1/key-registration (Bearer <link>) { publicKey, method, declaredHardware?, proof }
 *   server  → in ONE database transaction: lock the link and check it again, derive the device class
 *             from the method, rebuild the message from stored values, verify the proof, store the
 *             key (recordSigningKey), use the link up, audit in every org of the person. After the
 *             commit, a new key triggers email alerts to the person and their orgs' owners and admins
 *             (with the log mailer, ALLOW_LOG_MAILER=1, they are only printed to the server log, and
 *             the answer's `alertsEmailed` is false).
 *
 * Scope, both ways: a registration link only registers a key. Every other route refuses it
 * (actor() refuses a Bearer token outside a round's routes, and resolveTicket reads only
 * signing_tickets). A payment signing ticket cannot register a key: this service reads only
 * key_registration_tickets. A registration link never signs (invariant 3).
 */
import { randomBytes } from 'node:crypto';
import { StrKey } from '@stellar/stellar-sdk';
import type { Db } from '@stellaros/db';
import { keyFingerprint, keyRegistrationMessageV2, type RegistrationDevice, type RegistrationNetwork } from '@stellaros/kernel';
import type { DeviceClass } from '@stellaros/policy';
import { hashToken, type Mailer } from './auth.js';
import { KernelService, MAX_KEYS_PER_PERSON, ServiceError, recordSigningKey, type KeyRecordStatus, type Role } from './service.js';

const TICKET_TTL_MS = 15 * 60_000;
/** Asking for a registration link needs a sign-in at most this old (step-up). */
export const REGISTRATION_STEP_UP_MS = 15 * 60_000;
const MAX_TICKETS_PER_HOUR = 5;
/** The roles that can hold a vault key, and so may register one (adding such a member needs step-up too). */
export const SIGNER_ROLES: readonly Role[] = ['owner', 'admin', 'approver'];

export type RegistrationMethod = 'in_app' | 'freighter' | 'pasted';

const err = (code: string, status: number, message: string) => new ServiceError(code, status, message);
const iso = (v: string | Date) => new Date(v).toISOString();
const invalidLink = () => err('REGISTRATION_INVALID', 401, 'this registration link is used, invalid or expired; open a new one from the console');

/** A Stellar secret key (S… and 55 more base32 characters), even with a typo in it. */
export function looksLikeSecret(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const v = value.trim();
  return v.startsWith('S') && (StrKey.isValidEd25519SecretSeed(v) || /^S[A-Z2-7]{50,60}$/.test(v));
}

/**
 * The device class a registration gets, decided by the server from how the signing page got the key,
 * never typed by a person. Declared hardware (D1) needs the pilot switch, and never for an in-app key.
 */
export function registrationDevice(method: RegistrationMethod, declaredHardware: boolean, allowDeclaredHardware: boolean): RegistrationDevice {
  if (method === 'in_app') {
    if (declaredHardware) throw err('DECLARED_HARDWARE_IN_APP', 400, 'an in-app key is never hardware');
    return 'in_app';
  }
  if (!declaredHardware) return 'external_wallet';
  if (!allowDeclaredHardware) throw err('DECLARED_HARDWARE_OFF', 403, 'declared hardware keys are not accepted on this server');
  return 'hardware_other';
}

/** PILOT_ALLOW_DECLARED_HARDWARE: unset or "0" is off, "1" is on; anything else is a configuration error. */
export function parseDeclaredHardwareSwitch(raw: string | undefined): boolean {
  const v = raw?.trim() ?? '';
  if (v === '' || v === '0') return false;
  if (v === '1') return true;
  throw new Error('PILOT_ALLOW_DECLARED_HARDWARE must be unset, 0 or 1');
}

/** The device class in plain words, for people (emails). */
export function deviceInWords(device: DeviceClass, declared: boolean): string {
  if (declared) return 'declared hardware, NOT verified';
  switch (device) {
    case 'in_app':
      return 'in-app key';
    case 'external_wallet':
      return 'Freighter or other wallet';
    case 'ledger':
      return 'Ledger';
    case 'hardware_other':
      return 'hardware key';
    default:
      return device;
  }
}

/** Names typed by people go into email text: one line each, no control characters. */
const oneLine = (s: string) => s.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();

interface LinkRow {
  token_hash: string;
  person_id: string;
  org_id: string;
  nonce: string;
  expires_at: string | Date;
  used_at: string | Date | null;
  session_expires_at: string | Date;
  session_revoked_at: string | Date | null;
  role: Role | null;
}

export interface Alert {
  to: string;
  subject: string;
  text: string;
}

export class KeyRegistrationService {
  /** Alert emails still being sent in the background (settled() waits for them). */
  private readonly pending = new Set<Promise<void>>();

  constructor(
    private readonly db: Db,
    private readonly kernel: KernelService,
    private readonly mailer: Mailer,
    private readonly opts: { now?: () => Date; log?: (message: string) => void } = {},
  ) {}

  /** Whether new-key alerts are really emailed (false with the log mailer of ALLOW_LOG_MAILER=1). The console says so on Team. */
  get alertsEmailed(): boolean {
    return this.mailer.emails === true;
  }

  private now() {
    return (this.opts.now ?? (() => new Date()))();
  }

  private log(message: string) {
    (this.opts.log ?? ((m: string) => console.error(m)))(message);
  }

  private network(): RegistrationNetwork {
    const n = this.kernel.network;
    if (n !== 'testnet' && n !== 'mainnet') throw err('NETWORK_UNSUPPORTED', 400, 'key registration works on testnet or mainnet only');
    return n;
  }

  /**
   * A one-time registration link for `personId` in `orgId`, bound to the console session that asked
   * (`sessionToken`; the caller has already checked it, with step-up). Refused for roles that cannot
   * hold a vault key, for a person who already has MAX_KEYS_PER_PERSON keys (KEY_LIMIT), and beyond
   * 5 links an hour (RATE_LIMITED). The count and the insert run under the person's row lock, so
   * parallel requests cannot each slip under the limits.
   */
  async issueTicket(orgId: string, personId: string, sessionToken: string): Promise<{ ticket: string; expiresAt: string }> {
    this.network();
    const role = await this.kernel.roleOf(orgId, personId);
    if (!role) throw err('NOT_A_MEMBER', 403, 'not a member of this organisation');
    if (!SIGNER_ROLES.includes(role)) throw err('FORBIDDEN', 403, `role ${role} cannot hold a signing key`);
    const ticket = randomBytes(32).toString('base64url');
    const nonce = randomBytes(16).toString('hex');
    const now = this.now();
    const expiresAt = new Date(now.getTime() + TICKET_TTL_MS).toISOString();
    await this.db.tx(async (t) => {
      await t.query('SELECT id FROM persons WHERE id = $1 FOR NO KEY UPDATE', [personId]);
      const keys = Number((await t.query<{ n: string }>('SELECT count(*)::text AS n FROM signing_keys WHERE person_id = $1', [personId])).rows[0]?.n ?? 0);
      if (keys >= MAX_KEYS_PER_PERSON) throw err('KEY_LIMIT', 409, `you already have ${MAX_KEYS_PER_PERSON} signing keys, the most a person can register`);
      const r = await t.query(
        `INSERT INTO key_registration_tickets (token_hash, person_id, org_id, session_hash, nonce, expires_at, created_at)
         SELECT $1::text, $2::uuid, $3::uuid, $4::text, $5::text, $6::timestamptz, $7::timestamptz
          WHERE (SELECT count(*) FROM key_registration_tickets WHERE person_id = $2::uuid AND created_at > $8::timestamptz) < $9::int
         RETURNING token_hash`,
        [hashToken(ticket), personId, orgId, hashToken(sessionToken), nonce, expiresAt, now.toISOString(), new Date(now.getTime() - 3600_000).toISOString(), MAX_TICKETS_PER_HOUR],
      );
      if (!r.rows.length) throw err('RATE_LIMITED', 429, `at most ${MAX_TICKETS_PER_HOUR} registration links an hour; try again later`);
    });
    return { ticket, expiresAt };
  }

  /**
   * The link's row if it can still be used: unused, unexpired, its console session live (not logged
   * out, not expired), and the person still an owner, admin or approver of the link's org. `lock`
   * takes the row lock (inside a transaction), so two uses of one link run one after the other.
   */
  private async live(t: Db, ticket: string, lock: boolean): Promise<LinkRow> {
    const row = (
      await t.query<LinkRow>(
        `SELECT k.token_hash, k.person_id, k.org_id, k.nonce, k.expires_at, k.used_at,
                s.expires_at AS session_expires_at, s.revoked_at AS session_revoked_at, m.role
           FROM key_registration_tickets k
           JOIN sessions s ON s.token_hash = k.session_hash
           LEFT JOIN memberships m ON m.org_id = k.org_id AND m.person_id = k.person_id
          WHERE k.token_hash = $1${lock ? ' FOR UPDATE OF k' : ''}`,
        [hashToken(ticket)],
      )
    ).rows[0];
    const now = this.now().getTime();
    if (!row || row.used_at || new Date(row.expires_at).getTime() < now || row.session_revoked_at || new Date(row.session_expires_at).getTime() < now) throw invalidLink();
    if (!row.role) throw err('NOT_A_MEMBER', 403, 'not a member of this organisation any more');
    if (!SIGNER_ROLES.includes(row.role)) throw err('FORBIDDEN', 403, `role ${row.role} cannot hold a signing key`);
    return row;
  }

  /** What the signing page shows and signs: whose account, which org, the nonce and the expiry. */
  async get(ticket: string) {
    const row = await this.live(this.db, ticket, false);
    const person = (await this.db.query<{ display_name: string; email: string | null }>('SELECT display_name, email FROM persons WHERE id = $1', [row.person_id])).rows[0]!;
    const org = (await this.db.query<{ name: string }>('SELECT name FROM orgs WHERE id = $1', [row.org_id])).rows[0]!;
    const keys = await this.db.query<{ public_key: string; device_class: DeviceClass; declared_hardware: boolean }>(
      'SELECT public_key, device_class, declared_hardware FROM signing_keys WHERE person_id = $1 ORDER BY created_at, public_key',
      [row.person_id],
    );
    return {
      displayName: person.display_name,
      email: person.email,
      orgName: org.name,
      personId: row.person_id,
      network: this.network(),
      nonce: row.nonce,
      expiresAt: iso(row.expires_at),
      existingKeys: keys.rows.map((k) => ({ code: keyFingerprint(k.public_key), deviceClass: k.device_class, declared: k.declared_hardware })),
      declaredHardwareAllowed: this.kernel.allowDeclaredHardware,
    };
  }

  /**
   * Register the key with the link, in ONE database transaction (invariant 6). Answers:
   *  - 'registered': a new key; the link is used and remembers the key;
   *  - 'already_registered': this person had this key already; nothing changes but the link is used;
   *  - KEY_TAKEN (409): someone else's key; everything rolls back and the link stays unused;
   *  - BAD_PROOF (400): the key did not sign the message rebuilt from the stored link (wrong nonce,
   *    person, key, device class or network); rolls back, the link stays unused.
   * A secret key in any field is refused before anything else (SECRET_KEY), and never echoed.
   * `alertsEmailed` is true only for a new key on a server whose mailer really sends email.
   */
  async register(ticket: string, input: { publicKey: string; method: RegistrationMethod; declaredHardware?: boolean; proof: string }) {
    if (looksLikeSecret(input.publicKey) || looksLikeSecret(input.proof))
      throw err('SECRET_KEY', 400, 'that is a secret key (S…): never share it. Treat it as exposed, and send only the public address (G…)');
    if (!StrKey.isValidEd25519PublicKey(input.publicKey)) throw err('INVALID_KEY', 400, 'not an ed25519 public key (G…)');
    if (!['in_app', 'freighter', 'pasted'].includes(input.method)) throw err('BAD_REQUEST', 400, 'method must be in_app, freighter or pasted');
    const network = this.network();
    const at = this.now().toISOString();
    const done = await this.db.tx(async (t) => {
      const link = await this.live(t, ticket, true);
      const device = registrationDevice(input.method, input.declaredHardware === true, this.kernel.allowDeclaredHardware);
      // Rebuilt from stored values and the server's own decisions only: the page's copy is never used.
      const message = keyRegistrationMessageV2({ network, person: link.person_id, key: input.publicKey, device, nonce: link.nonce, expires: iso(link.expires_at) });
      const status: KeyRecordStatus = await recordSigningKey(t, {
        personId: link.person_id,
        publicKey: input.publicKey,
        deviceClass: device,
        message,
        proof: input.proof,
        at,
        registeredVia: 'registration_link',
        method: input.method,
        declared: device === 'hardware_other',
        maxKeys: MAX_KEYS_PER_PERSON,
      });
      await t.query('UPDATE key_registration_tickets SET used_at = $2, public_key = $3 WHERE token_hash = $1', [link.token_hash, at, input.publicKey]);
      const stored = (await t.query<{ device_class: DeviceClass; declared_hardware: boolean }>('SELECT device_class, declared_hardware FROM signing_keys WHERE public_key = $1', [input.publicKey])).rows[0]!;
      const alerts = status === 'registered' ? await this.alerts(t, link.person_id, input.publicKey, stored.device_class, stored.declared_hardware, at) : [];
      return { status, stored, alerts };
    });
    // After the commit: alerts go out only for a key that is really stored.
    if (done.alerts.length) this.send(done.alerts);
    // Whether alert emails are being sent for this registration: only for a new key, and only when the
    // mailer really emails (the log mailer of ALLOW_LOG_MAILER=1 only prints them to the server log).
    // The signing page must not say that an email is on its way when this is false.
    const alertsEmailed = done.alerts.length > 0 && this.alertsEmailed;
    return { status: done.status, publicKey: input.publicKey, code: keyFingerprint(input.publicKey), deviceClass: done.stored.device_class, declared: done.stored.declared_hardware, alertsEmailed };
  }

  /**
   * The alert emails for a new key: to the person, and to every owner and admin of every org the
   * person belongs to, one email per address. Each recipient sees only the orgs they share with the
   * person as owner or admin (the person sees all of theirs), so an alert never tells one org's
   * admins which other orgs the person belongs to. The person is named with their email address
   * (every recipient shares an org with them and sees it on the Team page), so a look-alike name
   * cannot pass for someone else. No link, no token, no list of recipients.
   */
  private async alerts(t: Db, personId: string, publicKey: string, device: DeviceClass, declared: boolean, at: string): Promise<(Alert & { personId: string })[]> {
    const rows = await t.query<{ recipient: string; email: string; org_name: string; display_name: string; person_email: string | null }>(
      `SELECT r.id AS recipient, r.email, o.name AS org_name, me.display_name, me.email AS person_email
         FROM memberships mine
         JOIN orgs o ON o.id = mine.org_id
         JOIN memberships m ON m.org_id = mine.org_id AND (m.person_id = $1 OR m.role IN ('owner', 'admin'))
         JOIN persons r ON r.id = m.person_id
         JOIN persons me ON me.id = $1
        WHERE mine.person_id = $1 AND r.email IS NOT NULL
        ORDER BY o.name`,
      [personId],
    );
    const byAddress = new Map<string, { personId: string; email: string; orgs: string[] }>();
    let name = '';
    let personEmail = '';
    for (const r of rows.rows) {
      name = oneLine(r.display_name);
      personEmail = oneLine(r.person_email ?? '');
      const address = r.email.trim().toLowerCase();
      const entry = byAddress.get(address) ?? { personId: r.recipient, email: address, orgs: [] };
      const org = oneLine(r.org_name);
      if (!entry.orgs.includes(org)) entry.orgs.push(org);
      byAddress.set(address, entry);
    }
    const when = `${at.slice(0, 10)} ${at.slice(11, 16)} UTC`;
    return [...byAddress.values()].map((r) => ({
      personId: r.personId,
      to: r.email,
      subject: `Treasury Console: new signing key for ${name}`,
      text: [
        'Treasury Console',
        '',
        // The email too: a display name is chosen by whoever added the person and need not be unique.
        `A new signing key was registered for ${name}${personEmail ? ` (${personEmail})` : ''}.`,
        '',
        `${r.orgs.length === 1 ? 'Organisation' : 'Organisations'}: ${r.orgs.join(', ')}`,
        `Key code: ${keyFingerprint(publicKey)}`,
        `Key type: ${deviceInWords(device, declared)}`,
        ...(declared ? ['(The person said this key is on a hardware device. Nobody has checked that.)'] : []),
        `Time: ${when}`,
        '',
        // Always true: the key may already be a signer of a vault the org imported.
        "Registering a key changes nothing on the network. It lets this person sign, in Treasury Console, for any vault that lists this key as a signer, now or later. If you don't recognise this, contact your organisation's owners or admins before the key is added to any vault.",
      ].join('\n'),
    }));
  }

  /** Send in the background. Failures are logged with the recipient's person id, never the address. */
  private send(alerts: (Alert & { personId: string })[]) {
    const job: Promise<void> = Promise.all(
      alerts.map(async (a) => {
        try {
          await this.mailer.sendNotice(a.to, a.subject, a.text);
        } catch (e) {
          const text = (e instanceof Error ? e.message : String(e)).split(a.to).join('[address]');
          this.log(`new-key alert to person ${a.personId} failed: ${text}`);
        }
      }),
    )
      .then(() => undefined)
      .finally(() => this.pending.delete(job));
    this.pending.add(job);
  }

  /** Wait for every alert email still being sent (tests and shutdown). */
  async settled(): Promise<void> {
    while (this.pending.size) await Promise.all([...this.pending]);
  }
}
