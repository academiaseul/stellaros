/**
 * LOCAL DEMO SERVER — not part of the product. Fake chain (no network), email login with links
 * printed to this log, the console at http://127.0.0.1:8788/, and the signing page on :8789.
 *
 *   npm run demo -w @stellaros/api
 *
 * Seeded org "Demo Co" (all emails end in @demo.test):
 *   ana@demo.test  approver   ben@demo.test approver (co-signs via /demo/ben-signs)
 *   cy@demo.test   owner      pam@demo.test preparer
 * Demo-only endpoints under /demo let the browser's in-app key stand in for Ana's vault key.
 */
import { Keypair, Networks, TransactionBuilder, type Transaction } from '@stellar/stellar-sdk';
import { fileURLToPath } from 'node:url';
import { FakeChainAccess } from '@stellaros/chain-stellar';
import { createPgliteDb, migrate } from '@stellaros/db';
import { keyRegistrationMessage, sep53Sign } from '@stellaros/kernel';
import { buildApp } from './app.js';
import { AuthService, ConsoleMailer } from './auth.js';
import { KeyRegistrationService, parseDeclaredHardwareSwitch } from './key-registration.js';
import { ApiKeyService } from './api-keys.js';
import { WebhookService } from './webhooks.js';
import { createWebhookTransport } from './webhook-transport.js';
import { KernelService } from './service.js';
import { VaultSetupService } from './vault-setup.js';

const ORIGIN = 'http://127.0.0.1:8788';
const SIGNER_ORIGIN = process.env.SIGNER_ORIGIN ?? 'http://127.0.0.1:8789';
const db = await createPgliteDb();
await migrate(db);
const chain = new FakeChainAccess('testnet');
// PILOT_ALLOW_DECLARED_HARDWARE=1 tries the "declared hardware" registration locally (as in server.ts).
const service = new KernelService({ db, chain, allowDeclaredHardware: parseDeclaredHardwareSwitch(process.env.PILOT_ALLOW_DECLARED_HARDWARE) });
const mailer = new ConsoleMailer();
const auth = new AuthService(db, mailer, { consoleOrigin: ORIGIN });

const kp = (n: number) => Keypair.fromRawEd25519Seed(Buffer.alloc(32, n));
const vault = kp(1);
const payee = kp(8);
const team = { ana: kp(2), ben: kp(3), cy: kp(5), dee: kp(6), safe: kp(7) };
chain.addAccount({
  address: vault.publicKey(),
  sequence: 7000n,
  balanceStroops: 2_000_000_000n,
  masterWeight: 0,
  thresholds: { low: 4, medium: 4, high: 8 },
  signers: [
    { key: team.ana.publicKey(), weight: 2, kind: 'ed25519' },
    { key: team.ben.publicKey(), weight: 2, kind: 'ed25519' },
    { key: team.cy.publicKey(), weight: 3, kind: 'ed25519' },
    { key: team.dee.publicKey(), weight: 3, kind: 'ed25519' },
    { key: team.safe.publicKey(), weight: 3, kind: 'ed25519' },
  ],
});
chain.addAccount({ address: payee.publicKey(), sequence: 1n, balanceStroops: 0n, masterWeight: 1, thresholds: { low: 0, medium: 0, high: 0 }, signers: [] });

const org = await service.bootstrapOrg({
  name: 'Demo Co',
  members: [
    { displayName: 'Ana', role: 'approver', email: 'ana@demo.test' },
    { displayName: 'Ben', role: 'approver', email: 'ben@demo.test' },
    { displayName: 'Cy', role: 'owner', email: 'cy@demo.test' },
    { displayName: 'Dee', role: 'admin', email: 'dee@demo.test' },
    { displayName: 'Safe', role: 'admin', email: 'safe@demo.test' },
    { displayName: 'Pam', role: 'preparer', email: 'pam@demo.test' },
  ],
});
const pid = (n: string) => org.members.find((m) => m.displayName === n)!.personId;
for (const [name, k] of Object.entries(team)) {
  const person = pid(name[0]!.toUpperCase() + name.slice(1));
  await service.registerSigningKey({
    personId: person,
    publicKey: k.publicKey(),
    deviceClass: name === 'safe' ? 'hardware_other' : name === 'ana' ? 'in_app' : 'ledger',
    ...(name === 'safe' ? { signerRole: 'cold_backup' as const } : {}),
    proof: sep53Sign(k, keyRegistrationMessage(person, k.publicKey())),
  });
}
const wallet = await service.importVault({ orgId: org.orgId, actor: pid('Cy'), address: vault.publicKey(), purpose: 'operating' });

