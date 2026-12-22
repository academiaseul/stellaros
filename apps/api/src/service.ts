/**
 * KernelService — the Year-1 pipeline over Postgres, ChainAccess and the audit chain
 * (architecture §6). HTTP-free so it can be tested directly.
 *
 * Invariants enforced here:
 *  - Every state change and its audit record commit in ONE database transaction.
 *  - StellarOS never signs for a vault: the service only verifies, stores and assembles
 *    approver signatures, then submits the exactly-signed envelope.
 *  - Before submission, signer state is re-read from the chain (cross-checked) and coverage is
 *    re-checked: an under-signed operation would still burn the fee and sequence (E2E finding).
 *  - Nothing is signed against a transaction whose explanation is not complete.
 */
import { randomUUID } from 'node:crypto';
import { Account, Asset, Memo, Operation, StrKey, TransactionBuilder, type Transaction } from '@stellar/stellar-sdk';
import { appendAudit, readChain, readChainPage, readHead, verifyChain } from '@stellaros/audit';
import { ChainError, PASSPHRASE, type AccountState, type ChainAccess, type NetworkName, type SubmitOutcome } from '@stellaros/chain-stellar';
import type { Db } from '@stellaros/db';
import { explain, explanationHash, type Explanation } from '@stellaros/explainer';
import { assemble, keyFingerprint, keyRegistrationMessage, next, sep53Verify, verifySignatures, type AccountRequirement, type Level, type ProposalEvent, type ProposalState } from '@stellaros/kernel';
import { AmountError, parseClassicAmount, formatClassic } from '@stellaros/money';
import { checkSignerConfig, type DeviceClass, type SignerConfig, type SignerKind, type SignerRole } from '@stellaros/policy';

export type Role = 'owner' | 'admin' | 'approver' | 'preparer' | 'viewer' | 'developer';

export class ServiceError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'ServiceError';
  }
}

const err = (code: string, status: number, message: string) => new ServiceError(code, status, message);

export type RoundState = 'open' | 'threshold_met' | 'submitted' | 'confirmed' | 'failed' | 'stale' | 'expired' | 'cancelled' | 'rejected';
/** Mirrors the CHECK on submissions.status (migration 004). */
type SubmissionStatus = 'pending' | 'unknown' | 'rejected' | 'success' | 'failed' | 'not_applied' | 'not_found';

/** A round left in threshold_met this long was interrupted between "enough signatures" and "sent". */
const SUBMIT_GRACE_MS = 2 * 60_000;
/**
 * How long past a round's max_time the worker waits before it decides that a transaction it cannot
 * find by hash will never apply. The network checks max_time against ledger close times, which can
 * differ from this server's clock; ledgers close every ~5 s. Well above the 60 s minimum.
 */
const SETTLE_MARGIN_MS = 5 * 60_000;
const isoTime = (v: string | Date) => new Date(v).toISOString();

export interface ServiceDeps {
  db: Db;
  chain: ChainAccess;
  now?: () => Date;
  /** Max fee per operation in stroops (default 1,000 = 0.0001 XLM). */
  maxFeePerOp?: number;
  /** How long a signing round stays valid (default 72 h). */
  roundTtlSeconds?: number;
  /**
   * PILOT_ALLOW_DECLARED_HARDWARE (ADR 023, D1). On: a key whose hardware was only declared counts
   * as hardware for the policy checker (rule C5, cold backup), and new keys may be registered that
   * way. Off (the default): such a key counts as an external wallet, so vaults that rely on it fail C5:
   * new plans and imports, and vaults added while it was on, which are checked again whenever they
   * are listed or a payment is proposed (listWallets, proposePayment).
   */
  allowDeclaredHardware?: boolean;
}

/** A signing key's stored device class, and whether its hardware was only declared. */
export interface StoredDevice {
  device_class: DeviceClass;
  declared_hardware?: boolean | null;
}

/**
 * The device class the policy checker sees for a stored key (D1). A key whose hardware was only
 * declared, not verified, counts as hardware only while the pilot switch is on; otherwise as an
 * external wallet. Every place that builds a SignerConfig from stored keys goes through here.
 */
export function checkerDeviceClass(row: StoredDevice, allowDeclaredHardware: boolean): DeviceClass {
  return row.declared_hardware && !allowDeclaredHardware ? 'external_wallet' : row.device_class;
}

/** Most keys one person can register through the registration link. */
export const MAX_KEYS_PER_PERSON = 5;

export class KernelService {
  private readonly db: Db;
  private readonly chain: ChainAccess;
  private readonly now: () => Date;
  private readonly passphrase: string;
  /** The D1 pilot switch (ServiceDeps.allowDeclaredHardware). VaultSetupService and key registration read it here. */
  readonly allowDeclaredHardware: boolean;

  constructor(private readonly deps: ServiceDeps) {
    this.db = deps.db;
    this.chain = deps.chain;
    this.now = deps.now ?? (() => new Date());
    this.passphrase = PASSPHRASE[deps.chain.network];
    this.allowDeclaredHardware = deps.allowDeclaredHardware === true;
  }

  /** The network this service works on. */
  get network(): NetworkName {
    return this.chain.network;
  }

  /** The device class the policy checker sees for a stored key (see checkerDeviceClass). */
  checkerDevice(row: StoredDevice): DeviceClass {
    return checkerDeviceClass(row, this.allowDeclaredHardware);
  }

  // -------------------------------------------------------------------------------------------
  // Organisations and people (dev bootstrap; production uses SSO onboarding)

  async bootstrapOrg(input: { name: string; members: { displayName: string; role: Role; email?: string }[] }): Promise<{ orgId: string; members: { personId: string; displayName: string; role: Role }[] }> {
    const orgId = randomUUID();
    return this.db.tx(async (t) => {
      await t.query('INSERT INTO orgs (id, name, network) VALUES ($1, $2, $3)', [orgId, input.name, this.chain.network]);
      const members = [];
      for (const m of input.members) {
        const personId = randomUUID();
        await t.query('INSERT INTO persons (id, display_name, email) VALUES ($1, $2, $3)', [personId, m.displayName, m.email?.trim().toLowerCase() ?? null]);
        await t.query('INSERT INTO memberships (org_id, person_id, role) VALUES ($1, $2, $3)', [orgId, personId, m.role]);
        members.push({ personId, displayName: m.displayName, role: m.role });
      }
      await this.audit(t, orgId, 'org.created', `org:${orgId}`, 'system:bootstrap', { members: members.map((m) => ({ personId: m.personId, role: m.role })) });
      return { orgId, members };
    });
  }

  /** The signed-in person and their organisations (for the console). */
  async me(personId: string) {
    const p = (await this.db.query<{ id: string; display_name: string; email: string | null }>('SELECT id, display_name, email FROM persons WHERE id = $1', [personId])).rows[0];
    if (!p) throw err('NOT_FOUND', 404, 'person not found');
    const orgs = await this.db.query<{ org_id: string; name: string; role: Role; network: string }>(
      'SELECT m.org_id, o.name, m.role, o.network FROM memberships m JOIN orgs o ON o.id = m.org_id WHERE m.person_id = $1 ORDER BY o.name',
      [personId],
    );
    return { personId: p.id, displayName: p.display_name, email: p.email, orgs: orgs.rows.map((o) => ({ orgId: o.org_id, name: o.name, role: o.role, network: o.network })) };
  }

  /** Owner/admin adds a teammate by email. The person signs in with an email link; no password exists. */
  async inviteMember(input: { orgId: string; actor: string; email: string; displayName: string; role: Role }) {
    const actorRole = await this.requireRole(input.orgId, input.actor, ['owner', 'admin']);
    if (input.role === 'owner' && actorRole !== 'owner') throw err('FORBIDDEN', 403, 'only an owner can add another owner');
    const email = input.email.trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw err('INVALID_EMAIL', 400, 'not a valid email address');
    return this.db.tx(async (t) => {
      // An existing person's row lock, as recordSigningKey takes it: a key registered at the same time
      // is then either committed before this reads the person's keys (and listed in member.added),
      // or registered after this commits (and recorded in this org's log by the registration).
      let personId = (await t.query<{ id: string }>('SELECT id FROM persons WHERE lower(email) = $1 FOR NO KEY UPDATE', [email])).rows[0]?.id;
      if (!personId) {
        personId = randomUUID();
        await t.query('INSERT INTO persons (id, display_name, email) VALUES ($1, $2, $3)', [personId, input.displayName.trim() || email, email]);
      }
      const existing = await t.query('SELECT 1 FROM memberships WHERE org_id = $1 AND person_id = $2', [input.orgId, personId]);
      if (existing.rows.length) throw err('ALREADY_MEMBER', 409, 'this person is already a member');
      await t.query('INSERT INTO memberships (org_id, person_id, role) VALUES ($1, $2, $3)', [input.orgId, personId, input.role]);
      // Keys the person registered while in other orgs: this org's log gets a record of them too.
      const keys = await t.query<{ public_key: string; device_class: DeviceClass; declared_hardware: boolean }>('SELECT public_key, device_class, declared_hardware FROM signing_keys WHERE person_id = $1 ORDER BY public_key', [personId]);
      await this.audit(t, input.orgId, 'member.added', `person:${personId}`, `person:${input.actor}`, {
        role: input.role,
        existingKeys: keys.rows.map((k) => ({ publicKey: k.public_key, deviceClass: k.device_class, declared: k.declared_hardware })),
      });
      return { personId, email, role: input.role };
    });
  }

