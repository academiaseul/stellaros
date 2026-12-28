/**
 * Golden corpus. Each case stores its input XDR + context AND the expected
 * explanation in packages/explainer/corpus/<name>.json. Any change in output fails the test;
 * intentional changes are reviewed and accepted with `npx vitest run -u`.
 *
 * Transactions are built deterministically (fixed keys, sequence numbers and time bounds) so
 * the files are stable. Real mainnet/testnet transactions can be added as literal XDR cases.
 */
import { describe, expect, it } from 'vitest';
import {
  Account,
  Address,
  Asset,
  Claimant,
  Keypair,
  Memo,
  MuxedAccount,
  Networks,
  Operation,
  TransactionBuilder,
  nativeToScVal,
  xdr,
  type Transaction,
} from '@stellar/stellar-sdk';
import { explain, explanationHash, type ExplainContext } from '../src/index.js';
import * as tw from './tw-fixtures.js';

const kp = (n: number) => Keypair.fromRawEd25519Seed(Buffer.alloc(32, n));
const vault = kp(1);
const approverA = kp(2);
const approverB = kp(3);
const owner = kp(5);
const admin = kp(6);
const backup = kp(7);
const issuer = kp(4);
const payee = kp(8);
const anchor = kp(10);
const newVault = kp(11);
const NOW = 1_790_000_000;
const USDC = new Asset('USDC', issuer.publicKey());

const baseCtx: ExplainContext = {
  now: NOW,
  assets: [{ code: 'USDC', issuer: issuer.publicKey(), verified: true, homeDomain: 'issuer.example', flags: { authRevocable: true, authClawbackEnabled: false } }],
  accounts: [
    {
      address: vault.publicKey(),
      thresholds: { low: 4, medium: 4, high: 8 },
      signers: [
        { key: approverA.publicKey(), weight: 2 },
        { key: approverB.publicKey(), weight: 2 },
        { key: owner.publicKey(), weight: 3 },
        { key: admin.publicKey(), weight: 3 },
        { key: backup.publicKey(), weight: 3 },
        { key: vault.publicKey(), weight: 0 },
      ],
    },
  ],
};

function builder(source = vault.publicKey(), seq = '1000', fee = '100') {
  return new TransactionBuilder(new Account(source, seq), { fee, networkPassphrase: Networks.TESTNET });
}
const bounded = (b: TransactionBuilder) => b.setTimebounds(0, NOW + 3600);

