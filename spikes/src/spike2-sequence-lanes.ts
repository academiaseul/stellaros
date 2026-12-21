/**
 * SPIKE-2 — sequence lanes (architecture §7.4, §15). TESTNET ONLY.
 *
 * Claim under test (CAP-21 preconditions): a transaction with minSeqNum = M and seqNum = N is
 * valid iff M <= account.seq < N; after it applies, account.seq = N. If true, several proposals
 * on one vault can each hold a pre-reserved slot, gaps from cancelled slots are tolerated, and
 * only out-of-order submission invalidates earlier slots.
 *
 * Cases:
 *   0 control   : seq = S+2 WITHOUT minSeqNum                      → expect tx_bad_seq
 *   1 gap       : seq = S+2 WITH minSeqNum = S (slot S+1 skipped)  → expect success
 *   2 in order  : slots base+1, base+2 submitted in order          → expect both succeed
 *   3 reversed  : slot base+2 submitted before base+1              → expect base+2 ok, base+1 tx_bad_seq
 *
 * Run: npm run spike2 -w @stellaros/spikes
 */
import { Account, Keypair, Networks, Operation, TransactionBuilder, rpc, type Transaction } from '@stellar/stellar-sdk';

const RPC_URL = 'https://soroban-testnet.stellar.org';
const FRIENDBOT = 'https://friendbot.stellar.org';
const server = new rpc.Server(RPC_URL);
const results: { case: string; expected: string; observed: string; pass: boolean }[] = [];

async function fund(kp: Keypair): Promise<void> {
  const res = await fetch(`${FRIENDBOT}?addr=${encodeURIComponent(kp.publicKey())}`);
  if (!res.ok) throw new Error(`friendbot ${res.status}: ${await res.text()}`);
}

async function seqOf(address: string): Promise<bigint> {
  const acct = await server.getAccount(address);
  return BigInt(acct.sequenceNumber());
}

/** Build a no-op-ish transaction (manageData) with an exact sequence number and optional minSeqNum. */
function txAt(kp: Keypair, seq: bigint, minSeq: bigint | undefined, label: string): Transaction {
  // TransactionBuilder increments the account's sequence by one when building.
  const b = new TransactionBuilder(new Account(kp.publicKey(), (seq - 1n).toString()), {
    fee: '1000',
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(Operation.manageData({ name: 'spike2', value: label }))
    .setTimeout(300);
  if (minSeq !== undefined) b.setMinAccountSequence(minSeq.toString());
  const tx = b.build();
  tx.sign(kp);
  return tx;
}

/** SDK v17 exposes XDR results as plain objects ({ result: { type } }); older versions used accessors. */
function resultCode(r: unknown): string {
  const res = (r as { result?: unknown } | undefined)?.result;
  if (typeof res === 'function') return (res.call(r) as { switch(): { name: string } }).switch().name;
  const t = (res as { type?: unknown } | undefined)?.type;
  return typeof t === 'string' ? t : JSON.stringify(res ?? r);
}

async function submit(tx: Transaction): Promise<string> {
  const sent = await server.sendTransaction(tx);
  if (sent.status === 'ERROR') return resultCode(sent.errorResult);
  if (sent.status !== 'PENDING' && sent.status !== 'DUPLICATE') return sent.status;
  for (let i = 0; i < 30; i++) {
    await new Promise((r) => setTimeout(r, 1000));
    const got = await server.getTransaction(sent.hash);
    if (got.status === 'SUCCESS') return 'success';
    if (got.status === 'FAILED') return `failed:${resultCode(got.resultXdr)}`;
  }
  return 'timeout';
}

function record(name: string, expected: string, observed: string): void {
  const pass = observed.toLowerCase().includes(expected.toLowerCase());
  results.push({ case: name, expected, observed, pass });
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}: expected ${expected}, observed ${observed}`);
}

async function main(): Promise<void> {
  const kp = Keypair.random();
  console.log(`Throwaway testnet account: ${kp.publicKey()}`);
  await fund(kp);

  // Case 0 — control: a gap without minSeqNum must be rejected.
  let s = await seqOf(kp.publicKey());
  record('0 control (gap, no minSeqNum)', 'txBadSeq', await submit(txAt(kp, s + 2n, undefined, 'c0')));

  // Case 1 — gap tolerated with minSeqNum.
  s = await seqOf(kp.publicKey());
  record('1 gap with minSeqNum', 'success', await submit(txAt(kp, s + 2n, s, 'c1')));
  const afterGap = await seqOf(kp.publicKey());
  record('1b account.seq jumps to tx seq', 'true', String(afterGap === s + 2n));

  // Case 2 — two lane slots built up front, submitted in order.
  const base2 = await seqOf(kp.publicKey());
  const slot1 = txAt(kp, base2 + 1n, base2, 'c2-slot1');
  const slot2 = txAt(kp, base2 + 2n, base2, 'c2-slot2');
  record('2 in-order slot 1', 'success', await submit(slot1));
  record('2 in-order slot 2 (still valid after slot 1)', 'success', await submit(slot2));

  // Case 3 — reversed: the later slot invalidates the earlier one.
  const base3 = await seqOf(kp.publicKey());
  const early = txAt(kp, base3 + 1n, base3, 'c3-early');
  const late = txAt(kp, base3 + 2n, base3, 'c3-late');
  record('3 reversed: later slot first', 'success', await submit(late));
  record('3 reversed: earlier slot afterwards', 'txBadSeq', await submit(early));

  const allPass = results.every((r) => r.pass);
  console.log(`\nSPIKE-2 ${allPass ? 'CONFIRMED' : 'NOT CONFIRMED'}: ${results.filter((r) => r.pass).length}/${results.length} checks as expected.`);
  console.log(JSON.stringify({ spike: 'SPIKE-2', network: 'testnet', rpc: RPC_URL, account: kp.publicKey(), date: new Date().toISOString(), results }, null, 2));
  if (!allPass) process.exitCode = 1;
}

main().catch((e: unknown) => {
  console.error(e);
  process.exitCode = 2;
});
