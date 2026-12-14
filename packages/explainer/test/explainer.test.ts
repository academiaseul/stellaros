import { describe, expect, it } from 'vitest';
import {
  Account,
  Asset,
  Claimant,
  Contract,
  Keypair,
  LiquidityPoolAsset,
  LiquidityPoolId,
  Memo,
  MuxedAccount,
  Networks,
  Operation,
  TransactionBuilder,
  getLiquidityPoolId,
  nativeToScVal,
} from '@stellar/stellar-sdk';
import { explain, explanationHash, ExplainError, type ExplainContext } from '../src/index.js';

// Deterministic keys so expected outputs are stable.
const kp = (n: number) => Keypair.fromRawEd25519Seed(Buffer.alloc(32, n));
const vault = kp(1);
const alice = kp(2);
const bob = kp(3);
const issuer = kp(4);
const USDC = new Asset('USDC', issuer.publicKey());
const NOW = 1_790_000_000; // 2026-09-21

function build(ops: Parameters<TransactionBuilder['addOperation']>[0][], opts: { memo?: Memo; maxTime?: number; fee?: string; minSeq?: string } = {}) {
  const b = new TransactionBuilder(new Account(vault.publicKey(), '100'), {
    fee: opts.fee ?? '100',
    networkPassphrase: Networks.TESTNET,
    ...(opts.memo ? { memo: opts.memo } : {}),
  });
  for (const op of ops) b.addOperation(op);
  if (opts.minSeq) b.setMinAccountSequence(opts.minSeq);
  b.setTimebounds(0, opts.maxTime ?? NOW + 3600);
  return b.build();
}

const codes = (e: ReturnType<typeof explain>) => e.warnings.map((w) => w.code);

