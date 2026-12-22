/**
 * Fully client-side Explainer for static hosting (e.g. Vercel). The transaction is decoded in the
 * visitor's browser by the open-source Explainer; pasted XDR and SEP-7 links are sent to no server.
 * The page goes online in these cases only, each the visitor's own choice (two public RPC servers
 * that must agree, except the last):
 *   - a pasted transaction hash is looked up (packages/lookup): the servers see the hash;
 *   - a pasted account ID is looked up: the servers see the account ID;
 *   - "Check the accounts" reads the accounts a transaction touches: the servers see the account
 *     IDs and which asset each destination is checked for, not the amounts, memo or transaction;
 *   - "Show US dollar values" reads two price oracles (packages/lookup, prices.ts) and checks the
 *     exchange rates the transaction fixes: the servers see the asset names;
 *   - the "recorded on testnet a few seconds ago" link asks one testnet server for a recent hash.
 * Untrusted values (memos, asset codes, data entries) are only ever inserted as text.
 */
import { assetLabel, explain, explanationHash, type AuthEntryView, type EscrowTerms, type Explanation, type InvocationView, type NetworkName } from '@stellaros/explainer';
import { tickersIn, guardedPrices, guardNotes, priceGuard, priceNotes, valuesIn, PRICE_SERVERS, PriceError, host, type Fetch, type PriceReport, checkAccounts, classifyInput, crossCheckedAccount, crossCheckedTransaction, isLookupNetwork, LookupError, recentTransactionHash, signerFacts, signingLine, asToday, TX_SERVERS, UNSAFE_TEXT, verdictFor, visible, type AccountChecks, type AccountState, type Fact, type Input, type Net, type OnLedger } from '@stellaros/lookup';

const $ = (id: string) => document.getElementById(id)!;
/**
 * Every piece of text the page shows goes through `visible` here, whoever wrote it: a memo, a data
 * entry name or a home domain set by an operation can hold characters that show as nothing or that
 * reverse the reading order of the line. Doing it in the one place that makes text nodes means a new
 * line of output cannot forget it. Applying it twice changes nothing.
 */
function el(tag: string, attrs: Record<string, string> = {}, ...kids: (Node | string)[]): HTMLElement {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) k === 'class' ? (n.className = v) : n.setAttribute(k, v);
  for (const k of kids) n.append(k instanceof Node ? k : document.createTextNode(visible(k)));
  return n;
}
/** Text put straight into an element that is already on the page (the verdict, an error, a status line). */
const setText = (n: HTMLElement, s: string) => void (n.textContent = visible(s));
/**
 * The explanation as indented JSON. JSON.stringify escapes the control characters inside strings;
 * the others `visible` treats as unsafe are written as \uXXXX here, which a JSON parser reads back
 * as the same string. The line breaks of the indentation itself stay.
 */
const rawJson = (value: unknown) =>
  JSON.stringify(value, null, 2).replace(new RegExp(UNSAFE_TEXT, 'gu'), (ch) => (ch === '\n' ? ch : [...Array(ch.length).keys()].map((i) => `\\u${ch.charCodeAt(i).toString(16).padStart(4, '0')}`).join('')));

/** What the page is showing: the bytes, their network, and what was looked up for them. */
interface Shown {
  xdr: string;
  network: NetworkName;
  onLedger?: OnLedger;
  checks?: AccountChecks;
  /** The prices read for this transaction, once the visitor asked for US dollar values. */
  prices?: PriceReport;
}

