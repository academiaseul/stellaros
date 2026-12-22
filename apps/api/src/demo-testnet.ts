/**
 * TESTNET DEMO SERVER — not part of the product. Uses the real Stellar testnet (free Friendbot XLM).
 *
 *   npm run demo-testnet -w @stellaros/api      → API on http://127.0.0.1:8788
 *
 * Flow: the signing page sends your wallet's PUBLIC address → this server creates a real multisig
 * vault on testnet with you as one approver (weight 2) plus four throwaway keys it holds
 * (Ben approver 2; Cy owner 3; Dee admin 3; Safe cold backup 3; thresholds 4/4/8; master 0),
 * imports it, and opens a 1 XLM payment. You sign with your wallet; "Ben" co-signs; it lands on testnet.
 *
 * Demo shortcut: your key is registered WITHOUT a SEP-53 proof (most wallets can't sign messages
 * from a pasted flow). The product always requires the proof.
 */
import { randomUUID } from 'node:crypto';
import { Account, Keypair, Networks, Operation, StrKey, TransactionBuilder, rpc, type Transaction } from '@stellar/stellar-sdk';
import { appendAudit } from '@stellaros/audit';
import { QuorumChainAccess, RpcChainAccess } from '@stellaros/chain-stellar';
import { createPgliteDb, migrate } from '@stellaros/db';
import { keyRegistrationMessage, sep53Sign } from '@stellaros/kernel';
import { buildApp } from './app.js';
import { KernelService } from './service.js';

const RPC = 'https://soroban-testnet.stellar.org';
const SIGNER_ORIGIN = process.env.SIGNER_ORIGIN ?? 'http://127.0.0.1:8789';
const server = new rpc.Server(RPC);
const db = await createPgliteDb();
await migrate(db);
const chain = new QuorumChainAccess([new RpcChainAccess('testnet', RPC), new RpcChainAccess('testnet', RPC)]);
const service = new KernelService({ db, chain });

const team = { ben: Keypair.random(), cy: Keypair.random(), dee: Keypair.random(), safe: Keypair.random() };
const org = await service.bootstrapOrg({
  name: 'Testnet Demo Co',
  members: [
    { displayName: 'You (approver)', role: 'approver' },
    { displayName: 'Ben (approver)', role: 'approver' },
    { displayName: 'Cy (owner)', role: 'owner' },
    { displayName: 'Dee (admin)', role: 'admin' },
    { displayName: 'Safe (cold backup)', role: 'admin' },
    { displayName: 'Pam (preparer)', role: 'preparer' },
  ],
});
const pid = (prefix: string) => org.members.find((m) => m.displayName.startsWith(prefix))!.personId;
for (const [name, k] of Object.entries(team)) {
  const person = pid(name[0]!.toUpperCase() + name.slice(1));
  await service.registerSigningKey({
    personId: person,
    publicKey: k.publicKey(),
    deviceClass: name === 'safe' ? 'hardware_other' : 'ledger',
    ...(name === 'safe' ? { signerRole: 'cold_backup' as const } : {}),
    proof: sep53Sign(k, keyRegistrationMessage(person, k.publicKey())),
  });
}

let state: { vault: string; payee: string; roundId: string; userKey: string } | null = null;

async function friendbot(pub: string) {
  const r = await fetch(`https://friendbot.stellar.org?addr=${pub}`);
  if (!r.ok && r.status !== 400) throw new Error(`friendbot ${r.status}`); // 400 = already funded
}

async function waitFor(hash: string): Promise<string> {
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 1000));
    const g = await server.getTransaction(hash);
    if (g.status !== 'NOT_FOUND') return g.status;
  }
  return 'TIMEOUT';
}

const app = buildApp(service, { devAuth: true, logger: false, corsOrigins: [SIGNER_ORIGIN] });

app.get('/demo/info', async () => ({
  network: 'testnet',
  personId: pid('You'),
  vault: state?.vault ?? null,
  roundId: state?.roundId ?? null,
  explorer: state ? `https://stellar.expert/explorer/testnet/account/${state.vault}` : null,
}));