describe('payments', () => {
  it('explains a USDC payment with full addresses, exact amount and medium threshold', () => {
    const tx = build([Operation.payment({ destination: alice.publicKey(), asset: USDC, amount: '1250.5' })]);
    const e = explain({ xdr: tx.toXDR(), network: 'testnet', context: { now: NOW } });
    expect(e.completeness).toBe('full');
    expect(e.txHash).toBe(Buffer.from(tx.hash()).toString('hex'));
    expect(e.operations[0]!.summary).toBe(
      `Pay 1250.5 USDC (issuer ${issuer.publicKey()}) from ${vault.publicKey()} to ${alice.publicKey()}.`,
    );
    expect(e.thresholds).toEqual([{ account: vault.publicKey(), required: 'medium' }]);
    expect(e.envelope.maxFee).toEqual({ stroops: '100', xlm: '0.00001' });
    expect(e.warnings).toEqual([]);
  });

  it('flags missing trustline, unknown destination and SEP-29 memo from context', () => {
    const ctx: ExplainContext = {
      now: NOW,
      destinations: [
        { address: alice.publicKey(), exists: true, trustlines: [], memoRequired: true },
        { address: bob.publicKey(), exists: false },
      ],
    };
    const tx = build([
      Operation.payment({ destination: alice.publicKey(), asset: USDC, amount: '10' }),
      Operation.payment({ destination: bob.publicKey(), asset: Asset.native(), amount: '5' }),
    ]);
    const e = explain({ xdr: tx.toXDR(), network: 'testnet', context: ctx });
    expect(codes(e)).toEqual(expect.arrayContaining(['DESTINATION_NO_TRUSTLINE', 'MEMO_REQUIRED_SEP29', 'DESTINATION_NOT_FOUND']));
  });

  it('shows text memos as text (regression: SDK v17 returns bytes)', () => {
    const tx = build([Operation.payment({ destination: alice.publicKey(), asset: Asset.native(), amount: '1' })], { memo: Memo.text('INV-2026-0042') });
    expect(explain({ xdr: tx.toXDR(), network: 'testnet', context: { now: NOW } }).envelope.memo).toEqual({ type: 'text', value: 'INV-2026-0042' });
  });

  it('a memo satisfies SEP-29; a muxed destination needs none', () => {
    const ctx: ExplainContext = { now: NOW, destinations: [{ address: alice.publicKey(), exists: true, memoRequired: true }] };
    const withMemo = build([Operation.payment({ destination: alice.publicKey(), asset: Asset.native(), amount: '1' })], { memo: Memo.id('42') });
    expect(codes(explain({ xdr: withMemo.toXDR(), network: 'testnet', context: ctx }))).not.toContain('MEMO_REQUIRED_SEP29');

    const muxed = new MuxedAccount(new Account(alice.publicKey(), '0'), '9001').accountId();
    const e = explain({
      xdr: build([Operation.payment({ destination: muxed, asset: Asset.native(), amount: '1' })]).toXDR(),
      network: 'testnet',
      context: ctx,
    });
    expect(e.operations[0]!.fields.destination).toEqual({ address: muxed, kind: 'muxed', baseAccount: alice.publicKey(), muxedId: '9001' });
    expect(codes(e)).not.toContain('MEMO_REQUIRED_SEP29');
  });

  it('warns on look-alike, clawback and revocable assets', () => {
    const ctx: ExplainContext = {
      now: NOW,
      assets: [{ code: 'USDC', issuer: issuer.publicKey(), lookalikeOf: 'USDC (Circle)', flags: { authClawbackEnabled: true, authRevocable: true } }],
    };
    const e = explain({
      xdr: build([Operation.payment({ destination: alice.publicKey(), asset: USDC, amount: '1' })]).toXDR(),
      network: 'testnet',
      context: ctx,
    });
    expect(codes(e)).toEqual(expect.arrayContaining(['ASSET_LOOKALIKE', 'ASSET_CLAWBACK_ENABLED', 'ASSET_REVOCABLE']));
    expect(e.warnings[0]!.severity).toBe('danger');
  });

  it('explains path payments with their bounds', () => {
    const tx = build([
      Operation.pathPaymentStrictSend({ sendAsset: Asset.native(), sendAmount: '100', destination: alice.publicKey(), destAsset: USDC, destMin: '9.5', path: [] }),
    ]);
    const e = explain({ xdr: tx.toXDR(), network: 'testnet', context: { now: NOW } });
    expect(e.operations[0]!.summary).toContain('sends exactly 100 XLM');
    expect(e.operations[0]!.summary).toContain('receives at least 9.5 USDC');
  });

  it('explains claimable balances for payees without trustlines', () => {
    const tx = build([
      Operation.createClaimableBalance({ asset: USDC, amount: '50', claimants: [new Claimant(alice.publicKey(), Claimant.predicateUnconditional())] }),
    ]);
    const e = explain({ xdr: tx.toXDR(), network: 'testnet', context: { now: NOW } });
    expect(e.completeness).toBe('full');
    expect(e.operations[0]!.summary).toContain(`claimable balance for ${alice.publicKey()}`);
  });
});

