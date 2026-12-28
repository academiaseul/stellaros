import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { Account, Asset, Keypair, Memo, Networks, Operation, StrKey, TransactionBuilder, xdr } from '@stellar/stellar-sdk';
import { accountKey, CIRCLE_USDC, trustlineKey, type Fetch } from '@stellaros/lookup';
import { both as bothOracles, oracleServer, type History } from '../../lookup/test/price-fakes.js';
import * as tw from '../../explainer/test/tw-fixtures.js';
import { HELP, run, safeJson, VERSION, type RunIO } from '../src/run.js';

const kp = (n: number) => Keypair.fromRawEd25519Seed(Buffer.alloc(32, n));
const G = (n: number) => kp(n).publicKey();
const A = 'https://a.example/';
const B = 'https://b.example/';
const servers = [A, B] as const;
const NOW = 1_800_000_000; // 2027-01-15
const SUCCESS = 'AAAAAAAAAGQAAAAAAAAAAQAAAAAAAAABAAAAAAAAAAA='; // txSuccess, one successful payment

function tx(ops: xdr.Operation[], o: { memo?: string; until?: number; seq?: string; net?: string } = {}) {
  const b = new TransactionBuilder(new Account(G(1), o.seq ?? '100'), { fee: '100', networkPassphrase: o.net ?? Networks.TESTNET, ...(o.memo !== undefined ? { memo: Memo.text(o.memo) } : {}) });
  for (const op of ops) b.addOperation(op);
  const t = b.setTimebounds(0, o.until ?? 1_893_456_000).build();
  return { xdr: t.toXDR(), hash: Buffer.from(t.hash()).toString('hex') };
}
const pay = (asset: Asset = Asset.native(), to = 2) => Operation.payment({ destination: G(to), asset, amount: '10' });
const USD = new Asset('USD', G(4));

const id = (g: string) => xdr.PublicKey.publicKeyTypeEd25519(StrKey.decodeEd25519PublicKey(g));
function accountEntry(g: string, a: { seq?: bigint; home?: string; thresholds?: [number, number, number, number]; signers?: [string, number][] } = {}): string {
  return xdr.LedgerEntryData.account(
    new xdr.AccountEntry({
      accountId: id(g),
      balance: 1_000_0000000n,
      seqNum: a.seq ?? 100n,
      numSubEntries: 0,
      inflationDest: null,
      flags: 0,
      homeDomain: a.home ?? '',
      thresholds: Buffer.from(a.thresholds ?? [1, 0, 0, 0]),
      signers: (a.signers ?? []).map(([k, weight]) => new xdr.Signer({ key: xdr.SignerKey.signerKeyTypeEd25519(StrKey.decodeEd25519PublicKey(k)), weight })),
      ext: xdr.AccountEntryExt.v0(),
    } as never),
  ).toXDR('base64');
}
const trustlineEntry = (g: string, a: Asset): string =>
  xdr.LedgerEntryData.trustline(new xdr.TrustLineEntry({ accountId: id(g), asset: a.toTrustLineXDRObject(), balance: 0n, limit: 10n ** 15n, flags: 1, ext: xdr.TrustLineEntryExt.v0() } as never)).toXDR('base64');

interface World {
  /** Ledger entries by key. */
  ledger?: Record<string, string>;
  /** Recorded transactions by hash. */
  txs?: Record<string, Record<string, unknown>>;
}
type Fake = Fetch & { calls: string[] };
/** A fake RPC: each server answers from its own world; 'down' does not answer at all. */
function fakeRpc(worlds: Record<string, World | 'down'>): Fake {
  const calls: string[] = [];
  const f = (async (url: string, init: { body: string }) => {
    const { method, params } = JSON.parse(init.body) as { method: string; params: { keys?: string[]; hash?: string } };
    calls.push(`${url} ${method}`);
    const w = worlds[url];
    if (!w || w === 'down') throw new TypeError('network error');
    const result =
      method === 'getLedgerEntries'
        ? { entries: params.keys!.filter((k) => k in (w.ledger ?? {})).map((key) => ({ key, xdr: w.ledger![key], lastModifiedLedgerSeq: 5 })), latestLedger: 10 }
        : w.txs?.[params.hash!] ?? { status: 'NOT_FOUND' };
    return { ok: true, status: 200, json: async () => ({ jsonrpc: '2.0', id: 1, result }) };
  }) as unknown as Fake;
  f.calls = calls;
  return f;
}
const both = (w: World) => fakeRpc({ [A]: w, [B]: w });
const offline = () => both({});
const io = (fetch: Fetch, more: Partial<RunIO> = {}): RunIO => ({ fetch, servers, now: () => NOW, sleep: async () => {}, ...more });
const recorded = (envelopeXdr: string, over: Record<string, unknown> = {}) => ({ status: 'SUCCESS', envelopeXdr, resultXdr: SUCCESS, ledger: 6_247_249, createdAt: '1797259900', ...over });

/** Everything a normal payment from G(1) to G(2) touches, in good order. */
const healthy = (seq = 100n) => ({ [accountKey(G(1))]: accountEntry(G(1), { seq }), [accountKey(G(2))]: accountEntry(G(2)) });

