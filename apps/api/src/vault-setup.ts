/**
 * Create a new vault from the console (architecture §7.2), testnet flow:
 *
 *   console  → plan(): compile the signer plan from registered keys (policy checker, tiers)
 *            → issue a setup ticket (30 min) → open the signing origin with #setup=<ticket>
 *   signer   → generates a throwaway account key IN MEMORY
 *            → fund(): server asks Friendbot to fund it (testnet only)
 *            → build(): server builds ONE transaction: add every signer, then master weight 0 +
 *              thresholds, explains it, stores its hash
 *            → user reviews; the throwaway key signs once → submit(): server checks the hash and the
 *              signature, submits, waits for the ledger, then imports the vault through the normal
 *              import path (policy checker on the observed chain state)
 * The server never sees a secret key. After setup the throwaway key has weight 0 and is useless.
 * Every step that changes state writes its audit record in the same transaction (invariant 6):
 * vault_setup.started, .funded, .built, .submitted, then signing_key.roles_set, wallet.imported and
 * vault_setup.completed together. Payloads carry no ticket and no token hash.
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { Account, Keypair, Operation, StrKey, TransactionBuilder, type Transaction } from '@stellar/stellar-sdk';
import { appendAudit } from '@stellaros/audit';
import { ChainError, PASSPHRASE, type AccountState, type ChainAccess, type SubmitOutcome } from '@stellaros/chain-stellar';
import type { Db } from '@stellaros/db';
import { explain, explanationHash } from '@stellaros/explainer';
import { checkSignerConfig, compileVaultPlan, type DeviceClass, type SignerRole } from '@stellaros/policy';
import { KernelService, ServiceError } from './service.js';

const SETUP_TTL_MS = 30 * 60_000;
/** How many times submit() polls the network for the setup transaction (pollMs apart, 1 s default). */
const POLL_ATTEMPTS = 30;
const hash = (t: string) => createHash('sha256').update(t).digest('hex');
const err = (code: string, status: number, message: string) => new ServiceError(code, status, message);

export interface PlanMember {
  personId: string;
  publicKey: string;
  role: SignerRole;
}

export class VaultSetupService {
  private readonly passphrase: string;
  constructor(
    private readonly db: Db,
    private readonly chain: ChainAccess,
    private readonly kernel: KernelService,
    private readonly opts: { now?: () => Date; friendbotUrl?: string; fund?: (publicKey: string) => Promise<void>; pollMs?: number } = {},
  ) {
    this.passphrase = PASSPHRASE[chain.network];
  }

  private now() {
    return (this.opts.now ?? (() => new Date()))();
  }

  private async audit(t: Db, orgId: string, eventType: string, setupId: string, personId: string, payload: Record<string, unknown>) {
    await appendAudit(t, { orgId, eventType, subjectRef: `vault_setup:${setupId}`, actor: `person:${personId}`, payload, at: this.now().toISOString() });
  }