function render(e: Explanation, src: Shown) {
  const { onLedger } = src;
  $('account-result').hidden = true;
  $('error').hidden = true; // an explanation is on screen: no earlier error may stay next to it
  ledger(onLedger);
  // The verdict is computed by the same function the command line uses (packages/lookup/src/verdict.ts).
  // With prices, the exchange-rate check adds its findings; they are listed with the US dollar values.
  const guard = src.prices ? priceGuard(e, src.prices, { recorded: !!onLedger }) : undefined;
  const v = verdictFor(e, { ...(onLedger ? { onLedger } : {}), ...(src.checks ? { checks: src.checks } : {}), ...(guard ? { prices: guard } : {}) });
  const shownWarnings = v.warnings;
  const verdict = $('verdict');
  verdict.className = `verdict ${v.level}`;
  setText(verdict, v.text);

  const warnings = $('warnings');
  warnings.replaceChildren();
  if (!shownWarnings.length) warnings.append(el('p', { class: 'hint' }, 'None.'));
  for (const w of shownWarnings)
    warnings.append(
      el('div', { class: `warn ${w.severity}` }, el('strong', {}, w.severity === 'danger' ? 'Danger' : w.severity === 'caution' ? 'Check' : 'Note'), ' ', w.opIndex !== undefined ? `(operation ${w.opIndex + 1}) ` : '', w.message, ' ', el('code', {}, w.code)),
    );

  const ops = $('ops');
  ops.replaceChildren();
  for (const op of e.operations) {
    const badges = [el('span', { class: `badge ${op.threshold === 'high' ? 'high' : ''}` }, `${op.threshold} threshold`)];
    if (!op.fullyExplained) badges.push(el('span', { class: 'badge partial' }, 'partially explained'));
    const item = el('li', {}, ...badges, op.summary);
    const terms = op.fields.escrow as EscrowTerms | undefined;
    if (terms) item.append(escrowTerms(terms));
    const auth = op.fields.auth as AuthEntryView[] | undefined;
    if (auth?.length) item.append(authorisations(auth, op.fields));
    ops.append(item);
  }

  const kv = (dl: HTMLElement, k: string, v: string) => dl.append(el('dt', {}, k), el('dd', {}, v));
  const th = $('thresholds');
  th.replaceChildren();
  for (const t of e.thresholds) {
    // With account checks: the weight this account needs, and what the signatures already attached add up to.
    const need = t.weightNeeded === undefined ? undefined : Math.max(1, t.weightNeeded);
    const weights = need === undefined || t.via === 'soroban_auth' ? '' : `: needs weight ${need}; signatures attached weigh ${t.weightPresent ?? 0} (${(t.weightPresent ?? 0) >= need ? 'enough' : 'not enough yet'})`;
    kv(th, t.account, `${t.required} threshold${t.via === 'soroban_auth' ? ' (signs a contract authorisation entry)' : ''}${weights}`);
  }

  const env = $('envelope');
  env.replaceChildren();
  kv(env, 'Network', e.network);
  kv(env, 'Transaction hash', e.txHash);
  kv(env, 'Type', e.envelope.kind === 'fee_bump' ? 'fee-bump (another account pays the fee)' : 'transaction');
  kv(env, 'Source account', e.envelope.source.address);
  if (e.envelope.feeSource) kv(env, 'Fee paid by', e.envelope.feeSource.address);
  kv(env, 'Maximum fee', `${e.envelope.maxFee.xlm} XLM`);
  kv(env, 'Sequence number', e.envelope.sequence);
  kv(env, 'Memo', e.envelope.memo.type === 'none' ? 'none' : `${e.envelope.memo.type}: ${e.envelope.memo.value}`);
  if (e.envelope.preconditions.minTime) kv(env, 'Not valid before', e.envelope.preconditions.minTime);
  kv(env, 'Valid until', e.envelope.preconditions.maxTime ?? 'never expires');
  if (e.envelope.preconditions.minSeqNum) kv(env, 'Minimum account sequence', e.envelope.preconditions.minSeqNum);
  kv(env, 'Signatures attached', String(e.envelope.signatureCount));
  kv(env, 'Explanation hash', explanationHash(e));
  $('raw').textContent = rawJson(e);
  dollars(e, src);
  accounts(e, src);
  $('result').hidden = false;
}