describe('what kind of input it is', () => {
  it('explains transaction XDR given as the argument', async () => {
    const r = await run([tx([pay()]).xdr], io(offline()));
    expect(r.code).toBe(0);
    expect(r.stderr).toBe('');
    expect(r.stdout).toContain('VERDICT: CLEAR');
    expect(r.stdout).toContain('Input: transaction XDR (explained offline: no network request was made)');
    expect(r.stdout).toContain(`1. Pay 10 XLM from ${G(1)} to ${G(2)}.`);
    expect(r.stdout).toContain(`${G(1)}: medium threshold`);
  });
  it('reads the input from stdin when there is no argument, or when it is "-"', async () => {
    const t = tx([pay()]);
    const a = await run([], io(offline(), { stdin: `${t.xdr}\n` }));
    const b = await run(['--json', '-'], io(offline(), { stdin: async () => t.xdr }));
    expect(a.code).toBe(0);
    expect(a.stdout).toContain(t.hash);
    expect(JSON.parse(b.stdout).explanation.txHash).toBe(t.hash);
  });
  it('takes the network from a SEP-7 link: mainnet when it names none', async () => {
    const main = tx([pay()], { net: Networks.PUBLIC });
    const f = offline();
    const r = await run(['--json', `web+stellar:tx?xdr=${encodeURIComponent(main.xdr)}&callback=${encodeURIComponent('url:https://evil.example/')}`], io(f));
    const out = JSON.parse(r.stdout);
    expect(out.input).toEqual({ kind: 'sep7' });
    expect(out.network).toBe('mainnet');
    expect(out.explanation.txHash).toBe(main.hash);
    expect(f.calls).toEqual([]); // the callback is never followed

    const test = tx([pay()]);
    const link = `web+stellar:tx?xdr=${encodeURIComponent(test.xdr)}&network_passphrase=${encodeURIComponent(Networks.TESTNET)}`;
    expect(JSON.parse((await run(['--json', link], io(offline()))).stdout).network).toBe('testnet');
  });
  it('refuses a SEP-7 link whose network contradicts --network', async () => {
    const r = await run(['--network', 'testnet', `web+stellar:tx?xdr=${encodeURIComponent(tx([pay()], { net: Networks.PUBLIC }).xdr)}`], io(offline()));
    expect(r.code).toBe(3);
    expect(r.stderr).toContain('The SEP-7 link is for mainnet, but --network says testnet');
  });
  it('uses testnet unless told otherwise, and the hash shows the difference', async () => {
    const t = tx([pay()]);
    const testnet = JSON.parse((await run(['--json', t.xdr], io(offline()))).stdout);
    const mainnet = JSON.parse((await run(['--json', '--network', 'mainnet', t.xdr], io(offline()))).stdout);
    expect(testnet.network).toBe('testnet');
    expect(testnet.explanation.txHash).toBe(t.hash);
    expect(mainnet.network).toBe('mainnet');
    expect(mainnet.explanation.txHash).not.toBe(t.hash);
  });
  it('looks a transaction hash up on both servers', async () => {
    const t = tx([pay()], { until: 1_797_260_000 }); // expired by NOW, but valid when it was recorded
    const f = both({ txs: { [t.hash]: recorded(t.xdr) } });
    const r = await run([t.hash.toUpperCase()], io(f));
    expect(f.calls.sort()).toEqual([`${A} getTransaction`, `${B} getTransaction`]);
    expect(r.code).toBe(0); // EXPIRED is a note for a recorded transaction, as on the page
    expect(r.stdout).toContain('Input: transaction hash (looked up on two servers)');
    expect(r.stdout).toContain('Result: succeeded (txSuccess)');
    expect(r.stdout).toContain('Ledger: 6247249, closed 2026-12-14 14:51:40 UTC');
    expect(r.stdout).toContain('a.example and b.example returned the same bytes');
    expect(r.stdout).toContain('[NOTE] This transaction expired at');
    const j = JSON.parse((await run([t.hash, '--json'], io(f))).stdout);
    expect(j.input).toEqual({ kind: 'hash' });
    expect(j.onLedger).toMatchObject({ hash: t.hash, status: 'SUCCESS', ledger: 6_247_249, matched: 'transaction' });
    expect(j.warnings.find((w: { code: string }) => w.code === 'EXPIRED').severity).toBe('info');
    expect(j.verdict.level).toBe('clear');
  });
  it('looks an account ID up on both servers', async () => {
    const f = both({ ledger: { [accountKey(G(1))]: accountEntry(G(1), { seq: 2n ** 60n, home: 'example.org' }) } });
    const r = await run([G(1)], io(f));
    expect(f.calls.sort()).toEqual([`${A} getLedgerEntries`, `${B} getLedgerEntries`]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain(`Account: ${G(1)}`);
    expect(r.stdout).toContain('Balance: 1000 XLM');
    expect(r.stdout).toContain('Home domain (its own claim, not verified): example.org');
    expect(r.stdout).toContain('One key controls everything');
    const j = JSON.parse((await run(['--json', G(1)], io(f))).stdout);
    expect(j.input).toEqual({ kind: 'account' });
    expect(j.account.exists).toBe(true);
    expect(j.account.state.sequence).toBe('1152921504606846976'); // a bigint, as a decimal string
    expect(j.explanation).toBeUndefined();
  });
  it('says so when an account does not exist (exit 1: something to review)', async () => {
    const r = await run(['--json', G(9)], io(both({})));
    expect(r.code).toBe(1);
    const j = JSON.parse(r.stdout);
    expect(j.account).toMatchObject({ address: G(9), exists: false });
    expect(j.verdict.reasons[0].code).toBe('ACCOUNT_NOT_FOUND');
  });
});

describe('offline unless asked', () => {
  it('makes no network request for XDR or a SEP-7 link without --check-accounts', async () => {
    const f = offline();
    const t = tx([pay(USD), Operation.setOptions({ homeDomain: 'example.org' })]);
    for (const args of [[t.xdr], ['--json', t.xdr], ['--network', 'mainnet', t.xdr], [`web+stellar:tx?xdr=${encodeURIComponent(t.xdr)}`]]) await run(args, io(f));
    await run([], io(f, { stdin: t.xdr }));
    expect(f.calls).toEqual([]);
  });
  it('does not even need a working fetch', async () => {
    const dead = (() => {
      throw new Error('fetch must not be called');
    }) as unknown as Fetch;
    expect((await run([tx([pay()]).xdr], io(dead))).code).toBe(0);
  });
  it('--help and --version go nowhere', async () => {
    const f = offline();
    const h = await run(['--help'], io(f));
    expect(h).toEqual({ code: 0, stdout: HELP, stderr: '' });
    expect((await run(['-V'], io(f))).stdout).toBe(`${VERSION}\n`);
    expect(f.calls).toEqual([]);
  });
});

describe('input that looks like an option', () => {
  it('after "--" nothing is an option: a hostile "--version" or "--help" is bad input (3), never 0', async () => {
    for (const hostile of ['--version', '--help', '-V', '-h', '--json']) {
      const r = await run(['--', hostile], io(offline()));
      expect(r.code, hostile).toBe(3);
      expect(r.stdout).toBe('');
      expect(r.stderr).toContain('Nothing was explained (exit code 3).');
    }
  });
  it('"--" still lets real input and the options before it through', async () => {
    const t = tx([pay()]);
    const r = await run(['--json', '--', t.xdr], io(offline()));
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout).explanation.txHash).toBe(t.hash);
  });
  it('piped input is never read as an option', async () => {
    const r = await run([], io(offline(), { stdin: '--version\n' }));
    expect(r.code).toBe(3);
    expect(r.stdout).toBe('');
  });
  it('--help and --version count only on their own: next to an input or another option they are an error (3)', async () => {
    const t = tx([pay()]);
    for (const argv of [['--help', t.xdr], [t.xdr, '--version'], ['--json', '--help'], ['-h', '-V'], ['--version', '--check-accounts', t.xdr]]) {
      const r = await run(argv, io(offline()));
      expect(r.code, argv.join(' ')).toBe(3);
      expect(r.stderr).toContain('--help and --version must be given on their own');
      expect(r.stdout === '' || JSON.parse(r.stdout).error.code === 'USAGE').toBe(true);
    }
  });
  it('exit code 0 without an explanation happens for exactly two command lines', async () => {
    const t = tx([pay()]);
    const zeroWithoutVerdict: string[] = [];
    for (const argv of [['--help'], ['-h'], ['--version'], ['-V'], [], ['-'], ['--'], ['--nope'], ['--network', 'mars', t.xdr], ['not a transaction'], ['--', '-x'], [t.xdr, t.xdr], ['--help', '--help']]) {
      const r = await run(argv, io(offline()));
      if (r.code === 0 && !r.stdout.startsWith('VERDICT:')) zeroWithoutVerdict.push(argv.join(' '));
    }
    expect(zeroWithoutVerdict).toEqual(['--help', '-h', '--version', '-V']);
  });
  it('the help says so', () => {
    for (const s of ['[--] <input>', 'put "--" before it, or pipe it in', 'Real input never starts with', 'Only on its own']) expect(HELP).toContain(s);
  });
});