// Signed webhooks, for trying a receiver on this machine: http://127.0.0.1 addresses are accepted
// here and nowhere else, and the signing key below is a fixed demo value.
const webhooks = new WebhookService(db, service, { signingKey: 'local-demo-webhook-signing-key-0000', transport: createWebhookTransport({ allowLocal: true }), allowLocal: true });
let sending: Promise<void> | null = null; // one pass at a time, as in server.ts
setInterval(() => {
  sending ??= webhooks
    .tick()
    .then(() => undefined)
    .catch((e) => console.error('webhooks:', (e as Error).message))
    .finally(() => (sending = null));
}, 2000).unref();

const app = buildApp(service, {
  devAuth: false,
  auth,
  consoleOrigin: ORIGIN,
  cookieSecure: false, // local http only
  consoleDir: fileURLToPath(new URL('../../console/dist', import.meta.url)),
  signerOrigin: SIGNER_ORIGIN,
  corsOrigins: [SIGNER_ORIGIN],
  vaultSetup: new VaultSetupService(db, chain, service, {
    fund: async (pub) => chain.addAccount({ address: pub, sequence: 900n, balanceStroops: 100_000_000_000n, masterWeight: 1, thresholds: { low: 0, medium: 0, high: 0 }, signers: [] }),
  }),
  // Registration links, as in production; new-key alerts are printed to this log.
  keyRegistration: new KeyRegistrationService(db, service, mailer),
  apiKeys: new ApiKeyService(db, service),
  webhooks,
});

/** Demo: make this browser's in-app key Ana's vault key (fake chain only). */
app.post<{ Body: { publicKey: string } }>('/demo/ana-uses-key', async (req) => {
  const v = chain.accounts.get(vault.publicKey())!;
  v.signers = v.signers.map((s) => (s.key === team.ana.publicKey() ? { ...s, key: req.body.publicKey } : s));
  await db.query(`INSERT INTO signing_keys (public_key, person_id, device_class, verified_at) VALUES ($1, $2, 'in_app', now()) ON CONFLICT DO NOTHING`, [req.body.publicKey, pid('Ana')]);
  await db.query('UPDATE wallets SET observed = jsonb_set(observed, $2, $3::jsonb) WHERE id = $1', [wallet.walletId, '{signers}', JSON.stringify(v.signers)]);
  return { ok: true };
});

/** Demo: Ben co-signs the latest open round. */
app.post('/demo/ben-signs', async () => {
  const r = (await db.query<{ id: string }>(`SELECT id FROM signing_rounds WHERE state = 'open' ORDER BY created_at DESC LIMIT 1`)).rows[0];
  if (!r) return { error: 'no open round' };
  const round = await service.getRound(pid('Ben'), r.id);
  const sig = (TransactionBuilder.fromXDR(round.txXdr, Networks.TESTNET) as Transaction).getKeypairSignature(team.ben);
  return service.addSignature({ actor: pid('Ben'), roundId: r.id, publicKey: team.ben.publicKey(), signature: sig });
});

setInterval(() => void service.sweep().then(() => service.confirmPending()).catch((e: unknown) => console.error(e)), 2000);
await app.listen({ host: '127.0.0.1', port: 8788 });
console.log(`demo console on ${ORIGIN}/ (fake chain). Sign in as ana@demo.test, pam@demo.test or cy@demo.test; links appear in this log.`);
