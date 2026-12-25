/**
 * Trustless Work escrow contracts (Soroban smart contracts on Stellar).
 *
 * Source: https://github.com/Trustless-Work/trustless-work-smart-escrow, branches
 * single-release-main, single-release-main-v2, multi-release-main and multi-release-main-v2,
 * plus the develop branch's variants that take the fee address as an argument (read on
 * 2026-12-11).
 *
 * Every escrow is its own contract, so a call is recognised by its interface: the function name
 * and the exact shape of its arguments, field for field as the contracts' own types define them.
 * Offline, the Explainer cannot tell whether a contract really runs Trustless Work's code. So
 * soroban.ts adds a warning to check the contract ID, and accepts a call as explained only when
 * its authorisation entries are exactly the ones Trustless Work's code asks the signer for
 * (`authorises` below): anything more could be used by whatever code the contract really runs.
 *
 * Amounts are in the escrow token's smallest unit. They are formatted as an asset amount only
 * when the token contract is one the Explainer can name (a Stellar Asset Contract: 7 decimals).
 */
import { Address, StrKey, hash, nativeToScVal } from '@stellar/stellar-sdk';
import { formatClassic } from '@stellaros/money';
import { visible } from './text.js';
import type { AssetView, Warning } from './types.js';

/** Contract ID → asset, for token contracts the Explainer can name (see sacRegistry). */
export type TokenNames = Map<string, AssetView>;

export interface EscrowRoles {
  approvers: string[];
  serviceProviders: string[];
  /** Any one of them can release funds. */
  releaseSigners: string[];
  /** Any one of them can settle a dispute and decide who gets the disputed funds. */
  disputeResolvers: string[];
  platform: string;
  /** Single-release escrows: who is paid. Multi-release escrows name a receiver per milestone. */
  receiver?: string;
  /** v2 only: the address allowed to change the escrow's terms and milestones. */
  admin?: string;
  /** v2 only: addresses that can follow the escrow but not act on it. */
  observers?: string[];
}

export interface EscrowMilestone {
  description: string;
  /** Multi-release only. */
  amount?: string;
  /** Multi-release only: who this milestone pays. */
  receiver?: string;
  /** v2 only: how many of the approvers must approve this milestone. */
  approvalsNeeded?: number;
  /** What the terms record about this milestone: "approved", "released", "in dispute", "dispute settled". */
  state: string[];
}

/** The terms an escrow call carries (initialise, fund, update, deploy). */
export interface EscrowTerms {
  kind: 'single-release' | 'multi-release';
  version: 'v1' | 'v2';
  title: string;
  engagementId: string;
  description: string;
  /** The token contract the escrow holds. */
  token: string;
  /** Set when the token contract is one the Explainer can name. */
  tokenName?: string;
  /** Single-release: the escrow amount. Multi-release: the sum of the milestones. Absent when the call cannot change it. */
  total?: string;
  roles: EscrowRoles;
  /** Platform fee as a percentage (the contract stores basis points). */
  platformFee: string;
  /** Empty when `milestonesKept` is set. */
  milestones: EscrowMilestone[];
  /** v2 updates: the contract keeps the escrow's stored milestones and ignores any in the call. */
  milestonesKept?: true;
  /** Stored by the contract but never attached to a payment. 0 when unset. */
  receiverMemo: number;
  /** Single-release: what the terms record about the whole escrow: "released", "in dispute", "dispute settled". */
  state: string[];
}

/** A call beneath the escrow call that Trustless Work's code asks the signer to authorise. */
export interface ExpectedSubCall {
  contract: string;
  fn: string;
  /** XDR values (xdr.ScVal), compared exactly. */
  args: unknown[];
}

export interface TrustlessWorkCall {
  /** Which published version the call's shape matches, as far as the shape can tell. */
  variant: string;
  meaning: string;
  escrow?: EscrowTerms;
  warnings: Warning[];
  /**
   * The most that the signer's authorisation entry may hold beneath this call, in order. Fewer
   * is fine (it can only make the call fail); anything else makes the explanation partial.
   */
  authorises: ExpectedSubCall[];
  /**
   * Calls beneath this one that another address may authorise in an entry of its own (an entry
   * that starts at that call, with nothing beneath it).
   */
  separately?: ExpectedSubCall[];
}

/** What a caller knows besides the decoded arguments. */
export interface CallContext {
  /** The call's arguments as XDR values (xdr.ScVal), to state the exact sub-calls the signer authorises. */
  raw?: unknown[] | undefined;
  /** The network passphrase, to work out the address of an escrow a deployer creates. */
  passphrase?: string | undefined;
}

const u32 = (n: number) => {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n);
  return b;
};

/**
 * The address of the contract that contract `deployer` creates with `salt` (Soroban's
 * deployer().with_address): SHA-256 of the XDR HashIDPreimage ENVELOPE_TYPE_CONTRACT_ID with
 * the network ID and CONTRACT_ID_PREIMAGE_FROM_ADDRESS(deployer, salt), as stellar-core computes
 * it. Encoded by hand: the SDK's XDR types for this would add every XDR type to the web page.
 */