/** Where a looked-up transaction was recorded, and how it was checked. Hidden for pasted XDR. */
function ledger(t: OnLedger | undefined) {
  const panel = $('ledger-panel');
  panel.hidden = !t;
  if (!t) return;
  const dl = $('ledger');
  dl.replaceChildren();
  const kv = (k: string, v: string | Node) => dl.append(el('dt', {}, k), el('dd', {}, v));
  kv('Result', t.status === 'SUCCESS' ? `succeeded (${t.resultCode})` : `failed (${t.resultCode}): nothing it does below took effect, apart from the fee`);
  kv('Ledger', `${t.ledger}, closed ${new Date(t.closedAt * 1000).toISOString().slice(0, 19).replace('T', ' ')} UTC`);
  kv('Hash', t.matched === 'transaction' ? t.hash : `${t.hash} (the transaction inside the fee-bump shown below)`);
  kv('Checked', `${t.servers.map(host).join(' and ')} returned the same bytes, result and ledger, and the bytes hash to the hash you pasted.`);
  kv('Look it up elsewhere', el('a', { href: `https://stellar.expert/explorer/${t.network === 'mainnet' ? 'public' : 'testnet'}/tx/${t.hash}`, rel: 'noopener noreferrer', target: '_blank' }, 'stellar.expert (opens another site)'));
}

const factLine = (f: Fact) => el('div', { class: `warn ${f.severity}` }, el('strong', {}, f.severity === 'danger' ? 'Danger' : f.severity === 'caution' ? 'Check' : 'Note'), ' ', f.text);

/**
 * The account checks panel. Nothing goes online until the visitor clicks the button; then two
 * public RPC servers are asked for the accounts the transaction touches. They see the account IDs
 * and which asset each destination is checked for, not the amounts, the memo or the transaction.
 * The explanation is then recomputed with what was found, so the Explainer's warnings use that
 * state; what only the account checks can find (a missing account, the sequence number) is listed
 * in this panel, and the verdict says how many of its serious warnings are here.
 */
function accounts(e: Explanation, src: Shown) {
  const id = shown; // dollars() has just bumped it for this explanation
  const box = $('accounts');
  box.replaceChildren();
  $('accounts-panel').hidden = false;
  const net = src.network;
  if (net !== 'mainnet' && net !== 'testnet') {
    box.append(el('p', { class: 'hint' }, 'Only for mainnet and testnet transactions.'));
    return;
  }
  const c = src.checks;
  if (c) {
    box.append(
      el(
        'p',
        { class: 'hint' },
        `Read just now from ${c.servers.map(host).join(' and ')}, which returned the same state: ${c.counts.accounts} signing account(s), ${c.counts.destinations} destination(s), ${c.counts.issuers} asset issuer(s). The Explainer's warnings above now use this state; the findings below are from the account checks.${src.onLedger ? ' This is the state today, not when the transaction was recorded.' : ''}`,
      ),
    );
    // For a recorded transaction every finding is about today, and says so.
    for (const f of c.findings) box.append(factLine(src.onLedger ? asToday(f) : f));
    for (const a of c.signing) {
      const block = el('div', { class: 'acct' }, el('h3', {}, a.address));
      block.append(el('p', { class: 'hint' }, signingLine(a, net, src.onLedger?.status)));
      for (const f of a.facts) block.append(factLine(f));
      box.append(block);
    }
    return;
  }
  const button = el('button', { type: 'button' }, `Check the accounts on ${net}`) as HTMLButtonElement;
  const note = el(
    'p',
    { class: 'hint usd-note' },
    `Optional. Your browser asks two public Stellar servers (${TX_SERVERS[net].map(host).join(' and ')}) for the accounts this transaction touches: do the destinations exist and hold the asset, who can sign, is the sequence number right, can the issuer freeze the asset. They see your IP address, those account IDs and which asset each destination is checked for, so they can tell who is likely paying whom in which asset. They do not see the amounts, the memo or the transaction itself. Results are shown only when both servers agree.`,
  );
  box.append(button, note);
  button.addEventListener('click', async () => {
    button.disabled = true;
    button.textContent = 'Asking two servers…';
    try {
      const checks = await checkAccounts(e, net, { fetch: fetchJson, signal: AbortSignal.timeout(25_000), recorded: src.onLedger?.status });
      if (id !== shown) return;
      render(explain({ xdr: src.xdr, network: net, context: checks.context }), { ...src, checks });
    } catch (err) {
      if (id !== shown) return;
      button.disabled = false;
      button.textContent = 'Try again';
      box.querySelector('[role=status]')?.remove();
      box.append(el('p', { class: 'hint usd-note', role: 'status' }, `No account checks: ${err instanceof LookupError ? err.message : 'the servers could not be reached.'} The explanation above does not depend on them.`));
    }
  });
}

