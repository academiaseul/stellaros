/**
 * Deterministic Trustless Work escrow transactions for tests and the golden corpus.
 *
 * Argument shapes follow the published contracts
 * (https://github.com/Trustless-Work/trustless-work-smart-escrow, branches single-release-main,
 * single-release-main-v2, multi-release-main and multi-release-main-v2). Struct fields are encoded
 * as Soroban does for #[contracttype] structs: a map with symbol keys in sorted order.
 */
import {
  Account,
  Address,
  Asset,
  Keypair,
  Networks,
  Operation,
  SorobanDataBuilder,
  StrKey,
  TransactionBuilder,
  hash,
  nativeToScVal,
  xdr,
  type Transaction,
} from '@stellar/stellar-sdk';

export const kp = (n: number) => Keypair.fromRawEd25519Seed(Buffer.alloc(32, n));
export const NOW = 1_790_000_000;
export const issuer = kp(4);
export const USDC = new Asset('USDC', issuer.publicKey());
export const USDC_SAC = USDC.contractId(Networks.TESTNET);
/** Look-alike: same code, different issuer. */
export const FAKE_USDC = new Asset('USDC', kp(44).publicKey());
export const ESCROW = StrKey.encodeContract(Buffer.alloc(32, 0xe1));
export const DEPLOYER = StrKey.encodeContract(Buffer.alloc(32, 0xd1));
export const SALT = Buffer.alloc(32, 1);
/** The escrow DEPLOYER creates with SALT on testnet: SHA-256 of the network ID and (deployer, salt). */
export const NEW_ESCROW = StrKey.encodeContract(
  hash(
    xdr.HashIdPreimage.envelopeTypeContractId(
      new xdr.HashIdPreimageContractId({
        networkId: hash(Buffer.from(Networks.TESTNET)),
        contractIdPreimage: xdr.ContractIdPreimage.contractIdPreimageFromAddress(
          new xdr.ContractIdPreimageFromAddress({ address: new Address(DEPLOYER).toScAddress(), salt: SALT }),
        ),
      }),
    ).toXDR(),
  ),
);
export const WASM_HASH = Buffer.alloc(32, 0xab);

export const who = {
  funder: kp(21),
  approver: kp(22),
  provider: kp(23),
  platform: kp(24),
  releaser: kp(25),
  resolver: kp(26),
  receiver: kp(27),
  admin: kp(28),
  twFees: kp(29),
};
const pk = (k: Keypair) => k.publicKey();

export const sv = {
  addr: (s: string) => new Address(s).toScVal(),
  u32: (n: number) => xdr.ScVal.scvU32(n),
  i128: (n: bigint) => nativeToScVal(n, { type: 'i128' }),
  str: (s: string) => xdr.ScVal.scvString(s),
  sym: (s: string) => xdr.ScVal.scvSymbol(s),
  bool: (b: boolean) => xdr.ScVal.scvBool(b),
  vec: (items: xdr.ScVal[]) => xdr.ScVal.scvVec(items),
  none: () => xdr.ScVal.scvVoid(),
  bytes: (b: Buffer) => xdr.ScVal.scvBytes(b),
  indices: (ix: number[]) => xdr.ScVal.scvVec(ix.map((i) => xdr.ScVal.scvU32(i))),
  /** A #[contracttype] struct: a map with symbol keys in sorted order. */
  struct: (fields: Record<string, xdr.ScVal>) =>
    xdr.ScVal.scvMap(
      Object.keys(fields)
        .sort()
        .map((k) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(k), val: fields[k] as xdr.ScVal })),
    ),
  /** Map<Address, i128>. */
  payouts: (entries: [string, bigint][]) =>
    xdr.ScVal.scvMap(entries.map(([a, n]) => new xdr.ScMapEntry({ key: new Address(a).toScVal(), val: nativeToScVal(n, { type: 'i128' }) }))),
};