export function deployedContract(deployer: string, salt: Uint8Array, passphrase: string): string {
  const preimage = Buffer.concat([
    u32(8), // ENVELOPE_TYPE_CONTRACT_ID
    hash(Buffer.from(passphrase)), // network ID
    u32(0), // CONTRACT_ID_PREIMAGE_FROM_ADDRESS
    u32(1), // SC_ADDRESS_TYPE_CONTRACT
    StrKey.decodeContract(deployer),
    Buffer.from(salt),
  ]);
  return StrKey.encodeContract(hash(preimage));
}

type Obj = Record<string, unknown>;
type Version = 'single-release v1' | 'single-release v2' | 'multi-release v1' | 'multi-release v2';

const ADDRESS = /^[GCM][A-Z2-7]{55,68}$/;
const isAddr = (v: unknown): v is string => typeof v === 'string' && ADDRESS.test(v);
const isU32 = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 0xffff_ffff;
const isPositive = (v: unknown): v is bigint => typeof v === 'bigint' && v > 0n;
const isStr = (v: unknown): v is string => typeof v === 'string';
const isBool = (v: unknown): v is boolean => typeof v === 'boolean';
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v) && !(v instanceof Uint8Array);
const isAddrList = (v: unknown): v is string[] => Array.isArray(v) && v.every(isAddr);
const isIndexList = (v: unknown): v is number[] => Array.isArray(v) && v.length > 0 && v.every(isU32);
const isBytes32 = (v: unknown): v is Uint8Array => v instanceof Uint8Array && v.length === 32;
/** Option<String>: None decodes to null. */
const isOptStr = (v: unknown): v is string | null | undefined => v === null || v === undefined || isStr(v);
/** Map<Address, i128> decodes to a plain object keyed by address. */
const isPayouts = (v: unknown): v is Record<string, bigint> =>
  isObj(v) && Object.keys(v).length > 0 && Object.entries(v).every(([k, x]) => isAddr(k) && isPositive(x));
/** A contract struct decodes to an object with exactly its field names. */
const hasKeys = (o: Obj, keys: readonly string[]): boolean => Object.keys(o).length === keys.length && keys.every((k) => Object.prototype.hasOwnProperty.call(o, k));

const ESCROW_KEYS: Record<Version, readonly string[]> = {
  'single-release v1': ['amount', 'description', 'engagement_id', 'flags', 'milestones', 'platform_fee', 'receiver_memo', 'roles', 'title', 'trustline'],
  'single-release v2': ['amount', 'description', 'dispute', 'engagement_id', 'milestones', 'platform_fee', 'receiver_memo', 'released', 'roles', 'title', 'trustline'],
  'multi-release v1': ['description', 'engagement_id', 'milestones', 'platform_fee', 'receiver_memo', 'roles', 'title', 'trustline'],
  'multi-release v2': ['description', 'engagement_id', 'milestones', 'platform_fee', 'receiver_memo', 'roles', 'title', 'trustline'],
};
const ROLE_KEYS: Record<Version, readonly string[]> = {
  'single-release v1': ['approver', 'dispute_resolver', 'platform', 'receiver', 'release_signer', 'service_provider'],
  'single-release v2': ['admin', 'approvers', 'dispute_resolvers', 'observers', 'platform', 'receiver', 'release_signers', 'service_providers'],
  'multi-release v1': ['approver', 'dispute_resolver', 'platform', 'release_signer', 'service_provider'],
  'multi-release v2': ['admin', 'approvers', 'dispute_resolvers', 'observers', 'platform', 'release_signers', 'service_providers'],
};
const MILESTONE_KEYS: Record<Version, readonly string[]> = {
  'single-release v1': ['approved', 'description', 'evidence', 'status'],
  'single-release v2': ['approvals', 'description', 'evidence', 'status'],
  'multi-release v1': ['amount', 'description', 'evidence', 'flags', 'receiver', 'status'],
  'multi-release v2': ['amount', 'approvals', 'description', 'dispute', 'evidence', 'receiver', 'released', 'status'],
};

function tokenName(token: string, tokens: TokenNames): string | undefined {
  const a = tokens.get(token);
  if (!a) return undefined;
  return a.kind === 'classic' ? `${a.code} (issuer ${a.issuer})` : 'XLM';
}

/** An amount of the escrow's token; with `issuer`, a classic asset also names its issuer. */
function amountIn(raw: bigint, token: string | undefined, tokens: TokenNames, issuer = false): string {
  const a = token === undefined ? undefined : tokens.get(token);
  if (!a) return `${raw} base units`;
  if (a.kind !== 'classic') return `${formatClassic(raw)} XLM`;
  return `${formatClassic(raw)} ${a.code}${issuer ? ` (issuer ${a.issuer})` : ''}`;
}