/** A pasted account ID: what it holds and who can sign for it. */
function accountReport(address: string, net: Net, a: AccountState | undefined) {
  $('result').hidden = true;
  const sum = $('account-summary');
  const sig = $('account-signers');
  const facts = $('account-facts');
  sum.replaceChildren();
  sig.replaceChildren();
  facts.replaceChildren();
  const kv = (dl: HTMLElement, k: string, v: string) => dl.append(el('dt', {}, k), el('dd', {}, v));
  kv(sum, 'Account', address);
  kv(sum, 'Network', net);
  kv(sum, 'Checked', `${TX_SERVERS[net].map(host).join(' and ')} returned the same state.`);
  if (!a) {
    kv(sum, 'Exists', `no: there is no such account on ${net}. A payment to it fails; "create account" with XLM creates it.`);
  } else {
    kv(sum, 'Balance', `${a.balance} XLM`);
    kv(sum, 'Sequence number', a.sequence.toString());
    if (a.homeDomain) kv(sum, 'Home domain (its own claim, not verified)', visible(a.homeDomain));
    const can = [a.flags.authRequired && 'must approve each holder', a.flags.authRevocable && 'can freeze holders', a.flags.authClawbackEnabled && 'can claw back', a.flags.authImmutable && 'these settings can never change'].filter(Boolean);
    kv(sum, 'For assets it issues', can.length ? can.join('; ') : 'no special powers over holders');
    kv(sig, 'Thresholds', `low ${a.thresholds.low}, medium ${a.thresholds.medium}, high ${a.thresholds.high}`);
    for (const k of a.signers) kv(sig, k.master ? "The account's own key" : k.kind === 'ed25519' ? 'Signer' : `Signer (${k.kind.replace('_', ' ')})`, `${k.key} · weight ${k.weight}`);
    for (const f of signerFacts(a)) facts.append(factLine(f));
  }
  $('account-result').hidden = false;
}

/** Bumped on every Explain and on every new explanation, so a late price or account-check answer for an earlier one is dropped. */
let shown = 0;

/**
 * The US dollar panel. Nothing goes online until the visitor clicks the button; then only the
 * assets to price are sent (to two public RPC servers), never the transaction. With the prices the
 * page is drawn again, because the exchange-rate check counts in the verdict (as the account checks do).
 */
