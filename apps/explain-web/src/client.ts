/**
 * Fully client-side Explainer for static hosting (e.g. Vercel). The transaction is decoded in the
 * visitor's browser by the open-source Explainer; nothing is sent to any server. The one exception is
 * opt-in: the "Show US dollar values" button asks two public RPC servers for oracle prices (prices.ts),
 * sending only the asset names, never the transaction. A pasted transaction hash is also looked up on two
 * public servers (lookup.ts), since the page cannot explain a hash without fetching its transaction.
 * Untrusted values (memos, asset codes, data entries) are only ever inserted as text.
 */
import { Networks, StrKey } from '@stellar/stellar-sdk';
import { assetLabel, explain, explanationHash, type AuthEntryView, type EscrowTerms, type Explanation, type InvocationView, type NetworkName } from '@stellaros/explainer';
import { checkAccounts, crossCheckedAccount, signerFacts, type AccountChecks, type AccountState, type Fact, type Net } from './accounts.js';
import { asTxHash, crossCheckedTransaction, isLookupNetwork, LookupError, recentTransactionHash, recordedWarnings, TX_SERVERS, type OnLedger } from './lookup.js';
import { amountsIn, crossCheckedPrices, formatPrice, formatUsd, host, PRICE_SERVERS, priceTime, PriceError, REFLECTOR_CEX_ORACLE, usdCents, type Fetch } from './prices.js';

const PASSPHRASE_TO_NETWORK: Record<string, NetworkName> = {
  [Networks.PUBLIC]: 'mainnet',
  [Networks.TESTNET]: 'testnet',
};

const $ = (id: string) => document.getElementById(id)!;
function el(tag: string, attrs: Record<string, string> = {}, ...kids: (Node | string)[]): HTMLElement {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) k === 'class' ? (n.className = v) : n.setAttribute(k, v);
  for (const k of kids) n.append(k instanceof Node ? k : document.createTextNode(k));
  return n;
}

/** Raw XDR, or a SEP-7 "web+stellar:tx?xdr=…" link (callback and other parameters are ignored). */
export function parseInput(text: string, selected: NetworkName): { xdr: string; network: NetworkName } {
  const t = text.trim();
  if (!t) throw new Error('Paste a transaction XDR or a SEP-7 link.');
  if (t.toLowerCase().startsWith('web+stellar:')) {
    const [op, query = ''] = t.slice('web+stellar:'.length).split('?', 2) as [string, string?];
    if (op !== 'tx') throw new Error('Only SEP-7 "tx" links are supported.');
    const q = new URLSearchParams(query);
    const xdr = q.get('xdr');
    if (!xdr) throw new Error('The SEP-7 link has no xdr parameter.');
    const pass = q.get('network_passphrase');
    const network = pass ? PASSPHRASE_TO_NETWORK[pass] : 'mainnet';
    if (!network) throw new Error('The SEP-7 link names an unknown network.');
    return { xdr, network };
  }
  return { xdr: t, network: selected };
}

/** What the page is showing: the bytes, their network, and what was looked up for them. */
interface Shown {
  xdr: string;
  network: NetworkName;
  onLedger?: OnLedger;
  checks?: AccountChecks;
}

