/**
 * stellaros-explain: the Explainer on the command line, for scripts and AI agents
 * (Stellar Hacks: Full Orbit, December 2026).
 *
 * `run` is a pure function of its arguments and the three things it is handed (stdin, fetch, the
 * clock), so tests call it directly. It never signs and never submits. Transaction XDR and SEP-7
 * links are explained without any network request unless --check-accounts or --prices is given.
 *
 * Everything written to stdout or stderr goes through `visible()` line by line (or, for --json,
 * through JSON escaping), so text taken from a transaction cannot send escape sequences to the
 * terminal or add lines of its own.
 */
import { parseArgs } from 'node:util';
import { assetLabel, explain, explanationHash, ExplainError, type Explanation, type EscrowTerms, type Severity } from '@stellaros/explainer';
import {
  accountVerdict,
  tickersIn,
  checkAccounts,
  classifyInput,
  crossCheckedAccount,
  crossCheckedTransaction,
  guardedPrices,
  guardNotes,
  host,
  LookupError,
  PRICE_SERVERS,
  priceGuard,
  priceNotes,
  PriceError,
  REDSTONE_ORACLE,
  REFLECTOR_CEX_ORACLE,
  signerFacts,
  signingLine,
  asToday,
  TX_SERVERS,
  valuesIn,
  verdictFor,
  UNSAFE_TEXT, visible,
  type AccountChecks,
  type AccountState,
  type Fact,
  type Fetch,
  type Input,
  type Net,
  type OnLedger,
  type PriceGuard,
  type PriceReport,
  type ValueLine,
  type Verdict,
  type VerdictLevel,
} from '@stellaros/lookup';

export const VERSION = '0.1.0';

export const EXIT = { clear: 0, review: 1, block: 2, failed: 3 } as const;
const EXIT_FOR: Record<VerdictLevel, number> = { clear: EXIT.clear, review: EXIT.review, block: EXIT.block };

export interface RunIO {
  /** Read when there is no input argument (or it is "-"). Leave out when nothing is piped in. */
  stdin?: string | (() => Promise<string>);
  fetch: Fetch;
  /** Unix seconds, for expiry warnings. Defaults to the system clock. */
  now?: () => number;
  /** Wait between attempts when two servers are a ledger apart. Tests pass a no-op. */
  sleep?: (ms: number) => Promise<void>;
  /** Other servers than the public ones (tests). */
  servers?: readonly [string, string];
}

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

