/**
 * @stellaros/explainer — decode a Stellar transaction into a structured, plain-language explanation.
 *
 * Design rules:
 * - Pure and offline: given XDR (+ optional context the caller fetched), always the same output.
 * - Explains the exact bytes that will be signed, never an intent or a model's paraphrase.
 * - Anything it cannot fully explain makes `completeness: "partial"`; callers should block signing then.
 * - Full addresses and asset code + issuer everywhere; exact decimal amounts, never floats.
 */
import {
  Address,
  Asset,
  FeeBumpTransaction,
  Keypair,
  LiquidityPoolAsset,
  MuxedAccount,
  getLiquidityPoolId,
  Networks,
  StrKey,
  Transaction,
  TransactionBuilder,
  hash,
  type OperationRecord,
} from '@stellar/stellar-sdk';
import { formatClassic, parseUnits } from '@stellaros/money';
import {
  EXPLANATION_VERSION,
  type AccountSnapshot,
  type AddressView,
  type AssetView,
  type ExplainContext,
  type Explanation,
  type NetworkName,
  type OpExplanation,
  type ThresholdLevel,
  type ThresholdRequirement,
  type Warning,
} from './types.js';
import { explainHostFunction, footprintAssets, sacRegistry, type SacMap } from './soroban.js';

export * from './types.js';
export { footprintAssets, sacRegistry, type AuthEntryView, type InvocationView } from './soroban.js';
export {
  deployedContract,
  parseEscrow,
  trustlessWorkCall,
  type CallContext,
  type EscrowMilestone,
  type EscrowRoles,
  type EscrowTerms,
  type ExpectedSubCall,
  type TrustlessWorkCall,
} from './trustless-work.js';

export const NETWORK_PASSPHRASES: Record<NetworkName, string> = {
  mainnet: Networks.PUBLIC,
  testnet: Networks.TESTNET,
  local: Networks.STANDALONE,
};

export class ExplainError extends Error {
  constructor(
    readonly code: 'XDR_INVALID' | 'NETWORK_UNKNOWN',
    message: string,
  ) {
    super(message);
    this.name = 'ExplainError';
  }
}

const LEVEL_ORDER: Record<ThresholdLevel, number> = { low: 0, medium: 1, high: 2 };
const maxLevel = (a: ThresholdLevel, b: ThresholdLevel): ThresholdLevel => (LEVEL_ORDER[a] >= LEVEL_ORDER[b] ? a : b);

