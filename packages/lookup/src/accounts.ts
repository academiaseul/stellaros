/**
 * Account checks (Stellar Hacks: Full Orbit, December 2026).
 *
 * Nothing here runs unless the visitor asks for it. When they do, the page reads the accounts a
 * transaction touches (or one pasted account) from two independent public RPC servers with
 * `getLedgerEntries`, and uses the answer only when both servers return exactly the same entries.
 * Because the two may be a ledger apart, a mismatch is retried twice before giving up; the page
 * never falls back to one server's word.
 *
 * What is read: each signing account (thresholds and signers), each payment destination (does it
 * exist, does it hold a trustline for the asset, does it require a memo), the account a "create
 * account" creates and the one a closed account's XLM goes to (do they exist), the issuer of
 * every asset the transaction names anywhere (can it freeze or claw back), and for a fee-bump the
 * account paying the fee. The signing accounts' XLM is compared with the XLM they send. The servers see the
 * visitor's IP address, those account IDs and which asset each destination is checked for (the
 * request asks for the destination's trustline and memo setting), so they can tell who is likely
 * paying whom in which asset. They do not see the amounts, the memo or the transaction itself.
 * The state is then handed to the Explainer as context, so its tested warnings apply, and the
 * signer setup is described with the vault rules (packages/policy).
 */
import { Asset, Keypair, SignerKey, StrKey, xdr } from '@stellar/stellar-sdk';
import { formatClassic, parseUnits } from '@stellaros/money';
import type { AccountSnapshot, AddressView, AssetSnapshot, AssetView, DestinationSnapshot, ExplainContext, Explanation } from '@stellaros/explainer';
import { checkSignerConfig, type SignerConfig, type SignerKind } from '@stellaros/policy';
import { assetIdentity, KNOWN_ISSUERS_NOTE } from './assets.js';
import { TX_SERVERS } from './lookup.js';
import { host, LookupError, rpc, type Fetch } from './rpc.js';

export type Net = 'mainnet' | 'testnet';

/** An account as the ledger holds it now. */
export interface AccountState {
  address: string;
  /** XLM balance, exact decimal string. */
  balance: string;
  sequence: bigint;
  thresholds: { low: number; medium: number; high: number };
  /** Every key with weight above zero, the account's own ("master") key first when it has weight. */
  signers: { key: string; weight: number; kind: SignerKind; master: boolean }[];
  homeDomain?: string;
  /** Issuer flags: what this account can do to holders of the assets it issues. */
  flags: { authRequired: boolean; authRevocable: boolean; authImmutable: boolean; authClawbackEnabled: boolean };
}

// ---- ledger keys --------------------------------------------------------------------------------

const accountId = (g: string) => Keypair.fromPublicKey(g).xdrAccountId();
export const accountKey = (g: string): string => xdr.LedgerKey.account(new xdr.LedgerKeyAccount({ accountId: accountId(g) })).toXDR('base64');
export const trustlineKey = (g: string, code: string, issuer: string): string =>
  xdr.LedgerKey.trustline(new xdr.LedgerKeyTrustLine({ accountId: accountId(g), asset: new Asset(code, issuer).toTrustLineXDRObject() })).toXDR('base64');
export const dataKey = (g: string, name: string): string => xdr.LedgerKey.data(new xdr.LedgerKeyData({ accountId: accountId(g), dataName: name })).toXDR('base64');

// ---- reading entries from two servers -----------------------------------------------------------

const MAX_KEYS = 100;

async function entriesFrom(fetchFn: Fetch, server: string, keys: string[], signal?: AbortSignal): Promise<{ entries: Map<string, string>; latestLedger?: number }> {
  const r = await rpc(fetchFn, server, 'getLedgerEntries', { keys }, signal);
  if (!Array.isArray(r.entries)) throw new LookupError(`${host(server)} returned no list of entries.`);
  const out = new Map<string, string>();
  for (const e of r.entries as { key?: unknown; xdr?: unknown }[]) {
    if (typeof e.key !== 'string' || typeof e.xdr !== 'string' || !keys.includes(e.key)) throw new LookupError(`${host(server)} returned an entry that was not asked for.`);
    out.set(e.key, e.xdr);
  }
  const latest = r.latestLedger;
  return { entries: out, ...(typeof latest === 'number' && Number.isSafeInteger(latest) && latest > 0 ? { latestLedger: latest } : {}) };
}

const same = (a: Map<string, string>, b: Map<string, string>) => a.size === b.size && [...a].every(([k, v]) => b.get(k) === v);

export interface ReadOptions {
  fetch: Fetch;
  servers?: readonly [string, string];
  signal?: AbortSignal;
  /** Waits between attempts when the servers are a ledger apart. Tests pass a no-op. */
  sleep?: (ms: number) => Promise<void>;
}

/**
 * The ledger entries for these keys, as both servers return them. A key with no entry is absent
 * from the map (the account, trustline or data entry does not exist). Throws LookupError when a
 * server fails or the two still differ after three attempts.
 */
export async function crossCheckedEntries(keys: string[], network: Net, opts: ReadOptions): Promise<Map<string, string>> {
  return (await crossCheckedState(keys, network, opts)).entries;
}

/**
 * The same, with the ledger the servers were at when they answered. The two may be a ledger
 * apart, so the LOWER of their two numbers is given: the network is at that ledger at least.
 * Undefined when a server did not say.
 */