function percent(bps: number): string {
  const whole = Math.floor(bps / 100);
  const frac = String(bps % 100).padStart(2, '0').replace(/0$/, '');
  return frac === '' || frac === '0' ? `${whole}%` : `${whole}.${frac}%`;
}

const plural = (n: number, one: string, many = `${one}s`) => (n === 1 ? one : many);
const milestoneList = (ix: number[]) => `${plural(ix.length, 'milestone')} ${ix.map((i) => `#${i}`).join(', ')}`;

/**
 * Text from the transaction (titles, statuses, reasons), quoted so that it cannot pass for the
 * Explainer's own words: quotes and backslashes are escaped, invisible and direction-changing
 * characters are shown as \u{…} codes, and long text is shortened.
 */
export function quote(s: string): string {
  const chars = [...s];
  const cut = chars.length > 120 ? `${chars.slice(0, 117).join('')}...` : s;
  return `"${visible(cut.replace(/[\\"]/g, (c) => `\\${c}`))}"`;
}

function versionOf(v: Obj): Version | undefined {
  if (!isObj(v.roles)) return undefined;
  const version: Version = `${'amount' in v ? 'single' : 'multi'}-release ${'approvers' in v.roles ? 'v2' : 'v1'}`;
  return hasKeys(v, ESCROW_KEYS[version]) && hasKeys(v.roles, ROLE_KEYS[version]) ? version : undefined;
}

function parseRoles(r: Obj, version: Version): EscrowRoles | undefined {
  const v2 = version.endsWith('v2');
  const pick = (one: string, many: string): string[] | undefined => {
    if (v2) return isAddrList(r[many]) ? r[many] : undefined;
    const x = r[one];
    return isAddr(x) ? [x] : undefined;
  };
  const approvers = pick('approver', 'approvers');
  const serviceProviders = pick('service_provider', 'service_providers');
  const releaseSigners = pick('release_signer', 'release_signers');
  const disputeResolvers = pick('dispute_resolver', 'dispute_resolvers');
  const platform = r.platform;
  if (!approvers || !serviceProviders || !releaseSigners || !disputeResolvers || !isAddr(platform)) return undefined;
  const roles: EscrowRoles = { approvers, serviceProviders, releaseSigners, disputeResolvers, platform };
  if (version.startsWith('single')) {
    if (!isAddr(r.receiver)) return undefined;
    roles.receiver = r.receiver;
  }
  if (v2) {
    if (!isAddr(r.admin) || !isAddrList(r.observers)) return undefined;
    roles.admin = r.admin;
    roles.observers = r.observers;
  }
  return roles;
}

/** v2 `Dispute { is_disputed, reason, resolved }`: the state words it records. */
function disputeState(d: unknown): string[] | undefined {
  if (!isObj(d) || !hasKeys(d, ['is_disputed', 'reason', 'resolved']) || !isBool(d.is_disputed) || !isStr(d.reason) || !isBool(d.resolved)) return undefined;
  return [...(d.is_disputed ? ['in dispute'] : []), ...(d.resolved ? ['dispute settled'] : [])];
}

interface ParsedMilestone {
  milestone: EscrowMilestone;
  /** Multi-release: the milestone's amount. */
  raw: bigint;
}

function parseMilestone(m: unknown, version: Version, token: string, tokens: TokenNames): ParsedMilestone | undefined {
  if (!isObj(m) || !hasKeys(m, MILESTONE_KEYS[version]) || !isStr(m.description) || !isStr(m.status) || !isStr(m.evidence)) return undefined;
  const state: string[] = [];
  const milestone: EscrowMilestone = { description: m.description, state };
  if (version.endsWith('v2')) {
    const a = m.approvals;
    if (!isObj(a) || !hasKeys(a, ['approval_count', 'approved_by', 'target']) || !isU32(a.target) || !isU32(a.approval_count) || !isAddrList(a.approved_by)) return undefined;
    milestone.approvalsNeeded = a.target;
    if (a.target > 0 && a.approval_count >= a.target) state.push('approved');
  } else if (version === 'single-release v1') {
    if (!isBool(m.approved)) return undefined;
    if (m.approved) state.push('approved');
  }
  if (version.startsWith('single')) return { milestone, raw: 0n };

  if (typeof m.amount !== 'bigint' || m.amount < 0n || !isAddr(m.receiver)) return undefined;
  milestone.amount = amountIn(m.amount, token, tokens);
  milestone.receiver = m.receiver;
  if (version === 'multi-release v1') {
    const f = m.flags;
    if (!isObj(f) || !hasKeys(f, ['approved', 'disputed', 'released', 'resolved']) || ![f.approved, f.disputed, f.released, f.resolved].every(isBool)) return undefined;
    if (f.approved) state.push('approved');
    if (f.released) state.push('released');
    if (f.disputed) state.push('in dispute');
    if (f.resolved) state.push('dispute settled');
  } else {
    const d = disputeState(m.dispute);
    if (!d || !isBool(m.released)) return undefined;
    if (m.released) state.push('released');
    state.push(...d);
  }
  return { milestone, raw: m.amount };
}