export const HELP = `stellaros-explain ${VERSION}
Read exactly what a Stellar transaction does before anyone signs it. Never signs, never submits.

Usage:
  stellaros-explain [options] [--] <input>
  echo <input> | stellaros-explain [options]

Input from somewhere you do not control: put "--" before it, or pipe it in. Everything after
"--" is the input and is never read as an option, so a hostile input such as "--version"
cannot make the command exit 0 without explaining anything. (Real input never starts with
"-": XDR is base64, a hash is hexadecimal, an account ID starts with G, a link with web+stellar:.)

Input (one of):
  transaction XDR (base64)        explained offline: no network request
  a SEP-7 link (web+stellar:tx?)  explained offline: no network request
  a transaction hash (64 hex)     goes online: read from two public servers, which must agree
  an account ID (G...)            goes online: read from two public servers, which must agree

Options:
  --network mainnet|testnet  Network of the transaction. Default: testnet. A SEP-7 link names
                             its own network (mainnet when it names none); giving a different
                             --network with such a link is an error.
  --check-accounts           Also read the accounts the transaction touches (two servers, which
                             must agree) and explain again with what was found. Goes online:
                             the servers see your IP address, the account IDs and which asset
                             each destination is checked for, but not the amounts, the memo or
                             the transaction itself.
  --prices                   Mainnet only. Also read the latest US dollar prices of XLM and of
                             Circle's USDC and EURC from two price oracles (Reflector and
                             RedStone, each through two servers, which must agree), print the
                             dollar values, and compare the exchange rates the transaction
                             fixes (path payments, offers) with the oracle rate: more than 5%
                             worse for the signer is a caution, more than 25% a danger
                             (PRICE_WORSE_THAN_MARKET). No value is printed when the two
                             oracles disagree; a value from one oracle only says so. Goes
                             online: the servers see your IP address and those asset names,
                             not the amounts, the accounts or the transaction itself. The
                             numbers are estimates from oracle prices at the time printed,
                             not quotes. For a hash, values use today's prices and the rates
                             are not checked.
  --json                     Print one JSON object on stdout instead of text.
  -h, --help                 Show this help. Only on its own: with anything else, exit code 3.
  -V, --version              Show the version. Only on its own: with anything else, exit code 3.

Offline by default: XDR and SEP-7 input make no network request unless --check-accounts or
--prices is given.
A hash or an account ID cannot be explained without the network. Servers used:
  mainnet  ${TX_SERVERS.mainnet.map(host).join(', ')}
  testnet  ${TX_SERVERS.testnet.map(host).join(', ')}
  prices   ${PRICE_SERVERS.map(host).join(', ')} (mainnet)

Exit codes:
  0  fully explained, nothing to flag
  1  fully explained, with cautions to review
  2  a danger warning, or not fully explained: do not sign
  3  could not be done: bad input, or the servers disagree or cannot be reached
Exit code 0 always means something was explained and nothing was flagged, except for --help
and --version given on their own.

A transaction hash names a transaction that is already on the ledger. The exit code keeps its
meaning for it ("would this have been safe to sign?"): 2 for a recorded account closure, say.
It does not say whether the transaction succeeded: read "On the ledger" in the text, or
onLedger.status in the JSON. A transaction that failed is never 0: it carries the caution
TX_FAILED, so it is 1, or 2 when it also has a danger warning or is not fully explained.

JSON output (--json), one object on one line:
  { "input": { "kind": "xdr" | "sep7" | "hash" | "account" },
    "network": "mainnet" | "testnet",
    "verdict": { "level": "clear" | "review" | "block", "text": "...",
                 "reasons": [ { "severity", "code", "message", "opIndex"? } ] },
    "explanation": { ... },      the Explainer's full output (transactions only)
    "explanationHash": "...",    (transactions only)
    "warnings": [ ... ],         the warnings as shown (transactions only)
    "onLedger": { "status": "SUCCESS" | "FAILED", "resultCode": "...", "ledger", "closedAt",
                  "hash", "matched", "envelopeXdr", "servers", "network" },  only for a hash
    "accountChecks": { ... },    only with --check-accounts
    "prices": {                  only with --prices
      "servers": [ ... ], "sources": [ { "name", "contract" } ],
      "status": "ok" | "sources_disagree",
      "assets": [ { "ticker", "status": "two_sources" | "one_source" | "sources_disagree" | "no_price",
                    "toleranceBp", "first"?: { "price", "decimals", "timestamp" },     Reflector
                    "second"?: { ... }, "secondUnavailable"?: "...", "differenceBp"? } ],  RedStone
      "values": [ { "where", "amount", "asset", "ticker"?, "usd"?: "2500.76", "value": "..." } ],
      "guard": { "ran": true | false, "notRun"?: "...", "compared": [ opIndex ], "notCompared": [ opIndex ],
                 "unreadable"?: [ opIndex ],    an offer price that could not be read: not checked
                 "findings": [ { "severity", "code", "opIndex", "text" } ] } },
      A price is price / 10^decimals US dollars at timestamp (Unix seconds). "usd" is present
      only when a value is shown; guard findings of severity caution or danger are also in
      verdict.reasons.
    "account": { ... } }         only for an account ID
  On exit code 3: { "error": { "code": "...", "message": "..." } }
  Large integers (amounts, sequence numbers) are decimal strings, never JSON numbers.
`;

/** A price for the JSON output: the ticker is already on the asset. */
const bare = (p: { price: bigint; decimals: number; timestamp: bigint }) => ({ price: p.price, decimals: p.decimals, timestamp: p.timestamp });

class Failure extends Error {
  constructor(
    readonly code: 'USAGE' | 'BAD_INPUT' | 'LOOKUP_FAILED',
    message: string,
  ) {
    super(message);
  }
}