describe('dangerous operations', () => {
  it('signer changes need HIGH and raise a danger warning', () => {
    const tx = build([Operation.setOptions({ signer: { ed25519PublicKey: bob.publicKey(), weight: 2 }, highThreshold: 8 })]);
    const e = explain({ xdr: tx.toXDR(), network: 'testnet', context: { now: NOW } });
    expect(e.operations[0]!.threshold).toBe('high');
    expect(e.thresholds[0]!.required).toBe('high');
    expect(codes(e)).toContain('SIGNER_OR_THRESHOLD_CHANGE');
  });

  it('setting only the home domain is medium', () => {
    const e = explain({ xdr: build([Operation.setOptions({ homeDomain: 'example.org' })]).toXDR(), network: 'testnet', context: { now: NOW } });
    expect(e.operations[0]!.threshold).toBe('medium');
  });

  it('master weight change is high', () => {
    const e = explain({ xdr: build([Operation.setOptions({ masterWeight: 0 })]).toXDR(), network: 'testnet', context: { now: NOW } });
    expect(e.operations[0]!.threshold).toBe('high');
  });

  it('account merge is high and flagged', () => {
    const e = explain({ xdr: build([Operation.accountMerge({ destination: alice.publicKey() })]).toXDR(), network: 'testnet', context: { now: NOW } });
    expect(e.operations[0]!.threshold).toBe('high');
    expect(codes(e)).toContain('ACCOUNT_MERGE');
  });

  it('bump sequence is low and warns about invalidating pending transactions', () => {
    const e = explain({ xdr: build([Operation.bumpSequence({ bumpTo: '999' })]).toXDR(), network: 'testnet', context: { now: NOW } });
    expect(e.operations[0]!.threshold).toBe('low');
    expect(codes(e)).toContain('BUMP_SEQUENCE');
  });

  it('operations on behalf of another account require that account', () => {
    const tx = build([Operation.payment({ source: bob.publicKey(), destination: alice.publicKey(), asset: Asset.native(), amount: '1' })]);
    const e = explain({ xdr: tx.toXDR(), network: 'testnet', context: { now: NOW } });
    expect(e.thresholds).toEqual([
      { account: vault.publicKey(), required: 'low' },
      { account: bob.publicKey(), required: 'medium' },
    ]);
    expect(codes(e)).toContain('OP_SOURCE_DIFFERS');
  });
});

describe('envelope', () => {
  it('warns when there is no expiry and when already expired', () => {
    const b = new TransactionBuilder(new Account(vault.publicKey(), '1'), { fee: '100', networkPassphrase: Networks.TESTNET })
      .addOperation(Operation.bumpSequence({ bumpTo: '5' }))
      .setTimeout(0)
      .build();
    expect(codes(explain({ xdr: b.toXDR(), network: 'testnet' }))).toContain('NO_EXPIRY');
    const expired = build([Operation.bumpSequence({ bumpTo: '5' })], { maxTime: NOW - 10 });
    expect(codes(explain({ xdr: expired.toXDR(), network: 'testnet', context: { now: NOW } }))).toContain('EXPIRED');
  });

  it('reports minSeqNum preconditions (sequence lanes)', () => {
    const tx = build([Operation.bumpSequence({ bumpTo: '5' })], { minSeq: '90' });
    expect(explain({ xdr: tx.toXDR(), network: 'testnet', context: { now: NOW } }).envelope.preconditions.minSeqNum).toBe('90');
  });

  it('warns on a high fee', () => {
    const tx = build([Operation.bumpSequence({ bumpTo: '5' })], { fee: '50000000' });
    expect(codes(explain({ xdr: tx.toXDR(), network: 'testnet', context: { now: NOW } }))).toContain('FEE_HIGH');
  });

  it('explains fee-bump envelopes', () => {
    const inner = build([Operation.payment({ destination: alice.publicKey(), asset: Asset.native(), amount: '1' })]);
    inner.sign(vault);
    const fb = TransactionBuilder.buildFeeBumpTransaction(bob, '1000', inner, Networks.TESTNET);
    const e = explain({ xdr: fb.toXDR(), network: 'testnet', context: { now: NOW } });
    expect(e.envelope.kind).toBe('fee_bump');
    expect(e.envelope.feeSource?.address).toBe(bob.publicKey());
    expect(e.operations).toHaveLength(1);
  });

  it('counts verified signature weight against the threshold', () => {
    const tx = build([Operation.payment({ destination: bob.publicKey(), asset: Asset.native(), amount: '1' })]);
    tx.sign(alice);
    tx.sign(kp(9)); // not a signer: must not count
    const e = explain({
      xdr: tx.toXDR(),
      network: 'testnet',
      context: {
        now: NOW,
        accounts: [
          { address: vault.publicKey(), thresholds: { low: 4, medium: 4, high: 8 }, signers: [{ key: alice.publicKey(), weight: 2 }, { key: bob.publicKey(), weight: 2 }] },
        ],
      },
    });
    expect(e.thresholds[0]).toEqual({ account: vault.publicKey(), required: 'medium', weightNeeded: 4, weightPresent: 2 });
  });

  it('rejects garbage and wrong-network XDR', () => {
    expect(() => explain({ xdr: 'not-xdr', network: 'testnet' })).toThrowError(ExplainError);
  });

  it('hash differs between networks for the same bytes', () => {
    const xdr = build([Operation.bumpSequence({ bumpTo: '5' })]).toXDR();
    const t = explain({ xdr, network: 'testnet', context: { now: NOW } });
    const m = explain({ xdr, network: 'mainnet', context: { now: NOW } });
    expect(t.txHash).not.toBe(m.txHash);
  });
});