interface ParsedTerms {
  terms: EscrowTerms;
  /** Single-release: the escrow amount. Multi-release: the milestones not yet released or settled. */
  payable: bigint;
  /** Set when no release can pay a deposit out as agreed. */
  closed?: string;
}

function parseTerms(v: unknown, tokens: TokenNames, escrowLabel: string): ParsedTerms | undefined {
  if (!isObj(v)) return undefined;
  const version = versionOf(v);
  if (!version) return undefined;
  const { engagement_id, title, description, roles, platform_fee, milestones, trustline, receiver_memo } = v;
  if (!isStr(engagement_id) || !isStr(title) || !isStr(description) || !isObj(roles) || !isU32(platform_fee) || !isU32(receiver_memo)) return undefined;
  if (!Array.isArray(milestones) || !isObj(trustline) || !hasKeys(trustline, ['address']) || !isAddr(trustline.address)) return undefined;
  const parsedRoles = parseRoles(roles, version);
  if (!parsedRoles) return undefined;
  const token = trustline.address;
  const single = version.startsWith('single');

  const state: string[] = [];
  if (version === 'single-release v1') {
    const f = v.flags;
    if (!isObj(f) || !hasKeys(f, ['disputed', 'released', 'resolved']) || ![f.disputed, f.released, f.resolved].every(isBool)) return undefined;
    if (f.released) state.push('released');
    if (f.disputed) state.push('in dispute');
    if (f.resolved) state.push('dispute settled');
  } else if (version === 'single-release v2') {
    const d = disputeState(v.dispute);
    if (!d || !isBool(v.released)) return undefined;
    if (v.released) state.push('released');
    state.push(...d);
  }

  const parsed: ParsedMilestone[] = [];
  for (const m of milestones) {
    const p = parseMilestone(m, version, token, tokens);
    if (!p) return undefined;
    parsed.push(p);
  }

  let total: bigint;
  let payable: bigint;
  let closed: string | undefined;
  if (single) {
    if (typeof v.amount !== 'bigint' || v.amount < 0n) return undefined;
    total = v.amount;
    payable = v.amount;
    if (state.length) closed = `Escrow ${escrowLabel} is already ${state.join(' and ')}`;
  } else {
    total = parsed.reduce((sum, p) => sum + p.raw, 0n);
    const open = parsed.filter((p) => !p.milestone.state.includes('released') && !p.milestone.state.includes('dispute settled'));
    payable = open.reduce((sum, p) => sum + p.raw, 0n);
    if (parsed.length > 0 && open.length === 0) closed = `Every milestone of escrow ${escrowLabel} is already released or settled`;
  }

  const terms: EscrowTerms = {
    kind: single ? 'single-release' : 'multi-release',
    version: version.endsWith('v2') ? 'v2' : 'v1',
    title,
    engagementId: engagement_id,
    description,
    token,
    total: amountIn(total, token, tokens),
    roles: parsedRoles,
    platformFee: percent(platform_fee),
    milestones: parsed.map((p) => p.milestone),
    receiverMemo: receiver_memo,
    state,
  };
  const name = tokenName(token, tokens);
  if (name) terms.tokenName = name;
  return { terms, payable, ...(closed ? { closed } : {}) };
}

/** Parse an `Escrow` struct (any of the four published versions); undefined if it is not one. */
export function parseEscrow(v: unknown, tokens: TokenNames): EscrowTerms | undefined {
  return parseTerms(v, tokens, 'this escrow')?.terms;
}

/** "Title": amount for the receiver (or across N milestones), and any recorded state. */
function gist(t: EscrowTerms): string {
  const parts: string[] = [];
  if (t.total !== undefined) {
    if (t.kind === 'multi-release') parts.push(`${t.total} across ${t.milestones.length} ${plural(t.milestones.length, 'milestone')}`);
    else parts.push(t.roles.receiver ? `${t.total} for ${t.roles.receiver}` : t.total);
  }
  if (t.state.length) parts.push(`already ${t.state.join(' and ')}`);
  return `${quote(t.title)}${parts.length ? `: ${parts.join('; ')}` : ''}`;
}

const variantOf = (t: EscrowTerms) => `${t.kind} ${t.version}`;

function payoutList(p: Record<string, bigint>): string {
  return Object.entries(p)
    .map(([addr, amount]) => `${amount} base units to ${addr}`)
    .join('; ');
}

const PAYOUT_NOTE =
  "Amounts are in the escrow token's smallest unit (for Stellar assets such as USDC, 10,000,000 units = 1), before Trustless Work's and the platform's fees.";