function dollars(e: Explanation, src: Shown) {
  const id = ++shown;
  const box = $('usd');
  box.replaceChildren();
  $('usd-panel').hidden = false;
  const priced = tickersIn(e); // both sides of every rate, not only the assets that have an amount
  if (e.network !== 'mainnet') {
    box.append(el('p', { class: 'hint' }, 'Only for mainnet transactions: testnet tokens have no market price.'));
    return;
  }
  if (!priced.length) {
    box.append(el('p', { class: 'hint' }, 'Nothing to price: this page prices only XLM, and USDC and EURC issued by Circle.'));
    return;
  }
  const report = src.prices;
  if (report) {
    const guard = priceGuard(e, report, { recorded: !!src.onLedger });
    for (const f of guard.findings) box.append(el('div', { class: `warn ${f.severity}` }, el('strong', {}, f.severity === 'danger' ? 'Danger' : f.severity === 'caution' ? 'Check' : 'Note'), ' ', `(operation ${f.opIndex + 1}) `, f.text, ' ', el('code', {}, f.code)));
    const dl = el('dl', { class: 'kv' });
    for (const a of valuesIn(e, report)) dl.append(el('dt', {}, a.where), el('dd', {}, `${a.amount} ${assetLabel(a.asset)}: ${a.value}`));
    box.append(dl);
    for (const line of [...priceNotes(report), ...guardNotes(guard)]) box.append(el('p', { class: 'hint usd-note' }, line));
    return;
  }
  const button = el('button', { type: 'button' }, 'Show US dollar values') as HTMLButtonElement;
  const note = el(
    'p',
    { class: 'hint usd-note' },
    `Optional. Your browser asks two public Stellar servers (${PRICE_SERVERS.map(host).join(' and ')}) for the latest prices of ${priced.join(', ')} from two price oracles, Reflector and RedStone. They see your IP address and those asset names, never this transaction. A price counts only when both servers agree; no value is shown when the two oracles disagree. Exchange rates this transaction fixes are then compared with the oracle rate, which can change the verdict above.`,
  );
  box.append(button, note);
  button.addEventListener('click', async () => {
    button.disabled = true;
    button.textContent = 'Asking two servers…';
    const status = el('p', { class: 'hint usd-note', role: 'status' });
    try {
      const prices = await guardedPrices(
        priced,
        { fetch: fetch.bind(globalThis) as unknown as Fetch, now: BigInt(Math.floor(Date.now() / 1000)), signal: AbortSignal.timeout(15_000) },
      );
      if (id !== shown) return;
      render(e, { ...src, prices });
    } catch (err) {
      if (id !== shown) return;
      button.disabled = false;
      button.textContent = 'Try again';
      status.textContent = visible(`No US dollar values: ${err instanceof PriceError ? err.message : 'the servers could not be reached.'} The explanation above does not depend on them.`);
      box.querySelector('[role=status]')?.remove();
      box.append(status);
    }
  });
}

/** The terms a Trustless Work escrow call carries, one line each, as text only. */
function escrowTerms(t: EscrowTerms): HTMLElement {
  const dl = el('dl', { class: 'kv terms' });
  const kv = (k: string, v: string) => dl.append(el('dt', {}, k), el('dd', {}, v));
  const list = (one: string, many: string, xs: string[]) => kv(xs.length === 1 ? one : many, xs.length ? xs.join(', ') : 'none');
  kv('Escrow', `${visible(t.title)} (${t.kind} escrow, ${t.version})`);
  if (t.state.length) kv('State', `already ${t.state.join(' and ')}`);
  kv('Engagement ID', visible(t.engagementId));
  if (t.description) kv('Description', visible(t.description));
  if (t.total !== undefined) kv(t.kind === 'single-release' ? 'Amount' : 'Total of the milestones', t.total);
  kv('Token', t.tokenName ? `${t.tokenName}, contract ${t.token}` : `contract ${t.token} (not named offline: amounts are in its smallest unit)`);
  if (t.roles.receiver) kv('Receiver', t.roles.receiver);
  list('Approver', 'Approvers', t.roles.approvers);
  list('Service provider', 'Service providers', t.roles.serviceProviders);
  list('Release signer', 'Release signers (any one can release)', t.roles.releaseSigners);
  list('Dispute resolver (decides disputed payouts)', 'Dispute resolvers (any one decides disputed payouts)', t.roles.disputeResolvers);
  kv(t.version === 'v1' ? 'Platform (can change the terms)' : 'Platform', t.roles.platform);
  kv('Platform fee', t.platformFee);
  if (t.roles.admin) kv('Admin (can change the terms and milestones)', t.roles.admin);
  if (t.roles.observers?.length) list('Observer', 'Observers', t.roles.observers);
  if (t.milestonesKept) kv('Milestones', 'stay as stored: this call cannot change them');
  t.milestones.forEach((m, i) =>
    kv(
      `Milestone #${i}`,
      [
        visible(m.description),
        m.amount !== undefined && m.receiver ? `${m.amount} to ${m.receiver}` : undefined,
        m.approvalsNeeded !== undefined ? `needs ${m.approvalsNeeded} of ${t.roles.approvers.length} approvals` : undefined,
        m.state.length ? `already ${m.state.join(' and ')}` : undefined,
      ]
        .filter((x) => x !== undefined && x !== '')
        .join(' · '),
    ),
  );
  if (t.receiverMemo) kv('Receiver memo', `${t.receiverMemo} (recorded only: the escrow's payments carry no memo)`);
  return dl;
}