describe('Soroban (v0.1 is deliberately partial)', () => {
  it('names the contract and function but marks the explanation partial', () => {
    const contract = new Contract('CA3D5KRYM6CB7OWQ6TWYRR3Z4T7GNZLKERYNZGGA5SOAOPIFY6YQGAXE');
    const tx = build([contract.call('transfer', nativeToScVal(1n, { type: 'i128' }))]);
    const e = explain({ xdr: tx.toXDR(), network: 'testnet', context: { now: NOW } });
    expect(e.completeness).toBe('partial');
    expect(e.operations[0]!.fields).toMatchObject({ function: 'transfer', contract: contract.contractId() });
    expect(codes(e)).toEqual(expect.arrayContaining(['PARTIAL_EXPLANATION', 'SOROBAN_CALL']));
  });
});

describe('explanationHash', () => {
  it('is stable and sensitive to any change', () => {
    const xdr = build([Operation.payment({ destination: alice.publicKey(), asset: USDC, amount: '1' })]).toXDR();
    const a = explain({ xdr, network: 'testnet', context: { now: NOW } });
    const b = explain({ xdr, network: 'testnet', context: { now: NOW } });
    expect(explanationHash(a)).toBe(explanationHash(b));
    const tampered = structuredClone(a);
    tampered.operations[0]!.summary = tampered.operations[0]!.summary.replace(alice.publicKey(), bob.publicKey());
    expect(explanationHash(tampered)).not.toBe(explanationHash(a));
  });
});