const token = (contract = USDC_SAC) => sv.struct({ address: sv.addr(contract) });
const approvalsV2 = () => sv.struct({ target: sv.u32(1), approval_count: sv.u32(0), approved_by: sv.vec([]) });
const disputeV2 = (d: { disputed?: boolean | undefined; resolved?: boolean | undefined } = {}) =>
  sv.struct({ is_disputed: sv.bool(d.disputed ?? false), reason: sv.str(d.disputed ? 'Late delivery' : ''), resolved: sv.bool(d.resolved ?? false) });

const rolesV1 = (withReceiver: boolean) =>
  sv.struct({
    approver: sv.addr(pk(who.approver)),
    service_provider: sv.addr(pk(who.provider)),
    platform: sv.addr(pk(who.platform)),
    release_signer: sv.addr(pk(who.releaser)),
    dispute_resolver: sv.addr(pk(who.resolver)),
    ...(withReceiver ? { receiver: sv.addr(pk(who.receiver)) } : {}),
  });

const rolesV2 = (receiver?: string) =>
  sv.struct({
    approvers: sv.vec([sv.addr(pk(who.approver))]),
    service_providers: sv.vec([sv.addr(pk(who.provider))]),
    platform: sv.addr(pk(who.platform)),
    release_signers: sv.vec([sv.addr(pk(who.releaser))]),
    dispute_resolvers: sv.vec([sv.addr(pk(who.resolver))]),
    ...(receiver ? { receiver: sv.addr(receiver) } : {}),
    admin: sv.addr(pk(who.admin)),
    observers: sv.vec([]),
  });

export function escrowSingleV1(): xdr.ScVal {
  return sv.struct({
    engagement_id: sv.str('ENG-7'),
    title: sv.str('Website copy'),
    roles: rolesV1(true),
    description: sv.str('Copy for five pages'),
    amount: sv.i128(1_000_000_000n),
    platform_fee: sv.u32(100),
    milestones: sv.vec([sv.struct({ description: sv.str('Draft'), status: sv.str('pending'), evidence: sv.str(''), approved: sv.bool(false) })]),
    flags: sv.struct({ disputed: sv.bool(false), released: sv.bool(false), resolved: sv.bool(false) }),
    trustline: token(),
    receiver_memo: sv.u32(0),
  });
}

export function escrowSingleV2(
  over: { receiver?: string; amount?: bigint; title?: string; milestone?: string; token?: string; released?: boolean; disputed?: boolean; resolved?: boolean; memo?: number } = {},
): xdr.ScVal {
  const milestone = (d: string) => sv.struct({ description: sv.str(d), status: sv.str('pending'), evidence: sv.str(''), approvals: approvalsV2() });
  return sv.struct({
    engagement_id: sv.str('ENG-42'),
    title: sv.str(over.title ?? 'Logo design'),
    roles: rolesV2(over.receiver ?? pk(who.receiver)),
    description: sv.str('Three logo concepts and one revision'),
    amount: sv.i128(over.amount ?? 5_000_000_000n),
    platform_fee: sv.u32(150),
    milestones: sv.vec([milestone('Concepts'), milestone(over.milestone ?? 'Final files')]),
    dispute: disputeV2({ disputed: over.disputed, resolved: over.resolved }),
    released: sv.bool(over.released ?? false),
    trustline: token(over.token),
    receiver_memo: sv.u32(over.memo ?? 0),
  });
}

export function escrowMultiV1(): xdr.ScVal {
  const milestone = (d: string, amount: bigint, receiver: string) =>
    sv.struct({
      description: sv.str(d),
      status: sv.str('pending'),
      evidence: sv.str(''),
      amount: sv.i128(amount),
      flags: sv.struct({ disputed: sv.bool(false), released: sv.bool(false), resolved: sv.bool(false), approved: sv.bool(false) }),
      receiver: sv.addr(receiver),
    });
  return sv.struct({
    engagement_id: sv.str('ENG-9'),
    title: sv.str('Mobile app'),
    description: sv.str('Two phases'),
    roles: rolesV1(false),
    platform_fee: sv.u32(5),
    milestones: sv.vec([milestone('Phase 1', 2_000_000_000n, pk(who.receiver)), milestone('Phase 2', 3_000_000_000n, pk(who.provider))]),
    trustline: token(),
    receiver_memo: sv.u32(77),
  });
}