/** What each authorisation entry of a contract call approves: the calls a contract may make on someone's behalf. */
function authorisations(entries: AuthEntryView[], call: Record<string, unknown>): HTMLElement {
  // Display only: whether an entry approves exactly the call above is checked from the bytes by the Explainer (AUTH_BEYOND_CALL).
  const isCall = (v: InvocationView) =>
    v.depth === 0 && v.kind === 'call' && v.contract === call.contract && v.function === call.function && JSON.stringify(v.args) === JSON.stringify(call.args);
  const dl = el('dl', { class: 'kv terms' });
  entries.forEach((entry, i) => {
    const c = entry.credentials;
    const who = c.kind === 'address' ? `${c.address} signs it separately${c.signed ? ', already signed' : ''}` : 'approved by signing this transaction';
    const list = el('ul', { class: 'auth' });
    for (const v of entry.invocations) {
      const what = isCall(v) ? "this operation's call (above)" : v.meaning ?? (v.kind === 'call' ? `function "${v.function}" on contract ${v.contract} (not read by this tool)` : v.kind === 'create_contract' ? 'deploy a new contract' : 'something this tool cannot read');
      list.append(el('li', { class: `d${Math.min(v.depth, 3)}` }, v.depth ? '↳ ' : '', visible(what)));
    }
    dl.append(el('dt', {}, `Authorisation ${i + 1} (${who})`), el('dd', {}, list));
  });
  return dl;
}

const network = () => ($('network') as HTMLSelectElement).value as NetworkName;
const fetchJson = fetch.bind(globalThis) as unknown as Fetch;

/** Bumped on every Explain, so a slow lookup cannot overwrite a newer result. */
let asked = 0;

async function go() {
  const id = ++asked;
  // Whatever was asked for the result on screen (prices, account checks) is now out of date:
  // without this, a late answer would bring the old result back after this Explain failed.
  ++shown;
  const error = $('error');
  const button = $('go') as HTMLButtonElement;
  // An earlier lookup that is still waiting no longer owns the button (its `finally` sees a newer `asked`).
  button.disabled = false;
  button.textContent = 'Explain';
  error.hidden = true;
  const fail = (message: string) => {
    if (id !== asked) return;
    $('result').hidden = true;
    $('account-result').hidden = true;
    setText(error, message);
    error.hidden = false;
  };
  const text = ($('input') as HTMLTextAreaElement).value;
  let input: Input;
  try {
    input = classifyInput(text, network());
  } catch (err) {
    return fail((err as Error).message);
  }
  if (input.kind === 'hash') {
    const { hash } = input;
    const net = network();
    if (!isLookupNetwork(net)) return fail('Transaction hashes can be looked up on mainnet or testnet only.');
    button.disabled = true;
    button.textContent = 'Asking two servers…';
    try {
      const t = await crossCheckedTransaction(hash, net, { fetch: fetchJson, signal: AbortSignal.timeout(20_000) });
      if (id !== asked) return;
      render(explain({ xdr: t.envelopeXdr, network: net }), { xdr: t.envelopeXdr, network: net, onLedger: t });
    } catch (err) {
      fail(err instanceof LookupError ? err.message : `Could not look up that hash on ${net}: ${(err as Error).message}`);
    } finally {
      if (id === asked) {
        button.disabled = false;
        button.textContent = 'Explain';
      }
    }
    return;
  }
  if (input.kind === 'account') {
    const { address } = input;
    const net = network();
    if (!isLookupNetwork(net)) return fail('Accounts can be looked up on mainnet or testnet only.');
    button.disabled = true;
    button.textContent = 'Asking two servers…';
    try {
      const a = await crossCheckedAccount(address, net, { fetch: fetchJson, signal: AbortSignal.timeout(20_000) });
      if (id !== asked) return;
      accountReport(address, net, a);
    } catch (err) {
      fail(err instanceof LookupError ? err.message : `Could not look up that account on ${net}.`);
    } finally {
      if (id === asked) {
        button.disabled = false;
        button.textContent = 'Explain';
      }
    }
    return;
  }
  try {
    const { xdr, network: net } = input;
    if (net !== network()) ($('network') as HTMLSelectElement).value = net;
    render(explain({ xdr, network: net }), { xdr, network: net });
  } catch (err) {
    fail((err as Error).message.startsWith('not a valid') ? `Could not read that transaction for ${network()}: ${(err as Error).message}` : (err as Error).message);
  }
}