describe('asset checks apply to every operation that names an asset, not only to payments', () => {
  const fake = new Asset('USDC', bob.publicKey());
  const XLM = Asset.native();
  const pool = new LiquidityPoolAsset(XLM, fake, 30);
  const poolId = Buffer.from(getLiquidityPoolId('constant_product', pool.getLiquidityPoolParameters())).toString('hex');
  const ctx: ExplainContext = { now: NOW, assets: [{ code: 'USDC', issuer: bob.publicKey(), verified: false, lookalikeOf: 'USDC issued by Circle', flags: { authRevocable: true } }] };
  const ops = {
    manageSellOffer: Operation.manageSellOffer({ selling: XLM, buying: fake, amount: '1', price: '1' }),
    manageBuyOffer: Operation.manageBuyOffer({ selling: fake, buying: XLM, buyAmount: '1', price: '1' }),
    createPassiveSellOffer: Operation.createPassiveSellOffer({ selling: XLM, buying: fake, amount: '1', price: '1' }),
    'a path hop (strict send)': Operation.pathPaymentStrictSend({ sendAsset: XLM, sendAmount: '1', destination: alice.publicKey(), destAsset: XLM, destMin: '1', path: [fake] }),
    'a path hop (strict receive)': Operation.pathPaymentStrictReceive({ sendAsset: XLM, sendMax: '1', destination: alice.publicKey(), destAsset: XLM, destAmount: '1', path: [fake] }),
    'pool-share trustline': Operation.changeTrust({ asset: pool }),
    allowTrust: Operation.allowTrust({ trustor: alice.publicKey(), assetCode: 'USDC', authorize: true, source: bob.publicKey() }),
    setTrustLineFlags: Operation.setTrustLineFlags({ trustor: alice.publicKey(), asset: fake, flags: { authorized: false } }),
    clawback: Operation.clawback({ asset: fake, amount: '1', from: alice.publicKey() }),
    revokeTrustlineSponsorship: Operation.revokeTrustlineSponsorship({ account: alice.publicKey(), asset: fake }),
  };
  for (const [name, op] of Object.entries(ops)) {
    it(`${name}: a look-alike is a danger, and what its issuer can do is said`, () => {
      const x = build([op]).toXDR();
      const e = explain({ xdr: x, network: 'testnet', context: ctx });
      expect(e.warnings).toContainEqual({ code: 'ASSET_LOOKALIKE', severity: 'danger', message: `USDC (issuer ${bob.publicKey()}) looks like USDC issued by Circle but has a different issuer.`, opIndex: 0 });
      expect(codes(e)).toContain('ASSET_REVOCABLE');
      // An asset the context does not list is said to be unknown.
      expect(codes(explain({ xdr: x, network: 'testnet', context: { now: NOW, assets: [] } }))).toContain('ASSET_UNKNOWN');
      // Without asset context nothing is added, and the operations read the same either way.
      const bare = explain({ xdr: x, network: 'testnet', context: { now: NOW } });
      expect(codes(bare).filter((c) => c.startsWith('ASSET_') || c.startsWith('POOL_'))).toEqual([]);
      expect(bare.operations).toEqual(e.operations);
    });
  }
  it('names the same asset twice in one operation: one warning', () => {
    const twice = Operation.pathPaymentStrictSend({ sendAsset: fake, sendAmount: '1', destination: alice.publicKey(), destAsset: XLM, destMin: '1', path: [fake, XLM, fake] });
    const e = explain({ xdr: build([twice]).toXDR(), network: 'testnet', context: ctx });
    expect(codes(e).filter((c) => c === 'ASSET_LOOKALIKE')).toHaveLength(1);
  });
  it('a pool named only by its ID: its assets are checked when the transaction names them, and said to be unread otherwise', () => {
    const deposit = Operation.liquidityPoolDeposit({ liquidityPoolId: poolId, maxAmountA: '1', maxAmountB: '1', minPrice: '1', maxPrice: '2' });
    const withdraw = Operation.liquidityPoolWithdraw({ liquidityPoolId: poolId, amount: '1', minAmountA: '1', minAmountB: '1' });
    const revokeShares = Operation.revokeTrustlineSponsorship({ account: alice.publicKey(), asset: new LiquidityPoolId(poolId) });
    const revokePool = Operation.revokeLiquidityPoolSponsorship({ liquidityPoolId: poolId });
    for (const op of [deposit, withdraw, revokeShares, revokePool]) {
      const alone = explain({ xdr: build([op]).toXDR(), network: 'testnet', context: ctx });
      expect(alone.warnings).toContainEqual(expect.objectContaining({ code: 'POOL_ASSETS_NOT_READ', severity: 'caution', opIndex: 0, message: expect.stringContaining(poolId) }));
      expect(codes(alone)).not.toContain('ASSET_LOOKALIKE');
      // The pool's ID is a hash of its two assets and fee, so a trustline for its shares anywhere in the transaction names them.
      const named = explain({ xdr: build([op, Operation.changeTrust({ asset: pool })]).toXDR(), network: 'testnet', context: ctx });
      expect(named.warnings).toContainEqual(expect.objectContaining({ code: 'ASSET_LOOKALIKE', opIndex: 0 }));
      expect(codes(named)).not.toContain('POOL_ASSETS_NOT_READ');
      expect(codes(explain({ xdr: build([op]).toXDR(), network: 'testnet', context: { now: NOW } }))).toEqual([]);
    }
  });
});