const cases: { name: string; build: () => Transaction | ReturnType<typeof TransactionBuilder.buildFeeBumpTransaction>; context?: ExplainContext }[] = [
  {
    name: 'payment-usdc-two-approver-signatures',
    build: () => {
      const tx = bounded(builder().addOperation(Operation.payment({ destination: payee.publicKey(), asset: USDC, amount: '2500' })).addMemo(Memo.text('INV-2026-0042'))).build();
      tx.sign(approverA);
      tx.sign(approverB);
      return tx;
    },
    context: { ...baseCtx, destinations: [{ address: payee.publicKey(), exists: true, trustlines: [`USDC:${issuer.publicKey()}`] }] },
  },
  {
    name: 'payout-batch-100',
    build: () => {
      const b = builder(vault.publicKey(), '1000', '100');
      for (let i = 0; i < 100; i++) {
        b.addOperation(Operation.payment({ destination: kp(100 + i).publicKey(), asset: USDC, amount: `${10 + i}.5` }));
      }
      return bounded(b).build();
    },
  },
  {
    name: 'create-vault-atomic',
    build: () =>
      bounded(
        builder()
          .addOperation(Operation.createAccount({ destination: newVault.publicKey(), startingBalance: '10' }))
          .addOperation(Operation.setOptions({ source: newVault.publicKey(), signer: { ed25519PublicKey: approverA.publicKey(), weight: 2 } }))
          .addOperation(Operation.setOptions({ source: newVault.publicKey(), signer: { ed25519PublicKey: approverB.publicKey(), weight: 2 } }))
          .addOperation(Operation.setOptions({ source: newVault.publicKey(), signer: { ed25519PublicKey: owner.publicKey(), weight: 3 } }))
          .addOperation(Operation.setOptions({ source: newVault.publicKey(), signer: { ed25519PublicKey: admin.publicKey(), weight: 3 } }))
          .addOperation(Operation.setOptions({ source: newVault.publicKey(), signer: { ed25519PublicKey: backup.publicKey(), weight: 3 } }))
          .addOperation(Operation.setOptions({ source: newVault.publicKey(), masterWeight: 0, lowThreshold: 4, medThreshold: 4, highThreshold: 8 })),
      ).build(),
    context: baseCtx,
  },
  {
    name: 'claimable-balance-payout-no-trustline',
    build: () =>
      bounded(
        builder().addOperation(
          Operation.createClaimableBalance({ asset: USDC, amount: '75', claimants: [new Claimant(payee.publicKey(), Claimant.predicateUnconditional())] }),
        ),
      ).build(),
    context: baseCtx,
  },
  {
    name: 'claim-claimable-balance',
    build: () =>
      bounded(
        builder().addOperation(Operation.claimClaimableBalance({ balanceId: '00000000da0d57da7d4850e7fc10d2a9d0ebc731f7afb40574c03395b17d49149b91f5be' })),
      ).build(),
    context: baseCtx,
  },
  {
    name: 'path-payment-strict-receive-conversion',
    build: () =>
      bounded(
        builder().addOperation(
          Operation.pathPaymentStrictReceive({ sendAsset: Asset.native(), sendMax: '1200', destination: payee.publicKey(), destAsset: USDC, destAmount: '100', path: [] }),
        ),
      ).build(),
    context: baseCtx,
  },
  {
    name: 'payment-to-muxed-sep29',
    build: () => {
      const muxed = new MuxedAccount(new Account(payee.publicKey(), '0'), '12345').accountId();
      return bounded(builder().addOperation(Operation.payment({ destination: muxed, asset: Asset.native(), amount: '50' }))).build();
    },
    context: { ...baseCtx, destinations: [{ address: payee.publicKey(), exists: true, memoRequired: true }] },
  },
  {
    name: 'missing-memo-sep29-danger',
    build: () => bounded(builder().addOperation(Operation.payment({ destination: payee.publicKey(), asset: Asset.native(), amount: '50' }))).build(),
    context: { ...baseCtx, destinations: [{ address: payee.publicKey(), exists: true, memoRequired: true }] },
  },
  {
    name: 'signer-rotation-high-threshold',
    build: () =>
      bounded(
        builder()
          .addOperation(Operation.setOptions({ signer: { ed25519PublicKey: approverB.publicKey(), weight: 0 } }))
          .addOperation(Operation.setOptions({ signer: { ed25519PublicKey: kp(12).publicKey(), weight: 2 } })),
      ).build(),
    context: baseCtx,
  },
  {
    name: 'account-merge-danger',
    build: () => bounded(builder().addOperation(Operation.accountMerge({ destination: payee.publicKey() }))).build(),
    context: baseCtx,
  },
  {
    name: 'lane-slot-minseqnum',
    build: () => bounded(builder(vault.publicKey(), '1002').setMinAccountSequence('1000').addOperation(Operation.payment({ destination: payee.publicKey(), asset: USDC, amount: '1' }))).build(),
    context: baseCtx,
  },
  {
    name: 'fee-bump-rebid',
    build: () => {
      const inner = bounded(builder().addOperation(Operation.payment({ destination: payee.publicKey(), asset: USDC, amount: '10' }))).build();
      inner.sign(approverA);
      inner.sign(approverB);
      return TransactionBuilder.buildFeeBumpTransaction(kp(20), '2000', inner, Networks.TESTNET);
    },
    context: baseCtx,
  },
  {
    name: 'sep10-challenge-shape',
    build: () =>
      bounded(
        builder(anchor.publicKey(), '-1')
          .addOperation(Operation.manageData({ source: vault.publicKey(), name: 'anchor.example auth', value: Buffer.alloc(48, 7).toString('base64') }))
          .addOperation(Operation.manageData({ source: anchor.publicKey(), name: 'web_auth_domain', value: 'anchor.example' })),
      ).build(),
  },
  {
    name: 'sac-transfer-usdc',
    build: () => {
      const sac = USDC.contractId(Networks.TESTNET);
      const args = [new Address(vault.publicKey()).toScVal(), new Address(payee.publicKey()).toScVal(), nativeToScVal(5_000_000_000n, { type: 'i128' })];
      const inv = new xdr.SorobanAuthorizedInvocation({
        function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
          new xdr.InvokeContractArgs({ contractAddress: new Address(sac).toScAddress(), functionName: 'transfer', args }),
        ),
        subInvocations: [],
      });
      const auth = [new xdr.SorobanAuthorizationEntry({ credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(), rootInvocation: inv })];
      return bounded(builder(vault.publicKey(), '1000', '200000').addOperation(Operation.invokeContractFunction({ contract: sac, function: 'transfer', args, auth }))).build();
    },
    context: baseCtx,
  },
  // --- Trustless Work escrows (no account context: everything below comes from the bytes) ---
  {
    name: 'tw-fund-escrow-single-v2',
    build: () =>
      tw.escrowTx({
        fn: 'fund_escrow',
        args: [tw.sv.addr(tw.who.funder.publicKey()), tw.escrowSingleV2(), tw.sv.i128(5_000_000_000n)],
        subs: [tw.tokenTransfer(tw.who.funder.publicKey(), tw.ESCROW, 5_000_000_000n)],
        trustlines: [{ account: tw.who.funder.publicKey(), asset: tw.USDC }],
      }),
  },
  {
    name: 'tw-approve-and-release-v2',
    build: () =>
      tw.escrowTx({ fn: 'approve_and_release_milestones', source: tw.who.approver, args: [tw.sv.addr(tw.who.approver.publicKey()), tw.sv.indices([0, 1])] }),
  },
  {
    name: 'tw-resolve-dispute-multi-v2',
    build: () =>
      tw.escrowTx({
        fn: 'resolve_dispute',
        source: tw.who.resolver,
        args: [
          tw.sv.addr(tw.who.resolver.publicKey()),
          tw.sv.indices([1]),
          tw.sv.payouts([
            [tw.who.approver.publicKey(), 1_000_000_000n],
            [tw.who.provider.publicKey(), 500_000_000n],
          ]),
        ],
      }),
  },
  {
    name: 'tw-update-escrow-receiver-danger',
    build: () =>
      tw.escrowTx({ fn: 'update_escrow', source: tw.who.admin, args: [tw.sv.addr(tw.who.admin.publicKey()), tw.escrowSingleV2({ receiver: tw.who.admin.publicKey() })] }),
  },
  {
    name: 'tw-deploy-multi-release-v2',
    build: () =>
      tw.escrowTx({
        fn: 'tw_new_multi_release_escrow',
        contract: tw.DEPLOYER,
        args: [
          tw.sv.addr(tw.who.funder.publicKey()),
          tw.sv.bytes(tw.WASM_HASH),
          tw.sv.bytes(tw.SALT),
          tw.sv.sym('initialize_escrow'),
          tw.sv.vec([tw.escrowMultiV2()]),
          // the new escrow's constructor: (admin who sets it up, approved code hash)
          tw.sv.vec([tw.sv.addr(tw.who.funder.publicKey()), tw.sv.bytes(tw.WASM_HASH)]),
        ],
        // the signer is that admin, so setting up the new escrow is part of the signer's authorisation
        subs: [tw.invocation(tw.NEW_ESCROW, 'initialize_escrow', [tw.escrowMultiV2()])],
      }),
  },
  {
    // An approval that also carries an authorisation for a USDC transfer to someone else.
    name: 'tw-hidden-transfer-auth-danger',
    build: () =>
      tw.escrowTx({
        fn: 'approve_milestones',
        source: tw.who.approver,
        args: [tw.sv.indices([0]), tw.sv.addr(tw.who.approver.publicKey())],
        extraAuth: [tw.tokenTransfer(tw.who.approver.publicKey(), tw.who.admin.publicKey(), 1_000_000_000_000n)],
        trustlines: [{ account: tw.who.approver.publicKey(), asset: tw.USDC }],
      }),
  },
  {
    // A deposit into an escrow that has already been released: only a dispute resolver can move it.
    name: 'tw-fund-released-escrow-danger',
    build: () =>
      tw.escrowTx({
        fn: 'fund_escrow',
        args: [tw.sv.addr(tw.who.funder.publicKey()), tw.escrowSingleV2({ released: true }), tw.sv.i128(5_000_000_000n)],
        subs: [tw.tokenTransfer(tw.who.funder.publicKey(), tw.ESCROW, 5_000_000_000n)],
        trustlines: [{ account: tw.who.funder.publicKey(), asset: tw.USDC }],
      }),
  },
  {
    name: 'tw-wrong-shape-partial',
    build: () => tw.escrowTx({ fn: 'release_funds', source: tw.who.releaser, args: [tw.sv.u32(7)] }),
  },
  {
    name: 'sac-transfer-usdc-footprint-no-context',
    build: () =>
      tw.escrowTx({
        fn: 'transfer',
        contract: tw.USDC_SAC,
        args: [tw.sv.addr(tw.who.funder.publicKey()), tw.sv.addr(tw.who.receiver.publicKey()), tw.sv.i128(12_500_000n)],
        trustlines: [{ account: tw.who.funder.publicKey(), asset: tw.USDC }],
      }),
  },
  {
    name: 'change-trust-usdc',
    build: () =>
      bounded(
        builder().addOperation(
          Operation.changeTrust({
            line: USDC,
            limit: '1000000',
          }),
        ),
      ).build(),
    context: baseCtx,
  },
  {
    name: 'manage-sell-offer-usdc-for-xlm',
    build: () => bounded(builder().addOperation(Operation.manageSellOffer({ selling: USDC, buying: Asset.native(), amount: '500', price: '8' }))).build(),
    context: baseCtx,
  },
  {
    name: 'path-payment-strict-send-conversion',
    build: () =>
      bounded(
        builder().addOperation(
          Operation.pathPaymentStrictSend({ sendAsset: Asset.native(), sendAmount: '1200', destination: payee.publicKey(), destAsset: USDC, destMin: '100', path: [] }),
        ),
      ).build(),
    context: baseCtx,
  },
  {
    // The issuer authorises a holder: the operation must come from the asset's issuer.
    name: 'set-trustline-flags-authorise',
    build: () =>
      bounded(builder(issuer.publicKey()).addOperation(Operation.setTrustLineFlags({ trustor: payee.publicKey(), asset: USDC, flags: { authorized: true } }))).build(),
    context: baseCtx,
  },
  {
    // Only an issuer that has clawback switched on can do this, so the context says it has.
    name: 'clawback-usdc',
    build: () => bounded(builder(issuer.publicKey()).addOperation(Operation.clawback({ asset: USDC, from: payee.publicKey(), amount: '250' }))).build(),
    context: { ...baseCtx, assets: [{ code: 'USDC', issuer: issuer.publicKey(), verified: true, homeDomain: 'issuer.example', flags: { authRevocable: true, authClawbackEnabled: true } }] },
  },
  {
    name: 'bump-sequence',
    build: () => bounded(builder().addOperation(Operation.bumpSequence({ bumpTo: '2000' }))).build(),
    context: baseCtx,
  },
  {
    // The vault pays the new account's reserve, so the account can start with 0 XLM. The new account signs too, to end the sponsorship.
    name: 'sponsored-create-account',
    build: () =>
      bounded(
        builder()
          .addOperation(Operation.beginSponsoringFutureReserves({ sponsoredId: newVault.publicKey() }))
          .addOperation(Operation.createAccount({ destination: newVault.publicKey(), startingBalance: '0' }))
          .addOperation(Operation.endSponsoringFutureReserves({ source: newVault.publicKey() })),
      ).build(),
    context: baseCtx,
  },
];

describe('golden corpus', () => {
  for (const c of cases) {
    it(c.name, async () => {
      const xdrB64 = c.build().toXDR();
      const explanation = explain({ xdr: xdrB64, network: 'testnet', context: c.context ?? { now: NOW } });
      const golden = { name: c.name, network: 'testnet', input: { xdr: xdrB64, context: c.context ?? { now: NOW } }, explanationHash: explanationHash(explanation), explanation };
      await expect(JSON.stringify(golden, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v), 2) + '\n').toMatchFileSnapshot(`../corpus/${c.name}.json`);
    });
  }
});

describe('corpus invariants', () => {
  it('every corpus case is deterministic', () => {
    for (const c of cases) {
      const x = c.build().toXDR();
      expect(c.build().toXDR()).toBe(x);
    }
  });
});