  /** Compile the signer plan (no ticket yet): lets the console preview the rules. */
  async plan(orgId: string, actor: string, members: PlanMember[]) {
    const role = await this.kernel.roleOf(orgId, actor);
    if (role !== 'owner' && role !== 'admin') throw err('FORBIDDEN', 403, 'only owners and admins can create vaults');
    if (members.length > 20) throw err('TOO_MANY_SIGNERS', 400, 'a Stellar account can have at most 20 signers');
    const keys = await this.db.query<{ public_key: string; person_id: string; device_class: DeviceClass; declared_hardware: boolean; display_name: string }>(
      `SELECT k.public_key, k.person_id, k.device_class, k.declared_hardware, p.display_name
         FROM signing_keys k JOIN memberships m ON m.person_id = k.person_id AND m.org_id = $1 JOIN persons p ON p.id = k.person_id
        WHERE k.public_key = ANY($2)`,
      [orgId, members.map((m) => m.publicKey)],
    );
    const byKey = new Map(keys.rows.map((k) => [k.public_key, k]));
    const seen = new Set<string>();
    const planMembers = members.map((m) => {
      const k = byKey.get(m.publicKey);
      if (!k || k.person_id !== m.personId) throw err('KEY_NOT_REGISTERED', 400, `key ${m.publicKey.slice(0, 6)}… is not a registered key of that member`);
      if (seen.has(m.publicKey)) throw err('DUPLICATE_KEY', 400, 'the same key is listed twice');
      seen.add(m.publicKey);
      // A declared-hardware key counts as hardware only while the pilot switch is on (D1).
      return { key: m.publicKey, personId: m.personId, role: m.role, device: this.kernel.checkerDevice(k) };
    });
    // Rule C5 by name, instead of the compiler's general "no weight assignment" answer: the cold
    // backup must be a hardware key, and a declared one counts only while the pilot switch is on.
    const backups = planMembers.filter((m) => m.role === 'cold_backup');
    if (backups.length && !backups.some((m) => m.device === 'ledger' || m.device === 'hardware_other')) {
      const declared = backups.some((m) => byKey.get(m.key)!.declared_hardware);
      throw err('PLAN_IMPOSSIBLE', 400, `C5: the cold-backup key must be a hardware key${declared ? ' (a key whose hardware was only declared counts as hardware only while PILOT_ALLOW_DECLARED_HARDWARE is on)' : ''}`);
    }
    try {
      // The master key placeholder is replaced by the real new account key at build time.
      const compiled = compileVaultPlan(planMembers, { masterKey: 'G-NEW-ACCOUNT', createdByStellarOS: true });
      // `declared` and `displayName` are for the signing page, which shows every signer's name, type
      // and key code (declared hardware in red) before the setup is signed.
      return {
        signers: compiled.config.signers.map((s) => ({ key: s.key, personId: s.personId, displayName: byKey.get(s.key)!.display_name, role: s.role, device: s.device, declared: byKey.get(s.key)!.declared_hardware, weight: s.weight })),
        thresholds: compiled.config.thresholds,
        tier: compiled.tier,
        summary: compiled.summary,
      };
    } catch (e) {
      throw err('PLAN_IMPOSSIBLE', 400, (e as Error).message);
    }
  }

  async issueTicket(orgId: string, actor: string, purpose: 'reserve' | 'operating' | 'ramp_gateway', members: PlanMember[]) {
    const plan = await this.plan(orgId, actor, members);
    const ticket = randomBytes(32).toString('base64url');
    const setupId = randomUUID();
    const expiresAt = new Date(this.now().getTime() + SETUP_TTL_MS).toISOString();
    await this.db.tx(async (t) => {
      await t.query('INSERT INTO vault_setups (token_hash, id, org_id, person_id, purpose, plan, expires_at, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)', [
        hash(ticket), setupId, orgId, actor, purpose, JSON.stringify(plan), expiresAt, this.now().toISOString(),
      ]);
      await this.audit(t, orgId, 'vault_setup.started', setupId, actor, {
        purpose,
        tier: plan.tier,
        thresholds: plan.thresholds,
        signers: plan.signers.map((x) => ({ key: x.key, personId: x.personId, role: x.role, weight: x.weight })),
        expiresAt,
      });
    });
    return { ticket, expiresAt, plan };
  }

  private async setup(ticket: string) {
    const row = (await this.db.query<{ token_hash: string; id: string; org_id: string; person_id: string; purpose: 'reserve' | 'operating' | 'ramp_gateway'; plan: Awaited<ReturnType<VaultSetupService['plan']>>; new_account: string | null; tx_xdr: string | null; tx_hash: string | null; wallet_id: string | null; expires_at: string | Date; completed_at: string | null }>(
      'SELECT * FROM vault_setups WHERE token_hash = $1', [hash(ticket)],
    )).rows[0];
    if (!row || new Date(row.expires_at).getTime() < this.now().getTime()) throw err('SETUP_INVALID', 401, 'vault setup link is invalid or expired; start again from the console');
    return row;
  }

  async get(ticket: string) {
    const s = await this.setup(ticket);
    return { purpose: s.purpose, plan: s.plan, network: this.chain.network, newAccount: s.new_account, completed: !!s.completed_at, walletId: s.wallet_id };
  }