export async function crossCheckedState(keys: string[], network: Net, opts: ReadOptions): Promise<{ entries: Map<string, string>; latestLedger?: number }> {
  const [a, b] = opts.servers ?? TX_SERVERS[network];
  if (a === b) throw new LookupError('Two different servers are needed.');
  const unique = [...new Set(keys)];
  if (unique.length === 0) return { entries: new Map() };
  if (unique.length > MAX_KEYS) throw new LookupError(`This transaction touches too many accounts to check at once (${unique.length} entries, at most ${MAX_KEYS}).`);
  const sleep = opts.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) await sleep(1500);
    const [ra, rb] = await Promise.all([entriesFrom(opts.fetch, a, unique, opts.signal), entriesFrom(opts.fetch, b, unique, opts.signal)]);
    if (same(ra.entries, rb.entries))
      return { entries: ra.entries, ...(ra.latestLedger !== undefined && rb.latestLedger !== undefined ? { latestLedger: Math.min(ra.latestLedger, rb.latestLedger) } : {}) };
  }
  throw new LookupError(`${host(a)} and ${host(b)} keep returning different account states. Nothing is shown. Try again in a minute.`);
}

// ---- decoding -----------------------------------------------------------------------------------

type Plain = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

function entry(xdrB64: string, type: string): Plain {
  let d: Plain;
  try {
    d = xdr.LedgerEntryData.fromXDR(xdrB64, 'base64') as unknown as Plain;
  } catch {
    throw new LookupError('The servers returned something that is not a ledger entry.');
  }
  if (d.type !== type) throw new LookupError(`The servers returned a ${String(d.type)} entry where a ${type} entry was asked for.`);
  return d;
}

const signerKind = (type: unknown): SignerKind =>
  type === 'signerKeyTypeEd25519' ? 'ed25519' : type === 'signerKeyTypePreAuthTx' ? 'preauth_tx' : type === 'signerKeyTypeHashX' ? 'hash_x' : 'signed_payload';

/** Decode an account entry. Exported for tests. */
export function decodeAccount(address: string, xdrB64: string): AccountState {
  const a = entry(xdrB64, 'account').account as Plain;
  const t = a.thresholds.value as Uint8Array; // master weight, low, medium, high
  if (StrKey.encodeEd25519PublicKey(Buffer.from(a.accountId.ed25519.value)) !== address) throw new LookupError('The servers returned a different account than the one asked for.');
  const signers: AccountState['signers'] = [];
  if (t[0]! > 0) signers.push({ key: address, weight: t[0]!, kind: 'ed25519', master: true });
  for (const s of a.signers as Plain[]) if (s.weight > 0) signers.push({ key: SignerKey.encodeSignerKey(s.key), weight: s.weight, kind: signerKind(s.key.type), master: false });
  const home = a.homeDomain?.bytes ? Buffer.from(a.homeDomain.bytes).toString('utf8') : '';
  const flags = a.flags as number;
  return {
    address,
    balance: formatClassic(a.balance as bigint),
    sequence: a.seqNum as bigint,
    thresholds: { low: t[1]!, medium: t[2]!, high: t[3]! },
    signers,
    ...(home ? { homeDomain: home } : {}),
    flags: { authRequired: (flags & 1) !== 0, authRevocable: (flags & 2) !== 0, authImmutable: (flags & 4) !== 0, authClawbackEnabled: (flags & 8) !== 0 },
  };
}

/** The network's base reserve (0.5 XLM on mainnet and testnet), in stroops. */
const BASE_RESERVE = 5_000_000n;

/**
 * An account's XLM in stroops, and how much of it cannot be sent: the reserve for the account and
 * for each entry it pays for, and what its open offers have promised to sell.
 */
function xlmOf(xdrB64: string): { balance: bigint; held: bigint } {
  const a = entry(xdrB64, 'account').account as Plain;
  const v1 = a.ext.type === 'v1' ? (a.ext.v1 as Plain) : undefined;
  const v2 = v1?.ext.type === 'v2' ? (v1.ext.v2 as Plain) : undefined;
  const entries = 2 + a.numSubEntries + (v2?.numSponsoring ?? 0) - (v2?.numSponsored ?? 0);
  return { balance: a.balance as bigint, held: BigInt(entries) * BASE_RESERVE + ((v1?.liabilities.selling as bigint | undefined) ?? 0n) };
}

/** One pasted account, read from both servers. `undefined` when it does not exist on the network. */
export async function crossCheckedAccount(address: string, network: Net, opts: ReadOptions): Promise<AccountState | undefined> {
  const key = accountKey(address);
  const x = (await crossCheckedEntries([key], network, opts)).get(key);
  return x ? decodeAccount(address, x) : undefined;
}

// ---- the signer setup, in plain words (vault rules) ---------------------------------------------

export interface Fact {
  severity: 'info' | 'caution' | 'danger';
  text: string;
}

const short = (k: string) => `${k.slice(0, 4)}…${k.slice(-4)}`;
/** Stellar needs at least one signature even when a threshold is 0, so a threshold of 0 acts as 1. */
const effective = (t: number) => Math.max(1, t);
/** The fewest keys whose weights reach `need`, or undefined when all of them together fall short. */
function fewest(weights: number[], need: number): number | undefined {
  let total = 0;
  let n = 0;
  for (const w of [...weights].sort((x, y) => y - x)) {
    total += w;
    n++;
    if (total >= need) return n;
  }
  return undefined;
}

/**
 * What an account's signers and thresholds mean: who can pay, who can change the signers, and
 * what one lost key would do. The lockout findings come from the vault rules' checker
 * (rule C1 in packages/policy); the chain does not say who holds a key or on what device, so the
 * rules that need that (cold backup, software keys, roles) are not applied.
 *
 * The sentences count ordinary keys only. A signer that is a pre-authorised transaction, a hash
 * or a signed payload is not a key somebody holds, so it is named in its own caution and left out
 * of "who can act alone" and of the lost-key check.
 *
 * The weight an operation needs is the medium threshold (a payment) or the high one (signer
 * changes, closing the account), whoever sends the transaction it is in. The low threshold is
 * needed in addition only from the account that sends the transaction (for its fee and sequence
 * number). So when low is the larger one, a key that cannot send a transaction for this account
 * can still pay or change its signers through a transaction another account sends. The sentences
 * say what a key can do through ANY transaction, so they never understate who can act alone; a
 * separate sentence says what sending its own transaction needs when that is more.
 */