function memoWarning(t: EscrowTerms, at: string, warnings: Warning[]): void {
  if (t.receiverMemo > 0)
    warnings.push({
      code: 'ESCROW_MEMO_NOT_SENT',
      severity: 'caution',
      message: `The terms of ${at} record receiver memo ${t.receiverMemo}, but the escrow's payments never carry a memo. A receiver that needs a memo to credit a payment (an exchange account, for example) will not get one.`,
    });
}

/** The elements of a raw `Vec<Val>` argument. */
function vecItems(v: unknown): unknown[] | undefined {
  const items = (v as { vec?: unknown } | undefined)?.vec;
  return Array.isArray(items) ? items : undefined;
}

/** Milestones added by `manage_milestones`: same shape as the escrow's own (v2). */
function parseNewMilestone(m: unknown, kind: 'single-release' | 'multi-release'): string | undefined {
  const version: Version = `${kind} v2`;
  const p = parseMilestone(m, version, '', new Map());
  if (!p || p.milestone.state.length) return undefined;
  const pay = p.milestone.receiver ? `: ${p.raw} base units to ${p.milestone.receiver}` : '';
  const needs = p.milestone.approvalsNeeded;
  return `adds milestone ${quote(p.milestone.description)}${pay}${needs !== undefined ? ` (needs ${needs} ${plural(needs, 'approval')})` : ''}`;
}

/** Edits made by `manage_milestones`: `MilestoneUpdate { index, new_description[, new_amount] }`. */
function parseMilestoneEdit(u: unknown, kind: 'single-release' | 'multi-release'): string | undefined {
  const keys = kind === 'single-release' ? ['index', 'new_description'] : ['index', 'new_amount', 'new_description'];
  if (!isObj(u) || !hasKeys(u, keys) || !isU32(u.index) || !isOptStr(u.new_description)) return undefined;
  if (kind === 'multi-release' && !(u.new_amount === null || u.new_amount === undefined || isPositive(u.new_amount))) return undefined;
  const changes = [
    ...(isStr(u.new_description) ? [`description ${quote(u.new_description)}`] : []),
    ...(isPositive(u.new_amount) ? [`amount ${u.new_amount} base units`] : []),
  ];
  return `sets milestone #${u.index}'s ${changes.length ? changes.join(' and ') : 'nothing'}`;
}

/**
 * Recognise a call to a Trustless Work escrow contract. Returns undefined when the function name
 * or the shape of its arguments does not match a published version exactly.
 */