// ---- output helpers -----------------------------------------------------------------------------

/** Text for a terminal: each line is neutralised on its own, so a value can never start a new line. */
const text = (lines: string[]) => lines.map((l) => visible(l)).join('\n') + '\n';

/**
 * One line of JSON that is safe to print. JSON.stringify already escapes the control characters
 * below U+0020 (Escape and new line among them); the rest that `visible` treats as unsafe are
 * escaped here as \\uXXXX, which a JSON parser reads back as the same string.
 */
export function safeJson(value: unknown): string {
  const json = JSON.stringify(value, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v));
  return json.replace(new RegExp(UNSAFE_TEXT, 'gu'), (c) => [...Array(c.length).keys()].map((i) => `\\u${c.charCodeAt(i).toString(16).padStart(4, '0')}`).join(''));
}

const LABEL: Record<Severity, string> = { danger: 'DANGER', caution: 'CHECK', info: 'NOTE' };
const factLines = (facts: readonly Fact[], indent = '  ') => facts.map((f) => `${indent}[${LABEL[f.severity]}] ${f.text}`);
const utc = (unixSeconds: number) => `${new Date(unixSeconds * 1000).toISOString().slice(0, 19).replace('T', ' ')} UTC`;

/** Free text from the transaction, in quotes (quotes and backslashes inside it escaped), so that it cannot pass for a decoded fact on the same line. */
const quoted = (s: string) => `"${visible(s.replace(/[\\"]/g, (c) => `\\${c}`))}"`;

/** Escrow terms as text lines, indented to fit under an operation summary. */
const escrowLines = (t: EscrowTerms): string[] => {
  const lines: string[] = [];
  const p = (s: string) => lines.push(`     ${visible(s)}`);
  p(`Escrow: ${quoted(t.title)} (${t.kind} escrow, ${t.version})`);
  if (t.state.length) p(`State: already ${t.state.join(' and ')}`);
  p(`Engagement ID: ${quoted(t.engagementId)}`);
  if (t.description) p(`Description: ${quoted(t.description)}`);
  if (t.total !== undefined) p(t.kind === 'single-release' ? `Amount: ${t.total}` : `Total of the milestones: ${t.total}`);
  p(`Token: ${t.tokenName ? `${t.tokenName}, contract ${t.token}` : `contract ${t.token} (not named offline: amounts are in its smallest unit)`}`);
  if (t.roles.receiver) p(`Receiver: ${t.roles.receiver}`);
  p(`${t.roles.approvers.length === 1 ? 'Approver' : 'Approvers'}: ${t.roles.approvers.length ? t.roles.approvers.join(', ') : 'none'}`);
  p(`${t.roles.serviceProviders.length === 1 ? 'Service provider' : 'Service providers'}: ${t.roles.serviceProviders.length ? t.roles.serviceProviders.join(', ') : 'none'}`);
  p(`${t.roles.releaseSigners.length === 1 ? 'Release signer' : 'Release signers (any one can release)'}: ${t.roles.releaseSigners.length ? t.roles.releaseSigners.join(', ') : 'none'}`);
  p(`${t.roles.disputeResolvers.length === 1 ? 'Dispute resolver (decides disputed payouts)' : 'Dispute resolvers (any one decides disputed payouts)'}: ${t.roles.disputeResolvers.length ? t.roles.disputeResolvers.join(', ') : 'none'}`);
  p(`${t.version === 'v1' ? 'Platform (can change the terms)' : 'Platform'}: ${t.roles.platform}`);
  p(`Platform fee: ${t.platformFee}`);
  if (t.roles.admin) p(`Admin (can change the terms and milestones): ${t.roles.admin}`);
  if (t.roles.observers && t.roles.observers.length) p(`Observers: ${t.roles.observers.join(', ')}`);
  if (t.milestonesKept) p('Milestones stay as stored: this call cannot change them');
  t.milestones.forEach((m, i) => {
    const parts: string[] = [];
    parts.push(quoted(m.description));
    if (m.amount && m.receiver) parts.push(`${m.amount} to ${m.receiver}`);
    if (m.approvalsNeeded !== undefined) parts.push(`needs ${m.approvalsNeeded} of ${t.roles.approvers.length} approvals`);
    if (m.state.length) parts.push(`already ${m.state.join(' and ')}`);
    p(`Milestone #${i}: ${parts.join(' · ')}`);
  });
  if (t.receiverMemo) p(`Receiver memo: ${visible(String(t.receiverMemo))} (recorded only: the escrow's payments carry no memo)`);
  return lines;
};