export function signerFacts(s: AccountState): Fact[] {
  const facts: Fact[] = [];
  const names = (keys: AccountState['signers']) => keys.map((k) => (k.master ? `${short(k.key)} (the account's own key)` : short(k.key))).join(', ');
  if (s.signers.length === 0) {
    facts.push({ severity: 'caution', text: 'No key has any weight: nobody can sign for this account. It is locked for good, which is sometimes done on purpose (for example a retired issuer).' });
    return facts;
  }

  const keys = s.signers.filter((k) => k.kind === 'ed25519');
  const odd = s.signers.filter((k) => k.kind !== 'ed25519');
  const weights = keys.map((x) => x.weight);
  const total = weights.reduce((x, y) => x + y, 0);
  const low = effective(s.thresholds.low);
  const pay = effective(s.thresholds.medium);
  const change = effective(s.thresholds.high);
  const all = odd.length ? 'all ordinary keys together' : 'all keys together';

  if (keys.length === 0) {
    facts.push({ severity: 'caution', text: 'No ordinary key has any weight: nobody holds a key that can sign for this account. Only the signers named below, which are not keys, can act for it.' });
  } else if (keys.length === 1 && odd.length === 0 && keys[0]!.weight >= Math.max(pay, change)) {
    facts.push({ severity: 'info', text: `One key controls everything: ${names(keys)}. Whoever holds it can pay, change the signers and close the account alone, and losing it loses the account.` });
  } else {
    const describe = (what: string, need: number, alone: string, canNot: string) => {
      const solo = keys.filter((k) => k.weight >= need);
      const n = fewest(weights, need);
      if (n === undefined) facts.push({ severity: 'caution', text: `${canNot}: ${all} weigh ${total}, below the ${need} needed.` });
      else if (keys.length === 1) facts.push({ severity: 'info', text: `The one key, ${names(keys)}, can ${alone} alone.` });
      else if (solo.length === keys.length) facts.push({ severity: 'info', text: `Any one of the ${keys.length} keys can ${alone} alone.` });
      else if (solo.length) facts.push({ severity: 'info', text: `${solo.length === 1 ? 'One key' : `${solo.length} keys`} can ${alone} alone: ${names(solo)}.` });
      else facts.push({ severity: 'info', text: `No single key can ${alone}: ${what} need at least ${n} signatures (weight ${need} of ${total}).` });
    };
    describe('payments', pay, 'pay', 'This account cannot pay');
    describe('signer changes', change, 'change the signers or close the account', 'Nobody can change the signers of this account');

    // The vault rules' lockout check (C1), on the ordinary keys the chain shows. Each key counts as its own person.
    const cfg: SignerConfig = {
      master: { key: s.address, weight: keys.find((k) => k.master)?.weight ?? 0 },
      signers: keys.filter((k) => !k.master).map((k) => ({ key: k.key, weight: k.weight, role: 'owner', device: 'external_wallet', kind: k.kind, personId: k.key })),
      thresholds: { low, medium: pay, high: change },
      createdByStellarOS: false,
    };
    const c1 = checkSignerConfig(cfg).findings.find((f) => f.rule === 'C1');
    if (c1 && keys.length > 1 && total >= change)
      facts.push({ severity: 'caution', text: `One lost key could lock this account's signer setup: without its heaviest key, the rest weigh ${total - Math.max(...weights)}, below the ${change} needed to change signers.` });
    else if (!c1 && keys.length > 1) facts.push({ severity: 'info', text: 'Losing any one key still leaves the others able to change the signers.' });
  }

  if (odd.length)
    facts.push({
      severity: 'caution',
      text: `${odd.length === 1 ? 'One signer is' : `${odd.length} signers are`} not an ordinary key but a pre-authorised transaction, a hash or a signed payload (${odd.map((k) => `${short(k.key)}, weight ${k.weight}`).join('; ')}): something prepared in advance can act for this account. ${odd.length === 1 ? 'It is' : 'They are'} not counted in the sentences above, which are about ordinary keys only: with ${odd.length === 1 ? 'it' : 'one of them'}, fewer keys may be enough than stated.`,
    });
  if (!(s.thresholds.low <= s.thresholds.medium && s.thresholds.medium <= s.thresholds.high))
    facts.push({
      severity: 'caution',
      text: `Unusual thresholds: low ${s.thresholds.low}, medium ${s.thresholds.medium}, high ${s.thresholds.high} are not in rising order, so a less sensitive action needs more weight than a more sensitive one.`,
    });
  // Low above medium or high: the sentences above use medium and high, which is what an operation
  // needs inside a transaction that another account sends. Sending its own transaction needs more.
  if (keys.length && low > Math.min(pay, change)) {
    const n = fewest(weights, low);
    const less = [...(low > pay ? [`the ${pay} a payment needs`] : []), ...(low > change ? [`the ${change} a signer change needs`] : [])].join(' and ');
    facts.push({
      severity: 'caution',
      text: `As the sending account of a transaction, this account needs weight ${low} (its low threshold), which is more than ${less}. ${
        n === undefined ? `${all[0]!.toUpperCase()}${all.slice(1)} weigh ${total}, so it cannot send a transaction of its own at all` : `That takes at least ${n} signature${n === 1 ? '' : 's'}`
      }. The sentences above say what a key can do through any transaction: inside a transaction that another account sends, the smaller weight is enough.`,
    });
  }
  return facts;
}

// ---- checks for a transaction -------------------------------------------------------------------

const isAccount = (g: unknown): g is string => typeof g === 'string' && StrKey.isValidEd25519PublicKey(g);
const baseOf = (a: AddressView): string | undefined => (a.kind === 'account' ? a.address : a.kind === 'muxed' ? a.baseAccount : undefined);
const isAddressView = (v: unknown): v is AddressView => !!v && typeof v === 'object' && typeof (v as AddressView).address === 'string' && typeof (v as AddressView).kind === 'string';
type Classic = { code: string; issuer: string };
const isClassic = (v: unknown): v is AssetView & { kind: 'classic'; issuer: string } =>
  !!v && typeof v === 'object' && (v as AssetView).kind === 'classic' && typeof (v as { code?: unknown }).code === 'string' && isAccount((v as { issuer?: unknown }).issuer);