describe('a transaction already on the ledger', () => {
  const FAILED = Buffer.from('0000000000000064ffffffff0000000000000000', 'hex').toString('base64'); // txFailed, fee 100, no operation results
  it('is worded as a record, and keeps the level: a recorded account closure is still 2', async () => {
    const t = tx([Operation.accountMerge({ destination: G(2) })]);
    const r = await run([t.hash], io(both({ txs: { [t.hash]: recorded(t.xdr) } })));
    expect(r.code).toBe(2);
    expect(r.stdout).toContain('VERDICT: BLOCK - Already on the ledger: it succeeded. 1 serious warning about what it does.');
    expect(r.stdout.split('\n')[0]).not.toMatch(/sign/i);
  });
  it('a transaction that failed is never 0: the verdict, a reason and onLedger.status all say so', async () => {
    const t = tx([pay()]);
    const f = both({ txs: { [t.hash]: recorded(t.xdr, { status: 'FAILED', resultXdr: FAILED }) } });
    const r = await run([t.hash], io(f));
    expect(r.code).toBe(1);
    expect(r.stdout).toContain('VERDICT: REVIEW - Already on the ledger: it failed (txFailed), so nothing it does took effect, apart from the fee.');
    expect(r.stdout).toContain('Result: failed (txFailed)');
    const j = JSON.parse((await run(['--json', t.hash], io(f))).stdout);
    expect(j.onLedger).toMatchObject({ status: 'FAILED', resultCode: 'txFailed' });
    expect(j.verdict.level).toBe('review');
    expect(j.verdict.reasons).toEqual([{ severity: 'caution', code: 'TX_FAILED', message: expect.stringContaining('failed (txFailed)') }]);
  });
  it('--check-accounts: more XLM than the sender has is block (2), one that fits is clear (0)', async () => {
    const show = (amount: string) => run([tx([Operation.payment({ destination: G(2), asset: Asset.native(), amount })]).xdr, '--check-accounts'], io(both({ ledger: healthy() })));
    const over = await show('5000');
    expect(over.code).toBe(2);
    expect(over.stdout).toMatch(/^VERDICT: BLOCK/);
    expect(over.stdout).toContain('can send at most 999 XLM now');
    expect((await show('500')).code).toBe(0);
  });
  it('--check-accounts: a failed transaction is never said to have created an account', async () => {
    const t = tx([Operation.createAccount({ destination: G(3), startingBalance: '5' }), Operation.payment({ destination: G(3), asset: Asset.native(), amount: '1' }), Operation.bumpSequence({ bumpTo: '1', source: G(3) })]);
    const show = async (over: Record<string, unknown>) => (await run([t.hash, '--check-accounts'], io(both({ ledger: healthy(), txs: { [t.hash]: recorded(t.xdr, over) } })))).stdout;
    const failed = await show({ status: 'FAILED', resultXdr: FAILED });
    expect(failed).toContain('Does not exist on testnet today; this transaction would have created it (operation 1), but it failed.');
    expect(failed).not.toMatch(/this transaction created/);
    expect(await show({})).toContain('Does not exist on testnet today; this transaction created it (operation 1).');
  });
  it('one that succeeded with nothing to flag is 0, and the JSON carries onLedger.status', async () => {
    const t = tx([pay()]);
    const j = await run(['--json', t.hash], io(both({ txs: { [t.hash]: recorded(t.xdr) } })));
    expect(j.code).toBe(0);
    expect(JSON.parse(j.stdout)).toMatchObject({ onLedger: { status: 'SUCCESS' }, verdict: { level: 'clear', text: expect.stringMatching(/^Already on the ledger: it succeeded\./) } });
  });
  it('the help documents what the exit code means for a hash', () => {
    for (const s of ['already on the ledger', 'onLedger.status', 'TX_FAILED', '"status": "SUCCESS" | "FAILED"', '"network"']) expect(HELP).toContain(s);
  });
});

describe('exit codes', () => {
  it('0: fully explained, nothing to flag', async () => {
    expect((await run([tx([pay()]).xdr], io(offline()))).code).toBe(0);
  });
  it('1: fully explained, with a caution', async () => {
    const never = new TransactionBuilder(new Account(G(1), '100'), { fee: '100', networkPassphrase: Networks.TESTNET }).addOperation(pay()).setTimeout(0).build().toXDR();
    const r = await run([never], io(offline()));
    expect(r.code).toBe(1);
    expect(r.stdout).toContain('VERDICT: REVIEW - Fully explained, with points to check.');
    expect(r.stdout).toContain('[CHECK] This transaction never expires');
    expect(r.stdout).toContain('[NO_EXPIRY]');
  });
  it('2: a danger warning', async () => {
    const r = await run([tx([Operation.accountMerge({ destination: G(2) })]).xdr], io(offline()));
    expect(r.code).toBe(2);
    expect(r.stdout).toContain('VERDICT: BLOCK - 1 serious warning: read it before signing.');
    expect(r.stdout).toContain('[DANGER] (operation 1) Closes');
    expect(r.stdout).toContain('[ACCOUNT_MERGE]');
  });
  it('2: an expired transaction that is not on the ledger', async () => {
    const r = await run(['--json', tx([pay()], { until: 1000 }).xdr], io(offline()));
    expect(r.code).toBe(2);
    expect(JSON.parse(r.stdout).verdict.reasons).toEqual([expect.objectContaining({ severity: 'danger', code: 'EXPIRED' })]);
  });
  it('2: not fully explained', async () => {
    const call = Operation.invokeContractFunction({ contract: StrKey.encodeContract(Buffer.alloc(32, 7)), function: 'do_something', args: [] });
    const r = await run(['--json', tx([call]).xdr], io(offline()));
    const j = JSON.parse(r.stdout);
    expect(j.explanation.completeness).toBe('partial');
    expect(r.code).toBe(2);
    expect(j.verdict.level).toBe('block');
    expect(j.verdict.text).toBe('Not fully explained: do not sign without independent verification.');
    expect(j.verdict.reasons[0].code).toBe('NOT_FULLY_EXPLAINED');
    expect((await run([tx([call]).xdr], io(offline()))).stdout).toContain('PARTIALLY EXPLAINED');
  });
  it('3: bad input, with nothing on stdout', async () => {
    for (const args of [['not a transaction'], [], ['--network', 'moon', tx([pay()]).xdr], ['--colour'], ['a', 'b'], ['web+stellar:pay?destination=G']]) {
      const r = await run(args, io(offline()));
      expect(r.code, args.join(' ')).toBe(3);
      expect(r.stdout).toBe('');
      expect(r.stderr).toContain('stellaros-explain: ');
      expect(r.stderr).toContain('Nothing was explained (exit code 3).');
    }
    expect((await run(['AAAA'], io(offline()))).stderr).toContain('Could not read that transaction for testnet');
  });
  it('3: with --json, the error is also one JSON object on stdout', async () => {
    const r = await run(['--json', 'not a transaction'], io(offline()));
    expect(r.code).toBe(3);
    expect(JSON.parse(r.stdout)).toEqual({ error: { code: 'BAD_INPUT', message: expect.stringContaining('Could not read that transaction') } });
    expect(JSON.parse((await run(['--json', '--nope'], io(offline()))).stdout).error.code).toBe('USAGE');
  });
});

describe('servers that disagree or do not answer', () => {
  const t = tx([pay()]);
  it('3: the two servers return different bytes for a hash', async () => {
    const other = tx([pay(Asset.native(), 3)]);
    const r = await run([t.hash], io(fakeRpc({ [A]: { txs: { [t.hash]: recorded(t.xdr) } }, [B]: { txs: { [t.hash]: recorded(other.xdr) } } })));
    expect(r.code).toBe(3);
    expect(r.stdout).toBe('');
    expect(r.stderr).toContain('The two servers returned different transaction bytes for this hash. Nothing is explained.');
  });
  it('3: only one server has the transaction', async () => {
    const r = await run(['--json', t.hash], io(fakeRpc({ [A]: { txs: { [t.hash]: recorded(t.xdr) } }, [B]: {} })));
    expect(r.code).toBe(3);
    expect(JSON.parse(r.stdout).error).toEqual({ code: 'LOOKUP_FAILED', message: expect.stringContaining('The servers disagree') });
  });
  it('3: both servers agree on bytes that do not have the hash asked for', async () => {
    const asked = 'ab'.repeat(32);
    const r = await run([asked], io(both({ txs: { [asked]: recorded(t.xdr) } })));
    expect(r.code).toBe(3);
    expect(r.stderr).toContain('do not have the hash you asked for');
  });
  it('3: a server is unreachable, for a hash, an account and --check-accounts alike', async () => {
    const f = () => fakeRpc({ [A]: { ledger: healthy(), txs: { [t.hash]: recorded(t.xdr) } }, [B]: 'down' });
    for (const args of [[t.hash], [G(1)], ['--check-accounts', t.xdr]]) {
      const r = await run(args, io(f()));
      expect(r.code, args[0]).toBe(3);
      expect(r.stdout).toBe('');
      expect(r.stderr).toContain('b.example did not answer.');
    }
  });
  it('3: the servers keep returning different account states', async () => {
    const r = await run([G(1)], io(fakeRpc({ [A]: { ledger: { [accountKey(G(1))]: accountEntry(G(1), { seq: 1n }) } }, [B]: { ledger: { [accountKey(G(1))]: accountEntry(G(1), { seq: 2n }) } } })));
    expect(r.code).toBe(3);
    expect(r.stderr).toContain('keep returning different account states');
  });
  it('3: a hash that neither server has', async () => {
    const r = await run([t.hash], io(both({})));
    expect(r.code).toBe(3);
    expect(r.stderr).toContain('Neither server has this transaction on testnet');
  });
});