  /**
   * Members of an org with their signing keys, oldest key first. `signingKeys` is the plain list of
   * public keys (vault creation and the demo use it); `keys` adds what the console shows for each:
   * the key code, the stored device class, whether its hardware was only declared (shown in red),
   * how it was registered, and when.
   */
  async listMembers(orgId: string, actor: string) {
    await this.requireRole(orgId, actor, ['owner', 'admin', 'approver', 'preparer', 'viewer']);
    const rows = await this.db.query<{ person_id: string; display_name: string; email: string | null; role: Role }>(
      'SELECT m.person_id, p.display_name, p.email, m.role FROM memberships m JOIN persons p ON p.id = m.person_id WHERE m.org_id = $1 ORDER BY p.display_name',
      [orgId],
    );
    const keys = await this.db.query<{ person_id: string; public_key: string; device_class: DeviceClass; declared_hardware: boolean; registered_via: string; created_at: string | Date }>(
      `SELECT k.person_id, k.public_key, k.device_class, k.declared_hardware, k.registered_via, k.created_at
         FROM signing_keys k JOIN memberships m ON m.person_id = k.person_id AND m.org_id = $1
        ORDER BY k.created_at, k.public_key`,
      [orgId],
    );
    const byPerson = new Map<string, { publicKey: string; code: string; deviceClass: DeviceClass; declared: boolean; registeredVia: string; createdAt: string }[]>();
    for (const k of keys.rows)
      byPerson.set(k.person_id, [
        ...(byPerson.get(k.person_id) ?? []),
        { publicKey: k.public_key, code: keyFingerprint(k.public_key), deviceClass: k.device_class, declared: k.declared_hardware, registeredVia: k.registered_via, createdAt: isoTime(k.created_at) },
      ]);
    return rows.rows.map((r) => {
      const mine = byPerson.get(r.person_id) ?? [];
      return { personId: r.person_id, displayName: r.display_name, email: r.email, role: r.role, signingKeys: mine.map((k) => k.publicKey), keys: mine };
    });
  }

  /**
   * Vaults of an org with their checker status (for the console). Each vault is checked again here
   * on its last observed signers (read only, nothing is written), with the signer roles it was
   * added with and each key's holder (who registered it) and device class as they are today: a
   * vault added as 'active' shows as 'read_only' with the current findings once it fails a rule now,
   * for example rule C5 after the declared-hardware switch is turned off (D1), or C2 once someone
   * registers a key the vault already lists and then holds too much weight. `importedStatus` is the status it got when it was
   * added. Each signer carries its holder's name (members of this org only), device class and the
   * declared-hardware flag. `reliesOnDeclared` names the holders of the vault's cold-backup keys
   * (role cold_backup, weight > 0) whose hardware was only declared, and only when the vault would
   * fail with every declared key counted as an external wallet: the people whose unverified word is
   * what makes rule C5 pass. C5 is the only rule that looks at hardware.
   */
  async listWallets(orgId: string, actor: string) {
    await this.requireRole(orgId, actor, ['owner', 'admin', 'approver', 'preparer', 'viewer']);
    const rows = await this.db.query<{ id: string; purpose: string; address: string; status: string; observed: ObservedJson; checker_report: CheckerReportJson }>(
      'SELECT id, purpose, address, status, observed, checker_report FROM wallets WHERE org_id = $1 ORDER BY created_at',
      [orgId],
    );
    const keys = [...new Set(rows.rows.flatMap((w) => w.observed.signers.map((s) => s.key)))];
    const holders = await this.db.query<{ public_key: string; device_class: DeviceClass; declared_hardware: boolean; display_name: string | null }>(
      `SELECT k.public_key, k.device_class, k.declared_hardware, CASE WHEN m.person_id IS NULL THEN NULL ELSE p.display_name END AS display_name
         FROM signing_keys k JOIN persons p ON p.id = k.person_id LEFT JOIN memberships m ON m.person_id = k.person_id AND m.org_id = $1
        WHERE k.public_key = ANY($2)`,
      [orgId, keys],
    );
    const holder = new Map(holders.rows.map((h) => [h.public_key, h]));
    const out = [];
    for (const w of rows.rows) {
      const observed = { address: w.address, ...w.observed };
      const roles = w.checker_report.roles;
      const now = w.status === 'active' ? await this.recheck(this.db, orgId, observed, roles) : null;
      const signers = w.observed.signers.map((s) => {
        const h = holder.get(s.key);
        return { key: s.key, weight: s.weight, displayName: h?.display_name ?? null, deviceClass: h?.device_class ?? null, declared: h?.declared_hardware ?? false };
      });
      // Passes only because of declared hardware: it would fail with every declared key counted as an
      // external wallet. Named: the declared keys the checker counts as cold backups (rule C5).
      const declaredBackups = now?.ok ? now.config.signers.filter((s) => s.role === 'cold_backup' && s.weight > 0 && holder.get(s.key)?.declared_hardware) : [];
      const reliesOnDeclared =
        declaredBackups.length && !(await this.recheck(this.db, orgId, observed, roles, false)).ok ? declaredBackups.map((s) => holder.get(s.key)?.display_name ?? short(s.key)) : [];
      out.push({
        walletId: w.id,
        purpose: w.purpose,
        address: w.address,
        status: now && !now.ok ? 'read_only' : w.status,
        importedStatus: w.status,
        thresholds: w.observed.thresholds,
        signers,
        ledger: w.observed.ledger,
        findings: now ? now.findings : w.checker_report.findings,
        unknownKeys: now ? now.unknownKeys : (w.checker_report.unknownKeys ?? []),
        reliesOnDeclared,
      });
    }
    return out;
  }

  /**
   * Proposals of an org, newest first. `needsMe` is true when the round is open, the actor holds a
   * registered key that is a signer on the vault, and has not signed yet.
   *
   * `before` is the id of a proposal: the list then continues after it (older ones), which is how
   * a caller pages. It must be a proposal the caller could list.
   */
  async listProposals(orgId: string, actor: string, walletIds?: string[], limit = 50, before?: string) {
    await this.requireRole(orgId, actor, ['owner', 'admin', 'approver', 'preparer', 'viewer']);
    if (before !== undefined) {
      const seen = await this.db.query('SELECT 1 FROM proposals WHERE id = $1 AND org_id = $2 AND ($3::uuid[] IS NULL OR wallet_id = ANY($3::uuid[]))', [before, orgId, walletIds ?? null]);
      if (!seen.rows[0]) throw err('NOT_FOUND', 404, 'no such proposal to continue the list from');
    }
    const myKeys = new Set((await this.db.query<{ public_key: string }>('SELECT public_key FROM signing_keys WHERE person_id = $1', [actor])).rows.map((r) => r.public_key));
    const rows = await this.db.query<{
      id: string; state: string; created_at: string | Date; wallet_id: string; address: string; observed: ObservedJson; intent: { amount?: string; destination?: string; asset?: { code: string }; memo?: string | null };
      round_id: string | null; round_state: string | null; signed: string[] | null;
    }>(
      `SELECT p.id, p.state, p.created_at, p.wallet_id, w.address, w.observed, rv.intent,
              r.id AS round_id, r.state AS round_state,
              (SELECT array_agg(s.public_key) FROM signatures s WHERE s.round_id = r.id) AS signed
         FROM proposals p
         JOIN wallets w ON w.id = p.wallet_id
         JOIN proposal_revisions rv ON rv.proposal_id = p.id AND rv.rev = p.current_rev
         LEFT JOIN LATERAL (SELECT id, state FROM signing_rounds WHERE proposal_id = p.id ORDER BY created_at DESC LIMIT 1) r ON true
        WHERE p.org_id = $1 AND ($3::uuid[] IS NULL OR p.wallet_id = ANY($3::uuid[]))
          AND ($4::uuid IS NULL OR (p.created_at, p.id) < (SELECT c.created_at, c.id FROM proposals c WHERE c.id = $4::uuid AND c.org_id = $1))
        ORDER BY p.created_at DESC, p.id DESC
        LIMIT $2`,
      // The cursor's time is compared inside the database: read into JavaScript it would lose its microseconds, and proposals made in the same millisecond would be skipped.
      [orgId, limit, walletIds ?? null, before ?? null],
    );
    return rows.rows.map((p) => {
      const signerKeys = new Set(p.observed.signers.map((s) => s.key));
      const signed = new Set(p.signed ?? []);
      const mine = [...myKeys].filter((k) => signerKeys.has(k));
      return {
        proposalId: p.id,
        state: p.state,
        createdAt: p.created_at instanceof Date ? p.created_at.toISOString() : p.created_at,
        walletId: p.wallet_id,
        vault: p.address,
        amount: p.intent.amount ?? null,
        asset: p.intent.asset?.code ?? null,
        destination: p.intent.destination ?? null,
        memo: p.intent.memo ?? null,
        roundId: p.round_id,
        roundState: p.round_state,
        signatures: signed.size,
        needsMe: p.round_state === 'open' && mine.length > 0 && !mine.some((k) => signed.has(k)),
      };
    });
  }