const baseOfField = (v: unknown): string | undefined => (isAddressView(v) ? baseOf(v) : undefined);
const sameAsset = (a: Classic, b: Classic) => a.code === b.code && a.issuer === b.issuer;

/**
 * Every classic asset the transaction names, wherever it sits in an operation: an asset paid or
 * traded, each hop of a conversion path, the two assets inside a liquidity pool's shares, and the
 * asset of an "allow trust" operation, which names only a code (the issuer is the operation's
 * source). These are the assets the Explainer checks, so their issuers are read. Exported for tests.
 */
export function assetsOf(e: Explanation): Classic[] {
  const out: Classic[] = [];
  const add = (a: Classic) => void (out.some((x) => sameAsset(x, a)) || out.push({ code: a.code, issuer: a.issuer }));
  const walk = (v: unknown, depth: number): void => {
    if (!v || typeof v !== 'object' || depth > 8) return;
    if (isClassic(v)) return add(v);
    for (const x of Array.isArray(v) ? v : Object.values(v)) walk(x, depth + 1);
  };
  for (const op of e.operations) {
    walk(op.fields, 0);
    const src = baseOf(op.source);
    if (op.type === 'allowTrust' && src && typeof op.fields.assetCode === 'string') add({ code: op.fields.assetCode, issuer: src });
  }
  return out;
}

/** Each payment to an account, in the transaction's order. `asset` is absent for XLM and contract tokens. */
function payments(e: Explanation): { index: number; to: string; asset?: Classic }[] {
  const out: { index: number; to: string; asset?: Classic }[] = [];
  for (const op of e.operations) {
    const to = baseOfField(op.fields.destination);
    if (!to || !['payment', 'pathPaymentStrictReceive', 'pathPaymentStrictSend'].includes(op.type)) continue;
    const paid = op.type === 'payment' ? op.fields.asset : op.fields.destAsset;
    out.push({ index: op.index, to, ...(isClassic(paid) ? { asset: { code: paid.code, issuer: paid.issuer } } : {}) });
  }
  return out;
}

const lineId = (account: string, a: Classic) => `${account}|${a.code}:${a.issuer}`;

/** One thing an operation does to an account or a trustline: `on` creates, opens or authorises; `off` closes, removes or takes the authorisation away. */
export interface Step {
  /** Zero-based operation. */
  index: number;
  on: boolean;
}

/**
 * What the transaction's own operations do to accounts and trustlines, every step in order:
 * accounts created and closed (merged), trustlines opened and removed (limit 0), trustlines
 * authorised and de-authorised by the asset's issuer. Operations run in order, so what counts for
 * an operation is the LAST step before it: an account created and then closed again is not there.
 * An authorisation counts only when the operation's source is the asset's issuer; from anyone
 * else the operation fails. Exported for tests.
 */
export function effectsOf(e: Explanation): { accounts: Map<string, Step[]>; lines: Map<string, Step[]>; authorised: Map<string, Step[]> } {
  const accounts = new Map<string, Step[]>();
  const lines = new Map<string, Step[]>();
  const authorised = new Map<string, Step[]>();
  const add = (m: Map<string, Step[]>, k: string, index: number, on: boolean) => void (m.get(k) ?? m.set(k, []).get(k)!).push({ index, on });
  for (const op of e.operations) {
    const f = op.fields;
    const src = baseOf(op.source);
    if (op.type === 'createAccount') {
      const d = baseOfField(f.destination);
      if (d) add(accounts, d, op.index, true);
    } else if (op.type === 'accountMerge') {
      if (src) add(accounts, src, op.index, false);
    } else if (op.type === 'changeTrust') {
      const removing = typeof f.limit === 'string' && /^0(\.0+)?$/.test(f.limit);
      if (src && isClassic(f.asset)) add(lines, lineId(src, f.asset), op.index, !removing);
    } else if (op.type === 'setTrustLineFlags') {
      const trustor = baseOfField(f.trustor);
      const authorized = (f.flags as { authorized?: unknown } | undefined)?.authorized;
      if (trustor && isClassic(f.asset) && src === f.asset.issuer && typeof authorized === 'boolean') add(authorised, lineId(trustor, f.asset), op.index, authorized);
    } else if (op.type === 'allowTrust') {
      const trustor = baseOfField(f.trustor);
      // 1 (or true) is full authorisation; 0 takes it away; 2 only lets the holder keep its open offers, and a payment still fails.
      if (trustor && src && typeof f.assetCode === 'string') add(authorised, lineId(trustor, { code: f.assetCode, issuer: src }), op.index, f.authorize === true || f.authorize === 1);
    }
  }
  return { accounts, lines, authorised };
}

/** The last step before operation `use`. */
const lastBefore = (steps: Step[] | undefined, use: number): Step | undefined => steps?.filter((s) => s.index < use).at(-1);

/**
 * What to read for a transaction. `fee` is the account paying the fee of a fee-bump. `others` are
 * accounts that are neither signing nor paid by a payment but whose existence decides whether an
 * operation works: the account a "create account" creates (it must not exist yet) and the account
 * an account closure sends its XLM to (it must exist). Exported for tests.
 */