/** A multi-release v2 escrow; `released` marks milestones as already paid out. */
export function escrowMultiV2(over: { released?: boolean[] } = {}): xdr.ScVal {
  let i = 0;
  const milestone = (d: string, amount: bigint, receiver: string) =>
    sv.struct({
      description: sv.str(d),
      status: sv.str('pending'),
      evidence: sv.str(''),
      approvals: approvalsV2(),
      amount: sv.i128(amount),
      dispute: disputeV2(),
      released: sv.bool(over.released?.[i++] ?? false),
      receiver: sv.addr(receiver),
    });
  return sv.struct({
    engagement_id: sv.str('ENG-12'),
    title: sv.str('Event production'),
    roles: rolesV2(),
    description: sv.str('Venue, sound, catering'),
    platform_fee: sv.u32(250),
    milestones: sv.vec([milestone('Venue', 4_000_000_000n, pk(who.receiver)), milestone('Sound', 1_500_000_000n, pk(who.provider))]),
    trustline: token(),
    receiver_memo: sv.u32(0),
  });
}

/** One call in an authorisation tree. */
export function invocation(contract: string, fn: string, args: xdr.ScVal[], subs: xdr.SorobanAuthorizedInvocation[] = []) {
  return new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
      new xdr.InvokeContractArgs({ contractAddress: new Address(contract).toScAddress(), functionName: fn, args }),
    ),
    subInvocations: subs,
  });
}

/** The SAC transfer a fund_escrow call makes on the funder's behalf (part of the funder's authorisation). */
export function tokenTransfer(from: string, to: string, amount: bigint, asset = USDC) {
  return invocation(asset.contractId(Networks.TESTNET), 'transfer', [sv.addr(from), sv.addr(to), sv.i128(amount)]);
}

/**
 * One escrow call, authorised by the transaction source, with a footprint naming the given
 * trustlines (as a simulated transaction's footprint would).
 */
export function escrowTx(opts: {
  fn: string;
  args: xdr.ScVal[];
  source?: Keypair;
  contract?: string;
  subs?: xdr.SorobanAuthorizedInvocation[];
  /** More authorisation entries from the source account, each with its own tree. */
  extraAuth?: xdr.SorobanAuthorizedInvocation[];
  trustlines?: { account: string; asset: Asset }[];
}): Transaction {
  const source = opts.source ?? who.funder;
  const contract = opts.contract ?? ESCROW;
  const sourceEntry = (rootInvocation: xdr.SorobanAuthorizedInvocation) =>
    new xdr.SorobanAuthorizationEntry({ credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(), rootInvocation });
  const auth = [sourceEntry(invocation(contract, opts.fn, opts.args, opts.subs ?? [])), ...(opts.extraAuth ?? []).map(sourceEntry)];
  const keys = (opts.trustlines ?? []).map((t) =>
    xdr.LedgerKey.trustline(new xdr.LedgerKeyTrustLine({ accountId: Keypair.fromPublicKey(t.account).xdrAccountId(), asset: t.asset.toTrustLineXDRObject() })),
  );
  const data = new SorobanDataBuilder().setReadWrite(keys).setResourceFee(100_000).build();
  return new TransactionBuilder(new Account(source.publicKey(), '2000'), { fee: '200000', networkPassphrase: Networks.TESTNET })
    .addOperation(Operation.invokeContractFunction({ contract, function: opts.fn, args: opts.args, auth }))
    .setSorobanData(data)
    .setTimebounds(0, NOW + 3600)
    .build();
}

export const ids = { pk };
