/**
 * Full-stack testnet run through the HTTP API: PGlite + KernelService + Fastify + Stellar testnet RPC.
 * TESTNET ONLY; all keys are throwaway.
 *
 *   npm run e2e-api -w @stellaros/spikes
 */
import { Account, Keypair, Networks, Operation, TransactionBuilder, rpc, type Transaction } from '@stellar/stellar-sdk';
import { buildApp } from '../../apps/api/src/app.js';
import { KernelService } from '../../apps/api/src/service.js';
import { QuorumChainAccess, RpcChainAccess } from '@stellaros/chain-stellar';
import { createPgliteDb, migrate } from '@stellaros/db';
import { keyRegistrationMessage, sep53Sign } from '@stellaros/kernel';
import { compileVaultPlan } from '@stellaros/policy';

const RPC = 'https://soroban-testnet.stellar.org';
const server = new rpc.Server(RPC);
const fund = async (pub: string) => {
  const r = await fetch(`https://friendbot.stellar.org?addr=${pub}`);
  if (!r.ok) throw new Error(`friendbot ${r.status}`);
};
const step = (msg: string) => console.log(`• ${msg}`);

async function waitFor(hash: string) {
  for (let i = 0; i < 30; i++) {
    await new Promise((r) => setTimeout(r, 1000));
    const g = await server.getTransaction(hash);
    if (g.status !== 'NOT_FOUND') return g.status;
  }
  return 'TIMEOUT';
}