  /** Testnet only: fund the throwaway account so it exists on the ledger. */
  async fund(ticket: string, publicKey: string) {
    const s = await this.setup(ticket);
    if (this.chain.network !== 'testnet') throw err('NOT_TESTNET', 400, 'automatic funding is only available on testnet');
    if (!StrKey.isValidEd25519PublicKey(publicKey)) throw err('INVALID_KEY', 400, 'not a public key');
    if (s.completed_at) throw err('ALREADY_DONE', 409, 'this vault is already set up');
    if (this.opts.fund) await this.opts.fund(publicKey);
    else {
      const res = await fetch(`${this.opts.friendbotUrl ?? 'https://friendbot.stellar.org'}?addr=${encodeURIComponent(publicKey)}`);
      if (!res.ok && res.status !== 400) throw err('FUNDING_FAILED', 502, `testnet funding failed (${res.status})`);
    }
    // Restarting is allowed until the setup completes: the previous temporary key lived only in a
    // browser tab and may be gone. The abandoned account (if funded) can never be imported, because
    // import only follows a confirmed setup transaction signed by the current account. A new
    // account drops the transaction built for the old one.
    const restarted = !!s.new_account && s.new_account !== publicKey;
    await this.db.tx(async (t) => {
      const done = await t.query('UPDATE vault_setups SET new_account = $2, tx_xdr = CASE WHEN $3 THEN NULL ELSE tx_xdr END, tx_hash = CASE WHEN $3 THEN NULL ELSE tx_hash END WHERE token_hash = $1 AND completed_at IS NULL RETURNING id', [s.token_hash, publicKey, restarted]);
      if (!done.rows.length) throw err('ALREADY_DONE', 409, 'this vault is already set up');
      await this.audit(t, s.org_id, 'vault_setup.funded', s.id, s.person_id, { newAccount: publicKey, restarted, ...(restarted ? { previousAccount: s.new_account } : {}) });
    });
    return { funded: true };
  }

  /** Build the single setup transaction for the funded throwaway account and explain it. */
  async build(ticket: string) {
    const s = await this.setup(ticket);
    if (!s.new_account) throw err('NOT_FUNDED', 409, 'fund the new account first');
    if (s.completed_at) throw err('ALREADY_DONE', 409, 'this vault is already set up');
    const state = await this.chain.getAccount(s.new_account);
    if (!state) throw err('ACCOUNT_NOT_READY', 409, 'the new account is not on the ledger yet; try again in a few seconds');
    if (state.signers.length > 0 || state.masterWeight !== 1) throw err('NOT_FRESH', 409, 'the account is not fresh (it already has signers or a changed master key)');

    // Re-check the plan with the real account key as master before building, with each key's device
    // class as the checker sees it now: if the declared-hardware switch was turned off since the plan
    // was made, a declared cold backup no longer counts as hardware (D1).
    const devices = await this.db.query<{ public_key: string; device_class: DeviceClass; declared_hardware: boolean }>('SELECT public_key, device_class, declared_hardware FROM signing_keys WHERE public_key = ANY($1)', [s.plan.signers.map((x) => x.key)]);
    const deviceOf = new Map(devices.rows.map((d) => [d.public_key, this.kernel.checkerDevice(d)]));
    const config = {
      master: { key: s.new_account, weight: 0 },
      createdByStellarOS: true,
      thresholds: s.plan.thresholds,
      signers: s.plan.signers.map((x) => ({ key: x.key, weight: x.weight, role: x.role, personId: x.personId, device: deviceOf.get(x.key) ?? ('external_wallet' as const), kind: 'ed25519' as const })),
    };
    const report = checkSignerConfig(config);
    if (!report.ok) throw err('PLAN_INVALID', 400, report.findings.map((f) => f.message).join('; '));

    const b = new TransactionBuilder(new Account(s.new_account, state.sequence.toString()), { fee: '1000', networkPassphrase: this.passphrase });
    for (const signer of s.plan.signers) b.addOperation(Operation.setOptions({ signer: { ed25519PublicKey: signer.key, weight: signer.weight } }));
    b.addOperation(Operation.setOptions({ masterWeight: 0, lowThreshold: s.plan.thresholds.low, medThreshold: s.plan.thresholds.medium, highThreshold: s.plan.thresholds.high }));
    const maxTime = Math.floor(this.now().getTime() / 1000) + 15 * 60;
    const tx = b.setTimebounds(0, maxTime).build();
    const explainContext = { now: Math.floor(this.now().getTime() / 1000), accounts: [{ address: s.new_account, thresholds: state.thresholds, signers: [{ key: s.new_account, weight: 1 }] }] };
    const explanation = explain({ xdr: tx.toXDR(), network: this.chain.network, context: explainContext });
    const txHash = Buffer.from(tx.hash()).toString('hex');
    const exHash = explanationHash(explanation);
    await this.db.tx(async (t) => {
      // Only for the account this transaction was built for: a restart in between makes it void.
      const done = await t.query('UPDATE vault_setups SET tx_xdr = $2, tx_hash = $3 WHERE token_hash = $1 AND new_account = $4 AND completed_at IS NULL RETURNING id', [s.token_hash, tx.toXDR(), txHash, s.new_account]);
      if (!done.rows.length) throw err('SETUP_CHANGED', 409, 'the vault setup changed while the transaction was being built; try again');
      await this.audit(t, s.org_id, 'vault_setup.built', s.id, s.person_id, { newAccount: s.new_account, txHash, explanationHash: exHash, maxTime: new Date(maxTime * 1000).toISOString() });
    });
    return { txXdr: tx.toXDR(), txHash, network: this.chain.network, networkPassphrase: this.passphrase, explanation, explanationHash: exHash, explainContext };
  }