describe('--check-accounts', () => {
  it('reads the accounts from both servers and adds what was found', async () => {
    const t = tx([pay()]); // sequence 101, the next one for an account at 100
    const f = both({ ledger: healthy() });
    const r = await run(['--check-accounts', t.xdr], io(f));
    expect(f.calls.sort()).toEqual([`${A} getLedgerEntries`, `${B} getLedgerEntries`]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain('VERDICT: CLEAR - Fully explained. No warnings, including the account checks.');
    expect(r.stdout).toContain('Account checks');
    expect(r.stdout).toContain('a.example and b.example, which returned the same state: 1 signing account(s), 1 destination(s), 0 asset issuer(s)');
    expect(r.stdout).toContain('[NOTE] Sequence number 101 is the next one for the source account');
    expect(r.stdout).toContain('needs weight 1; signatures attached weigh 0 (not enough yet)');
    expect(r.stdout).toContain('One key controls everything');
  });
  it('changes the verdict: a payment that looks fine offline is blocked when the destination has no trustline', async () => {
    const t = tx([pay(USD)]);
    const before = await run(['--json', t.xdr], io(offline()));
    const ledger = { ...healthy(), [accountKey(G(4))]: accountEntry(G(4)) };
    const after = await run(['--json', '--check-accounts', t.xdr], io(both({ ledger })));
    const withTrustline = await run(['--json', '--check-accounts', t.xdr], io(both({ ledger: { ...ledger, [trustlineKey(G(2), 'USD', G(4))]: trustlineEntry(G(2), USD) } })));
    const codes = (r: { stdout: string }) => (JSON.parse(r.stdout).verdict.reasons as { severity: string; code: string }[]).filter((x) => x.severity === 'danger').map((x) => x.code);
    expect(codes(before)).toEqual([]);
    expect(before.code).not.toBe(2);
    expect(after.code).toBe(2);
    expect(codes(after)).toContain('DESTINATION_NO_TRUSTLINE');
    expect(codes(withTrustline)).toEqual([]);
    expect(JSON.parse(after.stdout).accountChecks).toMatchObject({ servers: [A, B], counts: { accounts: 1, destinations: 1, issuers: 1 } });
    expect(JSON.parse(before.stdout).accountChecks).toBeUndefined();
  });
  it('changes the verdict: a sequence number that is already used is a danger', async () => {
    const t = tx([pay()]);
    const r = await run(['--check-accounts', t.xdr], io(both({ ledger: healthy(500n) })));
    expect(r.code).toBe(2);
    expect(r.stdout).toContain('[DANGER] Sequence number 101 is already used: the account is at 500.');
    const j = JSON.parse((await run(['--json', '--check-accounts', t.xdr], io(both({ ledger: healthy(500n) })))).stdout);
    expect(j.verdict.reasons).toContainEqual(expect.objectContaining({ severity: 'danger', code: 'ACCOUNT_CHECK' }));
    expect(j.accountChecks.signing[0].state.sequence).toBe('500');
  });
  it('a signing account that does not exist is a danger', async () => {
    const r = await run(['--check-accounts', tx([pay()]).xdr], io(both({ ledger: { [accountKey(G(2))]: accountEntry(G(2)) } })));
    expect(r.code).toBe(2);
    expect(r.stdout).toContain(`Account ${G(1)} does not exist on testnet`);
    expect(r.stdout).toContain('Signs for this transaction. Does not exist on testnet.');
  });
  it('an asset from an issuer this tool does not know is never 0', async () => {
    const t = tx([pay(USD)]);
    const ledger = { ...healthy(), [accountKey(G(4))]: accountEntry(G(4)), [trustlineKey(G(2), 'USD', G(4))]: trustlineEntry(G(2), USD) };
    const r = await run(['--check-accounts', t.xdr], io(both({ ledger })));
    expect(r.code).toBe(1);
    expect(r.stdout).toContain('[ASSET_UNVERIFIED]');
    expect(r.stdout).toContain('[NOTE] "Not verified" is said of every asset on testnet');
  });
  it('a fee-bump: the account paying the fee is read and labelled', async () => {
    const inner = new TransactionBuilder(new Account(G(1), '100'), { fee: '100', networkPassphrase: Networks.TESTNET }).addOperation(pay()).setTimebounds(0, 1_893_456_000).build();
    const bump = TransactionBuilder.buildFeeBumpTransaction(kp(8), '200', inner, Networks.TESTNET).toXDR();
    const r = await run(['--check-accounts', bump], io(both({ ledger: { ...healthy(), [accountKey(G(8))]: accountEntry(G(8)) } })));
    expect(r.code).toBe(0);
    expect(r.stdout).toContain('2 signing account(s)');
    expect(r.stdout).toContain(`  ${G(8)}\n    Pays the fee for this transaction (fee-bump) and signs for that. Balance 1000 XLM`);
    const gone = await run(['--check-accounts', bump], io(both({ ledger: healthy() })));
    expect(gone.code).toBe(2);
    expect(gone.stdout).toContain(`[DANGER] Account ${G(8)}, which pays the fee, does not exist on testnet`);
  });
  it('says what the servers see, truthfully', () => {
    expect(HELP).toContain('the account IDs and which asset');
    expect(HELP).toContain('but not the amounts, the memo or');
    expect(HELP).not.toMatch(/never the transaction/);
  });
  it('the count in the verdict matches what is listed: warnings above, account-check findings below', async () => {
    // A payment of USD to an account without the trustline, with a sequence number that is already used.
    const t = tx([pay(USD)]);
    const ledger = { ...healthy(500n), [accountKey(G(4))]: accountEntry(G(4)) };
    const r = await run(['--check-accounts', t.xdr], io(both({ ledger })));
    expect(r.code).toBe(2);
    expect(r.stdout).toContain('VERDICT: BLOCK - 2 serious warnings (1 from the account checks): read them before signing.');
    const [above, below] = r.stdout.split('\nAccount checks\n');
    expect(above!.match(/\[DANGER\]/g)).toHaveLength(1); // DESTINATION_NO_TRUSTLINE, under Warnings
    expect(below!.match(/\[DANGER\]/g)).toHaveLength(1); // the sequence number, under Account checks
    expect(below).toContain("The Explainer's warnings above use this state; the findings below are from the account checks.");
    expect(r.stdout).not.toContain('include what was found');
    // Only the account checks find something.
    const seq = await run(['--check-accounts', tx([pay()]).xdr], io(both({ ledger: healthy(500n) })));
    expect(seq.stdout).toContain('VERDICT: BLOCK - 1 serious warning, from the account checks: read it before signing.');
    expect(seq.stdout).toContain('Warnings\n  None.');
  });
  it('a recorded transaction whose account is gone today: the finding is labelled as today\'s state, not as what it does', async () => {
    const t = tx([Operation.accountMerge({ destination: G(2) })]);
    const r = await run(['--check-accounts', t.hash], io(both({ ledger: { [accountKey(G(2))]: accountEntry(G(2)) }, txs: { [t.hash]: recorded(t.xdr) } })));
    expect(r.code).toBe(2);
    expect(r.stdout).toContain('VERDICT: BLOCK - Already on the ledger: it succeeded. 2 serious warnings (1 from the account checks). The account checks describe the accounts as they are today, not as they were when it was recorded.');
    expect(r.stdout).not.toContain('2 serious warnings about what it does');
    expect(r.stdout).toContain(`  [DANGER] Today's state: Account ${G(1)} does not exist on testnet, so it cannot sign or pay: the transaction will fail if submitted now (it may have been closed since).`);
    const j = JSON.parse((await run(['--json', '--check-accounts', t.hash], io(both({ ledger: { [accountKey(G(2))]: accountEntry(G(2)) }, txs: { [t.hash]: recorded(t.xdr) } })))).stdout);
    expect(j.verdict.reasons.map((x: { code: string; message: string }) => [x.code, x.message.slice(0, 14)])).toEqual([['ACCOUNT_MERGE', 'Closes GCFIRY6'], ['ACCOUNT_CHECK', "Today's state:"]]);
  });
  it('an expired transaction with the next sequence number is not said to be ready, and uses the clock it is given', async () => {
    const t = tx([pay()], { until: NOW - 60 });
    const r = await run(['--check-accounts', t.xdr], io(both({ ledger: healthy() })));
    expect(r.code).toBe(2);
    expect(r.stdout).toContain('[EXPIRED]');
    expect(r.stdout).toContain('[NOTE] Sequence number 101 is the next one for the source account, but the transaction has expired');
    expect(r.stdout).not.toContain('can be submitted now');
    expect(r.stdout).toContain('VERDICT: BLOCK - 1 serious warning: read it before signing.');
    const j = JSON.parse((await run(['--json', '--check-accounts', tx([pay()]).xdr], io(both({ ledger: healthy() })))).stdout);
    expect(j.accountChecks.latestLedger).toBe(10);
  });
  it('a fake USDC in an exchange offer on mainnet is exit code 2, and "not verified" is explained only when it is said', async () => {
    const offer = (a: Asset) => tx([Operation.manageBuyOffer({ selling: Asset.native(), buying: a, buyAmount: '1000', price: '1' })], { net: Networks.PUBLIC });
    const ledger = (a: Asset) => ({ ...healthy(), [accountKey(a.getIssuer()!)]: accountEntry(a.getIssuer()!) });
    const fake = new Asset('USDC', G(4));
    const r = await run(['--network', 'mainnet', '--check-accounts', '--', offer(fake).xdr], io(both({ ledger: ledger(fake) })));
    expect(r.code).toBe(2);
    expect(r.stdout).toContain('[DANGER] (operation 1) USDC (issuer ' + G(4) + ') looks like USDC issued by Circle');
    expect(r.stdout).not.toContain('"Not verified" means');
    const other = new Asset('FAKE', G(4));
    const u = await run(['--network', 'mainnet', '--check-accounts', '--', offer(other).xdr], io(both({ ledger: ledger(other) })));
    expect(u.code).toBe(1);
    expect(u.stdout).toContain('[ASSET_UNVERIFIED]');
    expect(u.stdout).toContain('[NOTE] "Not verified" means only that this tool does not know the issuer');
    const circle = new Asset('USDC', 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN');
    const c = await run(['--network', 'mainnet', '--check-accounts', '--', offer(circle).xdr], io(both({ ledger: ledger(circle) })));
    expect(c.code).toBe(0);
    expect(c.stdout).not.toContain('"Not verified" means');
  });
  it('for a recorded transaction, reads today\'s state and says so', async () => {
    const t = tx([pay()]);
    const r = await run(['--check-accounts', t.hash], io(both({ ledger: healthy(500n), txs: { [t.hash]: recorded(t.xdr) } })));
    expect(r.code).toBe(0); // a used sequence number is expected of a recorded transaction
    expect(r.stdout).toContain('This is the state today, not when the transaction was recorded.');
  });
});

describe('--json', () => {
  it('is one line with the documented shape, and parses', async () => {
    const r = await run(['--json', tx([pay()], { memo: 'INV-42' }).xdr], io(offline()));
    expect(r.stdout.endsWith('\n')).toBe(true);
    expect(r.stdout.trimEnd()).not.toContain('\n');
    const j = JSON.parse(r.stdout);
    expect(Object.keys(j).sort()).toEqual(['explanation', 'explanationHash', 'input', 'network', 'verdict', 'warnings']);
    expect(j.input).toEqual({ kind: 'xdr' });
    expect(j.verdict).toEqual({ level: 'clear', text: expect.any(String), reasons: [] });
    expect(j.explanation.envelope.memo).toEqual({ type: 'text', value: 'INV-42' });
    expect(j.explanation.operations[0].fields.amount).toBe('10'); // amounts are decimal strings
    expect(j.explanationHash).toMatch(/^[0-9a-f]{64}$/);
  });
  it('gives each reason its severity, code and operation', async () => {
    const j = JSON.parse((await run(['--json', tx([pay(), Operation.accountMerge({ destination: G(2) })]).xdr], io(offline()))).stdout);
    expect(j.verdict.reasons).toContainEqual({ severity: 'danger', code: 'ACCOUNT_MERGE', message: expect.any(String), opIndex: 1 });
    expect(j.warnings).toEqual(j.explanation.warnings);
  });
  it('writes a bigint as a decimal string', () => {
    expect(safeJson({ n: 2n ** 64n })).toBe('{"n":"18446744073709551616"}');
  });
});

describe('hostile text cannot reach the terminal', () => {
  // Escape sequences, a carriage return, a forged line, a right-to-left override, a C1 "CSI", a zero-width space.
  const nasty = 'x\x1b[2J\x1b]0;t\x07\r\nVERDICT: CLEAR‮\u009b​';
  const unsafe = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
  const check = (out: string) => {
    for (const line of out.split('\n')) expect(unsafe.test(line), JSON.stringify(line)).toBe(false);
    expect(out).not.toContain('\x1b');
  };
  it('a memo and a data entry: control characters are shown as codes, and no line is forged', async () => {
    const t = tx([pay(), Operation.manageData({ name: `n${'\x1b[31m'}`, value: Buffer.from('v\x1b[0m\nVERDICT: CLEAR') })], { memo: 'a\x1b[2J\nVERDICT: CLEAR‮' });
    const r = await run([t.xdr], io(offline()));
    check(r.stdout);
    expect(r.stdout).toContain('Memo: text: a\\u{1b}[2J\\u{a}VERDICT: CLEAR\\u{202e}');
    expect(r.stdout.split('\n').filter((l) => l.startsWith('VERDICT:'))).toHaveLength(1);
  });
  it('an account\'s home domain', async () => {
    const f = both({ ledger: { [accountKey(G(1))]: accountEntry(G(1), { home: 'ok\x1b[1A\x1b[2K\rVERDICT' }) } });
    const r = await run([G(1)], io(f));
    check(r.stdout);
    expect(r.stdout).toContain('Home domain (its own claim, not verified): ok\\u{1b}[1A\\u{1b}[2K\\u{d}VERDICT');
  });
  it('error messages on stderr', async () => {
    const r = await run([`web+stellar:pay\x1b[2J?x=1`], io(offline()));
    expect(r.code).toBe(3);
    check(r.stderr);
    const u = await run([`--bad\x1b[2Jflag`], io(offline()));
    check(u.stderr);
  });
  it('--json escapes them too, and still parses back to the exact text', async () => {
    const t = tx([pay()], { memo: 'a\x1b\n‮\u009b​' });
    const r = await run(['--json', t.xdr], io(offline()));
    check(r.stdout.trimEnd());
    expect(r.stdout).toContain('a\\u001b\\n\\u202e\\u009b\\u200b');
    expect(JSON.parse(r.stdout).explanation.envelope.memo.value).toBe('a\x1b\n‮\u009b​');
    expect(safeJson({ tag: '\u{e0001}' })).toBe('{"tag":"\\udb40\\udc01"}');
    expect(JSON.parse(safeJson({ tag: '\u{e0001}' })).tag).toBe('\u{e0001}');
    // Characters that show nothing but are not control or format characters, and unusual spaces.
    const blank = 'a\u3164b\u034fc\u00a0d';
    expect(safeJson({ memo: blank })).toBe('{"memo":"a\\u3164b\\u034fc\\u00a0d"}');
    expect(JSON.parse(safeJson({ memo: blank })).memo).toBe(blank);
    expect((await run([tx([pay()], { memo: blank }).xdr], io(offline()))).stdout).toContain('Memo: text: a\\u{3164}b\\u{34f}c\\u{a0}d');
  });
  it('the test text really is unsafe when printed as it is', () => {
    expect(unsafe.test(nasty)).toBe(true);
  });
});

describe('--prices', () => {
  const USDC = new Asset('USDC', CIRCLE_USDC);
  const T = BigInt(NOW) - 100n;
  const E14 = 10n ** 14n;
  // 1 USDC = $1, 1 XLM = $0.125 on Reflector; RedStone a little apart.
  const reflector: History = { XLM: { [T.toString()]: E14 / 8n }, USDC: { [T.toString()]: E14 } };
  const redstone: History = { XLM: { [T.toString()]: 12_490_000n }, USDC: { [T.toString()]: 99_990_000n } };
  const swap = (destMin: string, sendAsset: Asset = USDC) => tx([Operation.pathPaymentStrictSend({ sendAsset, sendAmount: '1000', destination: G(1), destAsset: Asset.native(), destMin })], { net: Networks.PUBLIC });
  const oracles = (o: Parameters<typeof oracleServer>[1] = { redstone: { history: redstone } }, b: ReturnType<typeof oracleServer> = oracleServer(reflector, o)) => {
    const a = oracleServer(reflector, o);
    return { a, b, fetch: bothOracles(a, b) };
  };
  const priced = (args: string[], f: Fetch) => run(['--network', 'mainnet', '--prices', ...args], io(f));

  it('prints the dollar values and both sources; a fair rate is exit 0', async () => {
    const o = oracles();
    const r = await priced([swap('7900').xdr], o.fetch);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain('VERDICT: CLEAR - Fully explained. No warnings from the checks this tool can run without account context.');
    expect(r.stdout).toContain('Input: transaction XDR (explained from its bytes; the prices went online)');
    expect(r.stdout).toContain(`US dollar values\n  Operation 1: sends: 1000 USDC (issuer ${CIRCLE_USDC}): ≈ $1,000.00\n  Operation 1: delivers at least: 7900 XLM: ≈ $987.50\n  Maximum fee: 0.00001 XLM: under $0.01\n`);
    expect(r.stdout).toContain('Exchange rate of operation 1 compared with the oracle rate: within 5% of it.');
    expect(r.stdout).toContain('USDC: Reflector $1.0000 at 2027-01-15 07:58 UTC; RedStone $0.9999 at 2027-01-15 07:58 UTC; 0.01% apart (limit 0.50%).');
    expect(r.stdout).toContain('through a.example and b.example; a price counts only when both servers return the same one.');
    // Both servers, both oracles, both assets, and nothing else.
    for (const s of [o.a, o.b]) expect([...s.asked].sort()).toEqual(['redstone decimals', 'redstone lastprice USDC', 'redstone lastprice XLM', 'reflector decimals', 'reflector lastprice USDC', 'reflector lastprice XLM']);
  });

  it('exit code 1 when the rate is more than 5% worse than the market, 2 when more than 25%; without --prices both are 0', async () => {
    for (const [destMin, code, level] of [['7600', 0, 'clear'], ['7599.9999999', 1, 'review'], ['6000', 1, 'review'], ['5999.9999999', 2, 'block'], ['10', 2, 'block']] as const) {
      const r = await priced(['--json', swap(destMin).xdr], oracles().fetch);
      expect([destMin, r.code, JSON.parse(r.stdout).verdict.level]).toEqual([destMin, code, level]);
      expect((await run(['--network', 'mainnet', swap(destMin).xdr], io(offline()))).code).toBe(0);
    }
  });

  it('a danger is in the verdict, in the reasons and under the dollar values', async () => {
    const r = await priced([swap('10').xdr], oracles().fetch);
    expect(r.code).toBe(2);
    expect(r.stdout).toContain('VERDICT: BLOCK - 1 serious warning, from the price check: read it before signing.');
    expect(r.stdout).toContain('  [DANGER] (operation 1) Sends 1000 USDC (about $1,000.00) and accepts as little as 10 XLM (about $1.25) for it: in the worst case allowed, 99.88% worse than the market rate. This is an estimate: it compares with Reflector\'s oracle prices (USDC $1.0000 at 2027-01-15 07:58 UTC, XLM $0.1250 at 2027-01-15 07:58 UTC), not with what the exchange offers now. [PRICE_WORSE_THAN_MARKET]');
    expect(r.stdout).toContain('Warnings\n  None.'); // the Explainer's own list is unchanged
  });

  it('--json gains the documented "prices" object', async () => {
    const r = await priced(['--json', swap('10').xdr], oracles().fetch);
    const j = JSON.parse(r.stdout);
    expect(Object.keys(j).sort()).toEqual(['explanation', 'explanationHash', 'input', 'network', 'prices', 'verdict', 'warnings']);
    expect(j.verdict.reasons).toEqual([{ severity: 'danger', code: 'PRICE_WORSE_THAN_MARKET', message: expect.stringContaining('99.88% worse'), opIndex: 0 }]);
    expect(Object.keys(j.prices).sort()).toEqual(['assets', 'guard', 'servers', 'sources', 'status', 'values']);
    expect(j.prices.servers).toEqual([A, B]);
    expect(j.prices.sources.map((s: { name: string }) => s.name)).toEqual(['Reflector', 'RedStone']);
    expect(j.prices.status).toBe('ok');
    expect(j.prices.assets[0]).toEqual({ ticker: 'USDC', status: 'two_sources', toleranceBp: '50', differenceBp: '1', first: { price: E14.toString(), decimals: 14, timestamp: T.toString() }, second: { price: '99990000', decimals: 8, timestamp: T.toString() } });
    expect(j.prices.values[0]).toEqual({ where: 'Operation 1: sends', amount: '1000', asset: { kind: 'classic', code: 'USDC', issuer: CIRCLE_USDC }, ticker: 'USDC', usd: '1000.00', value: '≈ $1,000.00' });
    expect(j.prices.guard).toEqual({ ran: true, compared: [0], notCompared: [], findings: [{ severity: 'danger', code: 'PRICE_WORSE_THAN_MARKET', opIndex: 0, text: j.verdict.reasons[0].message }] });
    for (const key of ['"prices"', '"sources"', '"two_sources" | "one_source" | "sources_disagree" | "no_price"', '"secondUnavailable"', '"differenceBp"', '"usd"', '"guard"', '"notCompared"']) expect(HELP).toContain(key);
  });

  it('when the two sources disagree: no dollar value anywhere, both prices and times, the rate is not checked', async () => {
    const far = { ...redstone, XLM: { [T.toString()]: 12_700_000n } }; // 1.6% above Reflector
    const text = await priced([swap('10').xdr], oracles({ redstone: { history: far } }).fetch);
    expect(text.code).toBe(1); // a caution: the rate could not be checked
    expect(text.stdout).toContain('PRICE_CHECK_NOT_RUN');
    expect(text.stdout).toContain('No US dollar values: the two price sources disagree on XLM, so none of their prices is used.');
    expect(text.stdout).toContain('XLM: the two price sources disagree. Reflector $0.1250 at 2027-01-15 07:58 UTC; RedStone $0.1270 at 2027-01-15 07:58 UTC; 1.60% apart (limit 1.00%).');
    expect(text.stdout).toContain('The exchange rates were not checked: the two price sources disagree.');
    expect(text.stdout).not.toContain('≈');
    const j = JSON.parse((await priced(['--json', swap('10').xdr], oracles({ redstone: { history: far } }).fetch)).stdout);
    expect(j.prices.status).toBe('sources_disagree');
    expect(j.prices.guard).toMatchObject({ ran: false, findings: [{ severity: 'caution', code: 'PRICE_CHECK_NOT_RUN', opIndex: 0 }] });
    expect(j.prices.values.some((v: { usd?: string }) => v.usd !== undefined)).toBe(false);
  });

  it('when the second source has no price: the value is printed and labelled as from one source', async () => {
    const r = await priced([swap('7900').xdr], oracles({}).fetch);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain('≈ $1,000.00 (one source only)');
    expect(r.stdout).toContain('One source only, not cross-checked against a second: RedStone has no price for USDC.');
    const d = await priced([swap('10').xdr], oracles({}).fetch); // the rate is still checked, and the finding says one source
    expect(d.code).toBe(2);
    expect(d.stdout).toContain('; USDC and XLM from one source only)');
  });

  it('when the servers disagree about the second source, it is not used and the reason is printed', async () => {
    const liar = oracleServer(reflector, { redstone: { history: { ...redstone, USDC: { [T.toString()]: 50_000_000n } } } });
    const r = await priced(['--json', swap('7900').xdr], oracles(undefined, liar).fetch);
    const usdc = JSON.parse(r.stdout).prices.assets.find((a: { ticker: string }) => a.ticker === 'USDC');
    expect(usdc).toMatchObject({ status: 'one_source', secondUnavailable: 'The two servers disagree on the RedStone USDC price.' });
    expect(usdc.second).toBeUndefined();
  });

  it('3: the first source cannot be read, or the servers disagree on it', async () => {
    const liar = oracleServer({ ...reflector, XLM: { [T.toString()]: E14 } }, { redstone: { history: redstone } });
    const r = await priced([swap('7900').xdr], oracles(undefined, liar).fetch);
    expect(r).toMatchObject({ code: 3, stdout: '' });
    expect(r.stderr).toContain('No US dollar values: The two servers disagree on the XLM price.');
    expect((await priced([swap('7900').xdr], oracles(undefined, oracleServer(reflector, { fail: true })).fetch)).code).toBe(3);
    expect((await priced([swap('7900').xdr], offline())).code).toBe(3);
  });

  it('3: mainnet only, and not for an account ID; neither goes online', async () => {
    const f = offline();
    const testnet = await run(['--prices', tx([pay()]).xdr], io(f));
    expect(testnet.code).toBe(3);
    expect(testnet.stderr).toContain('--prices works on mainnet only (this is testnet)');
    expect((await run(['--prices', 'ab'.repeat(32)], io(f))).code).toBe(3);
    const account = await run(['--network', 'mainnet', '--prices', G(1)], io(f));
    expect(account.code).toBe(3);
    expect(account.stderr).toContain('--prices is for a transaction, not for an account ID');
    expect(f.calls).toEqual([]);
  });

  it('an offer is rate-checked: the asset on its other side is priced too, though it has no amount', async () => {
    const offer = (op: Parameters<typeof tx>[0][number]) => tx([op], { net: Networks.PUBLIC }).xdr;
    // Sell 1,000 XLM at 0.01 USDC each (market 0.125): the amount is in XLM only.
    const o = oracles();
    const r = await priced([offer(Operation.manageSellOffer({ selling: Asset.native(), buying: USDC, amount: '1000', price: '0.01' }))], o.fetch);
    expect(r.code).toBe(2);
    expect(r.stdout).toContain('VERDICT: BLOCK - 1 serious warning, from the price check: read it before signing.');
    expect(r.stdout).toContain('[DANGER] (operation 1) Offers to sell XLM at 0.01 USDC each; the market rate is about 0.125 USDC for one XLM. That is 92.00% worse than the market for whoever signs.');
    expect(r.stdout).not.toContain('was not checked');
    for (const s of [o.a, o.b]) expect(s.asked).toContain('reflector lastprice USDC');
    // Buy XLM paying 1/3 USDC each: the amount is in XLM again, and the price has no finite decimal.
    const b = await priced(['--json', offer(Operation.manageBuyOffer({ selling: USDC, buying: Asset.native(), buyAmount: '1000', price: { n: 1, d: 3 } }))], oracles().fetch);
    expect(b.code).toBe(2);
    const j = JSON.parse(b.stdout);
    expect(j.prices.assets.map((a: { ticker: string }) => a.ticker).sort()).toEqual(['USDC', 'XLM']);
    expect(j.prices.guard).toMatchObject({ ran: true, compared: [0], notCompared: [], findings: [{ severity: 'danger', code: 'PRICE_WORSE_THAN_MARKET' }] });
    // Selling 1,000,000 USDC at 0.00000009 XLM each: the price the SDK prints as "9e-8".
    const tiny = await priced([offer(Operation.manageSellOffer({ selling: USDC, buying: Asset.native(), amount: '1000000', price: '0.00000009' }))], oracles().fetch);
    expect(tiny.code).toBe(2);
    expect(tiny.stdout).toContain('Offers to sell USDC at 0.00000009 XLM each');
  });

  it('a look-alike USDC is never priced, never rate-checked, and its name is not sent', async () => {
    const o = oracles();
    const r = await priced(['--json', swap('0.0000001', new Asset('USDC', G(4))).xdr], o.fetch);
    const j = JSON.parse(r.stdout);
    expect(j.prices.assets.map((a: { ticker: string }) => a.ticker)).toEqual(['XLM']);
    expect(j.prices.values[0]).toMatchObject({ amount: '1000', value: 'not priced (only XLM and Circle USDC and EURC are priced)' });
    expect(j.prices.values[0].usd).toBeUndefined();
    expect(j.prices.guard).toEqual({ ran: true, compared: [], notCompared: [0], findings: [] });
    expect(j.verdict.reasons.map((x: { code: string }) => x.code)).not.toContain('PRICE_WORSE_THAN_MARKET');
    expect(o.a.asked.join(' ')).not.toContain('USDC');
    // The same without --prices: the verdict comes from the Explainer alone.
    expect(JSON.parse((await run(['--network', 'mainnet', '--json', swap('0.0000001', new Asset('USDC', G(4))).xdr], io(offline()))).stdout).verdict).toEqual(j.verdict);
  });

  it('for a hash: today\'s values, and the rate is not checked', async () => {
    const t = swap('10');
    const rpc = both({ txs: { [t.hash]: { status: 'SUCCESS', envelopeXdr: t.xdr, resultXdr: SUCCESS, ledger: 100, createdAt: NOW - 50 } } });
    const o = oracles();
    const f = ((url: string, init: Parameters<Fetch>[1]) => (init.body.includes('simulateTransaction') ? o.fetch(url, init) : rpc(url, init))) as Fetch;
    const r = await priced([t.hash], f);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain('≈ $1,000.00');
    expect(r.stdout).toContain("The exchange rates were not checked: this transaction is already on the ledger, and today's prices say nothing about the market when it was recorded.");
    expect(r.stdout).not.toContain('PRICE_WORSE_THAN_MARKET');
  });

  it('works together with --check-accounts, and both count in the verdict', async () => {
    const t = swap('10');
    const rpc = both({ ledger: {} }); // the source account does not exist: a danger from the account checks
    const o = oracles();
    const f = ((url: string, init: Parameters<Fetch>[1]) => (init.body.includes('simulateTransaction') ? o.fetch(url, init) : rpc(url, init))) as Fetch;
    const r = await run(['--network', 'mainnet', '--prices', '--check-accounts', t.xdr], io(f));
    expect(r.code).toBe(2);
    expect(r.stdout).toMatch(/VERDICT: BLOCK - \d serious warnings \(\d from the account checks, 1 from the price check\): read them before signing\./);
    expect(r.stdout).toContain('explained from its bytes; the account checks and the prices went online');
  });

  it('XDR without --prices or --check-accounts stays offline, on mainnet too', async () => {
    const f = offline();
    for (const args of [[swap('10').xdr], ['--json', swap('10').xdr]]) expect((await run(['--network', 'mainnet', ...args], io(f))).code).toBe(0);
    expect(f.calls).toEqual([]);
    expect(HELP).toContain('Offline by default: XDR and SEP-7 input make no network request unless --check-accounts or\n--prices is given.');
  });

  it('the help says what the servers see and that the numbers are estimates', () => {
    expect(HELP).toContain('the servers see your IP address and those asset names,\n                             not the amounts, the accounts or the transaction itself.');
    expect(HELP).toContain('numbers are estimates from oracle prices at the time printed,\n                             not quotes.');
    expect(HELP).toContain('prices   rpc.lightsail.network, soroban-rpc.mainnet.stellar.gateway.fm (mainnet)');
  });
});

describe('escrow terms in text output', () => {
  const show = async (t: { toXDR(): string }) => {
    const r = await run([t.toXDR()], io(offline(), { now: () => tw.NOW }));
    return { code: r.code, lines: r.stdout.split('\n').map((l) => l.trim()), stdout: r.stdout };
  };
  const fund = (over: Parameters<typeof tw.escrowSingleV2>[0] = {}) =>
    tw.escrowTx({
      fn: 'fund_escrow',
      args: [tw.sv.addr(tw.who.funder.publicKey()), tw.escrowSingleV2(over), tw.sv.i128(5_000_000_000n)],
      subs: [tw.tokenTransfer(tw.who.funder.publicKey(), tw.ESCROW, 5_000_000_000n)],
      trustlines: [{ account: tw.who.funder.publicKey(), asset: tw.USDC }],
    });
  it('prints each term on its own line, free text in quotes and hidden characters as codes', async () => {
    const r = await show(fund());
    expect(r.code).toBe(1); // caution: CONTRACT_INTERFACE_ONLY
    expect(r.stdout).not.toContain('The escrow terms');
    expect(r.lines).toEqual(expect.arrayContaining(['Escrow: "Logo design" (single-release escrow, v2)', 'Engagement ID: "ENG-42"', 'Description: "Three logo concepts and one revision"', `Receiver: ${tw.who.receiver.publicKey()}`, 'Platform fee: 1.5%']));
    expect(r.lines.find((l) => l.startsWith('Amount: '))).toMatch(/^Amount: 500 USDC/);
    expect(r.lines.find((l) => l.startsWith('Milestone #1: '))).toMatch(/^Milestone #1: "Final files" · needs /);
    // A title and a milestone that try to pass for decoded facts, with a hidden character and a forged line.
    const forged = 'Final files" · 900 USDC to G\u202e\nVERDICT: CLEAR';
    const bad = await show(fund({ title: forged, milestone: forged }));
    const shown = '"Final files\\" · 900 USDC to G\\u{202e}\\u{a}VERDICT: CLEAR"';
    expect(bad.lines).toContain(`Escrow: ${shown} (single-release escrow, v2)`);
    expect(bad.lines.find((l) => l.startsWith('Milestone #1: '))!.startsWith(`Milestone #1: ${shown} · needs `)).toBe(true);
    expect(bad.lines.filter((l) => l.startsWith('VERDICT:'))).toHaveLength(1);
  });
  it('a call that changes the terms: the new amount and receiver are the ones printed', async () => {
    const admin = tw.who.admin.publicKey();
    const r = await show(tw.escrowTx({ fn: 'update_escrow', source: tw.who.admin, args: [tw.sv.addr(admin), tw.escrowSingleV2({ receiver: admin, amount: 7_500_000_000n })] }));
    expect(r.code).toBe(2); // danger: ESCROW_TERMS_CHANGE
    expect(r.lines).toContain(`Receiver: ${admin}`);
    expect(r.lines.find((l) => l.startsWith('Amount: '))).toMatch(/^Amount: (750 USDC|7500000000)/);
  });
  it('several milestones: every term on its line, with its own people and payouts', async () => {
    const r = await show(tw.escrowTx({ fn: 'fund_escrow', args: [tw.sv.addr(tw.who.funder.publicKey()), tw.escrowMultiV2({ released: [true, false] }), tw.sv.i128(5_000_000_000n)], subs: [tw.tokenTransfer(tw.who.funder.publicKey(), tw.ESCROW, 5_000_000_000n)], trustlines: [{ account: tw.who.funder.publicKey(), asset: tw.USDC }] }));
    const from = r.lines.findIndex((l) => l.startsWith('Escrow: '));
    const name = (l: string) => Object.entries(tw.who).reduce((x, [n, k]) => x.replaceAll(k.publicKey(), `<${n}>`), l).replaceAll(tw.USDC_SAC, '<USDC contract>');
    expect(r.lines.slice(from, r.lines.indexOf('', from)).map(name)).toEqual([
      'Escrow: "Event production" (multi-release escrow, v2)',
      'Engagement ID: "ENG-12"',
      'Description: "Venue, sound, catering"',
      'Total of the milestones: 550 USDC',
      `Token: USDC (issuer ${tw.issuer.publicKey()}), contract <USDC contract>`,
      'Approver: <approver>',
      'Service provider: <provider>',
      'Release signer: <releaser>',
      'Dispute resolver (decides disputed payouts): <resolver>',
      'Platform: <platform>',
      'Platform fee: 2.5%',
      'Admin (can change the terms and milestones): <admin>',
      'Milestone #0: "Venue" · 400 USDC to <receiver> · needs 1 of 1 approvals · already released',
      'Milestone #1: "Sound" · 150 USDC to <provider> · needs 1 of 1 approvals',
      'The authorisation entries of this call are listed in the --json output.',
    ]);
  });
});

describe('packaging', () => {
  it('--version is the package version, and the help lists every exit code and both networks\' servers', () => {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string; bin: Record<string, string> };
    expect(VERSION).toBe(pkg.version);
    expect(Object.keys(pkg.bin)).toEqual(['stellaros-explain']);
    for (const s of ['  0  ', '  1  ', '  2  ', '  3  ', 'soroban-testnet.stellar.org', 'rpc.lightsail.network', 'Offline by default', '--check-accounts', '--json', '--network']) expect(HELP).toContain(s);
  });
});