export function trustlessWorkCall(contract: string, fn: string, a: unknown[], tokens: TokenNames, ctx: CallContext = {}): TrustlessWorkCall | undefined {
  const warnings: Warning[] = [];
  const at = `escrow ${contract}`;
  const n = a.length;
  const nothingBeneath: ExpectedSubCall[] = [];

  switch (fn) {
    case 'initialize_escrow': {
      const t = n === 1 ? parseTerms(a[0], tokens, contract)?.terms : undefined;
      if (!t) return undefined;
      memoWarning(t, at, warnings);
      return { variant: variantOf(t), meaning: `Set up ${at} with the terms in this call: ${gist(t)}`, escrow: t, warnings, authorises: nothingBeneath };
    }

    case 'fund_escrow': {
      const [signer, expected, amount] = a;
      if (n !== 3 || !isAddr(signer) || !isPositive(amount)) return undefined;
      const p = parseTerms(expected, tokens, contract);
      if (!p) return undefined;
      const t = p.terms;
      if (p.closed)
        warnings.push({
          code: 'ESCROW_NOT_OPEN',
          severity: 'danger',
          message: `${p.closed}, so no release will pay this deposit out as agreed. Only a dispute resolver can then pay it out, to the addresses they choose.`,
        });
      else if (amount > p.payable)
        warnings.push({
          code: 'ESCROW_OVERFUNDED',
          severity: 'caution',
          message: `This deposit (${amountIn(amount, t.token, tokens)}) is more than ${t.kind === 'single-release' ? "the escrow's amount" : 'the milestones still to be paid'} (${amountIn(p.payable, t.token, tokens)}). Releases pay out only that much; the rest stays in the escrow until a dispute resolver pays it out.`,
        });
      memoWarning(t, at, warnings);
      return {
        variant: variantOf(t),
        meaning: `${signer} deposits ${amountIn(amount, t.token, tokens, true)} into ${at} (${gist(t)}). The deposit fails unless the escrow's current terms match the terms in this call exactly`,
        escrow: t,
        warnings,
        // The escrow pulls the deposit with the token's transfer(signer, escrow, amount).
        authorises: [{ contract: t.token, fn: 'transfer', args: [new Address(signer).toScVal(), new Address(contract).toScVal(), nativeToScVal(amount, { type: 'i128' })] }],
      };
    }

    case 'update_escrow': {
      const [by, props] = a;
      if (n !== 2 || !isAddr(by)) return undefined;
      const p = parseTerms(props, tokens, contract);
      if (!p) return undefined;
      let t = p.terms;
      if (t.version === 'v1') {
        warnings.push({
          code: 'ESCROW_TERMS_CHANGE',
          severity: 'danger',
          message: `Replaces the terms of ${at}, milestones included. Check every role, amount and receiver against what was agreed: whoever is named as receiver gets the funds. Once the escrow holds funds, the contract refuses any change except new milestones added at the end${t.kind === 'multi-release' ? ', each with its own amount and receiver' : ''}.`,
        });
        memoWarning(t, at, warnings);
        return { variant: variantOf(t), meaning: `${by} replaces the terms of ${at}, milestones included, with the terms in this call: ${gist(t)}`, escrow: t, warnings, authorises: nothingBeneath };
      }
      // v2: the contract keeps the stored milestones (and a single-release escrow's dispute and release state).
      t = { ...t, milestones: [], milestonesKept: true, state: [] };
      if (t.kind === 'multi-release') delete t.total;
      warnings.push({
        code: 'ESCROW_TERMS_CHANGE',
        severity: 'danger',
        message:
          t.kind === 'single-release'
            ? `Replaces the terms of ${at}: its roles, receiver, amount, token and fee. Its milestones stay as stored. Check every role and amount against what was agreed: whoever is named as receiver gets the funds. Once the escrow has been funded, the contract refuses any change.`
            : `Replaces the terms of ${at}: its roles, token and fee. Its milestones, with their amounts and receivers, stay as stored. Check every role against what was agreed. Once the escrow has been funded, the contract refuses any change.`,
      });
      memoWarning(t, at, warnings);
      return { variant: variantOf(t), meaning: `${by} replaces the terms of ${at} with the terms in this call (its milestones stay as stored): ${gist(t)}`, escrow: t, warnings, authorises: nothingBeneath };
    }

    case 'manage_milestones': {
      const [admin, added, edits] = a;
      if (n !== 3 || !isAddr(admin) || !Array.isArray(added) || !Array.isArray(edits) || added.length + edits.length === 0) return undefined;
      // Multi-release milestones carry an amount and a receiver; so do their edits (new_amount).
      const first = added[0] ?? edits[0];
      const kind = isObj(first) && ('receiver' in first || 'new_amount' in first) ? 'multi-release' : 'single-release';
      const parts: string[] = [];
      for (const m of added) {
        const s = parseNewMilestone(m, kind);
        if (!s) return undefined;
        parts.push(s);
      }
      for (const u of edits) {
        const s = parseMilestoneEdit(u, kind);
        if (!s) return undefined;
        parts.push(s);
      }
      warnings.push(
        kind === 'multi-release'
          ? {
              code: 'ESCROW_TERMS_CHANGE',
              severity: 'danger',
              message: `Changes the milestones of ${at}. Each new milestone names its own receiver and amount, and new milestones can be added even after the escrow is funded. Check each one against what was agreed.`,
            }
          : {
              code: 'ESCROW_TERMS_CHANGE',
              severity: 'caution',
              message: `Changes the milestones of ${at}. Every milestone, new ones included, must be approved before the escrow can be released. New milestones can be added even after the escrow is funded.`,
            },
      );
      return { variant: `${kind} v2`, meaning: `${admin} changes the milestones of ${at}: ${parts.join('; ')}`, warnings, authorises: nothingBeneath };
    }

    case 'release_funds': {
      const [signer, second] = a;
      if (!isAddr(signer)) return undefined;
      if (n === 1)
        return {
          variant: 'single-release',
          meaning: `Release signer ${signer} releases ${at}: it pays the escrow's amount to its receiver, minus Trustless Work's and the platform's fees. The contract refuses unless every milestone is approved`,
          warnings,
          authorises: nothingBeneath,
        };
      if (n === 2 && isAddr(second))
        return {
          variant: 'single-release (testnet build)',
          meaning: `Release signer ${signer} releases ${at}: it pays the escrow's amount to its receiver, minus the platform's fee and Trustless Work's fee (paid to ${second}). The contract refuses unless every milestone is approved`,
          warnings,
          authorises: nothingBeneath,
        };
      if (n === 2 && isIndexList(second))
        return {
          variant: 'multi-release v2',
          meaning: `Release signer ${signer} releases ${milestoneList(second)} of ${at}: each pays its amount to its receiver, minus Trustless Work's and the platform's fees`,
          warnings,
          authorises: nothingBeneath,
        };
      return undefined;
    }

    case 'release_milestone_funds': {
      const [signer, index] = a;
      if (n !== 2 || !isAddr(signer) || !isU32(index)) return undefined;
      return {
        variant: 'multi-release v1',
        meaning: `Release signer ${signer} releases milestone #${index} of ${at}: it pays the milestone's amount to its receiver, minus Trustless Work's and the platform's fees`,
        warnings,
        authorises: nothingBeneath,
      };
    }

    case 'approve_milestone': {
      const [index, approver] = a;
      if (n !== 2 || !isU32(index) || !isAddr(approver)) return undefined;
      return { variant: 'v1', meaning: `Approver ${approver} approves milestone #${index} of ${at}. This moves no funds`, warnings, authorises: nothingBeneath };
    }

    case 'approve_milestones': {
      const [ix, approver] = a;
      if (n !== 2 || !isIndexList(ix) || !isAddr(approver)) return undefined;
      return { variant: 'v2', meaning: `Approver ${approver} approves ${milestoneList(ix)} of ${at}. This moves no funds`, warnings, authorises: nothingBeneath };
    }

    case 'approve_and_release_milestones': {
      const [signer, ix] = a;
      if (n !== 2 || !isAddr(signer) || !isIndexList(ix)) return undefined;
      return {
        variant: 'v2',
        meaning: `${signer}, who must be both an approver and a release signer, approves ${milestoneList(ix)} of ${at} and releases funds in the same call: a single-release escrow pays its whole amount to its receiver (the contract refuses unless every milestone is then approved); a multi-release escrow pays those milestones to their receivers. Trustless Work's and the platform's fees are taken out`,
        warnings,
        authorises: nothingBeneath,
      };
    }

    case 'change_milestone_status': {
      // single-release v1: (index, status, evidence?, service_provider)
      if (n === 4) {
        const [index, status, evidence, provider] = a;
        if (!isU32(index) || !isStr(status) || !isOptStr(evidence) || !isAddr(provider)) return undefined;
        return {
          variant: 'single-release v1',
          meaning: `Service provider ${provider} marks milestone #${index} of ${at} as ${quote(status)}${evidence ? ` with evidence ${quote(evidence)}` : ''}. This moves no funds`,
          warnings,
          authorises: nothingBeneath,
        };
      }
      // multi-release v1: ([{index, status, evidence?}], provider); v2: ([{milestone_index, new_status, new_evidence?}], provider)
      const [updates, provider] = a;
      if (n !== 2 || !Array.isArray(updates) || updates.length === 0 || !isAddr(provider)) return undefined;
      const v2 = isObj(updates[0]) && 'milestone_index' in updates[0];
      const keys = v2 ? ['milestone_index', 'new_evidence', 'new_status'] : ['evidence', 'index', 'status'];
      const parts: string[] = [];
      for (const u of updates) {
        if (!isObj(u) || !hasKeys(u, keys)) return undefined;
        const index = v2 ? u.milestone_index : u.index;
        const status = v2 ? u.new_status : u.status;
        const evidence = v2 ? u.new_evidence : u.evidence;
        if (!isU32(index) || !isStr(status) || !isOptStr(evidence)) return undefined;
        parts.push(`#${index} as ${quote(status)}${evidence ? ` (evidence ${quote(evidence)})` : ''}`);
      }
      return {
        variant: v2 ? 'v2' : 'multi-release v1',
        meaning: `Service provider ${provider} marks ${plural(parts.length, 'milestone')} ${parts.join(', ')} of ${at}. This moves no funds`,
        warnings,
        authorises: nothingBeneath,
      };
    }

    case 'dispute_escrow': {
      const [signer, reason] = a;
      if (!isAddr(signer) || !(n === 1 || (n === 2 && isStr(reason)))) return undefined;
      warnings.push({
        code: 'ESCROW_DISPUTE',
        severity: 'caution',
        message: `Opens a dispute on ${at}: its funds stay locked until a dispute resolver decides how to pay them out.`,
      });
      return {
        variant: n === 1 ? 'single-release v1' : 'single-release v2',
        meaning: `${signer} opens a dispute on ${at}${n === 2 && isStr(reason) ? `, giving the reason ${quote(reason)}` : ''}`,
        warnings,
        authorises: nothingBeneath,
      };
    }

    case 'dispute_milestone':
    case 'dispute_milestones': {
      // multi-release v1: dispute_milestone(index, signer); v2: dispute_milestones(signer, indices, reason)
      const [first, second, third] = a;
      let signer: unknown;
      let ix: number[] | undefined;
      let reason: string | undefined;
      if (fn === 'dispute_milestone' && n === 2 && isU32(first)) {
        signer = second;
        ix = [first];
      } else if (fn === 'dispute_milestones' && n === 3 && isIndexList(second) && isStr(third)) {
        signer = first;
        ix = second;
        reason = third;
      }
      if (!ix || !isAddr(signer)) return undefined;
      warnings.push({
        code: 'ESCROW_DISPUTE',
        severity: 'caution',
        message: `Opens a dispute on ${milestoneList(ix)} of ${at}: those funds stay locked until a dispute resolver decides how to pay them out.`,
      });
      return {
        variant: fn === 'dispute_milestone' ? 'multi-release v1' : 'multi-release v2',
        meaning: `${signer} opens a dispute on ${milestoneList(ix)} of ${at}${reason !== undefined ? `, giving the reason ${quote(reason)}` : ''}`,
        warnings,
        authorises: nothingBeneath,
      };
    }

    case 'resolve_dispute':
    case 'resolve_milestone_dispute':
    case 'withdraw_remaining_funds': {
      // (resolver, payouts): single-release v1/v2 and withdraw_remaining_funds
      // (resolver, fee address, payouts): single-release testnet builds
      // (resolver, index, payouts): multi-release v1 resolve_milestone_dispute
      // (resolver, indices, payouts): multi-release v2 resolve_dispute
      const resolver = a[0];
      const payouts = a[n - 1];
      if (n < 2 || n > 3 || !isAddr(resolver) || !isPayouts(payouts)) return undefined;
      const mid = n === 3 ? a[1] : undefined;
      let variant: string;
      let scope = at;
      let feeTo = '';
      if (fn === 'resolve_milestone_dispute') {
        if (!isU32(mid)) return undefined;
        variant = 'multi-release v1';
        scope = `milestone #${mid} of ${at}`;
      } else if (n === 2) {
        variant = fn === 'resolve_dispute' ? 'single-release' : 'v1/v2';
      } else if (isAddr(mid)) {
        variant = 'single-release (testnet build)';
        feeTo = ` Trustless Work's fee goes to ${mid}.`;
      } else if (fn === 'resolve_dispute' && isIndexList(mid)) {
        variant = 'multi-release v2';
        scope = `${milestoneList(mid)} of ${at}`;
      } else return undefined;
      const what = fn === 'withdraw_remaining_funds' ? `pays out the funds left in ${scope}` : `settles the dispute on ${scope}`;
      warnings.push({
        code: 'ESCROW_PAYOUT',
        severity: 'caution',
        message: `Pays out escrow funds to the addresses in this operation: check each address and amount. ${PAYOUT_NOTE}${feeTo}`,
      });
      return { variant, meaning: `Dispute resolver ${resolver} ${what}: ${payoutList(payouts)}`, warnings, authorises: nothingBeneath };
    }

    case 'extend_contract_ttl': {
      const [by, ledgers] = a;
      if (n !== 2 || !isAddr(by) || !isU32(ledgers)) return undefined;
      return {
        variant: 'v1/v2',
        meaning: `${by} keeps ${at} stored on the network for longer: if fewer than 17,280 ledgers (about a day) of storage remain, the contract extends it to ${ledgers} ledgers from now. This moves no funds`,
        warnings,
        authorises: nothingBeneath,
      };
    }

    case 'tw_new_single_release_escrow':
    case 'tw_new_multi_release_escrow': {
      const [signer, wasmHash, salt, initFn, initArgs, ctorArgs] = a;
      if (n !== 6 || !isAddr(signer) || !isBytes32(wasmHash) || !isBytes32(salt) || initFn !== 'initialize_escrow') return undefined;
      if (!Array.isArray(initArgs) || initArgs.length !== 1 || !Array.isArray(ctorArgs)) return undefined;
      const kind = fn === 'tw_new_single_release_escrow' ? 'single-release' : 'multi-release';
      const t = parseTerms(initArgs[0], tokens, 'the new escrow')?.terms;
      if (!t || t.kind !== kind) return undefined;
      // v2 escrows take (admin, approved code hash) when created; v1 escrows take nothing.
      if (t.version === 'v2' ? !(ctorArgs.length === 2 && isAddr(ctorArgs[0]) && isBytes32(ctorArgs[1])) : ctorArgs.length !== 0) return undefined;
      // The deployer creates the escrow at an address worked out from its own address and the salt.
      const created = ctx.passphrase ? deployedContract(contract, salt, ctx.passphrase) : undefined;
      const initRaw = vecItems(ctx.raw?.[4]);
      const code = Buffer.from(wasmHash).toString('hex');
      warnings.push({
        code: 'ESCROW_DEPLOY',
        severity: 'caution',
        message: `Deploys a new escrow contract from code hash ${code}. Check that this is a code hash Trustless Work publishes for ${kind} escrows.`,
      });
      memoWarning(t, created ? `escrow ${created}` : 'the new escrow', warnings);
      // v2 set-up needs the authorisation of the admin the escrow is created with (the first
      // constructor argument): beneath the signer's own approval when that admin is the signer,
      // otherwise in that admin's own entry. v1 set-up needs no authorisation.
      const init = t.version === 'v2' && created && initRaw?.length === 1 ? { contract: created, fn: 'initialize_escrow', args: initRaw } : undefined;
      return {
        variant: variantOf(t),
        meaning: `${signer} deploys a new ${kind} escrow contract${created ? `, ${created},` : ''} from code hash ${code} and sets it up with the terms in this call: ${gist(t)}`,
        escrow: t,
        warnings,
        authorises: init ? [init] : nothingBeneath,
        ...(init ? { separately: [init] } : {}),
      };
    }

    default:
      return undefined;
  }
}