  /**
   * Accept the setup transaction signed by the throwaway key; submit; wait; import the vault.
   *
   * Safe to call again with the same signed transaction after any failure. An earlier attempt may
   * have landed even though its answer was lost, the wait ran out, or the import after it failed;
   * sending it again would only be refused (its sequence number is used). So the transaction is
   * first looked up by its hash, and if it applied, this goes straight to the import. A refusal is
   * also checked against the hash before it is reported. While the network has not decided yet,
   * the answer is SETUP_PENDING (409): try again.
   */
  async submit(ticket: string, signedXdr: string) {
    const s = await this.setup(ticket);
    if (!s.tx_xdr || !s.tx_hash || !s.new_account) throw err('NOT_BUILT', 409, 'build the setup transaction first');
    if (s.completed_at) {
      // Sent again after it finished: the same answer as the first time, from what was stored.
      const w = (await this.db.query<{ status: 'active' | 'read_only' }>('SELECT status FROM wallets WHERE id = $1', [s.wallet_id])).rows[0];
      return { walletId: s.wallet_id, status: w?.status ?? 'active', address: s.new_account };
    }
    let signed: Transaction;
    try {
      signed = TransactionBuilder.fromXDR(signedXdr, this.passphrase) as Transaction;
    } catch {
      throw err('XDR_INVALID', 400, 'not a transaction for this network');
    }
    if (Buffer.from(signed.hash()).toString('hex') !== s.tx_hash) throw err('TX_CHANGED', 400, 'the signed transaction differs from the one that was explained');
    const kp = Keypair.fromPublicKey(s.new_account);
    const sigs = signed.signatures as unknown as { hint: { value: Uint8Array }; signature: { value: Uint8Array } }[];
    if (sigs.length !== 1 || !kp.verify(Buffer.from(signed.hash()), Buffer.from(sigs[0]!.signature.value)))
      throw err('SIGNATURE_INVALID', 400, 'the setup transaction must carry exactly one valid signature from the new account');

    const txHash = s.tx_hash;
    let outcome = await this.chain.getOutcome(txHash);
    if (outcome.status === 'failed') throw err('SETUP_FAILED', 502, `the setup transaction was applied but failed (${outcome.code}); start the setup again`);
    if (outcome.status !== 'success') {
      let sent: SubmitOutcome | undefined;
      let error: string | undefined;
      try {
        sent = await this.chain.submit(signed);
      } catch (e) {
        // It may still have reached the network: wait for it by hash below. Only a code is kept,
        // because provider messages can contain the RPC URL and its API key.
        error = e instanceof ChainError ? e.code : 'SUBMIT_ERROR';
      }
      if (sent?.status === 'rejected') {
        // A used sequence number can mean that this very transaction applied before.
        outcome = await this.chain.getOutcome(txHash);
        if (outcome.status !== 'success') throw err('SUBMIT_REJECTED', 502, `network rejected the setup: ${sent.code}`);
      } else outcome = sent ?? { status: 'pending', hash: txHash };
      await this.db.tx((t) =>
        this.audit(t, s.org_id, 'vault_setup.submitted', s.id, s.person_id, { newAccount: s.new_account, txHash, answer: sent?.status ?? 'unknown', ...(sent?.status === 'rejected' ? { code: sent.code } : {}), ...(error ? { error } : {}) }),
      );
      for (let i = 0; i < POLL_ATTEMPTS && outcome.status === 'pending'; i++) {
        await new Promise((r) => setTimeout(r, this.opts.pollMs ?? 1000));
        outcome = await this.chain.getOutcome(txHash);
      }
      if (outcome.status === 'pending') throw err('SETUP_PENDING', 409, 'the network has not confirmed the setup transaction yet; try again in a minute');
      if (outcome.status !== 'success') throw err('SETUP_FAILED', 502, `setup did not succeed (${outcome.status}${'code' in outcome ? `: ${outcome.code}` : ''})`);
    }

    // The normal import path re-reads the chain (cross-checked) and runs the policy checker. In the
    // same transaction: a check that the account really is set up as planned (a single provider's
    // "success" is not trusted alone), each key's planned signer role (e.g. cold_backup), recorded
    // first so the checker sees the same plan, and the setup marked complete.
    const newAccount = s.new_account;
    const imported = await this.kernel.importVault(
      { orgId: s.org_id, actor: s.person_id, address: newAccount, purpose: s.purpose },
      {
        before: async (t, state) => {
          const mismatch = planMismatch(s.plan, state);
          if (mismatch) throw err('SETUP_NOT_APPLIED', 409, `the account on the network is not set up as planned (${mismatch}); try again in a minute`);
          await this.setRoles(t, s);
        },
        after: async (t, walletId) => {
          const done = await t.query('UPDATE vault_setups SET completed_at = $2, wallet_id = $3 WHERE token_hash = $1 AND completed_at IS NULL RETURNING id', [s.token_hash, this.now().toISOString(), walletId]);
          if (!done.rows.length) throw err('ALREADY_DONE', 409, 'this vault is already set up');
          await this.audit(t, s.org_id, 'vault_setup.completed', s.id, s.person_id, { walletId, address: newAccount, txHash });
        },
      },
    );
    return { walletId: imported.walletId, status: imported.status, address: newAccount };
  }

