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
 * exist, does it hold a trustline for the asset, does it require a memo) and each asset's issuer
 * (can it freeze or claw back). The servers see the visitor's IP address and those account IDs,
 * never the transaction. The state is then handed to the Explainer as context, so its tested
 * warnings apply, and the signer setup is described with the vault rules (packages/policy).
 */
import { Asset, Keypair, SignerKey, StrKey, xdr } from '@stellar/stellar-sdk';
import { formatClassic } from '@stellaros/money';
import type { AccountSnapshot, AddressView, AssetSnapshot, AssetView, DestinationSnapshot, ExplainContext, Explanation } from '@stellaros/explainer';
import { checkSignerConfig, type SignerConfig, type SignerKind } from '@stellaros/policy';
import { LookupError, rpc, TX_SERVERS } from './lookup.js';
import { host, type Fetch } from './prices.js';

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

async function entriesFrom(fetchFn: Fetch, server: string, keys: string[], signal?: AbortSignal): Promise<Map<string, string>> {
  const r = await rpc(fetchFn, server, 'getLedgerEntries', { keys }, signal);
  if (!Array.isArray(r.entries)) throw new LookupError(`${host(server)} returned no list of entries.`);
  const out = new Map<string, string>();
  for (const e of r.entries as { key?: unknown; xdr?: unknown }[]) {
    if (typeof e.key !== 'string' || typeof e.xdr !== 'string' || !keys.includes(e.key)) throw new LookupError(`${host(server)} returned an entry that was not asked for.`);
    out.set(e.key, e.xdr);
  }
  return out;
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
  const [a, b] = opts.servers ?? TX_SERVERS[network];
  if (a === b) throw new LookupError('Two different servers are needed.');
  const unique = [...new Set(keys)];
  if (unique.length === 0) return new Map();
  if (unique.length > MAX_KEYS) throw new LookupError(`This transaction touches too many accounts to check at once (${unique.length} entries, at most ${MAX_KEYS}).`);
  const sleep = opts.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) await sleep(1500);
    const [ra, rb] = await Promise.all([entriesFrom(opts.fetch, a, unique, opts.signal), entriesFrom(opts.fetch, b, unique, opts.signal)]);
    if (same(ra, rb)) return ra;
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
 */
export function signerFacts(s: AccountState): Fact[] {
  const facts: Fact[] = [];
  const weights = s.signers.map((x) => x.weight);
  const total = weights.reduce((x, y) => x + y, 0);
  const medium = effective(s.thresholds.medium);
  const high = effective(s.thresholds.high);
  const names = (keys: AccountState['signers']) => keys.map((k) => (k.master ? `${short(k.key)} (the account's own key)` : short(k.key))).join(', ');

  if (s.signers.length === 0) {
    facts.push({ severity: 'caution', text: 'No key has any weight: nobody can sign for this account. It is locked for good, which is sometimes done on purpose (for example a retired issuer).' });
    return facts;
  }
  if (s.signers.length === 1) {
    const only = s.signers[0]!;
    if (only.weight >= high) facts.push({ severity: 'info', text: `One key controls everything: ${names([only])}. Whoever holds it can pay, change the signers and close the account alone, and losing it loses the account.` });
  }

  const describe = (what: string, need: number, alone: string, canNot: string) => {
    const solo = s.signers.filter((k) => k.weight >= need);
    const n = fewest(weights, need);
    if (n === undefined) facts.push({ severity: 'caution', text: `${canNot}: all keys together weigh ${total}, below the ${need} needed.` });
    else if (s.signers.length === 1) return; // said above
    else if (solo.length === s.signers.length) facts.push({ severity: 'info', text: `Any one of the ${s.signers.length} keys can ${alone} alone.` });
    else if (solo.length) facts.push({ severity: 'info', text: `${solo.length === 1 ? 'One key' : `${solo.length} keys`} can ${alone} alone: ${names(solo)}.` });
    else facts.push({ severity: 'info', text: `No single key can ${alone}: ${what} need at least ${n} signatures (weight ${need} of ${total}).` });
  };
  describe('payments', medium, 'pay', 'This account cannot pay');
  describe('signer changes', high, 'change the signers or close the account', 'Nobody can change the signers of this account');

  // The vault rules' lockout check (C1), on what the chain shows. Each key counts as its own person.
  const cfg: SignerConfig = {
    master: { key: s.address, weight: s.signers.find((k) => k.master)?.weight ?? 0 },
    signers: s.signers.filter((k) => !k.master).map((k) => ({ key: k.key, weight: k.weight, role: 'owner', device: 'external_wallet', kind: k.kind, personId: k.key })),
    thresholds: { low: effective(s.thresholds.low), medium, high },
    createdByStellarOS: false,
  };
  const c1 = checkSignerConfig(cfg, { ownerApprovedNonEd25519: true }).findings.find((f) => f.rule === 'C1');
  if (c1 && s.signers.length > 1 && total >= high)
    facts.push({ severity: 'caution', text: `One lost key could lock this account's signer setup: without its heaviest key, the rest weigh ${total - Math.max(...weights)}, below the ${high} needed to change signers.` });
  else if (!c1 && s.signers.length > 1) facts.push({ severity: 'info', text: 'Losing any one key still leaves the others able to change the signers.' });

  const odd = s.signers.filter((k) => k.kind !== 'ed25519');
  if (odd.length)
    facts.push({ severity: 'caution', text: `${odd.length === 1 ? 'One signer is' : `${odd.length} signers are`} not an ordinary key but a pre-authorised transaction, a hash or a signed payload (${odd.map((k) => short(k.key)).join(', ')}): something prepared in advance can act for this account.` });
  if (!(s.thresholds.low <= s.thresholds.medium && s.thresholds.medium <= s.thresholds.high))
    facts.push({ severity: 'caution', text: `Unusual thresholds: low ${s.thresholds.low}, medium ${s.thresholds.medium}, high ${s.thresholds.high} are not in rising order, so a less sensitive action needs more weight than a more sensitive one.` });
  return facts;
}