  async roleOf(orgId: string, personId: string): Promise<Role | null> {
    const r = await this.db.query<{ role: Role }>('SELECT role FROM memberships WHERE org_id = $1 AND person_id = $2', [orgId, personId]);
    return r.rows[0]?.role ?? null;
  }

  private async requireRole(orgId: string, personId: string, allowed: Role[]): Promise<Role> {
    const role = await this.roleOf(orgId, personId);
    if (!role) throw err('NOT_A_MEMBER', 403, 'not a member of this organisation');
    if (!allowed.includes(role)) throw err('FORBIDDEN', 403, `role ${role} cannot do this`);
    return role;
  }

  /**
   * Register an approver key. Proof of possession: a SEP-53 signature over the registration message
   * (keyRegistrationMessage). One transaction: see recordSigningKey for what is checked and recorded.
   */
  async registerSigningKey(input: {
    personId: string;
    publicKey: string;
    deviceClass: Exclude<DeviceClass, 'stellaros_service'>;
    signerRole?: SignerRole;
    proof: string;
  }): Promise<{ status: KeyRecordStatus }> {
    const message = keyRegistrationMessage(input.personId, input.publicKey);
    const status = await this.db.tx((t) => recordSigningKey(t, { ...input, message, at: this.now().toISOString(), registeredVia: 'development' }));
    return { status };
  }

  // -------------------------------------------------------------------------------------------
  // Vaults

  /**
   * Import an existing account as a vault: fresh cross-checked chain read (outside any database
   * transaction), then the policy checker and the wallet row with its audit record in one
   * transaction. Vault setup passes `within` to make its own writes part of that transaction:
   * `before` runs first, with the chain state just read (the checker then sees what it wrote), and
   * `after` once the wallet row exists.
   */
  async importVault(
    input: { orgId: string; actor: string; address: string; purpose: 'reserve' | 'operating' | 'ramp_gateway' },
    within: { before?: (t: Db, state: AccountState) => Promise<void>; after?: (t: Db, walletId: string) => Promise<void> } = {},
  ) {
    await this.requireRole(input.orgId, input.actor, ['owner', 'admin']);
    if (!StrKey.isValidEd25519PublicKey(input.address)) throw err('INVALID_ADDRESS', 400, 'vault address must be a G-account');
    const state = await this.chain.getAccount(input.address);
    if (!state) throw err('ACCOUNT_NOT_FOUND', 404, 'account does not exist on this network');
    const walletId = randomUUID();
    return this.db.tx(async (t) => {
      await within.before?.(t, state);
      const dup = await t.query('SELECT 1 FROM wallets WHERE org_id = $1 AND address = $2', [input.orgId, input.address]);
      if (dup.rows.length) throw err('ALREADY_IMPORTED', 409, 'this account is already a vault of this organisation');
      const { config, unknownKeys } = await this.signerConfig(t, input.orgId, state);
      const report = checkSignerConfig(config);
      const status = report.ok ? 'active' : 'read_only';
      // The role each key was checked with: later re-checks use these (see recheck), so a later
      // vault setup that gives a shared key another role cannot change how this vault is checked.
      const roles: SignerRoles = Object.fromEntries(config.signers.map((s) => [s.key, s.role]));
      const checkerReport: CheckerReportJson = { ...report, unknownKeys, roles };
      // The insert decides: two imports of one account at the same moment both pass the check above.
      const inserted = await t.query(
        `INSERT INTO wallets (id, org_id, kind, purpose, address, status, observed, checker_report) VALUES ($1, $2, 'vault_g', $3, $4, $5, $6, $7)
         ON CONFLICT (org_id, address) DO NOTHING RETURNING id`,
        [walletId, input.orgId, input.purpose, input.address, status, JSON.stringify(observedJson(state)), JSON.stringify(checkerReport)],
      );
      if (!inserted.rows.length) throw err('ALREADY_IMPORTED', 409, 'this account is already a vault of this organisation');
      await t.query('INSERT INTO sequence_lanes (wallet_id, base_seq) VALUES ($1, $2)', [walletId, state.sequence.toString()]);
      await this.audit(t, input.orgId, 'wallet.imported', `wallet:${walletId}`, `person:${input.actor}`, {
        address: input.address,
        status,
        ledger: state.ledger,
        checkerOk: report.ok,
        violations: report.findings.filter((f) => f.severity === 'violation').map((f) => f.rule),
      });
      await within.after?.(t, walletId);
      return { walletId, status, report, unknownKeys };
    });
  }

  /**
   * The policy checker's verdict on a vault now: its signers (a fresh chain read, or the last
   * observed state), with each key's holder and device class as the checker sees them today. A
   * vault is checked when it is added; this catches what changed since, such as the declared-hardware
   * switch being turned off (D1: a cold backup whose hardware was only declared then fails rule C5),
   * or a key the vault lists being registered since (its holder may then reach a threshold alone: C2).
   * `roles` are the signer roles the vault was added with (checker_report.roles): roles are stored
   * per key and a later vault setup may give a shared key another role, which must not change how
   * this vault is checked. A key without a stored role (added on chain since, or a vault added
   * before roles were stored) gets its current role. `allowDeclared` overrides the switch
   * (listWallets uses it to tell whether a vault passes only because of declared hardware).
   */
  private async recheck(t: Db, orgId: string, state: SignerState, roles?: SignerRoles | null, allowDeclared = this.allowDeclaredHardware) {
    const { config, unknownKeys } = await this.signerConfig(t, orgId, state, allowDeclared, roles);
    return { ...checkSignerConfig(config), unknownKeys, config };
  }

  /**
   * Map observed chain signers to people and roles for the policy checker. A key's role is its
   * entry in `roles` when there is one (see recheck), otherwise its stored signer role, otherwise
   * its holder's org role; its device class always comes from today's data (checkerDeviceClass).
   */
  private async signerConfig(t: Db, orgId: string, state: SignerState, allowDeclared = this.allowDeclaredHardware, roles?: SignerRoles | null): Promise<{ config: SignerConfig; unknownKeys: string[] }> {
    const keys = state.signers.map((s) => s.key);
    const known = await t.query<{ public_key: string; person_id: string; device_class: DeviceClass; declared_hardware: boolean; signer_role: SignerRole | null; role: Role | null }>(
      `SELECT k.public_key, k.person_id, k.device_class, k.declared_hardware, k.signer_role, m.role
         FROM signing_keys k LEFT JOIN memberships m ON m.person_id = k.person_id AND m.org_id = $1
        WHERE k.public_key = ANY($2)`,
      [orgId, keys],
    );
    const byKey = new Map(known.rows.map((r) => [r.public_key, r]));
    const unknownKeys: string[] = [];
    const roleFor = (r: { signer_role: SignerRole | null; role: Role | null }): SignerRole =>
      r.signer_role ?? (r.role === 'owner' || r.role === 'admin' ? r.role : 'approver');
    return {
      unknownKeys,
      config: {
        master: { key: state.address, weight: state.masterWeight },
        createdByStellarOS: false,
        thresholds: state.thresholds,
        signers: state.signers.map((s) => {
          const k = byKey.get(s.key);
          if (!k) unknownKeys.push(s.key);
          return {
            key: s.key,
            weight: s.weight,
            kind: s.kind as SignerKind,
            role: storedRole(roles, s.key) ?? (k ? roleFor(k) : 'approver'),
            device: k ? checkerDeviceClass(k, allowDeclared) : 'external_wallet',
            personId: k?.person_id ?? `unregistered:${s.key}`,
          };
        }),
      },
    };
  }

  // -------------------------------------------------------------------------------------------
  // Proposals