async function main() {
  // 1. Throwaway team and a vault created on testnet (vault creation via the API comes next).
  const funder = Keypair.random();
  const vault = Keypair.random();
  const payee = Keypair.random();
  const team = { ana: Keypair.random(), ben: Keypair.random(), cy: Keypair.random(), dee: Keypair.random(), safe: Keypair.random() };
  await Promise.all([fund(funder.publicKey()), fund(payee.publicKey())]);
  const plan = compileVaultPlan(
    [
      { key: team.ana.publicKey(), personId: 'ana', role: 'approver', device: 'in_app' },
      { key: team.ben.publicKey(), personId: 'ben', role: 'approver', device: 'ledger' },
      { key: team.cy.publicKey(), personId: 'cy', role: 'owner', device: 'ledger' },
      { key: team.dee.publicKey(), personId: 'dee', role: 'admin', device: 'ledger' },
      { key: team.safe.publicKey(), personId: 'safe', role: 'cold_backup', device: 'hardware_other' },
    ],
    { masterKey: vault.publicKey(), createdByStellarOS: true },
  );
  const acct = await server.getAccount(funder.publicKey());
  const t = plan.config.thresholds;
  const create = new TransactionBuilder(new Account(funder.publicKey(), acct.sequenceNumber()), { fee: '1000', networkPassphrase: Networks.TESTNET })
    .addOperation(Operation.createAccount({ destination: vault.publicKey(), startingBalance: '50' }));
  for (const s of plan.config.signers) create.addOperation(Operation.setOptions({ source: vault.publicKey(), signer: { ed25519PublicKey: s.key, weight: s.weight } }));
  const ctx = create
    .addOperation(Operation.setOptions({ source: vault.publicKey(), masterWeight: 0, lowThreshold: t.low, medThreshold: t.medium, highThreshold: t.high }))
    .setTimeout(120)
    .build();
  ctx.sign(funder, vault);
  const sent = await server.sendTransaction(ctx);
  step(`vault ${vault.publicKey()} creation: ${await waitFor(sent.hash)}`);

  // 2. The real stack.
  const db = await createPgliteDb();
  await migrate(db);
  const chain = new QuorumChainAccess([new RpcChainAccess('testnet', RPC), new RpcChainAccess('testnet', RPC)]);
  const app = buildApp(new KernelService({ db, chain }), { devAuth: true });

  const org = (await app.inject({
    method: 'POST',
    url: '/v1/dev/orgs',
    payload: { name: 'Testnet Co', members: ['ana:approver', 'ben:approver', 'cy:owner', 'dee:admin', 'safe:admin', 'pam:preparer'].map((s) => ({ displayName: s.split(':')[0], role: s.split(':')[1] })) },
  })).json() as { orgId: string; members: { personId: string; displayName: string }[] };
  const pid = (n: string) => org.members.find((m) => m.displayName === n)!.personId;
  for (const [name, k] of Object.entries(team)) {
    const r = await app.inject({
      method: 'POST',
      url: '/v1/signing-keys',
      headers: { 'x-dev-person': pid(name) },
      payload: { publicKey: k.publicKey(), deviceClass: name === 'safe' ? 'hardware_other' : name === 'ana' ? 'in_app' : 'ledger', ...(name === 'safe' ? { signerRole: 'cold_backup' } : {}), proof: sep53Sign(k, keyRegistrationMessage(pid(name), k.publicKey())) },
    });
    if (r.statusCode !== 201) throw new Error(`register ${name}: ${r.body}`);
  }
  // Registering the same key again is harmless (200); a key registered to someone else is refused (409).
  const register = (name: keyof typeof team, as: keyof typeof team) =>
    app.inject({ method: 'POST', url: '/v1/signing-keys', headers: { 'x-dev-person': pid(as) }, payload: { publicKey: team[name].publicKey(), deviceClass: name === 'ana' ? 'in_app' : 'ledger', proof: sep53Sign(team[name], keyRegistrationMessage(pid(as), team[name].publicKey())) } });
  const again = await register('ana', 'ana');
  if (again.statusCode !== 200) throw new Error(`register ana again: ${again.statusCode} ${again.body}`);
  const taken = await register('ben', 'ana');
  if (taken.statusCode !== 409 || (taken.json() as { error: { code: string } }).error.code !== 'KEY_TAKEN') throw new Error(`ben's key for ana: ${taken.statusCode} ${taken.body}`);
  step('org bootstrapped; 5 approver keys registered with SEP-53 proofs (again: 200; someone else\'s key: 409)');

  const imp = (await app.inject({ method: 'POST', url: `/v1/orgs/${org.orgId}/wallets/import`, headers: { 'x-dev-person': pid('cy') }, payload: { address: vault.publicKey(), purpose: 'operating' } })).json() as { walletId: string; status: string };
  step(`vault imported from chain: status=${imp.status}`);

  const prop = await app.inject({
    method: 'POST',
    url: `/v1/orgs/${org.orgId}/proposals`,
    headers: { 'x-dev-person': pid('pam'), 'idempotency-key': `e2e-${Date.now()}` },
    payload: { walletId: imp.walletId, destination: payee.publicKey(), asset: { code: 'XLM' }, amount: '7.25', memo: 'E2E-INV-1' },
  });
  const p = prop.json() as { roundId: string; state: string; explanation: { operations: { summary: string }[]; warnings: { code: string }[] } };
  step(`proposal ${p.state}: "${p.explanation.operations[0]!.summary}" warnings=[${p.explanation.warnings.map((w) => w.code).join(',')}]`);

  const round = (await app.inject({ method: 'GET', url: `/v1/rounds/${p.roundId}`, headers: { 'x-dev-person': pid('ana') } })).json() as { txXdr: string };
  for (const name of ['ana', 'ben'] as const) {
    const sig = (TransactionBuilder.fromXDR(round.txXdr, Networks.TESTNET) as Transaction).getKeypairSignature(team[name]);
    const r = (await app.inject({ method: 'POST', url: `/v1/rounds/${p.roundId}/signatures`, headers: { 'x-dev-person': pid(name) }, payload: { publicKey: team[name].publicKey(), signature: sig } })).json() as { state: string; submission?: { txHash?: string } };
    step(`${name} signed → round ${r.state}${r.submission?.txHash ? ` tx ${r.submission.txHash}` : ''}`);
  }

  let state = 'submitted';
  for (let i = 0; i < 30 && state === 'submitted'; i++) {
    await new Promise((r) => setTimeout(r, 1000));
    state = ((await app.inject({ method: 'POST', url: `/v1/rounds/${p.roundId}/confirm`, headers: { 'x-dev-person': pid('cy') } })).json() as { state: string }).state;
  }
  step(`confirmation: ${state}`);

  const audit = (await app.inject({ method: 'GET', url: `/v1/orgs/${org.orgId}/audit`, headers: { 'x-dev-person': pid('cy') } })).json() as { records: { eventType: string }[]; verification: { ok: boolean; head?: string } };
  step(`audit chain: ${audit.records.length} records, verified=${audit.verification.ok}`);
  console.log(audit.records.map((r) => `   ${r.eventType}`).join('\n'));

  const ok = state === 'confirmed' && audit.verification.ok && imp.status === 'active';
  console.log(`\nFULL-STACK TESTNET RUN: ${ok ? 'CONFIRMED' : 'NOT CONFIRMED'}`);
  await app.close();
  await db.close();
  if (!ok) process.exitCode = 1;
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 2;
});
