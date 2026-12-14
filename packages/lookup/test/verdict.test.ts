import { describe, expect, it } from 'vitest';
import { Account, Asset, Keypair, Networks, Operation, TransactionBuilder } from '@stellar/stellar-sdk';
import { explain, type Explanation, type Warning } from '@stellaros/explainer';
import { accountVerdict, classifyInput, parseInput, verdictFor, visible, type Fact } from '../src/index.js';

const kp = (n: number) => Keypair.fromRawEd25519Seed(Buffer.alloc(32, n));
const xdrOf = (net = Networks.TESTNET) =>
  new TransactionBuilder(new Account(kp(1).publicKey(), '1'), { fee: '100', networkPassphrase: net })
    .addOperation(Operation.payment({ destination: kp(2).publicKey(), asset: Asset.native(), amount: '10' }))
    .setTimebounds(0, 1_893_456_000)
    .build()
    .toXDR();
const base = explain({ xdr: xdrOf(), network: 'testnet', context: { now: 1_800_000_000 } });
const withWarnings = (warnings: Warning[], completeness: Explanation['completeness'] = 'full'): Explanation => ({ ...base, warnings, completeness });
const w = (severity: Warning['severity'], code: string, opIndex?: number): Warning => ({ severity, code, message: `${code}.`, ...(opIndex !== undefined ? { opIndex } : {}) });
const checks = (findings: Fact[], facts: Fact[] = []) => ({ findings, signing: [{ address: kp(1).publicKey(), role: 'signs' as const, state: undefined, facts }] });