app.post<{ Body: { publicKey: string } }>('/demo/use-my-key', async (req, reply) => {
  const userKey = req.body?.publicKey?.trim();
  if (!userKey || !StrKey.isValidEd25519PublicKey(userKey)) return reply.status(400).send({ error: { code: 'BAD_KEY', message: 'send your PUBLIC address (G…). Never a secret key.' } });
  if (state) return { ...state, note: 'already set up; restart the demo server to start over' };

  // Demo shortcut (see header): register your key without a SEP-53 proof. Otherwise as in the
  // product: refused if it belongs to someone else, and a new key gets its audit record in the same
  // transaction (marked as unproven).
  const taken = await db.tx(async (t) => {
    const added = await t.query(`INSERT INTO signing_keys (public_key, person_id, device_class, verified_at) VALUES ($1, $2, 'external_wallet', now()) ON CONFLICT DO NOTHING RETURNING public_key`, [userKey, pid('You')]);
    if (!added.rows.length) return (await t.query<{ person_id: string }>('SELECT person_id FROM signing_keys WHERE public_key = $1', [userKey])).rows[0]?.person_id !== pid('You');
    await appendAudit(t, {
      orgId: org.orgId,
      eventType: 'signing_key.registered',
      subjectRef: `signing_key:${userKey}`,
      actor: `person:${pid('You')}`,
      payload: { publicKey: userKey, deviceClass: 'external_wallet', signerRole: null, message: null, proof: null, unproven: 'testnet demo shortcut' },
      at: new Date().toISOString(),
    });
    return false;
  });
  if (taken) return reply.status(409).send({ error: { code: 'KEY_TAKEN', message: 'this key is registered to someone else' } });

  const funder = Keypair.random();
  const vault = Keypair.random();
  const payee = Keypair.random();
  await Promise.all([friendbot(funder.publicKey()), friendbot(payee.publicKey())]);

  // Atomic vault creation: you + Ben approvers (2 each), Cy/Dee/Safe (3 each), thresholds 4/4/8, master 0.
  const signers = [
    { key: userKey, weight: 2 },
    { key: team.ben.publicKey(), weight: 2 },
    { key: team.cy.publicKey(), weight: 3 },
    { key: team.dee.publicKey(), weight: 3 },
    { key: team.safe.publicKey(), weight: 3 },
  ];
  const acct = await server.getAccount(funder.publicKey());
  const b = new TransactionBuilder(new Account(funder.publicKey(), acct.sequenceNumber()), { fee: '1000', networkPassphrase: Networks.TESTNET }).addOperation(
    Operation.createAccount({ destination: vault.publicKey(), startingBalance: '20' }),
  );
  for (const s of signers) b.addOperation(Operation.setOptions({ source: vault.publicKey(), signer: { ed25519PublicKey: s.key, weight: s.weight } }));
  const create = b.addOperation(Operation.setOptions({ source: vault.publicKey(), masterWeight: 0, lowThreshold: 4, medThreshold: 4, highThreshold: 8 })).setTimeout(120).build();
  create.sign(funder, vault);
  const sent = await server.sendTransaction(create);
  const created = await waitFor(sent.hash);
  if (created !== 'SUCCESS') return reply.status(502).send({ error: { code: 'VAULT_CREATE_FAILED', message: `vault creation ${created}` } });

  const imp = await service.importVault({ orgId: org.orgId, actor: pid('Cy'), address: vault.publicKey(), purpose: 'operating' });
  const p = await service.proposePayment({
    orgId: org.orgId,
    actor: pid('Pam'),
    walletId: imp.walletId,
    idempotencyKey: `testnet-demo-${randomUUID()}`,
    destination: payee.publicKey(),
    asset: { code: 'XLM' },
    amount: '1',
    memo: 'Treasury Console demo',
  });
  state = { vault: vault.publicKey(), payee: payee.publicKey(), roundId: p.roundId!, userKey };
  console.log(`vault ${vault.publicKey()} created on testnet; round ${p.roundId}; checker ${imp.status}`);
  return { ...state, walletStatus: imp.status, explorer: `https://stellar.expert/explorer/testnet/account/${vault.publicKey()}` };
});

app.post('/demo/ben-signs', async (_req, reply) => {
  if (!state) return reply.status(409).send({ error: { code: 'NOT_SET_UP', message: 'set up the demo first' } });
  const round = await service.getRound(pid('Ben'), state.roundId);
  const sig = (TransactionBuilder.fromXDR(round.txXdr, Networks.TESTNET) as Transaction).getKeypairSignature(team.ben);
  const res = await service.addSignature({ actor: pid('Ben'), roundId: state.roundId, publicKey: team.ben.publicKey(), signature: sig });
  let confirmed: { state: string } | null = null;
  if (res.state === 'submitted') {
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 1000));
      confirmed = await service.confirmRound(state.roundId);
      if (confirmed.state !== 'submitted') break;
    }
  }
  const txHash = round.txHash;
  return { ...res, confirmed, explorer: `https://stellar.expert/explorer/testnet/tx/${txHash}` };
});

await app.listen({ host: '127.0.0.1', port: 8788 });
console.log(`TESTNET demo API on http://127.0.0.1:8788 (real Stellar testnet, free test XLM only)\nYour person id: ${pid('You')}`);