  /**
   * Store each planned key's signer role, inside the import transaction. Roles are stored per key, so
   * a change applies wherever the key is used (open question 5: per-vault roles). The setup's org
   * gets a signing_key.roles_set record with every role and each key's previous one; every other org
   * the owner of a changed key belongs to gets a record of the changes to its members' keys, because
   * the change affects how its own vaults are checked. Keys are locked in key order and the org
   * audit chains in org-id order (as when a key is registered), so concurrent writers cannot deadlock.
   */
  private async setRoles(t: Db, s: { id: string; org_id: string; person_id: string; plan: { signers: { key: string; role: SignerRole }[] } }) {
    const current = await t.query<{ public_key: string; person_id: string; signer_role: string | null }>(
      'SELECT public_key, person_id, signer_role FROM signing_keys WHERE public_key = ANY($1) ORDER BY public_key FOR UPDATE',
      [s.plan.signers.map((x) => x.key)],
    );
    const byKey = new Map(current.rows.map((k) => [k.public_key, k]));
    const roles = [];
    for (const signer of s.plan.signers) {
      await t.query('UPDATE signing_keys SET signer_role = $2 WHERE public_key = $1', [signer.key, signer.role]);
      roles.push({ publicKey: signer.key, role: signer.role, previousRole: byKey.get(signer.key)?.signer_role ?? null });
    }
    const changed = roles.filter((r) => byKey.has(r.publicKey) && r.role !== r.previousRole);
    const owners = [...new Set(changed.map((r) => byKey.get(r.publicKey)!.person_id))];
    const elsewhere = new Map<string, typeof changed>();
    if (owners.length) {
      const memberships = await t.query<{ org_id: string; person_id: string }>('SELECT org_id, person_id FROM memberships WHERE person_id = ANY($1) AND org_id <> $2', [owners, s.org_id]);
      for (const m of memberships.rows) elsewhere.set(m.org_id, [...(elsewhere.get(m.org_id) ?? []), ...changed.filter((r) => byKey.get(r.publicKey)!.person_id === m.person_id)]);
    }
    for (const orgId of [s.org_id, ...elsewhere.keys()].sort()) {
      if (orgId === s.org_id) await this.audit(t, orgId, 'signing_key.roles_set', s.id, s.person_id, { roles });
      else await this.audit(t, orgId, 'signing_key.roles_set', s.id, s.person_id, { roles: elsewhere.get(orgId)!, setupOrgId: s.org_id });
    }
  }
}

/**
 * Why an account read from the chain does not show the planned setup (master key weight 0, the
 * planned thresholds, exactly the planned signers and weights), or null when it does.
 */
function planMismatch(plan: { thresholds: { low: number; medium: number; high: number }; signers: { key: string; weight: number }[] }, state: AccountState): string | null {
  if (state.masterWeight !== 0) return 'the temporary key still has weight';
  const t = state.thresholds;
  if (t.low !== plan.thresholds.low || t.medium !== plan.thresholds.medium || t.high !== plan.thresholds.high) return 'different thresholds';
  const want = plan.signers.map((x) => `${x.key}:${x.weight}`).sort().join();
  const have = state.signers.map((x) => `${x.key}:${x.weight}`).sort().join();
  return want === have ? null : 'different signers';
}