/** How many "recent transaction" requests are still out, for the link's busy state. */
let recentOut = 0;

/**
 * Fills in the hash of a transaction recorded on testnet a few seconds ago, then explains it like
 * any pasted hash. Asking for the hash takes a moment. If the visitor does anything else meanwhile
 * (Explain, an example, this link again), the late answer is dropped: it must not overwrite the
 * input box or the result of the newer action.
 */
async function recent() {
  const link = $('recent');
  // The click is itself a new action: a lookup, price or account check still waiting for an earlier one is dropped, as in go().
  const id = ++asked;
  const s = ++shown;
  const button = $('go') as HTMLButtonElement;
  button.disabled = false;
  button.textContent = 'Explain';
  const stale = () => id !== asked || s !== shown;
  recentOut++;
  link.setAttribute('aria-busy', 'true');
  try {
    const hash = await recentTransactionHash('testnet', { fetch: fetchJson, signal: AbortSignal.timeout(20_000) });
    if (stale()) return;
    ($('input') as HTMLTextAreaElement).value = hash;
    ($('network') as HTMLSelectElement).value = 'testnet';
    await go();
  } catch (err) {
    if (stale()) return;
    setText($('error'), err instanceof LookupError ? err.message : 'The testnet servers could not be reached.');
    $('error').hidden = false;
  } finally {
    if (--recentOut === 0) link.removeAttribute('aria-busy');
  }
}

if (typeof document !== 'undefined') {
  document.addEventListener('DOMContentLoaded', () => {
    $('go').addEventListener('click', () => void go());
    $('recent').addEventListener('click', (ev) => {
      ev.preventDefault();
      void recent();
    });
    $('servers-note').textContent = `A pasted transaction hash is looked up on two public servers (${TX_SERVERS.mainnet.map(host).join(' and ')} for mainnet; ${TX_SERVERS.testnet.map(host).join(' and ')} for testnet): they see your IP address and the hash. A pasted account ID is looked up the same way. XDR and SEP-7 links never leave your browser.`;
    $('input').addEventListener('keydown', (ev) => {
      const k = ev as KeyboardEvent;
      if ((k.ctrlKey || k.metaKey) && k.key === 'Enter') void go();
    });
    for (const link of document.querySelectorAll<HTMLElement>('a[data-xdr]'))
      link.addEventListener('click', (ev) => {
        ev.preventDefault();
        ($('input') as HTMLTextAreaElement).value = link.dataset.xdr ?? '';
        ($('network') as HTMLSelectElement).value = link.dataset.network === 'mainnet' ? 'mainnet' : 'testnet';
        void go();
      });
  });
}