describe('the verdict shared by the page and the command line', () => {
  it('clear: no warnings, and the sentence says whether accounts were checked', () => {
    expect(verdictFor(base)).toMatchObject({ level: 'clear', reasons: [], text: 'Fully explained. No warnings from the checks this tool can run without account context.' });
    expect(verdictFor(base, { checks: checks([{ severity: 'info', text: 'fine' }]) }).text).toBe('Fully explained. No warnings, including the account checks.');
    expect(verdictFor(withWarnings([w('info', 'NOTE')])).level).toBe('clear');
  });
  it('review: a caution from the Explainer or from the account checks', () => {
    expect(verdictFor(withWarnings([w('caution', 'NO_EXPIRY')]))).toMatchObject({ level: 'review', text: 'Fully explained, with points to check.', reasons: [{ severity: 'caution', code: 'NO_EXPIRY', message: 'NO_EXPIRY.' }] });
    expect(verdictFor(base, { checks: checks([{ severity: 'caution', text: 'not valid yet' }]) }).level).toBe('review');
    expect(verdictFor(base, { checks: checks([], [{ severity: 'caution', text: 'one lost key' }]) }).reasons).toEqual([{ severity: 'caution', code: 'ACCOUNT_CHECK', message: 'one lost key' }]);
  });
  it('block: dangers are counted across both sources and listed first', () => {
    const v = verdictFor(withWarnings([w('caution', 'A'), w('danger', 'B', 0)]), { checks: checks([{ severity: 'danger', text: 'already used' }]) });
    expect(v.level).toBe('block');
    expect(v.text).toBe('2 serious warnings (1 from the account checks): read them before signing.');
    expect(v.reasons.map((r) => r.code)).toEqual(['B', 'ACCOUNT_CHECK', 'A']);
    expect(v.reasons[0]).toEqual({ severity: 'danger', code: 'B', message: 'B.', opIndex: 0 });
    expect(verdictFor(withWarnings([w('danger', 'B')])).text).toBe('1 serious warning: read it before signing.');
  });
  it('the count says how many of the serious warnings are listed under the account checks', () => {
    const danger = (text: string): Fact => ({ severity: 'danger', text });
    const text = (warnings: Warning[], findings: Fact[]) => verdictFor(withWarnings(warnings), { checks: checks(findings) }).text;
    expect(text([w('danger', 'A')], [])).toBe('1 serious warning: read it before signing.');
    expect(text([], [danger('x')])).toBe('1 serious warning, from the account checks: read it before signing.');
    expect(text([], [danger('x'), danger('y')])).toBe('2 serious warnings, from the account checks: read them before signing.');
    expect(text([w('danger', 'A'), w('danger', 'B')], [danger('x')])).toBe('3 serious warnings (1 from the account checks): read them before signing.');
    // Cautions and notes are not counted, wherever they come from.
    expect(text([w('danger', 'A'), w('caution', 'C')], [{ severity: 'caution', text: 'c' }, { severity: 'info', text: 'i' }])).toBe('1 serious warning: read it before signing.');
  });
  it('a recorded transaction with account checks: their findings are about today, and are labelled so', () => {
    const onLedger = { status: 'SUCCESS', resultCode: 'txSuccess' } as const;
    const gone: Fact = { severity: 'danger', text: 'Account G… does not exist on testnet.' };
    const merge = withWarnings([w('danger', 'ACCOUNT_MERGE')]);
    // Without account checks the one danger is about what the transaction does.
    expect(verdictFor(merge, { onLedger }).text).toBe('Already on the ledger: it succeeded. 1 serious warning about what it does.');
    // With them, the closed account is missing today. That is counted, but not as something "about what it does".
    const v = verdictFor(merge, { onLedger, checks: checks([gone]) });
    expect(v.text).toBe('Already on the ledger: it succeeded. 2 serious warnings (1 from the account checks). The account checks describe the accounts as they are today, not as they were when it was recorded.');
    expect(v.text).not.toMatch(/2 serious warnings about what it does/);
    expect(v.reasons).toEqual([
      { severity: 'danger', code: 'ACCOUNT_MERGE', message: 'ACCOUNT_MERGE.' },
      { severity: 'danger', code: 'ACCOUNT_CHECK', message: `Today's state: ${gone.text}` },
    ]);
    expect(verdictFor(base, { onLedger, checks: checks([gone]) }).text).toBe(
      'Already on the ledger: it succeeded. 1 serious warning, from the account checks. The account checks describe the accounts as they are today, not as they were when it was recorded.',
    );
    expect(verdictFor(base, { onLedger, checks: checks([{ severity: 'caution', text: 'c' }]) }).text).toBe(
      'Already on the ledger: it succeeded. Fully explained, with points to note. The account checks describe the accounts as they are today, not as they were when it was recorded.',
    );
    // Not on the ledger: no label.
    expect(verdictFor(base, { checks: checks([gone]) }).reasons[0]!.message).toBe(gone.text);
  });
  it('block: not fully explained, whatever else is true', () => {
    const v = verdictFor(withWarnings([], 'partial'));
    expect(v).toMatchObject({ level: 'block', text: 'Not fully explained: do not sign without independent verification.' });
    expect(v.reasons).toEqual([expect.objectContaining({ severity: 'danger', code: 'NOT_FULLY_EXPLAINED' })]);
  });
  it('a recorded transaction: an expiry that has passed is a note; every other danger stays', () => {
    const e = withWarnings([{ severity: 'danger', code: 'EXPIRED', message: 'This transaction expired at X and will be rejected.' }, w('danger', 'ACCOUNT_MERGE')]);
    expect(verdictFor(e).reasons.map((r) => r.code)).toEqual(['EXPIRED', 'ACCOUNT_MERGE']);
    const v = verdictFor(e, { onLedger: { status: 'SUCCESS', resultCode: 'txSuccess' } });
    expect(v.reasons.map((r) => r.code)).toEqual(['ACCOUNT_MERGE']);
    expect(v.level).toBe('block'); // the level keeps its meaning: it was not safe to sign without a closer look
    expect(v.text).toBe('Already on the ledger: it succeeded. 1 serious warning about what it does.');
    expect(v.warnings[0]).toMatchObject({ code: 'EXPIRED', severity: 'info' });
    expect(e.warnings[0]!.severity).toBe('danger'); // the explanation itself is not changed
  });
  const ok = { status: 'SUCCESS', resultCode: 'txSuccess' } as const;
  const bad = { status: 'FAILED', resultCode: 'txFailed' } as const;
  it('a recorded transaction is worded as a record: nothing in it speaks of signing', () => {
    const cases = [
      verdictFor(base, { onLedger: ok }),
      verdictFor(base, { onLedger: ok, checks: checks([]) }),
      verdictFor(withWarnings([w('caution', 'NO_EXPIRY')]), { onLedger: ok }),
      verdictFor(withWarnings([w('danger', 'A'), w('danger', 'B')]), { onLedger: ok }),
      verdictFor(withWarnings([], 'partial'), { onLedger: ok }),
      verdictFor(withWarnings([w('danger', 'A')]), { onLedger: bad }),
    ];
    expect(cases.map((v) => [v.level, v.text])).toEqual([
      ['clear', 'Already on the ledger: it succeeded. Fully explained. No warnings from the checks this tool can run without account context.'],
      ['clear', "Already on the ledger: it succeeded. Fully explained. No warnings, including the account checks (today's state)."],
      ['review', 'Already on the ledger: it succeeded. Fully explained, with points to note.'],
      ['block', 'Already on the ledger: it succeeded. 2 serious warnings about what it does.'],
      ['block', 'Already on the ledger: it succeeded. Not fully explained: part of what it does could not be read.'],
      ['block', 'Already on the ledger: it failed (txFailed), so nothing it does took effect, apart from the fee. 1 serious warning about what it does.'],
    ]);
    for (const v of cases) expect(v.text).not.toMatch(/sign/i);
  });
  it('a recorded transaction that failed is never clear: the failure is in the sentence and in the reasons', () => {
    const v = verdictFor(base, { onLedger: bad });
    expect(v.level).toBe('review');
    expect(v.text).toBe('Already on the ledger: it failed (txFailed), so nothing it does took effect, apart from the fee. Fully explained. No warnings from the checks this tool can run without account context.');
    expect(v.reasons).toEqual([{ severity: 'caution', code: 'TX_FAILED', message: 'This transaction is on the ledger but failed (txFailed): nothing it does took effect, apart from the fee.' }]);
    expect(verdictFor(base, { onLedger: ok }).reasons).toEqual([]);
    expect(verdictFor(base).reasons).toEqual([]); // not on the ledger: no such reason
  });
  it('an account on its own', () => {
    expect(accountVerdict(undefined, [])).toMatchObject({ level: 'review', reasons: [{ code: 'ACCOUNT_NOT_FOUND' }] });
    const state = {} as never;
    expect(accountVerdict(state, [{ severity: 'info', text: 'x' }]).level).toBe('clear');
    expect(accountVerdict(state, [{ severity: 'caution', text: 'x' }]).level).toBe('review');
    expect(accountVerdict(state, [{ severity: 'danger', text: 'x' }]).level).toBe('block');
  });
});