  async proposePayment(input: {
    orgId: string;
    actor: string;
    walletId: string;
    idempotencyKey: string;
    destination: string;
    asset: { code: 'XLM' } | { code: string; issuer: string };
    amount: string;
    memo?: string;
    origin?: 'ui' | 'api' | 'csv' | 'ai';
    /** Set when a system proposed with an API key: the audit record names the key, and the person it acts for. */
    apiKey?: { id: string; prefix: string };
  }) {
    await this.requireRole(input.orgId, input.actor, ['owner', 'admin', 'preparer', 'approver']);
    const existing = (
      await this.db.query<{ id: string; wallet_id: string; api_key_id: string | null; created_by: string; intent: { destination?: string; amount?: string; memo?: string | null; asset?: { code?: string; issuer?: string } } }>(
        `SELECT p.id, p.wallet_id, p.api_key_id, p.created_by, rv.intent
           FROM proposals p JOIN proposal_revisions rv ON rv.proposal_id = p.id AND rv.rev = 1
          WHERE p.org_id = $1 AND p.idempotency_key = $2`,
        [input.orgId, input.idempotencyKey],
      )
    ).rows[0];
    if (existing) {
      // A retry gets its proposal back only when it is the same request: the same vault and payment,
      // from the same caller (the same API key, or the same person). Anything else learns nothing
      // about the proposal: an API key limited to one vault, or without the 'read' scope, must not
      // read through a retry, and nobody is told "created" for a payment that is not the one they sent.
      const plain = (a: string | undefined) => (a ?? '').replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '');
      const was = existing.intent;
      const same =
        existing.wallet_id === input.walletId &&
        existing.api_key_id === (input.apiKey?.id ?? null) &&
        existing.created_by === input.actor &&
        was.destination === input.destination &&
        plain(was.amount) === plain(input.amount) &&
        (was.memo ?? null) === (input.memo ?? null) &&
        was.asset?.code === input.asset.code &&
        (was.asset?.issuer ?? '') === ('issuer' in input.asset ? input.asset.issuer : '');
      if (!same) throw err('IDEMPOTENCY_KEY_REUSED', 409, 'this Idempotency-Key was already used for another request');
      return this.getProposal(input.orgId, input.actor, existing.id);
    }

    // Step 2: validation
    const wallet = await this.wallet(input.orgId, input.walletId);
    if (wallet.status !== 'active') throw err('WALLET_NOT_ACTIVE', 409, `vault is ${wallet.status}; fix its signer setup before proposing payments`);
    if (!StrKey.isValidEd25519PublicKey(input.destination) && !StrKey.isValidMed25519PublicKey(input.destination))
      throw err('INVALID_DESTINATION', 400, 'destination must be a G… or M… address (classic payments cannot go to contract addresses)');
    if (input.destination === wallet.address) throw err('SELF_PAYMENT', 400, 'destination is the vault itself');
    let amountStroops: bigint;
    try {
      amountStroops = parseClassicAmount(input.amount);
    } catch (e) {
      throw err((e as AmountError).code ?? 'AMOUNT_INVALID', 400, (e as Error).message);
    }
    let asset: Asset;
    try {
      asset = 'issuer' in input.asset ? new Asset(input.asset.code, input.asset.issuer) : Asset.native();
    } catch {
      throw err('INVALID_ASSET', 400, 'asset must be XLM or a code + issuer');
    }
    if (input.memo !== undefined && Buffer.byteLength(input.memo, 'utf8') > 28) throw err('MEMO_TOO_LONG', 400, 'text memos are at most 28 bytes');

    // Fresh, cross-checked chain state for the source (step 3 needs it; step 4 needs the sequence).
    const state = await this.chain.getAccount(wallet.address);
    if (!state) throw err('VAULT_ACCOUNT_GONE', 409, 'vault account no longer exists');
    // The vault passed the safety checks when it was added; it must still pass them now, on its
    // signers as the chain shows them, with the signer roles it was added with and each key's holder
    // and device class as they are today. Turning the declared-hardware switch off (D1) makes a vault
    // whose cold backup was only declared fail rule C5 here, and registering a key the vault lists can
    // make it fail C2; a later vault that gives a shared key another role does not. Nothing is
    // written: the refusal holds for as long as the vault fails.
    const check = await this.recheck(this.db, input.orgId, state, wallet.checker_report?.roles);
    if (!check.ok) {
      const violations = check.findings.filter((f) => f.severity === 'violation');
      throw err('WALLET_NOT_ACTIVE', 409, `vault fails the safety checks now (${violations.map((f) => `${f.rule}: ${f.message}`).join('; ')}); no new payments until its signer setup is fixed`);
    }

    const proposalId = randomUUID();
    const intent = { type: 'Payment', walletId: input.walletId, destination: input.destination, asset: input.asset, amount: formatClassic(amountStroops), memo: input.memo ?? null };