function render(e: Explanation, src: Shown) {
  const { onLedger } = src;
  $('account-result').hidden = true;
  ledger(onLedger);
  const shownWarnings = onLedger ? recordedWarnings(e.warnings) : e.warnings;
  // Account checks add their own findings; they count in the verdict like the Explainer's warnings.
  const found = src.checks ? [...src.checks.findings, ...src.checks.signing.flatMap((a) => a.facts)] : [];
  const dangers = [...shownWarnings.filter((w) => w.severity === 'danger'), ...found.filter((f) => f.severity === 'danger')];
  const verdict = $('verdict');
  if (e.completeness === 'partial' || dangers.length) {
    verdict.className = 'verdict block';
    verdict.textContent = e.completeness === 'partial' ? 'Not fully explained: do not sign without independent verification.' : `${dangers.length} serious warning${dangers.length === 1 ? '' : 's'}: read them before signing.`;
  } else if (shownWarnings.some((w) => w.severity === 'caution') || found.some((f) => f.severity === 'caution')) {
    verdict.className = 'verdict review';
    verdict.textContent = 'Fully explained, with points to check.';
  } else {
    verdict.className = 'verdict clear';
    verdict.textContent = src.checks ? 'Fully explained. No warnings, including the account checks.' : 'Fully explained. No warnings from the checks this tool can run without account context.';
  }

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
  kv(env, 'Valid until', e.envelope.preconditions.maxTime ?? 'never expires');
  if (e.envelope.preconditions.minSeqNum) kv(env, 'Minimum account sequence', e.envelope.preconditions.minSeqNum);
  kv(env, 'Signatures attached', String(e.envelope.signatureCount));
  kv(env, 'Explanation hash', explanationHash(e));
  $('raw').textContent = JSON.stringify(e, null, 2);
  dollars(e);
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
 * The account checks panel. Nothing goes online until the visitor clicks the button; then only the
 * account IDs the transaction touches are sent (to two public RPC servers), never the transaction.
 * The explanation is then recomputed with what was found, so its warnings include the new facts.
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
        `Read just now from ${c.servers.map(host).join(' and ')}, which returned the same state: ${c.counts.accounts} signing account(s), ${c.counts.destinations} destination(s), ${c.counts.issuers} asset issuer(s). The warnings above now include what was found.${src.onLedger ? ' This is the state today, not when the transaction was recorded.' : ''}`,
      ),
    );
    for (const f of c.findings) box.append(factLine(f));
    for (const a of c.signing) {
      const block = el('div', { class: 'acct' }, el('h3', {}, a.address));
      if (a.state) {
        block.append(el('p', { class: 'hint' }, `Signs for this transaction. Balance ${a.state.balance} XLM · thresholds low ${a.state.thresholds.low}, medium ${a.state.thresholds.medium}, high ${a.state.thresholds.high} · ${a.state.signers.length} key(s) with weight.`));
        for (const f of a.facts) block.append(factLine(f));
      } else block.append(el('p', { class: 'hint' }, `Does not exist on ${net}.`));
      box.append(block);
    }
    return;
  }
  const button = el('button', { type: 'button' }, `Check the accounts on ${net}`) as HTMLButtonElement;
  const note = el(
    'p',
    { class: 'hint usd-note' },
    `Optional. Your browser asks two public Stellar servers (${TX_SERVERS[net].map(host).join(' and ')}) for the accounts this transaction touches: do the destinations exist and hold the asset, who can sign, is the sequence number right, can the issuer freeze the asset. They see your IP address and those account IDs, never this transaction. Results are shown only when both servers agree.`,
  );
  box.append(button, note);
  button.addEventListener('click', async () => {
    button.disabled = true;
    button.textContent = 'Asking two servers…';
    try {
      const checks = await checkAccounts(e, net, { fetch: fetchJson, signal: AbortSignal.timeout(25_000), recorded: !!src.onLedger });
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

/** Bumped on every new explanation, so a price answer for an earlier transaction is dropped. */
let shown = 0;

/**
 * The US dollar panel. Nothing goes online until the visitor clicks the button; then only the
 * assets to price are sent (to two public RPC servers), never the transaction.
 */
function dollars(e: Explanation) {
  const id = ++shown;
  const box = $('usd');
  box.replaceChildren();
  $('usd-panel').hidden = false;
  const amounts = amountsIn(e);
  const priced = amounts.filter((a) => a.ticker);
  if (e.network !== 'mainnet') {
    box.append(el('p', { class: 'hint' }, 'Only for mainnet transactions: testnet tokens have no market price.'));
    return;
  }
  if (!priced.length) {
    box.append(el('p', { class: 'hint' }, 'Nothing to price: this page prices only XLM, and USDC and EURC issued by Circle.'));
    return;
  }
  const button = el('button', { type: 'button' }, 'Show US dollar values') as HTMLButtonElement;
  const note = el(
    'p',
    { class: 'hint usd-note' },
    `Optional. Your browser asks two public Stellar servers (${PRICE_SERVERS.map(host).join(' and ')}) for Reflector's latest prices of ${[...new Set(priced.map((a) => a.ticker))].join(', ')}. They see your IP address and those asset names, never this transaction. A value is shown only when both servers agree.`,
  );
  box.append(button, note);
  button.addEventListener('click', async () => {
    button.disabled = true;
    button.textContent = 'Asking two servers…';
    const status = el('p', { class: 'hint usd-note', role: 'status' });
    try {
      const prices = await crossCheckedPrices(
        priced.map((a) => a.ticker!),
        { fetch: fetch.bind(globalThis) as unknown as Fetch, now: BigInt(Math.floor(Date.now() / 1000)), signal: AbortSignal.timeout(15_000) },
      );
      if (id !== shown) return;
      const dl = el('dl', { class: 'kv' });
      for (const a of amounts) {
        const p = a.ticker ? prices.get(a.ticker) : undefined;
        const what = `${a.amount} ${assetLabel(a.asset)}`;
        const cents = p ? usdCents(a.amount, p) : 0n;
        const value = p ? (cents === 0n && /[1-9]/.test(a.amount) ? 'under $0.01' : `≈ ${formatUsd(cents)}`) : a.ticker ? 'no Reflector price' : 'not priced (this page prices only XLM and Circle USDC and EURC)';
        dl.append(el('dt', {}, a.where), el('dd', {}, `${what}: ${value}`));
      }
      const used = [...prices.values()].filter((p) => p !== undefined);
      const times = [...new Set(used.map((p) => priceTime(p.timestamp)))].join(', ');
      box.replaceChildren(
        dl,
        el(
          'p',
          { class: 'hint usd-note' },
          `Reflector prices (oracle contract ${REFLECTOR_CEX_ORACLE}) at ${times}: ${used.map((p) => `${p.ticker} ${formatPrice(p)}`).join(', ')}. Both servers agreed. These are estimates; what gets signed is the exact amounts above.`,
        ),
      );
    } catch (err) {
      if (id !== shown) return;
      button.disabled = false;
      button.textContent = 'Try again';
      status.textContent = `No US dollar values: ${err instanceof PriceError ? err.message : 'the servers could not be reached.'} The explanation above does not depend on them.`;
      box.querySelector('[role=status]')?.remove();
      box.append(status);
    }
  });
}

/** Text from the transaction, with invisible and direction-changing characters shown as codes. */
const visible = (s: string) => s.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (c) => `\\u{${(c.codePointAt(0) ?? 0).toString(16)}}`);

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
  const error = $('error');
  const button = $('go') as HTMLButtonElement;
  error.hidden = true;
  const fail = (message: string) => {
    if (id !== asked) return;
    $('result').hidden = true;
    $('account-result').hidden = true;
    error.textContent = message;
    error.hidden = false;
  };
  const text = ($('input') as HTMLTextAreaElement).value;
  const hash = asTxHash(text);
  if (hash) {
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
  if (StrKey.isValidEd25519PublicKey(text.trim())) {
    const net = network();
    if (!isLookupNetwork(net)) return fail('Accounts can be looked up on mainnet or testnet only.');
    button.disabled = true;
    button.textContent = 'Asking two servers…';
    try {
      const a = await crossCheckedAccount(text.trim(), net, { fetch: fetchJson, signal: AbortSignal.timeout(20_000) });
      if (id !== asked) return;
      ++shown; // drop late answers for an earlier transaction
      accountReport(text.trim(), net, a);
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
    const { xdr, network: net } = parseInput(text, network());
    if (net !== network()) ($('network') as HTMLSelectElement).value = net;
    render(explain({ xdr, network: net }), { xdr, network: net });
  } catch (err) {
    fail((err as Error).message.startsWith('not a valid') ? `Could not read that transaction for ${network()}: ${(err as Error).message}` : (err as Error).message);
  }
}

/** Fills in the hash of a transaction recorded on testnet a few seconds ago, then explains it like any pasted hash. */
async function recent() {
  const link = $('recent');
  link.setAttribute('aria-busy', 'true');
  try {
    const hash = await recentTransactionHash('testnet', { fetch: fetchJson, signal: AbortSignal.timeout(20_000) });
    ($('input') as HTMLTextAreaElement).value = hash;
    ($('network') as HTMLSelectElement).value = 'testnet';
    await go();
  } catch (err) {
    $('error').textContent = err instanceof LookupError ? err.message : 'The testnet servers could not be reached.';
    $('error').hidden = false;
  } finally {
    link.removeAttribute('aria-busy');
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