export function planChecks(e: Explanation): { signing: string[]; fee?: string; destinations: { address: string; assets: Classic[] }[]; others: string[]; issuers: string[] } {
  const signing = new Set<string>();
  for (const t of e.thresholds) if (isAccount(t.account)) signing.add(t.account);
  const src = baseOf(e.envelope.source);
  if (src) signing.add(src);
  // The account paying a fee-bump's fee signs the outer envelope, so it is read like the others.
  const fee = e.envelope.feeSource ? baseOf(e.envelope.feeSource) : undefined;
  if (fee) signing.add(fee);
  const dests = new Map<string, Map<string, Classic>>();
  const issuers = new Set(assetsOf(e).map((a) => a.issuer));
  for (const p of payments(e)) {
    const assets = dests.get(p.to) ?? new Map<string, Classic>();
    if (p.asset) assets.set(`${p.asset.code}:${p.asset.issuer}`, p.asset);
    dests.set(p.to, assets);
  }
  const others = new Set<string>();
  for (const op of e.operations) {
    const d = op.type === 'createAccount' || op.type === 'accountMerge' ? baseOfField(op.fields.destination) : undefined;
    if (d && !dests.has(d)) others.add(d);
  }
  return { signing: [...signing], ...(fee ? { fee } : {}), destinations: [...dests].map(([address, assets]) => ({ address, assets: [...assets.values()] })), others: [...others], issuers: [...issuers] };
}

/** What an account is read for. A fee-bump's fee account signs the outer envelope only, unless it also signs inside. */
export type SigningRole = 'signs' | 'pays the fee' | 'signs and pays the fee';

export interface AccountChecks {
  network: Net;
  servers: readonly [string, string];
  /** Hand this to explain() to get the Explainer's own warnings for the state found. */
  context: ExplainContext;
  /**
   * Each signing account, in the order the transaction uses them, then the fee account of a
   * fee-bump. `state` is undefined when it does not exist; `createdByOp` is then the zero-based
   * operation of this transaction that creates it before it is first used, if there is one.
   */
  signing: { address: string; role: SigningRole; state: AccountState | undefined; facts: Fact[]; createdByOp?: number }[];
  /** Findings that are not Explainer warnings: missing accounts, the sequence number, what the transaction sets up for itself. */
  findings: Fact[];
  /** `destinations` counts every account read because something is sent to it: payments, new accounts, and where a closed account's XLM goes. */
  counts: { accounts: number; destinations: number; issuers: number };
  /** The ledger the servers were at (the lower of the two), when both said. */
  latestLedger?: number;
}

/** How a transaction that is already on the ledger ended. A failed one changed nothing but the fee and the sequence number. */
export type Recorded = 'SUCCESS' | 'FAILED';

/** The one line that says what a signing account is read for and whether it exists. The page and the command line both print it. `recorded`: how the transaction ended, when it is already on the ledger. */
export function signingLine(a: AccountChecks['signing'][number], network: Net, recorded?: Recorded): string {
  const role = a.role === 'signs' ? 'Signs for this transaction.' : a.role === 'pays the fee' ? 'Pays the fee for this transaction (fee-bump) and signs for that.' : 'Signs for this transaction and pays its fee (fee-bump).';
  if (!a.state) return `${role} ${a.createdByOp !== undefined ? (recorded === 'FAILED' ? `Does not exist on ${network} today; this transaction would have created it (operation ${a.createdByOp + 1}), but it failed.` : recorded ? `Does not exist on ${network} today; this transaction created it (operation ${a.createdByOp + 1}).` : `Does not exist on ${network} yet; this transaction creates it (operation ${a.createdByOp + 1}).`) : `Does not exist on ${network}.`}`;
  return `${role} Balance ${a.state.balance} XLM · thresholds low ${a.state.thresholds.low}, medium ${a.state.thresholds.medium}, high ${a.state.thresholds.high} · ${a.state.signers.length} key(s) with weight.`;
}

/**
 * Whether the transaction's sequence number and its conditions let it be submitted now.
 * Core's rules: without a minimum sequence number the transaction's number must be the account's
 * plus one; with one, `minSeqNum <= account's number < transaction's number`. It is too late once
 * `maxTime` has passed or the ledger being closed has reached `ledgerBounds.max` (that ledger is
 * itself excluded). "Can be submitted now" is said only when none of that stands in the way.
 */
function sequenceFinding(e: Explanation, account: bigint, now: number, latestLedger: number | undefined): Fact {
  const p = e.envelope.preconditions;
  const seq = BigInt(e.envelope.sequence);
  const minSeq = p.minSeqNum !== undefined ? BigInt(p.minSeqNum) : undefined;
  if (seq <= account) return { severity: 'danger', text: `Sequence number ${seq} is already used: the account is at ${account}. This transaction can no longer be submitted (it may already have been).` };
  if (minSeq === undefined && seq > account + 1n)
    return { severity: 'caution', text: `Not valid yet: the account is at sequence ${account} and this transaction has ${seq}, so ${seq - account - 1n} other transaction(s) from this account must go first.` };
  if (minSeq !== undefined && account < minSeq)
    return {
      severity: 'caution',
      text: `Not valid yet: this transaction sets a minimum sequence number, so the account must be at ${minSeq} or above (and below ${seq}), and it is at ${account}. Other transactions from this account must go first.`,
    };
  const ok =
    minSeq === undefined
      ? `Sequence number ${seq} is the next one for the source account`
      : `Sequence number ${seq} can be used: the account is at ${account}, inside the range this transaction accepts (${minSeq} up to ${seq - 1n})`;

  const seconds = (iso: string | undefined) => (iso === undefined ? undefined : Math.floor(Date.parse(iso) / 1000));
  const maxTime = seconds(p.maxTime);
  if (maxTime !== undefined && maxTime < now) return { severity: 'info', text: `${ok}, but the transaction has expired (it was valid until ${p.maxTime}): it can no longer be submitted.` };
  const lastLedger = p.ledgerBounds?.max || undefined;
  // The next ledger to close is latestLedger + 1, and the transaction is valid only in ledgers below `max`.
  if (lastLedger !== undefined && latestLedger !== undefined && lastLedger <= latestLedger + 1)
    return { severity: 'danger', text: `${ok}, but it is too late: the transaction is valid only before ledger ${lastLedger}, and the network is already at ledger ${latestLedger}. It can no longer be submitted.` };

  // Conditions that can keep a transaction with the right sequence number from being valid yet.
  const minTime = seconds(p.minTime);
  const firstLedger = p.ledgerBounds?.min || undefined;
  const ahead = [
    minTime !== undefined && minTime > now ? `not before ${p.minTime}, which is still ahead` : '',
    firstLedger !== undefined && latestLedger !== undefined && firstLedger > latestLedger + 1 ? `not before ledger ${firstLedger} (the network is at ledger ${latestLedger})` : '',
  ].filter(Boolean);
  const unchecked = [
    firstLedger !== undefined && latestLedger === undefined ? `not before ledger ${firstLedger}` : '',
    lastLedger !== undefined && latestLedger === undefined ? `only before ledger ${lastLedger}` : '',
    p.minSeqAge ? `only ${p.minSeqAge} second(s) after the account's sequence number last changed` : '',
    p.minSeqLedgerGap ? `only ${p.minSeqLedgerGap} ledger(s) after the account's sequence number last changed` : '',
  ].filter(Boolean);
  if (ahead.length || unchecked.length)
    return {
      severity: 'caution',
      text: `${ok}, but the transaction also sets when it is valid${ahead.length ? `. It is not valid yet: ${ahead.join('; ')}` : ''}${unchecked.length ? `. Not checked against the ledger, so it may not be valid now: ${unchecked.join('; ')}` : ''}.`,
    };
  const until = lastLedger !== undefined ? ` It is valid only before ledger ${lastLedger}; the network is at ledger ${latestLedger}.` : '';
  return { severity: 'info', text: `${ok}: it can be submitted now, once it has the signatures.${until}` };
}