interface Priced {
  report: PriceReport;
  guard: PriceGuard;
  values: ValueLine[];
}

function transactionText(e: Explanation, v: ReturnType<typeof verdictFor>, input: Input, onLedger: OnLedger | undefined, checks: AccountChecks | undefined, priced: Priced | undefined): string[] {
  const out: string[] = [];
  out.push(`VERDICT: ${v.level.toUpperCase()} - ${v.text}`);
  out.push(`Network: ${e.network}`);
  out.push(
    input.kind === 'hash'
      ? 'Input: transaction hash (looked up on two servers)'
      : `Input: ${input.kind === 'sep7' ? 'SEP-7 link' : 'transaction XDR'} (${checks || priced ? `explained from its bytes; ${[checks ? 'the account checks' : '', priced ? 'the prices' : ''].filter(Boolean).join(' and ')} went online` : 'explained offline: no network request was made'})`,
  );
  if (onLedger) {
    out.push('', 'On the ledger');
    out.push(`  Result: ${onLedger.status === 'SUCCESS' ? `succeeded (${onLedger.resultCode})` : `failed (${onLedger.resultCode}): nothing it does below took effect, apart from the fee`}`);
    out.push(`  Ledger: ${onLedger.ledger}, closed ${utc(onLedger.closedAt)}`);
    out.push(`  Hash: ${onLedger.matched === 'transaction' ? onLedger.hash : `${onLedger.hash} (the transaction inside the fee-bump shown below)`}`);
    out.push(`  Checked: ${onLedger.servers.map(host).join(' and ')} returned the same bytes, result and ledger, and the bytes hash to the hash asked for.`);
  }

  out.push('', 'Warnings');
  if (!v.warnings.length) out.push('  None.');
  for (const w of v.warnings) out.push(`  [${LABEL[w.severity]}] ${w.opIndex !== undefined ? `(operation ${w.opIndex + 1}) ` : ''}${w.message} [${w.code}]`);

  out.push('', 'What it does');
  for (const op of e.operations) {
    out.push(`  ${op.index + 1}. ${op.summary}`);
    out.push(`     ${op.threshold} threshold${op.fullyExplained ? '' : ' · PARTIALLY EXPLAINED'}`);
    if (op.fields.escrow) out.push(...escrowLines(op.fields.escrow as EscrowTerms));
    if (Array.isArray(op.fields.auth) && op.fields.auth.length) out.push('     The authorisation entries of this call are listed in the --json output.');
  }

  out.push('', 'Who must sign');
  for (const t of e.thresholds) {
    // With account checks: the weight this account needs, and what the signatures already attached add up to.
    const need = t.weightNeeded === undefined ? undefined : Math.max(1, t.weightNeeded);
    const weights = need === undefined || t.via === 'soroban_auth' ? '' : `: needs weight ${need}; signatures attached weigh ${t.weightPresent ?? 0} (${(t.weightPresent ?? 0) >= need ? 'enough' : 'not enough yet'})`;
    out.push(`  ${t.account}: ${t.required} threshold${t.via === 'soroban_auth' ? ' (signs a contract authorisation entry)' : ''}${weights}`);
  }

  out.push('', 'Transaction');
  out.push(`  Hash: ${e.txHash}`);
  out.push(`  Type: ${e.envelope.kind === 'fee_bump' ? 'fee-bump (another account pays the fee)' : 'transaction'}`);
  out.push(`  Source account: ${e.envelope.source.address}`);
  if (e.envelope.feeSource) out.push(`  Fee paid by: ${e.envelope.feeSource.address}`);
  out.push(`  Maximum fee: ${e.envelope.maxFee.xlm} XLM`);
  out.push(`  Sequence number: ${e.envelope.sequence}`);
  out.push(`  Memo: ${e.envelope.memo.type === 'none' ? 'none' : `${e.envelope.memo.type}: ${e.envelope.memo.value}`}`);
  if (e.envelope.preconditions.minTime) out.push(`  Not valid before: ${e.envelope.preconditions.minTime}`);
  out.push(`  Valid until: ${e.envelope.preconditions.maxTime ?? 'never expires'}`);
  if (e.envelope.preconditions.minSeqNum) out.push(`  Minimum account sequence: ${e.envelope.preconditions.minSeqNum}`);
  out.push(`  Signatures attached: ${e.envelope.signatureCount}`);
  out.push(`  Explanation hash: ${explanationHash(e)}`);

  if (checks) {
    out.push('', 'Account checks');
    out.push(
      `  Read just now from ${checks.servers.map(host).join(' and ')}, which returned the same state: ${checks.counts.accounts} signing account(s), ${checks.counts.destinations} destination(s), ${checks.counts.issuers} asset issuer(s). The Explainer's warnings above use this state; the findings below are from the account checks.${onLedger ? ' This is the state today, not when the transaction was recorded.' : ''}`,
    );
    // For a recorded transaction every finding is about today, and says so.
    out.push(...factLines(onLedger ? checks.findings.map(asToday) : checks.findings));
    for (const a of checks.signing) {
      out.push(`  ${a.address}`);
      out.push(`    ${signingLine(a, checks.network, onLedger?.status)}`);
      out.push(...factLines(a.facts, '    '));
    }
  } else if (input.kind !== 'hash') out.push('', 'Account checks: not run (add --check-accounts; it goes online).');

  if (priced) {
    out.push('', 'US dollar values');
    for (const f of priced.guard.findings) out.push(`  [${LABEL[f.severity]}] (operation ${f.opIndex + 1}) ${f.text} [${f.code}]`);
    for (const a of priced.values) out.push(`  ${a.where}: ${a.amount} ${assetLabel(a.asset)}: ${a.value}`);
    for (const line of [...priceNotes(priced.report), ...guardNotes(priced.guard)]) out.push(`  ${line}`);
  }
  return out;
}