// ---- checks for a transaction -------------------------------------------------------------------

const isAccount = (g: unknown): g is string => typeof g === 'string' && StrKey.isValidEd25519PublicKey(g);
const baseOf = (a: AddressView): string | undefined => (a.kind === 'account' ? a.address : a.kind === 'muxed' ? a.baseAccount : undefined);
const isAddressView = (v: unknown): v is AddressView => !!v && typeof v === 'object' && typeof (v as AddressView).address === 'string' && typeof (v as AddressView).kind === 'string';
const isClassic = (v: unknown): v is AssetView & { kind: 'classic'; issuer: string } =>
  !!v && typeof v === 'object' && (v as AssetView).kind === 'classic' && typeof (v as { code?: unknown }).code === 'string' && isAccount((v as { issuer?: unknown }).issuer);

/** What to read for a transaction. Exported for tests. */
export function planChecks(e: Explanation): { signing: string[]; destinations: { address: string; assets: { code: string; issuer: string }[] }[]; issuers: string[] } {
  const signing = new Set<string>();
  for (const t of e.thresholds) if (isAccount(t.account)) signing.add(t.account);
  const src = baseOf(e.envelope.source);
  if (src) signing.add(src);
  const dests = new Map<string, Map<string, { code: string; issuer: string }>>();
  const issuers = new Set<string>();
  for (const op of e.operations) {
    for (const v of Object.values(op.fields)) for (const a of Array.isArray(v) ? v : [v]) if (isClassic(a)) issuers.add(a.issuer);
    const d = op.fields.destination;
    const to = isAddressView(d) ? baseOf(d) : undefined;
    if (!to || !['payment', 'pathPaymentStrictReceive', 'pathPaymentStrictSend'].includes(op.type)) continue;
    const assets = dests.get(to) ?? new Map();
    const paid = op.type === 'payment' ? op.fields.asset : op.fields.destAsset;
    if (isClassic(paid)) assets.set(`${paid.code}:${paid.issuer}`, { code: paid.code, issuer: paid.issuer });
    dests.set(to, assets);
  }
  return { signing: [...signing], destinations: [...dests].map(([address, assets]) => ({ address, assets: [...assets.values()] })), issuers: [...issuers] };
}

export interface AccountChecks {
  network: Net;
  servers: readonly [string, string];
  /** Hand this to explain() to get the Explainer's own warnings for the state found. */
  context: ExplainContext;
  /** Each signing account, in the order the transaction uses them; `state` is undefined when it does not exist. */
  signing: { address: string; state: AccountState | undefined; facts: Fact[] }[];
  /** Findings that are not Explainer warnings: missing accounts and the sequence number. */
  findings: Fact[];
  counts: { accounts: number; destinations: number; issuers: number };
}

/**
 * Read everything the transaction touches and turn it into context for the Explainer, the signer
 * facts for each signing account, and the findings only this step can make.
 * `recorded` is true for a transaction that is already on the ledger: its sequence number is then
 * used by definition, and the state read is today's, not the state when it was recorded.
 */