/** Operations that never add XLM to an account, but can free part of its reserve or cancel its offers. */
const FREES_ONLY = new Set(['setOptions', 'changeTrust', 'manageData', 'bumpSequence', 'setTrustLineFlags', 'allowTrust', 'beginSponsoringFutureReserves', 'endSponsoringFutureReserves', 'revokeSponsorship']);

/**
 * XLM payments, and new accounts, that the sending account cannot cover with the balance it has
 * now. It speaks only when the shortfall is certain. XLM paid in by an earlier operation counts;
 * after an operation that can free reserve or cancel offers, the whole balance counts; and after
 * any other kind (an exchange, a claimable balance, a closure, a contract call) the balance is not known, so
 * nothing more is said. Fees are left out, and so are other assets: the sender's trustline is not read.
 */
function shortfalls(e: Explanation, stateOf: (g: string) => { balance: bigint; held: bigint } | undefined): Fact[] {
  const out: Fact[] = [];
  /** What earlier operations of this transaction sent (below zero) or paid in, per account. */
  const moved = new Map<string, bigint>();
  let freed = false;
  for (const op of e.operations) {
    if (FREES_ONLY.has(op.type)) {
      freed = true;
      continue;
    }
    if (op.type !== 'payment' && op.type !== 'createAccount') break;
    if (op.type === 'payment' && (op.fields.asset as AssetView).kind !== 'native') {
      // A contract token could be anything; a classic asset moves no XLM.
      if (isClassic(op.fields.asset)) continue;
      break;
    }
    const from = baseOf(op.source);
    const to = baseOfField(op.fields.destination);
    const text = (op.type === 'payment' ? op.fields.amount : op.fields.startingBalance) as string;
    if (text.startsWith('-')) break; // malformed: the network refuses it, and there is nothing to compare
    const amount = parseUnits(text); // 0 is allowed: a sponsored new account can start with nothing
    if (!from || from === to || amount === 0n) continue; // paying itself, or nothing, moves nothing
    const state = stateOf(from);
    if (state) {
      const before = moved.get(from) ?? 0n;
      const has = state.balance + before;
      const left = freed ? has : has - state.held;
      const can = left > 0n ? left : 0n;
      if (amount > can) {
        const why = [freed || !state.held ? '' : `${formatClassic(state.held)} XLM is held back as reserve or for its open offers`, before === 0n ? '' : 'earlier operations of this transaction are counted'].filter(Boolean).join('; ');
        out.push({
          severity: 'danger',
          text: `Operation ${op.index + 1} sends ${formatClassic(amount)} XLM from ${from}, which can send at most ${formatClassic(can)} XLM now (balance ${formatClassic(state.balance)} XLM${why ? `; ${why}` : ''}): the transaction will fail unless more XLM arrives or is freed first.`,
        });
        break; // nothing after this operation runs
      }
    }
    moved.set(from, (moved.get(from) ?? 0n) - amount);
    if (to) moved.set(to, (moved.get(to) ?? 0n) + amount);
  }
  return out;
}

/**
 * Read everything the transaction touches and turn it into context for the Explainer, the signer
 * facts for each signing account, and the findings only this step can make.
 * `recorded` is how a transaction that is already on the ledger ended: its sequence number is then
 * used by definition, and the state read is today's, not the state when it was recorded.
 * `now` is Unix seconds, for the transaction's time limits (default: the system clock).
 *
 * Operations run in order, so what an earlier operation of the same transaction creates (an
 * account, a trustline, a trustline's authorisation) counts as there for a later one: such a case
 * is reported as a note, not as "will fail". What an earlier operation takes away again (the
 * account closed, the trustline removed, the authorisation withdrawn) counts as gone: the state
 * that matters for an operation is the last one before it.
 */