function accountText(address: string, net: Net, servers: readonly [string, string], a: AccountState | undefined, facts: Fact[], v: Verdict): string[] {
  const out = [`VERDICT: ${v.level.toUpperCase()} - ${v.text}`, `Network: ${net}`, 'Input: account ID (looked up on two servers)', '', 'Account'];
  out.push(`  Account: ${address}`);
  out.push(`  Checked: ${servers.map(host).join(' and ')} returned the same state.`);
  if (!a) {
    out.push(`  Exists: no: there is no such account on ${net}. A payment to it fails; "create account" with XLM creates it.`);
    return out;
  }
  out.push(`  Balance: ${a.balance} XLM`);
  out.push(`  Sequence number: ${a.sequence.toString()}`);
  if (a.homeDomain) out.push(`  Home domain (its own claim, not verified): ${a.homeDomain}`);
  const can = [a.flags.authRequired && 'must approve each holder', a.flags.authRevocable && 'can freeze holders', a.flags.authClawbackEnabled && 'can claw back', a.flags.authImmutable && 'these settings can never change'].filter(Boolean);
  out.push(`  For assets it issues: ${can.length ? can.join('; ') : 'no special powers over holders'}`);
  out.push('', 'Who can sign');
  out.push(`  Thresholds: low ${a.thresholds.low}, medium ${a.thresholds.medium}, high ${a.thresholds.high}`);
  for (const k of a.signers) out.push(`  ${k.master ? "The account's own key" : k.kind === 'ed25519' ? 'Signer' : `Signer (${k.kind.replace('_', ' ')})`}: ${k.key} · weight ${k.weight}`);
  out.push('', 'What that means', ...factLines(facts));
  return out;
}