export async function checkAccounts(e: Explanation, network: Net, opts: ReadOptions & { recorded?: boolean }): Promise<AccountChecks> {
  const plan = planChecks(e);
  const keys = [
    ...plan.signing.map(accountKey),
    ...plan.issuers.map(accountKey),
    ...plan.destinations.flatMap((d) => [accountKey(d.address), dataKey(d.address, 'config.memo_required'), ...d.assets.filter((a) => a.issuer !== d.address).map((a) => trustlineKey(d.address, a.code, a.issuer))]),
  ];
  const got = await crossCheckedEntries(keys, network, opts);
  const account = (g: string) => {
    const x = got.get(accountKey(g));
    return x ? decodeAccount(g, x) : undefined;
  };

  const findings: Fact[] = [];
  const signing = plan.signing.map((address) => {
    const state = account(address);
    if (!state) findings.push({ severity: 'danger', text: `Account ${address} does not exist on ${network}, so it cannot sign or pay: the transaction will fail${opts.recorded ? ' if submitted now (it may have been closed since)' : ''}.` });
    return { address, state, facts: state ? signerFacts(state) : [] };
  });

  const src = baseOf(e.envelope.source);
  const srcState = src ? account(src) : undefined;
  if (srcState && !opts.recorded && !e.envelope.preconditions.minSeqNum) {
    const seq = BigInt(e.envelope.sequence);
    if (seq <= srcState.sequence) findings.push({ severity: 'danger', text: `Sequence number ${seq} is already used: the account is at ${srcState.sequence}. This transaction can no longer be submitted (it may already have been).` });
    else if (seq > srcState.sequence + 1n)
      findings.push({ severity: 'caution', text: `Not valid yet: the account is at sequence ${srcState.sequence} and this transaction has ${seq}, so ${seq - srcState.sequence - 1n} other transaction(s) from this account must go first.` });
    else findings.push({ severity: 'info', text: `Sequence number ${seq} is the next one for the source account: it can be submitted now, once it has the signatures.` });
  }

  const accounts: AccountSnapshot[] = signing.flatMap(({ state }) => (state ? [{ address: state.address, thresholds: state.thresholds, signers: state.signers.map(({ key, weight }) => ({ key, weight })) }] : []));
  const destinations: DestinationSnapshot[] = plan.destinations.map((d) => {
    const exists = got.has(accountKey(d.address));
    const memo = got.get(dataKey(d.address, 'config.memo_required'));
    const memoRequired = memo ? Buffer.from((entry(memo, 'data').data as Plain).dataValue.value).toString('utf8') === '1' : false;
    // An issuer receives its own asset without a trustline, so it counts as holding one.
    const holds = (a: { code: string; issuer: string }) => a.issuer === d.address || got.has(trustlineKey(d.address, a.code, a.issuer));
    for (const a of d.assets) {
      const tl = a.issuer === d.address ? undefined : got.get(trustlineKey(d.address, a.code, a.issuer));
      if (tl && ((entry(tl, 'trustline').trustLine as Plain).flags & 1) === 0)
        findings.push({ severity: 'danger', text: `Destination ${d.address} holds a trustline for ${a.code}, but the issuer has not authorised it (or has frozen it): the payment will fail.` });
    }
    return { address: d.address, exists, trustlines: d.assets.filter(holds).map((a) => `${a.code}:${a.issuer}`), memoRequired };
  });
  // Every classic asset gets an entry, so the Explainer never reports one as "not in the registry".
  const assets: AssetSnapshot[] = [];
  for (const op of e.operations)
    for (const v of Object.values(op.fields))
      for (const a of Array.isArray(v) ? v : [v])
        if (isClassic(a) && !assets.some((x) => x.code === a.code && x.issuer === a.issuer)) {
          const issuer = account(a.issuer);
          if (!issuer) findings.push({ severity: 'danger', text: `The issuer of ${a.code}, ${a.issuer}, does not exist on ${network}: this is not a live asset there.` });
          assets.push({ code: a.code, issuer: a.issuer, ...(issuer ? { flags: issuer.flags, ...(issuer.homeDomain ? { homeDomain: issuer.homeDomain } : {}) } : {}) });
        }

  return {
    network,
    servers: opts.servers ?? TX_SERVERS[network],
    context: { accounts, destinations, assets },
    signing,
    findings,
    counts: { accounts: plan.signing.length, destinations: plan.destinations.length, issuers: plan.issuers.length },
  };
}