    return this.db.tx(async (t) => {
      if (input.apiKey) {
        // The key was checked before the chain reads above. Check again, holding the row, so a key
        // revoked in the meantime (revoke() locks the same row) creates nothing, and so does a key
        // whose creator is no longer an owner or admin.
        const k = (await t.query<{ revoked_at: unknown; created_by: string }>('SELECT revoked_at, created_by FROM api_keys WHERE id = $1 AND org_id = $2 FOR SHARE', [input.apiKey.id, input.orgId])).rows[0];
        if (!k || k.revoked_at !== null || k.created_by !== input.actor) throw err('UNAUTHENTICATED', 401, 'API key is not valid');
        const role = (await t.query<{ role: Role }>('SELECT role FROM memberships WHERE org_id = $1 AND person_id = $2', [input.orgId, input.actor])).rows[0]?.role;
        if (role !== 'owner' && role !== 'admin') throw err('API_KEY_SCOPE', 403, 'the person who created this API key is no longer an owner or admin');
      }
      // Step 4: construction, in a lane slot.
      const slot = await this.reserveSlot(t, input.walletId, state.sequence);
      const maxTime = Math.floor(this.now().getTime() / 1000) + (this.deps.roundTtlSeconds ?? 72 * 3600);
      const builder = new TransactionBuilder(new Account(wallet.address, (slot.seq - 1n).toString()), {
        fee: String(this.deps.maxFeePerOp ?? 1000),
        networkPassphrase: this.passphrase,
        ...(input.memo ? { memo: Memo.text(input.memo) } : {}),
      })
        .addOperation(Operation.payment({ destination: input.destination, asset, amount: formatClassic(amountStroops) }))
        .setMinAccountSequence(slot.minSeq.toString())
        .setTimebounds(0, maxTime);
      const tx = builder.build();

      // Step 5: explanation from the exact bytes approvers will sign.
      const explainContext = {
        now: Math.floor(this.now().getTime() / 1000),
        accounts: [{ address: state.address, thresholds: state.thresholds, signers: [...state.signers.map((s) => ({ key: s.key, weight: s.weight })), { key: state.address, weight: state.masterWeight }] }],
      };
      const explanation = explain({ xdr: tx.toXDR(), network: this.chain.network, context: explainContext });
      const exHash = explanationHash(explanation);
      let s = 'DRAFT' as ProposalState;
      const step = (e: ProposalEvent) => (s = next(s, e));
      step({ type: 'SUBMIT_FOR_VALIDATION' });
      step({ type: 'VALIDATION_PASSED' });
      if (explanation.completeness !== 'full') {
        step({ type: 'RISK_BLOCKED', reason: 'explanation incomplete' });
      } else {
        step({ type: 'RISK_PASSED' });
        step({ type: 'REVIEW_COMPLETE' });
        step({ type: 'ROUND_OPENED' });
      }
      const required = explanation.thresholds.find((r) => r.account === wallet.address)?.required ?? 'medium';

      await t.query(
        `INSERT INTO proposals (id, org_id, wallet_id, intent_type, origin, created_by, idempotency_key, state, api_key_id) VALUES ($1, $2, $3, 'Payment', $4, $5, $6, $7, $8)`,
        [proposalId, input.orgId, input.walletId, input.origin ?? 'api', input.actor, input.idempotencyKey, s, input.apiKey?.id ?? null],
      );
      await t.query('INSERT INTO proposal_revisions (proposal_id, rev, intent, explanation, explanation_hash, explain_context) VALUES ($1, 1, $2, $3, $4, $5)', [
        proposalId,
        JSON.stringify(intent),
        JSON.stringify(explanation),
        exHash,
        JSON.stringify(explainContext),
      ]);
      await this.audit(t, input.orgId, 'proposal.created', `proposal:${proposalId}`, input.apiKey ? `apikey:${input.apiKey.prefix}` : `person:${input.actor}`, {
        intent,
        explanationHash: exHash,
        state: s,
        ...(input.apiKey ? { onBehalfOf: `person:${input.actor}` } : {}),
      });
      if (s === 'BLOCKED') return { proposalId, state: s, explanation, explanationHash: exHash, roundId: null };

      const roundId = randomUUID();
      await t.query(
        `INSERT INTO signing_rounds (id, proposal_id, rev, tx_xdr, tx_hash, slot, seq, min_seq, required, max_time, state, state_changed_at)
         VALUES ($1, $2, 1, $3, $4, $5, $6, $7, $8, to_timestamp($9), 'open', $10)`,
        [roundId, proposalId, tx.toXDR(), Buffer.from(tx.hash()).toString('hex'), slot.slot, slot.seq.toString(), slot.minSeq.toString(), required, maxTime, this.now().toISOString()],
      );
      await this.audit(t, input.orgId, 'round.opened', `round:${roundId}`, 'system:kernel', { proposalId, txHash: Buffer.from(tx.hash()).toString('hex'), seq: slot.seq.toString(), required });
      return { proposalId, state: s, explanation, explanationHash: exHash, roundId };
    });
  }

  /** Reserve a sequence slot (architecture §7.4). maxOpen defaults to 1 until device spikes pass. */
  private async reserveSlot(t: Db, walletId: string, chainSeq: bigint) {
    const lane = (await t.query<{ base_seq: string; high_water: number; max_open: number }>('SELECT base_seq, high_water, max_open FROM sequence_lanes WHERE wallet_id = $1 FOR UPDATE', [walletId])).rows[0];
    if (!lane) throw err('LANE_MISSING', 500, 'vault has no sequence lane');
    const open = await t.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM signing_rounds r JOIN proposals p ON p.id = r.proposal_id WHERE p.wallet_id = $1 AND r.state IN ('open', 'threshold_met')`,
      [walletId],
    );
    const openCount = Number(open.rows[0]?.n ?? 0);
    if (openCount >= lane.max_open) throw err('LANE_FULL', 409, 'another payment run is already collecting signatures on this vault; finish or cancel it first');
    let base = BigInt(lane.base_seq);
    let high = lane.high_water;
    if (openCount === 0) {
      base = chainSeq; // lane reset: re-read from chain
      high = 0;
    }
    const slot = high + 1;
    await t.query('UPDATE sequence_lanes SET base_seq = $2, high_water = $3 WHERE wallet_id = $1', [walletId, base.toString(), slot]);
    return { slot, seq: base + BigInt(slot), minSeq: base };
  }

  async getProposal(orgId: string, actor: string, proposalId: string) {
    await this.requireRole(orgId, actor, ['owner', 'admin', 'approver', 'preparer', 'viewer']);
    const p = (await this.db.query<{ id: string; state: ProposalState; wallet_id: string }>('SELECT id, state, wallet_id FROM proposals WHERE id = $1 AND org_id = $2', [proposalId, orgId])).rows[0];
    if (!p) throw err('NOT_FOUND', 404, 'proposal not found');
    const rev = (await this.db.query<{ explanation: Explanation; explanation_hash: string }>('SELECT explanation, explanation_hash FROM proposal_revisions WHERE proposal_id = $1 ORDER BY rev DESC LIMIT 1', [proposalId])).rows[0];
    const round = (await this.db.query<{ id: string; state: string }>('SELECT id, state FROM signing_rounds WHERE proposal_id = $1 ORDER BY created_at DESC LIMIT 1', [proposalId])).rows[0];
    return { proposalId, state: p.state, explanation: rev?.explanation, explanationHash: rev?.explanation_hash, roundId: round?.id ?? null, roundState: round?.state ?? null };
  }

  // -------------------------------------------------------------------------------------------
  // Signing rounds

  /** Only the roles that can sign or reject a round may get a signing ticket for it. */
  async requireRoundSigner(actor: string, roundId: string): Promise<void> {
    const r = await this.round(roundId);
    await this.requireRole(r.org_id, actor, ['owner', 'admin', 'approver']);
  }

  async getRound(actor: string, roundId: string) {
    const r = await this.round(roundId);
    await this.requireRole(r.org_id, actor, ['owner', 'admin', 'approver', 'preparer', 'viewer']);
    const rev = (await this.db.query<{ explanation: unknown; explanation_hash: string; explain_context: unknown }>('SELECT explanation, explanation_hash, explain_context FROM proposal_revisions WHERE proposal_id = $1 AND rev = $2', [r.proposal_id, r.rev])).rows[0]!;
    const sigs = await this.db.query<{ public_key: string }>('SELECT public_key FROM signatures WHERE round_id = $1', [roundId]);
    return {
      roundId,
      state: r.state,
      network: this.chain.network,
      networkPassphrase: this.passphrase,
      txXdr: r.tx_xdr,
      txHash: r.tx_hash,
      required: r.required,
      explanation: rev.explanation,
      explanationHash: rev.explanation_hash,
      /** Inputs given to the Explainer, so the signing origin can recompute the same hash from the XDR. */
      explainContext: rev.explain_context,
      signedBy: sigs.rows.map((s) => s.public_key),
    };
  }

  /**
   * An approver adds their signature. The key must be registered to the acting person (you can only
   * approve as yourself) and must verify over this round's transaction hash.
   */
  async addSignature(input: { actor: string; roundId: string; publicKey: string; signature: string }) {
    const r = await this.round(input.roundId);
    await this.requireRole(r.org_id, input.actor, ['owner', 'admin', 'approver']);
    if (r.state !== 'open') throw err('ROUND_NOT_OPEN', 409, `round is ${r.state}`);
    if (new Date(r.max_time).getTime() < this.now().getTime()) {
      // Lazy expiry; the worker's sweep does the same. Whichever comes first writes the record.
      await this.transitionRound(r, { from: 'open', to: 'expired', events: [{ type: 'ROUND_EXPIRED' }], actor: 'system:kernel', payload: { maxTime: isoTime(r.max_time) } });
      throw err('ROUND_EXPIRED', 409, 'round expired');
    }
    const key = (await this.db.query<{ person_id: string }>('SELECT person_id FROM signing_keys WHERE public_key = $1', [input.publicKey])).rows[0];
    if (!key || key.person_id !== input.actor) throw err('KEY_NOT_YOURS', 403, 'this key is not registered to you');

    const tx = this.parse(r.tx_xdr);
    const requirement = this.requirement(r.observed, r.address, r.required as Level);
    const { verified, rejected } = verifySignatures(tx, [{ publicKey: input.publicKey, signature: input.signature }], [requirement]);
    if (!verified.has(input.publicKey)) throw err('SIGNATURE_REJECTED', 400, `signature rejected: ${rejected[0]?.reason ?? 'unknown'}`);

    await this.db.tx(async (t) => {
      // Lock the round: a signature is only stored while the round is open, so a cancel, expiry or
      // rejection that commits first wins, and one that comes later waits for this transaction.
      const cur = (await t.query<{ state: string }>('SELECT state FROM signing_rounds WHERE id = $1 FOR UPDATE', [input.roundId])).rows[0];
      if (cur?.state !== 'open') throw err('ROUND_NOT_OPEN', 409, `round is ${cur?.state ?? 'gone'}`);
      const added = await t.query('INSERT INTO signatures (round_id, public_key, signature, person_id) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING RETURNING public_key', [input.roundId, input.publicKey, input.signature, input.actor]);
      // The same key signing again changes nothing and is not recorded twice.
      if (added.rows.length) await this.audit(t, r.org_id, 'signature.added', `round:${input.roundId}`, `person:${input.actor}`, { proposalId: r.proposal_id, publicKey: input.publicKey, txHash: r.tx_hash });
    });

    // Try to assemble with everything collected so far (dry run on a fresh copy).
    const all = (await this.db.query<{ public_key: string; signature: string }>('SELECT public_key, signature FROM signatures WHERE round_id = $1', [input.roundId])).rows.map((s) => ({ publicKey: s.public_key, signature: s.signature }));
    const dry = assemble(this.parse(r.tx_xdr), all, [requirement]);
    if (!dry.ok) return { state: 'open' as const, coverage: dry.coverage[0] };

    const submitted = await this.submitRound(input.roundId);
    return { state: submitted.state, coverage: dry.coverage[0], submission: submitted };
  }

  async rejectRound(input: { actor: string; roundId: string; reason?: string }) {
    const r = await this.round(input.roundId);
    await this.requireRole(r.org_id, input.actor, ['owner', 'admin', 'approver']);
    if (r.state !== 'open') throw err('ROUND_NOT_OPEN', 409, `round is ${r.state}`);
    const moved = await this.transitionRound(r, { from: 'open', to: 'rejected', events: [{ type: 'APPROVER_REJECTED', by: input.actor }], actor: `person:${input.actor}`, payload: { reason: input.reason ?? null } });
    if (!moved) throw err('ROUND_NOT_OPEN', 409, 'round is no longer open');
    return { state: 'rejected' as const };
  }

  /**
   * An owner or admin stops a payment while its signatures are being collected. The kernel will not
   * submit it and the round takes no more signatures. Signatures already given stay stored here
   * (they are evidence); the transaction itself stops being valid at its max_time.
   */
  async cancelRound(input: { actor: string; roundId: string; reason?: string }) {
    const r = await this.round(input.roundId);
    await this.requireRole(r.org_id, input.actor, ['owner', 'admin']);
    const reason = input.reason?.trim() || null;
    if (reason && reason.length > 500) throw err('REASON_TOO_LONG', 400, 'the reason is at most 500 characters');
    if (r.state !== 'open') throw err('ROUND_NOT_OPEN', 409, `round is ${r.state}`);
    const moved = await this.transitionRound(r, {
      from: 'open',
      to: 'cancelled',
      events: [{ type: 'CANCELLED', by: input.actor }],
      actor: `person:${input.actor}`,
      payload: { reason, validUntil: isoTime(r.max_time) },
      // Counted after the move: the round row is locked, so no signature can slip in after this.
      within: async (t) => ({ signaturesHeld: Number((await t.query<{ n: string }>('SELECT count(*)::text AS n FROM signatures WHERE round_id = $1', [input.roundId])).rows[0]?.n ?? 0) }),
    });
    if (!moved) throw err('ROUND_NOT_OPEN', 409, 'round is no longer open');
    return { state: 'cancelled' as const };
  }

  /**
   * Pre-submission re-check against fresh chain state, then submit exactly the needed signatures.
   *
   * Two steps, each one database transaction with its audit record: (1) open → threshold_met with
   * the signed envelope stored; (2) after chain.submit, the submission row and the move to
   * submitted or failed. If submit throws, the transaction may or may not have reached the
   * network: the round still moves to submitted, with an 'unknown' submission, and the worker
   * resolves it by hash (confirmRound). If the process stops between (1) and (2), sweep() does the
   * same after a grace period. Nothing here ever submits the same round twice.
   *
   * Called only by addSignature, after the signature has been stored. From that point it never
   * throws a ServiceError (a refusal), so a signing ticket is not handed back after its write.
   * Every answer is the state actually stored: if the sweep moved the round first, that state.
   */
  private async submitRound(roundId: string) {
    const r = await this.round(roundId);
    if (r.state !== 'open') return { state: r.state }; // another request got here first
    const fresh = await this.chain.getAccount(r.address);
    // The vault was merged away (or the network was reset): nothing can be submitted. The round stays
    // open and the sweep expires it at its time limit.
    if (!fresh) return { state: 'open' as const, reason: 'the vault account no longer exists on the network' };
    if (fresh.sequence >= BigInt(r.seq)) {
      const moved = await this.transitionRound(r, { from: 'open', to: 'stale', events: [{ type: 'SEQUENCE_CONSUMED_ELSEWHERE' }], actor: 'system:kernel', payload: { chainSeq: fresh.sequence.toString() } });
      return { state: moved ? ('stale' as const) : await this.roundState(roundId) };
    }
    const requirement = this.requirement(observedJson(fresh), r.address, r.required as Level);
    const all = (await this.db.query<{ public_key: string; signature: string }>('SELECT public_key, signature FROM signatures WHERE round_id = $1', [roundId])).rows.map((s) => ({ publicKey: s.public_key, signature: s.signature }));
    const tx = this.parse(r.tx_xdr);
    const result = assemble(tx, all, [requirement]);
    if (!result.ok) {
      // Signers changed on chain since the round opened: do not submit an under-signed transaction.
      // The round stays open and the proposal stays SIGNING; nothing has been marked threshold-met yet.
      await this.db.tx(async (t) => {
        await t.query('UPDATE wallets SET observed = $2 WHERE id = $1', [r.wallet_id, JSON.stringify(observedJson(fresh))]);
        await this.audit(t, r.org_id, 'round.recheck_failed', `round:${roundId}`, 'system:kernel', { coverage: result.coverage });
      });
      return { state: 'open' as const, reason: 'signer set changed on chain; more signatures needed' };
    }
    const signedXdr = tx.toXDR();
    const met = await this.transitionRound(r, {
      from: 'open',
      to: 'threshold_met',
      events: [{ type: 'THRESHOLD_MET' }],
      actor: 'system:kernel',
      payload: { coverage: result.coverage[0], attached: result.attached },
      within: async (t) => void (await t.query('UPDATE signing_rounds SET signed_xdr = $2 WHERE id = $1', [roundId, signedXdr])),
    });
    // Lost the race: another request is submitting this round, or it was cancelled or expired.
    if (!met) return { state: await this.roundState(roundId) };

    let outcome: SubmitOutcome | undefined;
    let error: string | undefined;
    try {
      outcome = await this.chain.submit(tx);
    } catch (e) {
      // Only a code: provider error messages can contain the RPC URL, and RPC URLs can hold API keys.
      error = e instanceof ChainError ? e.code : 'SUBMIT_ERROR';
    }
    const recordSubmission = (status: SubmissionStatus, code: string | null) => async (t: Db) =>
      void (await t.query('INSERT INTO submissions (id, round_id, tx_hash, status, code, created_at) VALUES ($1, $2, $3, $4, $5, $6)', [randomUUID(), roundId, r.tx_hash, status, code, this.now().toISOString()]));

    // A txBadSeq right after our own fresh read showed the sequence unused most likely means that
    // this very transaction applied (through a provider whose answer was lost), so it is not taken
    // as final either. If another transaction did use the sequence, confirmRound marks the round
    // stale once its time limit has passed.
    if (!outcome || (outcome.status === 'rejected' && outcome.code === 'txBadSeq')) {
      // The transaction may or may not have reached the network; its hash is fixed, so the worker
      // finds out which (confirmRound). A late answer never moves the round twice (guarded update).
      const code = outcome?.status === 'rejected' ? outcome.code : (error ?? null);
      const moved = await this.transitionRound(r, {
        from: 'threshold_met',
        to: 'submitted',
        events: [{ type: 'SUBMITTED' }],
        actor: 'system:submitter',
        payload: { txHash: r.tx_hash, attached: result.attached, outcome: 'unknown', error: code },
        within: recordSubmission('unknown', code),
      });
      if (!moved) return { state: await this.roundState(roundId) }; // the sweep recovered it first
      return { state: 'submitted' as const, txHash: r.tx_hash, outcome: 'unknown' as const };
    }
    if (outcome.status === 'rejected') {
      // Refused before the ledger by every provider: no fee, no sequence used.
      const moved = await this.transitionRound(r, {
        from: 'threshold_met',
        to: 'failed',
        events: [{ type: 'SUBMITTED' }, { type: 'FAILED_ONCHAIN', reason: outcome.code }],
        actor: 'system:submitter',
        payload: { txHash: r.tx_hash, code: outcome.code, attached: result.attached },
        within: recordSubmission('rejected', outcome.code),
      });
      // A late refusal after the sweep moved the round to submitted is dropped: the state stored
      // there (outcome unknown, resolved by hash) is the safe one.
      if (!moved) return { state: await this.roundState(roundId) };
      return { state: 'failed' as const, code: outcome.code };
    }
    const moved = await this.transitionRound(r, {
      from: 'threshold_met',
      to: 'submitted',
      events: [{ type: 'SUBMITTED' }],
      actor: 'system:submitter',
      payload: { txHash: outcome.hash || r.tx_hash, attached: result.attached },
      within: recordSubmission(outcome.status, null),
    });
    if (!moved) return { state: await this.roundState(roundId) };
    return { state: 'submitted' as const, txHash: outcome.hash || r.tx_hash };
  }

  /**
   * Find out what happened to a submitted round, by its transaction hash (a worker calls this; tests
   * call it directly). A hash the network does not know may still land while the transaction's time
   * limit allows: the round only ends without a ledger result once max_time has passed by a margin,
   * and then only on fresh chain reads: sequence still unused → expired (it never ran, and never
   * can); sequence used by something else → stale.
   */
  async confirmRound(roundId: string) {
    const r = await this.round(roundId);
    if (r.state !== 'submitted') return { state: r.state };
    let outcome = await this.chain.getOutcome(r.tx_hash);
    if (outcome.status !== 'success' && outcome.status !== 'failed') {
      if (this.now().getTime() < new Date(r.max_time).getTime() + SETTLE_MARGIN_MS) return { state: 'submitted' as const };
      const fresh = await this.chain.getAccount(r.address);
      // Ask again after the sequence read, so a transaction that landed in between is not missed.
      outcome = await this.chain.getOutcome(r.tx_hash);
      if (outcome.status !== 'success' && outcome.status !== 'failed') {
        // No account any more: it was merged away, so its sequence can never match this transaction.
        const unused = fresh !== null && fresh.sequence < BigInt(r.seq);
        const chainSeq = fresh?.sequence.toString() ?? null;
        const moved = await this.transitionRound(r, {
          from: 'submitted',
          to: unused ? 'expired' : 'stale',
          events: [unused ? { type: 'NEVER_APPLIED' } : { type: 'SEQUENCE_CONSUMED_ELSEWHERE' }],
          actor: 'system:submitter',
          payload: { txHash: r.tx_hash, maxTime: isoTime(r.max_time), seq: r.seq, chainSeq },
          within: async (t) =>
            void (await t.query('UPDATE submissions SET status = $2, code = $3 WHERE round_id = $1', [roundId, unused ? 'not_applied' : 'not_found', unused ? 'TIME_LIMIT_PASSED' : 'SEQUENCE_USED_ELSEWHERE'])),
        });
        if (!moved) return { state: await this.roundState(roundId) };
        if (fresh) await this.refreshObserved(r, fresh);
        return { state: unused ? ('expired' as const) : ('stale' as const) };
      }
    }
    const confirmed = outcome.status === 'success';
    const ledger = 'ledger' in outcome ? outcome.ledger : null;
    const code = 'code' in outcome ? outcome.code : null;
    const moved = await this.transitionRound(r, {
      from: 'submitted',
      to: confirmed ? 'confirmed' : 'failed',
      events: [confirmed ? { type: 'CONFIRMED_ONCHAIN', ledger: ledger ?? 0 } : { type: 'FAILED_ONCHAIN', reason: code ?? 'failed' }],
      actor: 'system:submitter',
      eventType: confirmed ? 'transaction.confirmed' : 'transaction.failed',
      subjectRef: `proposal:${r.proposal_id}`,
      payload: { txHash: r.tx_hash, ...(ledger !== null ? { ledger } : {}), ...(code !== null ? { code } : {}) },
      within: async (t) => void (await t.query('UPDATE submissions SET status = $2, code = $3, ledger = $4 WHERE round_id = $1', [roundId, outcome.status, code, ledger])),
    });
    if (!moved) return { state: await this.roundState(roundId) }; // another worker recorded it
    // Refresh the vault's observed state after any on-chain change.
    const fresh = await this.chain.getAccount(r.address);
    if (fresh) await this.refreshObserved(r, fresh);
    return { state: confirmed ? ('confirmed' as const) : ('failed' as const) };
  }

  /**
   * Worker step: poll up to `limit` submitted rounds once, the least recently checked first, and mark
   * them checked. A round whose outcome cannot be decided yet (unknown until its time limit has
   * passed) therefore cannot keep newer rounds from being polled, which matters because the network
   * only keeps recent transactions for lookup by hash. last_checked_at is the worker's bookkeeping,
   * not a state change, so it has no audit record. Safe to run repeatedly and from several workers
   * (SKIP LOCKED: two workers take different rounds).
   */
  async confirmPending(limit = 50): Promise<{ checked: number; finished: number }> {
    const rows = await this.db.query<{ id: string }>(
      `UPDATE signing_rounds SET last_checked_at = $1
        WHERE id IN (SELECT id FROM signing_rounds WHERE state = 'submitted' ORDER BY last_checked_at NULLS FIRST, created_at LIMIT $2 FOR NO KEY UPDATE SKIP LOCKED)
        RETURNING id`,
      [this.now().toISOString(), limit],
    );
    let finished = 0;
    for (const r of rows.rows) {
      const res = await this.confirmRound(r.id).catch(() => ({ state: 'submitted' }));
      if (res.state !== 'submitted') finished++;
    }
    return { checked: rows.rows.length, finished };
  }

  /**
   * Worker step, next to confirmPending. Safe to run repeatedly and from several workers.
   *  - Open rounds past their max_time expire: they can no longer be submitted. Round expired,
   *    proposal EXPIRED, one audit record.
   *  - Rounds left in threshold_met longer than a grace period were interrupted between "enough
   *    signatures" and the submission result (a crash or restart). They move to submitted with an
   *    'unknown' submission, and confirmRound resolves them by hash. Never submitted again here.
   */
  async sweep(): Promise<{ expired: number; recovered: number }> {
    const now = this.now();
    const due = await this.db.query<{ id: string }>(`SELECT id FROM signing_rounds WHERE state = 'open' AND max_time < $1 ORDER BY created_at LIMIT 50`, [now.toISOString()]);
    let expired = 0;
    for (const { id } of due.rows) {
      const r = await this.round(id);
      if (await this.transitionRound(r, { from: 'open', to: 'expired', events: [{ type: 'ROUND_EXPIRED' }], actor: 'system:sweeper', payload: { maxTime: isoTime(r.max_time) } })) expired++;
    }
    const cutoff = new Date(now.getTime() - SUBMIT_GRACE_MS).toISOString();
    const stuck = await this.db.query<{ id: string }>(`SELECT id FROM signing_rounds WHERE state = 'threshold_met' AND state_changed_at < $1 ORDER BY created_at LIMIT 50`, [cutoff]);
    let recovered = 0;
    for (const { id } of stuck.rows) {
      const r = await this.round(id);
      const moved = await this.transitionRound(r, {
        from: 'threshold_met',
        to: 'submitted',
        events: [{ type: 'SUBMITTED' }],
        actor: 'system:sweeper',
        payload: { txHash: r.tx_hash, outcome: 'unknown', error: 'INTERRUPTED' },
        within: async (t) =>
          void (await t.query('INSERT INTO submissions (id, round_id, tx_hash, status, code, created_at) VALUES ($1, $2, $3, $4, $5, $6)', [randomUUID(), id, r.tx_hash, 'unknown', 'INTERRUPTED', now.toISOString()])),
      });
      if (moved) recovered++;
    }
    return { expired, recovered };
  }

  async auditTrail(orgId: string, actor: string) {
    await this.requireRole(orgId, actor, ['owner', 'admin', 'viewer']);
    const records = await readChain(this.db, orgId);
    const verification = verifyChain(records);
    const last = records.at(-1);
    return { records, verification, head: { count: last?.seq ?? 0, head: last?.hash ?? '0'.repeat(64) } };
  }

  /**
   * One page of the audit log: the records after sequence number `after`, oldest first. The chain
   * is not verified here (that takes the whole log): `head` says where the chain ends, and the
   * caller checks each page against the one before it.
   */
  async auditPage(orgId: string, actor: string, after: number, limit: number) {
    await this.requireRole(orgId, actor, ['owner', 'admin', 'viewer']);
    // The head is read first and the page cut at it, so `head` is never behind the records it comes with.
    const head = await readHead(this.db, orgId);
    const records = (await readChainPage(this.db, orgId, after, limit)).filter((r) => r.seq <= head.count);
    return { records, head };
  }

  // -------------------------------------------------------------------------------------------
  // Helpers

  private parse(xdrB64: string): Transaction {
    return TransactionBuilder.fromXDR(xdrB64, this.passphrase) as Transaction;
  }

  private requirement(observed: ObservedJson, address: string, required: Level): AccountRequirement {
    return {
      account: address,
      required,
      thresholds: observed.thresholds,
      signers: [...observed.signers.map((s) => ({ key: s.key, weight: s.weight })), { key: address, weight: observed.masterWeight }],
    };
  }

  private async wallet(orgId: string, walletId: string) {
    const w = (await this.db.query<{ address: string; status: string; observed: ObservedJson; checker_report: CheckerReportJson | null }>('SELECT address, status, observed, checker_report FROM wallets WHERE id = $1 AND org_id = $2', [walletId, orgId])).rows[0];
    if (!w) throw err('NOT_FOUND', 404, 'vault not found');
    return w;
  }

  private async round(roundId: string) {
    const r = (
      await this.db.query<{
        id: string; proposal_id: string; rev: number; tx_xdr: string; tx_hash: string; seq: string; required: string; max_time: string | Date; state: RoundState;
        org_id: string; wallet_id: string; address: string; observed: ObservedJson;
      }>(
        `SELECT r.*, p.org_id, p.wallet_id, w.address, w.observed
           FROM signing_rounds r JOIN proposals p ON p.id = r.proposal_id JOIN wallets w ON w.id = p.wallet_id
          WHERE r.id = $1`,
        [roundId],
      )
    ).rows[0];
    if (!r) throw err('NOT_FOUND', 404, 'round not found');
    return r;
  }

  private async proposalState(t: Db, proposalId: string): Promise<ProposalState> {
    return (await t.query<{ state: ProposalState }>('SELECT state FROM proposals WHERE id = $1 FOR UPDATE', [proposalId])).rows[0]!.state;
  }

  private async roundState(roundId: string): Promise<RoundState> {
    return (await this.db.query<{ state: RoundState }>('SELECT state FROM signing_rounds WHERE id = $1', [roundId])).rows[0]!.state;
  }

  /**
   * Move a round from `from` to `to` and its proposal through `events`, with one audit record, in one
   * database transaction (invariant 6). The update applies only while the round is still in `from`
   * (UPDATE … WHERE state = from): if another worker or request moved it first, nothing is written,
   * no duplicate audit record either, and this returns false. `within` runs in the same transaction
   * after the move (e.g. the submission row). An event the proposal cannot take throws and rolls the
   * whole move back: round and proposal always move together.
   */
  private async transitionRound(
    r: { id: string; proposal_id: string; org_id: string },
    move: {
      from: RoundState;
      to: RoundState;
      events: ProposalEvent[];
      actor: string;
      payload: Record<string, unknown>;
      /** Audit event type; default `round.<to>`. */
      eventType?: string;
      /** Audit subject; default `round:<id>`. */
      subjectRef?: string;
      /** Runs in the same transaction, after the move; may add to the audit payload. */
      within?: (t: Db) => Promise<Record<string, unknown> | void>;
    },
  ): Promise<boolean> {
    return this.db.tx(async (t) => {
      const moved = await t.query('UPDATE signing_rounds SET state = $3, state_changed_at = $4 WHERE id = $1 AND state = $2 RETURNING id', [r.id, move.from, move.to, this.now().toISOString()]);
      if (moved.rows.length === 0) return false;
      const from = await this.proposalState(t, r.proposal_id);
      const to = move.events.reduce<ProposalState>((s, e) => next(s, e), from);
      if (to !== from) await t.query('UPDATE proposals SET state = $2, updated_at = now() WHERE id = $1', [r.proposal_id, to]);
      const extra = (await move.within?.(t)) ?? {};
      await this.audit(t, r.org_id, move.eventType ?? `round.${move.to}`, move.subjectRef ?? `round:${r.id}`, move.actor, { proposalId: r.proposal_id, proposalState: to, ...move.payload, ...extra });
      return true;
    });
  }

  /**
   * Store a fresh chain read of a vault after a round ends, with an audit record, in one transaction.
   * Writes nothing when the safety-relevant state (sequence, signers, thresholds, master weight) is
   * unchanged, so a new ledger number alone does not grow the audit log.
   */
  private async refreshObserved(r: { wallet_id: string; org_id: string }, fresh: AccountState) {
    const seen = observedJson(fresh);
    await this.db.tx(async (t) => {
      const cur = (await t.query<{ observed: ObservedJson }>('SELECT observed FROM wallets WHERE id = $1 FOR UPDATE', [r.wallet_id])).rows[0]?.observed;
      const signersChanged = !cur || signerSetup(cur) !== signerSetup(seen);
      if (cur && !signersChanged && cur.sequence === seen.sequence) return;
      await t.query('UPDATE wallets SET observed = $2 WHERE id = $1', [r.wallet_id, JSON.stringify(seen)]);
      await this.audit(t, r.org_id, 'vault.observed_refreshed', `wallet:${r.wallet_id}`, 'system:submitter', { sequence: seen.sequence, ledger: seen.ledger, signersChanged });
    });
  }

  private async audit(t: Db, orgId: string, eventType: string, subjectRef: string, actor: string, payload: Record<string, unknown>) {
    await appendAudit(t, { orgId, eventType, subjectRef, actor, payload, at: this.now().toISOString() });
  }
}

/** 'registered': a new key; 'already_registered': this person had registered this key before. */
export type KeyRecordStatus = 'registered' | 'already_registered';

/**
 * Record a signing key for a person, inside the caller's transaction `t`, after checking that the key
 * signed `message` (SEP-53). Every way of registering a key goes through here (the development route
 * and demos, and the registration link in key-registration.ts), so they all refuse and record the
 * same way:
 *  - the key belongs to someone else: KEY_TAKEN (409), and nothing changes;
 *  - this person already registered it: 'already_registered', nothing changes, no new record;
 *  - a new key: the row (with the message, the proof, how and when it was registered), plus a
 *    signing_key.registered record in EVERY org the person belongs to (in org-id order, so two
 *    registrations cannot deadlock on the audit locks). The record keeps the message and the proof,
 *    so anyone can re-verify the proof from the audit export later;
 *  - with `maxKeys`, a new key beyond that many for the person: KEY_LIMIT (409). Counted under the
 *    person's row lock, so parallel registrations cannot each slip under the limit.
 * A person with no org is refused: the key could never be used, and it would have no audit record.
 */
export async function recordSigningKey(
  t: Db,
  input: {
    personId: string;
    publicKey: string;
    deviceClass: Exclude<DeviceClass, 'stellaros_service'>;
    signerRole?: SignerRole;
    /** The exact message the key signed. */
    message: string;
    /** SEP-53 signature over `message`, base64. */
    proof: string;
    /** Registration time (ISO), from the caller's clock. */
    at: string;
    /** 'registration_link' for the production flow; 'development' for the dev route and the demos. */
    registeredVia: 'registration_link' | 'development';
    /** How the signing page got the key ('in_app', 'freighter', 'pasted'); none on the development path. */
    method?: 'in_app' | 'freighter' | 'pasted';
    /** The person declared the key to be hardware; nobody verified it (D1). Only with hardware_other. */
    declared?: boolean;
    /** Refuse a new key when the person already has this many (KEY_LIMIT). */
    maxKeys?: number;
  },
): Promise<KeyRecordStatus> {
  if (!StrKey.isValidEd25519PublicKey(input.publicKey)) throw err('INVALID_KEY', 400, 'not an ed25519 public key (G…)');
  const declared = input.declared === true;
  if (declared && input.deviceClass !== 'hardware_other') throw err('DECLARED_NOT_HARDWARE', 400, 'only a hardware_other key can be declared hardware');
  if (!sep53Verify(input.publicKey, input.message, input.proof)) throw err('BAD_PROOF', 400, 'the SEP-53 proof does not verify for this person and key');
  // The person's row lock first, on every path, before reading their orgs. inviteMember takes the same
  // lock, so a registration and an invite of the same person run one after the other: the new org's
  // log then records the key either here or in member.added, never neither. NO KEY UPDATE: the key
  // row's reference to the person (KEY SHARE) is not blocked by it.
  await t.query('SELECT id FROM persons WHERE id = $1 FOR NO KEY UPDATE', [input.personId]);
  const orgs = (await t.query<{ org_id: string }>('SELECT org_id FROM memberships WHERE person_id = $1 ORDER BY org_id', [input.personId])).rows.map((r) => r.org_id);
  if (!orgs.length) throw err('NOT_A_MEMBER', 403, 'only a member of an organisation can register a signing key');
  // Counted under the person lock taken above.
  const held = input.maxKeys === undefined ? 0 : Number((await t.query<{ n: string }>('SELECT count(*)::text AS n FROM signing_keys WHERE person_id = $1', [input.personId])).rows[0]?.n ?? 0);
  // If another transaction is inserting the same key, this waits for it; then the row is either
  // inserted here or already there, never both.
  const inserted = await t.query(
    `INSERT INTO signing_keys (public_key, person_id, device_class, signer_role, verified_at, created_at, registered_via, message, proof, declared_hardware)
     VALUES ($1, $2, $3, $4, $5, $5, $6, $7, $8, $9)
     ON CONFLICT (public_key) DO NOTHING RETURNING public_key`,
    [input.publicKey, input.personId, input.deviceClass, input.signerRole ?? null, input.at, input.registeredVia, input.message, input.proof, declared],
  );
  if (!inserted.rows.length) {
    const owner = (await t.query<{ person_id: string }>('SELECT person_id FROM signing_keys WHERE public_key = $1', [input.publicKey])).rows[0];
    if (owner?.person_id !== input.personId) throw err('KEY_TAKEN', 409, 'this key is registered to someone else');
    return 'already_registered';
  }
  // Thrown after the insert, so the caller's transaction rolls it back.
  if (input.maxKeys !== undefined && held >= input.maxKeys) throw err('KEY_LIMIT', 409, `a person can register at most ${input.maxKeys} signing keys`);
  for (const orgId of orgs) {
    await appendAudit(t, {
      orgId,
      eventType: 'signing_key.registered',
      subjectRef: `signing_key:${input.publicKey}`,
      actor: `person:${input.personId}`,
      payload: {
        publicKey: input.publicKey,
        deviceClass: input.deviceClass,
        declared,
        // Spelled out, so an audit export read on its own cannot mistake it for verified hardware.
        ...(declared ? { declaredNote: 'hardware declared by the person, NOT verified' } : {}),
        signerRole: input.signerRole ?? null,
        registeredVia: input.registeredVia,
        method: input.method ?? null,
        message: input.message,
        proof: input.proof,
      },
      at: input.at,
    });
  }
  return 'registered';
}

/** What the policy checker needs from an account: a fresh chain read or a stored observed state. */
type SignerState = Pick<AccountState, 'address' | 'masterWeight' | 'thresholds'> & { signers: { key: string; weight: number; kind: string }[] };

const short = (key: string) => `${key.slice(0, 6)}…${key.slice(-6)}`;

/** The signer role each key had for the policy checker, by public key. */
export type SignerRoles = Record<string, SignerRole>;
const SIGNER_ROLE_VALUES: readonly string[] = ['owner', 'admin', 'approver', 'cold_backup'] satisfies SignerRole[];

/**
 * What wallets.checker_report holds: the checker's verdict when the vault was added, the signer keys
 * it could not match to a person, and `roles`, the role each key was checked with then (vaults added
 * before roles were stored have none).
 */
interface CheckerReportJson {
  ok: boolean;
  findings: { rule: string; severity: string; message: string }[];
  unknownKeys?: string[];
  roles?: SignerRoles;
}

/** The stored role of `key`, if the map has a valid one (the column is JSON: read it defensively). */
function storedRole(roles: SignerRoles | null | undefined, key: string): SignerRole | undefined {
  if (!roles || typeof roles !== 'object' || !Object.hasOwn(roles, key)) return undefined;
  const r = roles[key];
  return typeof r === 'string' && SIGNER_ROLE_VALUES.includes(r) ? r : undefined;
}

interface ObservedJson {
  sequence: string;
  ledger: number;
  masterWeight: number;
  thresholds: { low: number; medium: number; high: number };
  signers: { key: string; weight: number; kind: string }[];
}

function observedJson(s: AccountState): ObservedJson {
  return { sequence: s.sequence.toString(), ledger: s.ledger, masterWeight: s.masterWeight, thresholds: s.thresholds, signers: s.signers };
}

/** Who can sign and how much is needed, in a canonical form (signer order does not matter). */
function signerSetup(o: ObservedJson): string {
  const signers = [...o.signers].map((s) => `${s.key}:${s.weight}:${s.kind}`).sort();
  return JSON.stringify({ m: o.masterWeight, t: [o.thresholds.low, o.thresholds.medium, o.thresholds.high], signers });
}
