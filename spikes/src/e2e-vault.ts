/**
 * End-to-end testnet check of the Year-1 core: policy compiler → atomic vault creation →
 * explain → assemble exact signatures → submit. TESTNET ONLY; all keys are throwaway.
 *
 * Proves on the real network:
 *   E1 the compiled 5-signer vault can be created in ONE atomic transaction, master weight 0;
 *   E2 two approvers (weight 2+2) can pay (medium 4);
 *   E3 two approvers CANNOT change signers (high 8) → txBadAuth;
 *   E4 an extra, unneeded signature makes Stellar reject the transaction (txBadAuthExtra),
 *      which is why the assembler attaches exactly what is needed;
 *   E5 admin + backup + one approver CAN change signers (2 of 3 heavy + 1).
 *
 * Run: npm run e2e -w @stellaros/spikes
 */
import { Account, Asset, Keypair, Networks, Operation, TransactionBuilder, rpc, type Transaction } from '@stellar/stellar-sdk';
import { compileVaultPlan, checkSignerConfig } from '@stellaros/policy';
import { assemble } from '@stellaros/kernel';
import { explain } from '@stellaros/explainer';

const server = new rpc.Server('https://soroban-testnet.stellar.org');
const results: { check: string; expected: string; observed: string; pass: boolean }[] = [];
const record = (check: string, expected: string, observed: string) => {
  const pass = observed.toLowerCase().includes(expected.toLowerCase());
  results.push({ check, expected, observed, pass });
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${check}: expected ${expected}, observed ${observed}`);
};

function resultCode(r: unknown): string {
  const res = (r as { result?: unknown } | undefined)?.result;
  const t = (res as { type?: unknown } | undefined)?.type;
  if (t === 'txFailed') {
    // Operation-level failure: the fee and sequence number are still consumed.
    const ops = JSON.stringify(res, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v));
    const opCodes = ops.match(/op_[a-z_]+/g) ?? [];
    return `txFailed[${[...new Set(opCodes)].join(',')}]`;
  }
  return typeof t === 'string' ? t : JSON.stringify(res ?? r);
}

async function submit(tx: Transaction): Promise<string> {
  const sent = await server.sendTransaction(tx);
  if (sent.status === 'ERROR') return resultCode(sent.errorResult);
  for (let i = 0; i < 30; i++) {
    await new Promise((r) => setTimeout(r, 1000));
    const got = await server.getTransaction(sent.hash);
    if (got.status === 'SUCCESS') return 'success';
    if (got.status === 'FAILED') return `failed:${resultCode(got.resultXdr)}`;
  }
  return 'timeout';
}

async function fund(pub: string) {
  const res = await fetch(`https://friendbot.stellar.org?addr=${pub}`);
  if (!res.ok) throw new Error(`friendbot ${res.status}`);
}

const build = async (source: string, ops: ReturnType<typeof Operation.payment>[]) => {
  const acct = await server.getAccount(source);
  const b = new TransactionBuilder(new Account(source, acct.sequenceNumber()), { fee: '1000', networkPassphrase: Networks.TESTNET });
  for (const op of ops) b.addOperation(op);
  return b.setTimeout(300).build();
};