/** Decode and explain a transaction or fee-bump envelope (base64 XDR). */
export function explain(input: { xdr: string; network: NetworkName; context?: ExplainContext }): Explanation {
  const passphrase = NETWORK_PASSPHRASES[input.network];
  if (!passphrase) throw new ExplainError('NETWORK_UNKNOWN', `unknown network ${String(input.network)}`);

  let parsed: Transaction | FeeBumpTransaction;
  try {
    parsed = TransactionBuilder.fromXDR(input.xdr.trim(), passphrase);
  } catch (e) {
    throw new ExplainError('XDR_INVALID', `not a valid transaction envelope: ${(e as Error).message}`);
  }

  const ctx = input.context ?? {};
  const warnings: Warning[] = [];
  const isFeeBump = parsed instanceof FeeBumpTransaction;
  const tx: Transaction = parsed instanceof FeeBumpTransaction ? parsed.innerTransaction : parsed;
  const txSource = addressView(tx.source);

  const env: OpEnv = { sacs: sacRegistry(passphrase, ctx.assets, footprintAssets(tx)), sorobanAuth: [], passphrase, pools: poolsNamed(tx) };
  const operations = tx.operations.map((op, index) => explainOperation(op, index, tx, ctx, warnings, env));

  // --- envelope-level checks -----------------------------------------------------------------
  const maxFeeStroops = BigInt(parsed.fee);
  const perOpWarn = ctx.feeWarnPerOpStroops ?? 1_000_000n;
  const opCount = BigInt(Math.max(1, tx.operations.length));
  if (maxFeeStroops > perOpWarn * (opCount + (isFeeBump ? 1n : 0n))) {
    warnings.push({
      code: 'FEE_HIGH',
      severity: 'caution',
      message: `Maximum fee is ${formatClassic(maxFeeStroops)} XLM for ${tx.operations.length} operation(s), above the ${formatClassic(perOpWarn)} XLM per operation guard.`,
    });
  }

  const tb = tx.timeBounds;
  const maxTime = tb?.maxTime && tb.maxTime !== '0' ? tb.maxTime : undefined;
  if (!maxTime) {
    warnings.push({
      code: 'NO_EXPIRY',
      severity: 'caution',
      message: 'This transaction never expires: once signed it can be submitted at any time in the future.',
    });
  } else {
    const now = ctx.now ?? Math.floor(Date.now() / 1000);
    if (Number(maxTime) < now)
      warnings.push({ code: 'EXPIRED', severity: 'danger', message: `This transaction expired at ${isoTime(maxTime)} and will be rejected.` });
  }

  const memo = memoView(tx);
  const preconditions: Explanation['envelope']['preconditions'] = {};
  if (tb?.minTime && tb.minTime !== '0') preconditions.minTime = isoTime(tb.minTime);
  if (maxTime) preconditions.maxTime = isoTime(maxTime);
  if (tx.minAccountSequence) preconditions.minSeqNum = tx.minAccountSequence;
  if (tx.minAccountSequenceAge !== undefined && tx.minAccountSequenceAge !== null && tx.minAccountSequenceAge > 0n)
    preconditions.minSeqAge = tx.minAccountSequenceAge.toString();
  if (tx.minAccountSequenceLedgerGap) preconditions.minSeqLedgerGap = tx.minAccountSequenceLedgerGap;
  if (tx.ledgerBounds && (tx.ledgerBounds.minLedger || tx.ledgerBounds.maxLedger))
    preconditions.ledgerBounds = { min: tx.ledgerBounds.minLedger, max: tx.ledgerBounds.maxLedger };
  if (tx.extraSigners && tx.extraSigners.length > 0) {
    warnings.push({
      code: 'EXTRA_SIGNERS_PRECONDITION',
      severity: 'caution',
      message: `The transaction also requires ${tx.extraSigners.length} extra signed-payload signature(s) as a precondition.`,
    });
  }

  // --- thresholds ------------------------------------------------------------------------------
  const needs = new Map<string, ThresholdLevel>();
  needs.set(baseAccount(txSource), 'low'); // the source authorises the fee and sequence number
  for (const op of operations) {
    const acct = baseAccount(op.source);
    needs.set(acct, maxLevel(needs.get(acct) ?? 'low', op.threshold));
  }
  const thresholds: ThresholdRequirement[] = [...needs].map(([account, required]) =>
    thresholdRequirement(account, required, tx, ctx.accounts),
  );
  // Soroban address credentials: those accounts sign an authorisation entry, not the envelope.
  for (const account of new Set(env.sorobanAuth)) {
    if (account.startsWith('G')) thresholds.push({ account, required: 'medium', via: 'soroban_auth' });
  }

  const completeness = operations.every((o) => o.fullyExplained) ? 'full' : 'partial';
  if (completeness === 'partial') {
    warnings.push({
      code: 'PARTIAL_EXPLANATION',
      severity: 'danger',
      message: 'Part of this transaction could not be fully explained. Do not sign unless you can verify it independently.',
    });
  }

  const explanation: Explanation = {
    version: EXPLANATION_VERSION,
    network: input.network,
    txHash: Buffer.from(parsed.hash()).toString('hex'),
    envelope: {
      kind: isFeeBump ? 'fee_bump' : 'transaction',
      source: txSource,
      ...(parsed instanceof FeeBumpTransaction ? { feeSource: addressView(parsed.feeSource) } : {}),
      maxFee: { stroops: maxFeeStroops.toString(), xlm: formatClassic(maxFeeStroops) },
      sequence: tx.sequence,
      memo,
      preconditions,
      signatureCount: parsed.signatures.length,
    },
    operations,
    thresholds,
    warnings: sortWarnings(warnings),
    completeness,
  };
  return explanation;
}

/** SHA-256 over canonical JSON. A signing tool can recompute it to detect tampering. */
export function explanationHash(e: Explanation): string {
  return Buffer.from(hash(Buffer.from(canonicalJson(e), 'utf8'))).toString('hex');
}

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
}