describe('reading the input', () => {
  it('tells a hash, an account ID, a SEP-7 link and XDR apart', () => {
    const x = xdrOf();
    expect(classifyInput(` ${'AB'.repeat(32)}\n`, 'testnet')).toEqual({ kind: 'hash', hash: 'ab'.repeat(32) });
    expect(classifyInput(` ${kp(1).publicKey()} `, 'mainnet')).toEqual({ kind: 'account', address: kp(1).publicKey() });
    expect(classifyInput(x, 'testnet')).toEqual({ kind: 'xdr', xdr: x, network: 'testnet' });
    expect(classifyInput(`web+stellar:tx?xdr=${encodeURIComponent(x)}`, 'testnet')).toEqual({ kind: 'sep7', xdr: x, network: 'mainnet' });
    expect(classifyInput(`WEB+STELLAR:tx?xdr=${encodeURIComponent(x)}&network_passphrase=${encodeURIComponent(Networks.TESTNET)}`, 'mainnet')).toEqual({ kind: 'sep7', xdr: x, network: 'testnet' });
  });
  it('refuses empty input and SEP-7 links it cannot use', () => {
    expect(() => classifyInput('  ', 'testnet')).toThrow('Paste a transaction XDR or a SEP-7 link.');
    expect(() => parseInput('web+stellar:pay?destination=G', 'testnet')).toThrow('Only SEP-7 "tx" links are supported.');
    expect(() => parseInput('web+stellar:tx?callback=x', 'testnet')).toThrow('no xdr parameter');
    expect(() => parseInput('web+stellar:tx?xdr=AAAA&network_passphrase=Other', 'testnet')).toThrow('unknown network');
  });
});

describe('visible()', () => {
  it('shows control, invisible and direction-changing characters as codes and leaves the rest alone', () => {
    expect(visible('a\x1b[31m\r\n\t\x7f\u009b​‮ é…·')).toBe('a\\u{1b}[31m\\u{d}\\u{a}\\u{9}\\u{7f}\\u{9b}\\u{200b}\\u{202e}\\u{2028}é…·');
  });
});