async function main() {
  const funder = Keypair.random();
  const vault = Keypair.random();
  const people = { a: Keypair.random(), b: Keypair.random(), owner: Keypair.random(), admin: Keypair.random(), backup: Keypair.random() };
  await fund(funder.publicKey());
  console.log(`funder ${funder.publicKey()}\nvault  ${vault.publicKey()}`);

  // 1. Compile the signer plan and check it.
  const plan = compileVaultPlan(
    [
      { key: people.a.publicKey(), personId: 'a', role: 'approver', device: 'in_app' },
      { key: people.b.publicKey(), personId: 'b', role: 'approver', device: 'ledger' },
      { key: people.owner.publicKey(), personId: 'owner', role: 'owner', device: 'ledger' },
      { key: people.admin.publicKey(), personId: 'admin', role: 'admin', device: 'ledger' },
      { key: people.backup.publicKey(), personId: 'safe', role: 'cold_backup', device: 'hardware_other' },
    ],
    { masterKey: vault.publicKey(), createdByStellarOS: true },
  );
  console.log(`plan tier=${plan.tier} thresholds=${JSON.stringify(plan.config.thresholds)}`);

  // 2. E1 — atomic vault creation (funder pays; vault key signs once for its own SetOptions, then is discarded).
  const t = plan.config.thresholds;
  const create = await build(funder.publicKey(), [
    Operation.createAccount({ destination: vault.publicKey(), startingBalance: '10' }),
    ...plan.config.signers.map((s) => Operation.setOptions({ source: vault.publicKey(), signer: { ed25519PublicKey: s.key, weight: s.weight } })),
    Operation.setOptions({ source: vault.publicKey(), masterWeight: 0, lowThreshold: t.low, medThreshold: t.medium, highThreshold: t.high }),
  ] as never);
  const e1 = explain({ xdr: create.toXDR(), network: 'testnet' });
  console.log(`explainer: ${e1.operations.length} ops, completeness=${e1.completeness}, danger warnings=${e1.warnings.filter((w) => w.severity === 'danger').length}`);
  create.sign(funder, vault);
  record('E1 atomic vault creation', 'success', await submit(create));

  const onChain = await server.getAccount(vault.publicKey());
  void onChain;

  const requirement = (required: 'medium' | 'high') => ({
    account: vault.publicKey(),
    required,
    thresholds: t,
    signers: [...plan.config.signers.map((s) => ({ key: s.key, weight: s.weight })), { key: vault.publicKey(), weight: 0 }],
  });

  // 3. E2 — two approvers pay.
  const pay = await build(vault.publicKey(), [Operation.payment({ destination: funder.publicKey(), asset: Asset.native(), amount: '1' })]);
  const sigs = (tx: Transaction, ...kps: Keypair[]) => kps.map((k) => ({ publicKey: k.publicKey(), signature: tx.getKeypairSignature(k) }));
  const r2 = assemble(pay, sigs(pay, people.a, people.b), [requirement('medium')]);
  console.log(`assembler: ok=${r2.ok} attached=${r2.attached.length}`);
  record('E2 two approvers can pay (medium)', 'success', await submit(pay));

  // 4. E3 — two approvers cannot change signers (we force-attach to prove the network rejects it).
  const change = await build(vault.publicKey(), [Operation.setOptions({ signer: { ed25519PublicKey: Keypair.random().publicKey(), weight: 1 } }) as never]);
  const r3 = assemble(change, sigs(change, people.a, people.b), [requirement('high')]);
  record('E3 assembler refuses approvers-only signer change', 'false', String(r3.ok));
  change.sign(people.a, people.b);
  // The envelope passes (approvers meet LOW for the source account) but the SetOptions operation
  // needs HIGH, so the network fails the operation: txFailed with opBadAuth. Fee and sequence are burned,
  // which is why the kernel must refuse before submission (E3).
  record('E3b network rejects approvers-only signer change at operation level', 'op_bad_auth', await submit(change));

  // 5. E4 — an unneeded extra signature is rejected by the network.
  const extra = await build(vault.publicKey(), [Operation.payment({ destination: funder.publicKey(), asset: Asset.native(), amount: '1' })]);
  extra.sign(people.a, people.b, people.owner); // owner's signature is not needed when a+b already meet medium? (2+2=4) → network picks… see result
  record('E4 extra signature rejected (txBadAuthExtra)', 'txBadAuthExtra', await submit(extra));

  // 6. E5 — admin + backup + approver change signers.
  const change2 = await build(vault.publicKey(), [Operation.setOptions({ signer: { ed25519PublicKey: Keypair.random().publicKey(), weight: 1 } }) as never]);
  const r5 = assemble(change2, sigs(change2, people.admin, people.backup, people.a), [requirement('high')]);
  console.log(`assembler: ok=${r5.ok} attached=${r5.attached.length}`);
  record('E5 two heavy keys + one approver change signers (high)', 'success', await submit(change2));

  // Static re-check of the final config.
  record('policy checker on compiled plan', 'true', String(checkSignerConfig(plan.config).ok));

  const all = results.every((r) => r.pass);
  console.log(`\nE2E ${all ? 'CONFIRMED' : 'NOT CONFIRMED'}: ${results.filter((r) => r.pass).length}/${results.length}`);
  console.log(JSON.stringify({ date: new Date().toISOString(), network: 'testnet', vault: vault.publicKey(), results }, null, 2));
  if (!all) process.exitCode = 1;
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 2;
});