// ---------------------------------------------------------------------------------------------
// Operations

interface OpEnv {
  sacs: SacMap;
  sorobanAuth: string[];
  passphrase: string;
  /** Liquidity pools whose two assets this transaction itself names (in a pool-share trustline), by pool ID. */
  pools: Map<string, { assetA: AssetView; assetB: AssetView }>;
}

/**
 * A deposit or withdrawal names its pool only by ID. The ID is a hash of the pool's two assets and
 * fee, so when the same transaction opens (or changes) the trustline for that pool, the assets are
 * known from its own bytes.
 */
function poolsNamed(tx: Transaction): OpEnv['pools'] {
  const pools: OpEnv['pools'] = new Map();
  for (const op of tx.operations) {
    if (op.type !== 'changeTrust' || !(op.line instanceof LiquidityPoolAsset)) continue;
    const p = op.line.getLiquidityPoolParameters();
    pools.set(Buffer.from(getLiquidityPoolId('constant_product', p)).toString('hex'), { assetA: assetView(p.assetA), assetB: assetView(p.assetB) });
  }
  return pools;
}

function explainOperation(op: OperationRecord, index: number, tx: Transaction, ctx: ExplainContext, warnings: Warning[], env: OpEnv): OpExplanation {
  const source = addressView(op.source ?? tx.source);
  const base = { index, type: op.type, source, sourceIsTxSource: !op.source || op.source === tx.source };
  const who = source.address;
  // One operation can name the same asset twice (a path that passes through it, say): each warning is given once.
  const warn = (code: string, severity: Warning['severity'], message: string) =>
    void (warnings.some((w) => w.opIndex === index && w.code === code && w.message === message) || warnings.push({ code, severity, message, opIndex: index }));
  /**
   * Every classic asset an operation names is checked against the asset context, whatever the
   * operation does with it (pay, trade, pass through, hold, freeze, take back): a look-alike or an
   * unknown issuer must never go unmentioned. Without asset context this adds nothing.
   */
  const checkAssets = (...assets: AssetView[]) => {
    for (const a of assets) {
      if (a.kind === 'pool_share') checkAssets(a.assetA, a.assetB);
      else assetChecks(a, index, ctx, warn);
    }
  };
  /** A pool named only by its ID: its assets are checked when this transaction names them, and said to be unread otherwise. */
  const checkPool = (poolId: string) => {
    const pool = env.pools.get(poolId);
    if (pool) checkAssets(pool.assetA, pool.assetB);
    else if (ctx.assets) warn('POOL_ASSETS_NOT_READ', 'caution', `Liquidity pool ${poolId} is named only by its ID: which two assets it holds, and who issues them, was not read. Check the pool before signing.`);
  };
  const done = (threshold: ThresholdLevel, summary: string, fields: Record<string, unknown>, fullyExplained = true): OpExplanation => ({
    ...base,
    threshold,
    summary,
    fields,
    fullyExplained,
  });

  if (!base.sourceIsTxSource) {
    warn('OP_SOURCE_DIFFERS', 'info', `Operation ${index + 1} acts on behalf of ${who}, not the transaction source; that account's signers must approve it.`);
  }

  switch (op.type) {
    case 'createAccount': {
      return done('medium', `Create account ${op.destination} and fund it with ${amt(op.startingBalance)} XLM from ${who}.`, {
        destination: addressView(op.destination),
        startingBalance: amt(op.startingBalance),
      });
    }
    case 'payment': {
      const asset = assetView(op.asset);
      const dest = addressView(op.destination);
      paymentChecks(dest, asset, index, tx, ctx, warn);
      return done('medium', `Pay ${amt(op.amount)} ${assetLabel(asset)} from ${who} to ${dest.address}.`, {
        destination: dest,
        asset,
        amount: amt(op.amount),
      });
    }
    case 'pathPaymentStrictReceive': {
      const sendAsset = assetView(op.sendAsset);
      const destAsset = assetView(op.destAsset);
      const dest = addressView(op.destination);
      paymentChecks(dest, destAsset, index, tx, ctx, warn);
      checkAssets(sendAsset, ...op.path.map(assetView));
      return done(
        'medium',
        `Convert and pay: ${dest.address} receives exactly ${amt(op.destAmount)} ${assetLabel(destAsset)}; ${who} spends at most ${amt(op.sendMax)} ${assetLabel(sendAsset)}.`,
        { destination: dest, sendAsset, sendMax: amt(op.sendMax), destAsset, destAmount: amt(op.destAmount), path: op.path.map(assetView) },
      );
    }
    case 'pathPaymentStrictSend': {
      const sendAsset = assetView(op.sendAsset);
      const destAsset = assetView(op.destAsset);
      const dest = addressView(op.destination);
      paymentChecks(dest, destAsset, index, tx, ctx, warn);
      checkAssets(sendAsset, ...op.path.map(assetView));
      return done(
        'medium',
        `Convert and pay: ${who} sends exactly ${amt(op.sendAmount)} ${assetLabel(sendAsset)}; ${dest.address} receives at least ${amt(op.destMin)} ${assetLabel(destAsset)}.`,
        { destination: dest, sendAsset, sendAmount: amt(op.sendAmount), destAsset, destMin: amt(op.destMin), path: op.path.map(assetView) },
      );
    }
    case 'manageSellOffer':
    case 'createPassiveSellOffer': {
      const selling = assetView(op.selling);
      const buying = assetView(op.buying);
      checkAssets(selling, buying);
      const offerId = op.type === 'manageSellOffer' ? op.offerId : '0';
      const verb = offerId !== '0' ? (op.amount === '0.0000000' ? `Cancel offer ${offerId}` : `Update offer ${offerId}`) : 'Place an order';
      return done(
        'medium',
        `${verb} on the Stellar exchange: sell ${amt(op.amount)} ${assetLabel(selling)} for ${assetLabel(buying)} at ${op.price} ${assetLabel(buying)} each${op.type === 'createPassiveSellOffer' ? ' (passive)' : ''}.`,
        { selling, buying, amount: amt(op.amount), price: op.price, offerId },
      );
    }
    case 'manageBuyOffer': {
      const selling = assetView(op.selling);
      const buying = assetView(op.buying);
      checkAssets(selling, buying);
      return done(
        'medium',
        `${op.offerId !== '0' ? `Update offer ${op.offerId}` : 'Place an order'} on the Stellar exchange: buy ${amt(op.buyAmount)} ${assetLabel(buying)} paying ${assetLabel(selling)} at ${op.price} each.`,
        { selling, buying, buyAmount: amt(op.buyAmount), price: op.price, offerId: op.offerId },
      );
    }
    case 'setOptions': {
      const changesSigners =
        op.signer !== undefined || op.masterWeight !== undefined || op.lowThreshold !== undefined || op.medThreshold !== undefined || op.highThreshold !== undefined;
      const parts: string[] = [];
      const fields: Record<string, unknown> = {};
      if (op.signer) {
        const s = signerView(op.signer as unknown as Record<string, unknown>);
        fields.signer = s;
        parts.push(s.weight === 0 ? `remove signer ${s.key} (${s.kind})` : `set signer ${s.key} (${s.kind}) to weight ${s.weight}`);
        if (s.kind !== 'ed25519') warn('SIGNER_NON_ED25519', 'danger', `Adds a ${s.kind} signer to ${who}. These can authorise transactions without a person holding a device.`);
      }
      if (op.masterWeight !== undefined) {
        fields.masterWeight = op.masterWeight;
        parts.push(`set the master key weight to ${op.masterWeight}`);
      }
      const t: Record<string, number> = {};
      if (op.lowThreshold !== undefined) t.low = op.lowThreshold;
      if (op.medThreshold !== undefined) t.medium = op.medThreshold;
      if (op.highThreshold !== undefined) t.high = op.highThreshold;
      if (Object.keys(t).length) {
        fields.thresholds = t;
        parts.push(`set thresholds ${Object.entries(t).map(([k, v]) => `${k}=${v}`).join(', ')}`);
      }
      if (op.homeDomain !== undefined) {
        fields.homeDomain = op.homeDomain;
        parts.push(`set home domain to "${op.homeDomain}"`);
      }
      if (op.inflationDest !== undefined) {
        fields.inflationDest = op.inflationDest;
        parts.push(`set inflation destination ${op.inflationDest}`);
      }
      if (op.setFlags !== undefined) {
        fields.setFlags = authFlagNames(Number(op.setFlags));
        parts.push(`turn on issuer flags ${authFlagNames(Number(op.setFlags)).join(', ')}`);
      }
      if (op.clearFlags !== undefined) {
        fields.clearFlags = authFlagNames(Number(op.clearFlags));
        parts.push(`turn off issuer flags ${authFlagNames(Number(op.clearFlags)).join(', ')}`);
      }
      if (changesSigners) {
        warn('SIGNER_OR_THRESHOLD_CHANGE', 'danger', `Changes who can sign for ${who}. Check every key and weight; a mistake can lock the account or hand control to someone else.`);
      }
      return done(changesSigners ? 'high' : 'medium', `Account settings for ${who}: ${parts.length ? parts.join('; ') : 'no changes'}.`, fields);
    }
    case 'changeTrust': {
      const line = op.line instanceof LiquidityPoolAsset ? poolAssetView(op.line) : assetView(op.line);
      const removing = op.limit === '0.0000000';
      checkAssets(line); // for pool shares: both assets of the pool
      return done(
        'medium',
        removing
          ? `Remove ${who}'s trustline to ${assetLabel(line)} (stop accepting this asset).`
          : `Let ${who} hold ${assetLabel(line)} (trustline, limit ${amt(op.limit)}). Locks 0.5 XLM of reserve.`,
        { asset: line, limit: amt(op.limit) },
      );
    }
    case 'allowTrust': {
      // The asset is the operation's source's own: it names only the code.
      checkAssets({ kind: 'classic', code: op.assetCode, issuer: baseAccount(source) });
      return done('low', `As issuer ${who}, set authorisation for ${op.trustor} to hold ${op.assetCode}: ${String(op.authorize)}.`, {
        trustor: addressView(op.trustor),
        assetCode: op.assetCode,
        authorize: op.authorize,
      });
    }
    case 'accountMerge': {
      const dest = addressView(op.destination);
      warn('ACCOUNT_MERGE', 'danger', `Closes ${who} permanently and sends ALL of its XLM to ${dest.address}.`);
      return done('high', `Close account ${who} and send all its XLM to ${dest.address}.`, { destination: dest });
    }
    case 'inflation':
      return done('low', 'Run the inflation operation (disabled on the network since protocol 12; has no effect).', {});
    case 'manageData': {
      const value = op.value ? Buffer.from(op.value) : undefined;
      return done(
        'medium',
        value === undefined ? `Delete data entry "${op.name}" on ${who}.` : `Set data entry "${op.name}" on ${who} to ${printable(value)}.`,
        { name: op.name, valueBase64: value?.toString('base64') },
      );
    }
    case 'bumpSequence': {
      warn('BUMP_SEQUENCE', 'caution', `Moves ${who}'s sequence number to ${op.bumpTo}; every pending transaction numbered ${op.bumpTo} or lower becomes invalid.`);
      return done('low', `Bump ${who}'s sequence number to ${op.bumpTo}.`, { bumpTo: op.bumpTo });
    }
    case 'createClaimableBalance': {
      const asset = assetView(op.asset);
      assetChecks(asset, index, ctx, warn);
      const claimants = op.claimants.map((c) => ({
        destination: addressView(c.destination),
        unconditional: ['claimPredicateUnconditional', 'unconditional'].includes((c.predicate as unknown as { type: string }).type),
      }));
      if (claimants.some((c) => !c.unconditional))
        warn('CLAIM_CONDITIONS', 'caution', 'Some claimants can claim only under time conditions; check the predicate before signing.');
      return done(
        'medium',
        `Set aside ${amt(op.amount)} ${assetLabel(asset)} from ${who} as a claimable balance for ${claimants.map((c) => c.destination.address).join(', ')}.`,
        { asset, amount: amt(op.amount), claimants },
        claimants.every((c) => c.unconditional),
      );
    }
    case 'claimClaimableBalance':
      return done('low', `Claim claimable balance ${op.balanceId} into ${who}.`, { balanceId: op.balanceId });
    case 'beginSponsoringFutureReserves':
      return done('medium', `${who} starts paying the reserves for new entries of ${op.sponsoredId}.`, { sponsoredId: addressView(op.sponsoredId) });
    case 'endSponsoringFutureReserves':
      return done('medium', `${who} confirms the end of a reserve sponsorship.`, {});
    case 'revokeAccountSponsorship':
    case 'revokeTrustlineSponsorship':
    case 'revokeOfferSponsorship':
    case 'revokeDataSponsorship':
    case 'revokeClaimableBalanceSponsorship':
    case 'revokeLiquidityPoolSponsorship':
    case 'revokeSignerSponsorship': {
      if (op.type === 'revokeTrustlineSponsorship' && op.asset instanceof Asset) checkAssets(assetView(op.asset));
      if (op.type === 'revokeTrustlineSponsorship' && !(op.asset instanceof Asset)) checkPool((op.asset as { getLiquidityPoolId(): string }).getLiquidityPoolId());
      if (op.type === 'revokeLiquidityPoolSponsorship') checkPool(op.liquidityPoolId);
      const { type: _t, source: _s, ...rest } = op as unknown as Record<string, unknown>;
      return done('medium', `Revoke or transfer a reserve sponsorship (${op.type.replace('revoke', '').replace('Sponsorship', '')}).`, jsonSafe(rest));
    }
    case 'clawback': {
      const asset = assetView(op.asset);
      checkAssets(asset);
      warn('CLAWBACK', 'caution', `As issuer, takes ${amt(op.amount)} ${assetLabel(asset)} back from ${op.from}.`);
      return done('medium', `Claw back ${amt(op.amount)} ${assetLabel(asset)} from ${op.from}.`, { asset, amount: amt(op.amount), from: addressView(op.from) });
    }
    case 'clawbackClaimableBalance':
      return done('medium', `Claw back claimable balance ${op.balanceId}.`, { balanceId: op.balanceId });
    case 'setTrustLineFlags': {
      const asset = assetView(op.asset);
      checkAssets(asset);
      return done('low', `As issuer, change ${op.trustor}'s trustline flags for ${assetLabel(asset)}: ${JSON.stringify(op.flags)}.`, {
        trustor: addressView(op.trustor),
        asset,
        flags: op.flags,
      });
    }
    case 'liquidityPoolDeposit':
      checkPool(op.liquidityPoolId);
      return done(
        'medium',
        `Deposit into liquidity pool ${op.liquidityPoolId}: at most ${amt(op.maxAmountA)} of asset A and ${amt(op.maxAmountB)} of asset B, price between ${op.minPrice} and ${op.maxPrice}.`,
        { liquidityPoolId: op.liquidityPoolId, maxAmountA: amt(op.maxAmountA), maxAmountB: amt(op.maxAmountB), minPrice: op.minPrice, maxPrice: op.maxPrice },
      );
    case 'liquidityPoolWithdraw':
      checkPool(op.liquidityPoolId);
      return done(
        'medium',
        `Withdraw ${amt(op.amount)} pool shares from ${op.liquidityPoolId}, receiving at least ${amt(op.minAmountA)} of asset A and ${amt(op.minAmountB)} of asset B.`,
        { liquidityPoolId: op.liquidityPoolId, amount: amt(op.amount), minAmountA: amt(op.minAmountA), minAmountB: amt(op.minAmountB) },
      );
    case 'invokeHostFunction': {
      const r = explainHostFunction(op, env.sacs, warn, env.passphrase);
      env.sorobanAuth.push(...r.authAddresses);
      for (const asset of r.assets) assetChecks(asset, index, ctx, warn);
      return done(r.threshold, r.summary, r.fields, r.fullyExplained);
    }
    case 'extendFootprintTtl':
      return done('medium', `Extend the lifetime (TTL) of the contract data in this transaction's footprint to ledger ${op.extendTo}.`, { extendTo: op.extendTo });
    case 'restoreFootprint':
      return done('medium', "Restore archived contract data listed in this transaction's footprint.", {});
    default: {
      const unknown = op as { type: string };
      warn('UNKNOWN_OPERATION', 'danger', `Operation type "${unknown.type}" is not supported by this Explainer version.`);
      return done('high', `Unknown operation "${unknown.type}".`, {}, false);
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Preflight checks that need context

function paymentChecks(
  dest: AddressView,
  asset: AssetView,
  index: number,
  tx: Transaction,
  ctx: ExplainContext,
  warn: (code: string, severity: Warning['severity'], message: string) => void,
): void {
  assetChecks(asset, index, ctx, warn);
  const snap = ctx.destinations?.find((d) => d.address === baseAccount(dest));
  if (!snap) return;
  if (!snap.exists) {
    warn('DESTINATION_NOT_FOUND', 'danger', `Destination ${dest.address} does not exist on this network; the payment will fail. Use "create account" for XLM or a claimable balance.`);
    return;
  }
  if (asset.kind === 'classic' && snap.trustlines && !snap.trustlines.includes(`${asset.code}:${asset.issuer}`)) {
    warn('DESTINATION_NO_TRUSTLINE', 'danger', `Destination ${dest.address} has no trustline for ${assetLabel(asset)}; the payment will fail. Consider a claimable balance.`);
  }
  if (snap.memoRequired && dest.kind !== 'muxed' && memoView(tx).type === 'none') {
    warn('MEMO_REQUIRED_SEP29', 'danger', `Destination ${dest.address} requires a memo (SEP-29). Without it the funds may be lost or delayed.`);
  }
}

function assetChecks(
  asset: AssetView,
  _index: number,
  ctx: ExplainContext,
  warn: (code: string, severity: Warning['severity'], message: string) => void,
): void {
  if (asset.kind !== 'classic') return;
  const snap = ctx.assets?.find((a) => a.code === asset.code && a.issuer === asset.issuer);
  if (!snap) {
    if (ctx.assets) warn('ASSET_UNKNOWN', 'caution', `${assetLabel(asset)} is not in the asset registry; verify the issuer.`);
    return;
  }
  if (snap.lookalikeOf) warn('ASSET_LOOKALIKE', 'danger', `${assetLabel(asset)} looks like ${snap.lookalikeOf} but has a different ${snap.differs === 'both' ? 'code and issuer' : (snap.differs ?? 'issuer')}.`);
  else if (snap.verified === false) warn('ASSET_UNVERIFIED', 'caution', `${assetLabel(asset)} has not been verified against its issuer's home domain.`);
  if (snap.flags?.authClawbackEnabled) warn('ASSET_CLAWBACK_ENABLED', 'caution', `The issuer of ${asset.code} can claw back (take back) this asset.`);
  if (snap.flags?.authRevocable) warn('ASSET_REVOCABLE', 'caution', `The issuer of ${asset.code} can freeze holders' balances.`);
}

// ---------------------------------------------------------------------------------------------
// Helpers

function thresholdRequirement(account: string, required: ThresholdLevel, tx: Transaction, accounts?: AccountSnapshot[]): ThresholdRequirement {
  const snap = accounts?.find((a) => a.address === account);
  if (!snap) return { account, required };
  const txHash = Buffer.from(tx.hash());
  const counted = new Set<string>();
  let present = 0;
  for (const sig of tx.signatures as unknown as { hint: { value: Uint8Array }; signature: { value: Uint8Array } }[]) {
    const hint = Buffer.from(sig.hint.value);
    for (const signer of snap.signers) {
      if (counted.has(signer.key) || !StrKey.isValidEd25519PublicKey(signer.key)) continue;
      const kp = Keypair.fromPublicKey(signer.key);
      if (!Buffer.from(kp.signatureHint()).equals(hint)) continue;
      if (kp.verify(txHash, Buffer.from(sig.signature.value))) {
        counted.add(signer.key);
        present += signer.weight;
      }
    }
  }
  return { account, required, weightNeeded: snap.thresholds[required], weightPresent: present };
}

function addressView(address: string): AddressView {
  if (StrKey.isValidEd25519PublicKey(address)) return { address, kind: 'account' };
  if (StrKey.isValidMed25519PublicKey(address)) {
    const m = MuxedAccount.fromAddress(address, '0');
    return { address, kind: 'muxed', baseAccount: m.baseAccount().accountId(), muxedId: m.id() };
  }
  if (StrKey.isValidContract(address)) return { address, kind: 'contract' };
  return { address, kind: 'unknown' };
}

function baseAccount(a: AddressView): string {
  return a.baseAccount ?? a.address;
}

function assetView(asset: Asset): AssetView {
  return asset.isNative() ? { kind: 'native', code: 'XLM' } : { kind: 'classic', code: asset.getCode(), issuer: asset.getIssuer() as string };
}

function poolAssetView(pool: LiquidityPoolAsset): AssetView {
  const p = pool.getLiquidityPoolParameters();
  return { kind: 'pool_share', assetA: assetView(p.assetA), assetB: assetView(p.assetB), feeBp: p.fee };
}

export function assetLabel(a: AssetView): string {
  if (a.kind === 'native') return 'XLM';
  if (a.kind === 'classic') return `${a.code} (issuer ${a.issuer})`;
  return `pool shares ${assetLabel(a.assetA)} / ${assetLabel(a.assetB)}`;
}

function signerView(signer: Record<string, unknown>): { key: string; kind: 'ed25519' | 'preauth_tx' | 'hash_x' | 'signed_payload'; weight: number } {
  const weight = Number(signer.weight ?? 0);
  if (typeof signer.ed25519PublicKey === 'string') return { key: signer.ed25519PublicKey, kind: 'ed25519', weight };
  if (typeof signer.ed25519SignedPayload === 'string') return { key: signer.ed25519SignedPayload, kind: 'signed_payload', weight };
  if (signer.preAuthTx) return { key: StrKey.encodePreAuthTx(Buffer.from(signer.preAuthTx as Uint8Array)), kind: 'preauth_tx', weight };
  return { key: StrKey.encodeSha256Hash(Buffer.from(signer.sha256Hash as Uint8Array)), kind: 'hash_x', weight };
}

function authFlagNames(flags: number): string[] {
  const names: string[] = [];
  if (flags & 1) names.push('AUTH_REQUIRED');
  if (flags & 2) names.push('AUTH_REVOCABLE');
  if (flags & 4) names.push('AUTH_IMMUTABLE');
  if (flags & 8) names.push('AUTH_CLAWBACK_ENABLED');
  return names;
}

function memoView(tx: Transaction): Explanation['envelope']['memo'] {
  const m = tx.memo;
  switch (m.type) {
    case 'none':
      return { type: 'none' };
    case 'text':
      // SDK v17 returns text memos as raw bytes (Uint8Array); older versions returned a Buffer or string.
      return { type: 'text', value: m.value instanceof Uint8Array ? Buffer.from(m.value).toString('utf8') : String(m.value) };
    case 'id':
      return { type: 'id', value: String(m.value) };
    case 'hash':
    case 'return':
      return { type: m.type, value: Buffer.from(m.value as Uint8Array).toString('hex') };
    default:
      return { type: 'none' };
  }
}

/** Normalise SDK amount strings ("100.0000000") to trimmed exact decimals ("100"). */
function amt(sdkAmount: string): string {
  return formatClassic(parseUnits(sdkAmount));
}

function isoTime(unixSeconds: string): string {
  return new Date(Number(unixSeconds) * 1000).toISOString();
}

function printable(value: Buffer): string {
  const text = value.toString('utf8');
  return /^[\x20-\x7e]*$/.test(text) ? JSON.stringify(text) : `0x${value.toString('hex')}`;
}

function jsonSafe(obj: Record<string, unknown>): Record<string, unknown> {
  return JSON.parse(
    JSON.stringify(obj, (_k, v: unknown) => {
      if (typeof v === 'bigint') return v.toString();
      if (v instanceof Asset) return assetView(v);
      if (v instanceof Uint8Array) return Buffer.from(v).toString('hex');
      return v;
    }),
  ) as Record<string, unknown>;
}

function sortWarnings(ws: Warning[]): Warning[] {
  const rank = { danger: 0, caution: 1, info: 2 } as const;
  return [...ws].sort((a, b) => rank[a.severity] - rank[b.severity] || (a.opIndex ?? -1) - (b.opIndex ?? -1));
}