// ---- the command --------------------------------------------------------------------------------

async function inputText(positionals: string[], io: RunIO): Promise<string> {
  if (positionals.length > 1) throw new Failure('USAGE', 'Give one input: transaction XDR, a SEP-7 link, a transaction hash or an account ID.');
  const arg = positionals[0];
  if (arg !== undefined && arg !== '-') return arg;
  const piped = typeof io.stdin === 'function' ? await io.stdin() : io.stdin;
  if (piped === undefined || piped.trim() === '') throw new Failure('USAGE', 'No input. Give transaction XDR, a SEP-7 link, a transaction hash or an account ID as the argument, or pipe it in. See --help.');
  return piped;
}

export async function run(argv: string[], io: RunIO): Promise<RunResult> {
  let json = false;
  try {
    let args;
    try {
      args = parseArgs({
        args: argv,
        allowPositionals: true,
        strict: true,
        options: { network: { type: 'string' }, json: { type: 'boolean' }, 'check-accounts': { type: 'boolean' }, prices: { type: 'boolean' }, help: { type: 'boolean', short: 'h' }, version: { type: 'boolean', short: 'V' } },
      });
    } catch (err) {
      json = argv.includes('--json');
      throw new Failure('USAGE', `${(err as Error).message.split('\n')[0]} See --help.`);
    }
    const o = args.values;
    json = !!o.json;
    // Help and version are the only ways to exit 0 without explaining anything, so they count only
    // when they are the whole command line: next to an input or another option they are an error.
    if (o.help || o.version) {
      if (argv.length !== 1) throw new Failure('USAGE', '--help and --version must be given on their own. See --help.');
      return { code: 0, stdout: o.help ? HELP : `${VERSION}\n`, stderr: '' };
    }
    if (o.network !== undefined && o.network !== 'mainnet' && o.network !== 'testnet') throw new Failure('USAGE', '--network must be mainnet or testnet.');
    const selected: Net = o.network ?? 'testnet';

    let input: Input;
    try {
      input = classifyInput(await inputText(args.positionals, io), selected);
    } catch (err) {
      if (err instanceof Failure) throw err;
      throw new Failure('BAD_INPUT', (err as Error).message);
    }
    const now = io.now ? io.now() : Math.floor(Date.now() / 1000);
    const read = () => ({ fetch: io.fetch, signal: AbortSignal.timeout(25_000), ...(io.servers ? { servers: io.servers } : {}), ...(io.sleep ? { sleep: io.sleep } : {}) });
    const online = async <T>(what: string, f: () => Promise<T>): Promise<T> => {
      try {
        return await f();
      } catch (err) {
        throw new Failure('LOOKUP_FAILED', err instanceof LookupError ? err.message : `${what}: the servers could not be reached.`);
      }
    };
    const done = (v: Verdict, body: Record<string, unknown>, lines: () => string[]): RunResult => ({
      code: EXIT_FOR[v.level],
      stdout: json ? `${safeJson({ input: { kind: input.kind }, ...body })}\n` : text(lines()),
      stderr: '',
    });

    const mainnetOnly = (net: string) => {
      if (o.prices && net !== 'mainnet') throw new Failure('BAD_INPUT', `--prices works on mainnet only (this is ${net}): testnet tokens have no market price. Nothing is explained.`);
    };
    if (input.kind === 'account') {
      if (o.prices) throw new Failure('USAGE', '--prices is for a transaction, not for an account ID. See --help.');
      const { address } = input;
      const servers = io.servers ?? TX_SERVERS[selected];
      const state = await online(`Could not look up that account on ${selected}`, () => crossCheckedAccount(address, selected, read()));
      const facts = state ? signerFacts(state) : [];
      const v = accountVerdict(state, facts);
      return done(v, { network: selected, verdict: v, account: { address, exists: !!state, ...(state ? { state } : {}), facts, servers } }, () => accountText(address, selected, servers, state, facts, v));
    }

    let xdr: string;
    let network: Net;
    let onLedger: OnLedger | undefined;
    if (input.kind === 'hash') {
      const { hash } = input;
      network = selected;
      mainnetOnly(network);
      onLedger = await online(`Could not look up that hash on ${selected}`, () => crossCheckedTransaction(hash, selected, read()));
      xdr = onLedger.envelopeXdr;
    } else {
      if (input.network !== 'mainnet' && input.network !== 'testnet') throw new Failure('BAD_INPUT', 'Only mainnet and testnet transactions are supported.');
      if (input.kind === 'sep7' && o.network !== undefined && o.network !== input.network) throw new Failure('BAD_INPUT', `The SEP-7 link is for ${input.network}, but --network says ${o.network}. Nothing is explained.`);
      network = input.network;
      mainnetOnly(network);
      xdr = input.xdr;
    }

    const explainWith = (context: Parameters<typeof explain>[0]['context']) => {
      try {
        return explain({ xdr, network, context: { ...context, now } });
      } catch (err) {
        if (err instanceof ExplainError) throw new Failure('BAD_INPUT', `Could not read that transaction for ${network}: ${err.message}`);
        throw err;
      }
    };
    let e = explainWith({});
    let checks: AccountChecks | undefined;
    if (o['check-accounts']) {
      const first = e;
      checks = await online(`Could not check the accounts on ${network}`, () => checkAccounts(first, network, { ...read(), recorded: onLedger?.status, now }));
      e = explainWith(checks.context);
    }
    let priced: Priced | undefined;
    if (o.prices) {
      const tickers = tickersIn(e); // both sides of every rate, not only the assets that have an amount
      // The maximum fee is in XLM, so there is always at least XLM to price.
      let report: PriceReport;
      try {
        report = await guardedPrices(tickers, { fetch: io.fetch, now: BigInt(now), signal: AbortSignal.timeout(25_000), ...(io.servers ? { servers: io.servers } : {}) });
      } catch (err) {
        throw new Failure('LOOKUP_FAILED', `No US dollar values: ${err instanceof PriceError ? err.message : 'the servers could not be reached.'}`);
      }
      priced = { report, guard: priceGuard(e, report, { recorded: !!onLedger }), values: valuesIn(e, report) };
    }
    const v = verdictFor(e, { ...(onLedger ? { onLedger } : {}), ...(checks ? { checks } : {}), ...(priced ? { prices: priced.guard } : {}) });
    const { warnings, ...verdict } = v;
    return done(
      v,
      {
        network,
        verdict,
        explanation: e,
        explanationHash: explanationHash(e),
        warnings,
        ...(onLedger ? { onLedger } : {}),
        ...(checks ? { accountChecks: { servers: checks.servers, counts: checks.counts, ...(checks.latestLedger !== undefined ? { latestLedger: checks.latestLedger } : {}), findings: checks.findings, signing: checks.signing } } : {}),
        ...(priced
          ? {
              prices: {
                servers: priced.report.servers,
                sources: [
                  { name: 'Reflector', contract: REFLECTOR_CEX_ORACLE },
                  { name: 'RedStone', contract: REDSTONE_ORACLE },
                ],
                status: priced.report.disagree ? 'sources_disagree' : 'ok',
                assets: priced.report.assets.map(({ first, second, ...rest }) => ({ ...rest, ...(first ? { first: bare(first) } : {}), ...(second ? { second: bare(second) } : {}) })),
                values: priced.values.map(({ cents, ...a }) => ({ ...a, ...(cents !== undefined ? { usd: `${cents / 100n}.${(cents % 100n).toString().padStart(2, '0')}` } : {}) })),
                guard: priced.guard,
              },
            }
          : {}),
      },
      () => transactionText(e, v, input, onLedger, checks, priced),
    );
  } catch (err) {
    const f = err instanceof Failure ? err : new Failure('BAD_INPUT', `Unexpected error: ${(err as Error).message}`);
    return { code: EXIT.failed, stdout: json ? `${safeJson({ error: { code: f.code, message: f.message } })}\n` : '', stderr: text([`stellaros-explain: ${f.message}`, 'Nothing was explained (exit code 3).']) };
  }
}