export async function checkAccounts(e: Explanation, network: Net, opts: ReadOptions & { recorded?: Recorded | undefined; now?: number }): Promise<AccountChecks> {
  const plan = planChecks(e);
  const keys = [
    ...plan.signing.map(accountKey),
    ...plan.issuers.map(accountKey),
    ...plan.others.map(accountKey),
    ...plan.destinations.flatMap((d) => [accountKey(d.address), dataKey(d.address, 'config.memo_required'), ...d.assets.filter((a) => a.issuer !== d.address).map((a) => trustlineKey(d.address, a.code, a.issuer))]),
  ];
  const { entries: got, latestLedger } = await crossCheckedState(keys, network, opts);
  const account = (g: string) => {
    const x = got.get(accountKey(g));
    return x ? decodeAccount(g, x) : undefined;
  };
  const effects = effectsOf(e);
  const onLedger = (g: string) => got.has(accountKey(g));
  /** Whether the account is there when operation `use` runs: the last step before it decides, else the ledger. */
  const existsAt = (g: string, use: number) => lastBefore(effects.accounts.get(g), use)?.on ?? onLedger(g);
  const pays = payments(e);

  const findings: Fact[] = [];
  const find = (severity: Fact['severity'], text: string) => void (findings.some((f) => f.text === text) || findings.push({ severity, text }));
  const src = baseOf(e.envelope.source);
  const ifSubmitted = opts.recorded ? ' if submitted now (it may have been closed since)' : '';
  /** A note on what an earlier operation sets up: still to come, done (a recorded transaction), or not done (a recorded one that failed). The ledger read is today's. */
  const setUp = (toCome: string, today: string, done: string, when: string) =>
    find('info', !opts.recorded ? toCome : opts.recorded === 'FAILED' ? `${today}; this transaction would have ${done} ${when}, but it failed.` : `${today}; this transaction ${done} ${when}.`);
  const signing = plan.signing.map((address): AccountChecks['signing'][number] => {
    const state = account(address);
    const signsInside = address === src || e.thresholds.some((t) => t.account === address);
    const role: SigningRole = address !== plan.fee ? 'signs' : signsInside ? 'signs and pays the fee' : 'pays the fee';
    // The transaction's source and the fee account must exist before anything runs; another
    // operation's source when each of its operations runs.
    const uses = e.operations.filter((op) => baseOf(op.source) === address).map((op) => op.index);
    const upFront = address === src || address === plan.fee;
    let createdByOp: number | undefined;
    if (!state && upFront) {
      if (address === plan.fee) find('danger', `Account ${address}, which pays the fee${signsInside ? ' and also signs inside the transaction' : ''}, does not exist on ${network}: the transaction will fail${ifSubmitted}.`);
      else find('danger', `Account ${address} does not exist on ${network}, so it cannot sign or pay: the transaction will fail${ifSubmitted}.`);
    } else {
      if (!state && uses.length && existsAt(address, uses[0]!)) {
        createdByOp = lastBefore(effects.accounts.get(address), uses[0]!)!.index;
        setUp(
          `Account ${address} does not exist yet; this transaction creates it (operation ${createdByOp + 1}) before it is first used (operation ${uses[0]! + 1}).`,
          `Account ${address} does not exist on the ledger today`,
          'created it',
          `(operation ${createdByOp + 1}) before it was first used (operation ${uses[0]! + 1})`,
        );
      }
      const bad = uses.find((i) => !existsAt(address, i));
      const closedBy = bad === undefined ? undefined : lastBefore(effects.accounts.get(address), bad);
      if (bad !== undefined && closedBy) find('danger', `Account ${address} is closed by this transaction (operation ${closedBy.index + 1}) before it is used again (operation ${bad + 1}): the transaction will fail.`);
      else if (bad !== undefined || (!state && !uses.length)) find('danger', `Account ${address} does not exist on ${network}, so it cannot sign or pay: the transaction will fail${ifSubmitted}.`);
    }
    return { address, role, state, facts: state ? signerFacts(state) : [], ...(createdByOp !== undefined ? { createdByOp } : {}) };
  });

  const srcState = src ? account(src) : undefined;
  if (srcState && !opts.recorded) findings.push(sequenceFinding(e, srcState.sequence, opts.now ?? Math.floor(Date.now() / 1000), latestLedger));
  // A recorded transaction already ran: today's balance says nothing about it.
  if (!opts.recorded)
    for (const f of shortfalls(e, (g) => {
      const x = got.get(accountKey(g));
      return x ? xlmOf(x) : undefined;
    }))
      find(f.severity, f.text);

  // Accounts that are created, and accounts that receive a closed account's XLM. For a recorded
  // transaction these say nothing: the account it created exists today because of it.
  if (!opts.recorded)
    for (const op of e.operations) {
      const d = baseOfField(op.fields.destination);
      if (!d) continue;
      if (op.type === 'createAccount' && existsAt(d, op.index)) {
        const by = lastBefore(effects.accounts.get(d), op.index);
        find('danger', `Operation ${op.index + 1} creates account ${d}, but ${by ? `an earlier operation of this transaction (operation ${by.index + 1}) already creates it` : `it already exists on ${network}`}: the transaction will fail. To send XLM to an existing account, use a payment.`);
      }
      if (op.type === 'accountMerge') {
        if (baseOf(op.source) === d) {
          find('danger', `Operation ${op.index + 1} closes account ${d} into itself, which the network rejects as malformed: the transaction will fail.`);
        } else if (!existsAt(d, op.index)) {
          const by = lastBefore(effects.accounts.get(d), op.index);
          find('danger', `Operation ${op.index + 1} closes an account and sends its XLM to ${d}, which ${by ? `this transaction closes first (operation ${by.index + 1})` : `does not exist on ${network}`}: the transaction will fail.`);
        }
      }
    }

  const accounts: AccountSnapshot[] = signing.flatMap(({ state }) => (state ? [{ address: state.address, thresholds: state.thresholds, signers: state.signers.map(({ key, weight }) => ({ key, weight })) }] : []));
  const destinations: DestinationSnapshot[] = plan.destinations.map((d) => {
    // Every payment to this account must find it there: one failing operation fails the whole transaction.
    const mine = pays.filter((p) => p.to === d.address);
    let exists = true;
    for (const p of mine) {
      if (existsAt(d.address, p.index)) continue;
      exists = false;
      const closedBy = lastBefore(effects.accounts.get(d.address), p.index);
      if (closedBy) find('danger', `Destination ${d.address} is closed by this transaction (operation ${closedBy.index + 1}) before it is paid (operation ${p.index + 1}): the payment will fail.`);
    }
    if (exists && !onLedger(d.address) && mine.length) {
      const createdBy = lastBefore(effects.accounts.get(d.address), mine[0]!.index)!;
      setUp(
        `Destination ${d.address} does not exist yet; this transaction creates it (operation ${createdBy.index + 1}) before paying it.`,
        `Destination ${d.address} does not exist on the ledger today`,
        'created it',
        `(operation ${createdBy.index + 1}) before paying it`,
      );
    }
    const memo = got.get(dataKey(d.address, 'config.memo_required'));
    const memoRequired = memo ? Buffer.from((entry(memo, 'data').data as Plain).dataValue.value).toString('utf8') === '1' : false;
    const trustlines: string[] = [];
    for (const a of d.assets) {
      const id = `${a.code}:${a.issuer}`;
      // An issuer receives its own asset without a trustline, so it counts as holding one.
      if (a.issuer === d.address) {
        trustlines.push(id);
        continue;
      }
      const tl = got.get(trustlineKey(d.address, a.code, a.issuer));
      const held = !!tl;
      const heldAuthorised = tl ? ((entry(tl, 'trustline').trustLine as Plain).flags & 1) !== 0 : false;
      const needsApproval = !!account(a.issuer)?.flags.authRequired;
      const steps = [
        ...(effects.lines.get(lineId(d.address, a)) ?? []).map((s) => ({ ...s, what: 'line' as const })),
        ...(effects.authorised.get(lineId(d.address, a)) ?? []).map((s) => ({ ...s, what: 'auth' as const })),
      ].sort((x, y) => x.index - y.index);
      let hasLine = true; // for every payment of this asset to this account
      for (const p of mine.filter((q) => q.asset && sameAsset(q.asset, a))) {
        if (!existsAt(d.address, p.index)) {
          hasLine = false; // no account: reported above and by the Explainer
          continue;
        }
        // The trustline as it is when this payment runs: the ledger's state, then each earlier step in order.
        let line = held;
        let auth = heldAuthorised;
        let opened: number | undefined; // a NEW trustline made by this transaction
        let removed: number | undefined;
        let allowed: number | undefined;
        let denied: number | undefined;
        for (const s of steps) {
          if (s.index >= p.index) break;
          if (s.what === 'line' && s.on && !line) {
            // A new trustline to an issuer that must approve each holder starts out not authorised.
            [line, auth, opened, removed, allowed, denied] = [true, !needsApproval, s.index, undefined, undefined, undefined];
          } else if (s.what === 'line' && !s.on) {
            [line, auth, opened, removed] = [false, false, undefined, s.index];
          } else if (s.what === 'auth' && line) {
            auth = s.on;
            if (s.on) [allowed, denied] = [s.index, undefined];
            else [allowed, denied] = [undefined, s.index];
          }
        }
        if (!line) {
          hasLine = false; // the Explainer reports "no trustline" from the context
          if (removed !== undefined) find('danger', `Destination ${d.address}'s trustline for ${a.code} is removed by this transaction (operation ${removed + 1}) before the payment (operation ${p.index + 1}): the payment will fail.`);
          continue;
        }
        if (opened !== undefined)
          setUp(
            `Destination ${d.address} has no trustline for ${a.code} yet; this transaction creates it (operation ${opened + 1}) before the payment.`,
            `Destination ${d.address} ${held ? 'has a' : 'has no'} trustline for ${a.code} today`,
            'created one',
            `(operation ${opened + 1}) before the payment`,
          );
        if (auth) {
          if (opened === undefined && allowed !== undefined && !heldAuthorised)
            setUp(
              `Destination ${d.address}'s trustline for ${a.code} is not authorised yet; this transaction authorises it (operation ${allowed + 1}) before the payment.`,
              `Destination ${d.address}'s trustline for ${a.code} is not authorised today`,
              'authorised it',
              `(operation ${allowed + 1}) before the payment`,
            );
        } else if (denied !== undefined)
          find('danger', `Destination ${d.address}'s trustline for ${a.code} loses its authorisation in this transaction (operation ${denied + 1}) before the payment (operation ${p.index + 1}): the payment will fail.`);
        else if (opened !== undefined)
          find('danger', `The issuer of ${a.code} must approve each holder, and this transaction does not authorise the new trustline of ${d.address} before paying into it: the payment will fail.`);
        else find('danger', `Destination ${d.address} holds a trustline for ${a.code}, but the issuer has not authorised it (or has frozen it): the payment will fail.`);
      }
      if (hasLine) trustlines.push(id);
    }
    return { address: d.address, exists, trustlines, memoRequired };
  });
  // Every classic asset the transaction names gets an entry saying whether its issuer is one this
  // tool knows (assets.ts), so the Explainer gives an unknown issuer a caution and a look-alike of
  // a known asset a danger, in whatever operation it appears.
  const assets: AssetSnapshot[] = [];
  for (const a of assetsOf(e)) {
    const issuer = account(a.issuer);
    if (!issuer) find('danger', `The issuer of ${a.code}, ${a.issuer}, does not exist on ${network}: this is not a live asset there.`);
    assets.push({ code: a.code, issuer: a.issuer, ...assetIdentity(a.code, a.issuer, network), ...(issuer ? { flags: issuer.flags, ...(issuer.homeDomain ? { homeDomain: issuer.homeDomain } : {}) } : {}) });
  }
  // The Explainer says "not verified" (ASSET_UNVERIFIED) for exactly these, so the note that says
  // what that means is given only when such a warning is shown.
  if (assets.some((a) => a.verified === false && !a.lookalikeOf)) findings.push({ severity: 'info', text: KNOWN_ISSUERS_NOTE[network] });

  return {
    network,
    servers: opts.servers ?? TX_SERVERS[network],
    context: { accounts, destinations, assets },
    signing,
    findings,
    counts: { accounts: plan.signing.length, destinations: plan.destinations.length + plan.others.length, issuers: plan.issuers.length },
    ...(latestLedger !== undefined ? { latestLedger } : {}),
  };
}
