/**
 * Signing origin (architecture §8.1):
 *  1. fetch the round (unsigned XDR, explanation, explanation hash, the Explainer's inputs);
 *  2. re-decode the XDR HERE with the open-source Explainer and recompute the hash: a mismatch means
 *     the server showed something other than what would be signed → hard stop;
 *  3. show the decoded transaction; require explicit confirmation;
 *  4. sign: in-app WebCrypto key, Freighter, or any wallet via copy → sign → paste. For wallets we
 *     check the returned transaction is byte-identical (same hash) and extract ONLY the expected
 *     signature (SPIKE-8: a wallet that alters fee/time bounds/operations is detected and refused).
 * Also: vault setup (#setup=…) and signing-key registration (#register=…, ADR 023).
 * All untrusted strings are inserted with textContent only.
 */
import { TransactionBuilder, Keypair, StrKey, type Transaction } from '@stellar/stellar-sdk';
import { getNetwork, isConnected, requestAccess, signMessage, signTransaction } from '@stellar/freighter-api';
import type { ExplainContext, Explanation, NetworkName } from '@stellaros/explainer';
import { visible } from '@stellaros/explainer/text';
import { checkRound } from './verify.js';
import { planProblem, planRulesInWords, readSetupTransaction, setupPlanMismatch, type SetupPlanSigner } from './setup-check.js';
import { createKey, ed25519Supported, loadKey, sep53SignInApp, signBytes, type InAppKey } from './inapp-key.js';
import {
  RegisterError,
  SECRET_KEY_WARNING,
  alertNote,
  buildRegistrationMessage,
  checkRegistrationInfo,
  deviceFor,
  deviceInWords,
  keyCode,
  looksLikeSecretKey,
  normaliseFreighterSignature,
  passphraseFor,
  registrationErrorInWords,
  signatureBytes,
  verifyProofLocally,
  type RegistrationInfo,
  type RegistrationMethod,
} from './register-helpers.js';

const API = document.querySelector<HTMLMetaElement>('meta[name="api-origin"]')!.content;
const params = new URLSearchParams(location.search);
// Console hand-off: #round=…&ticket=…, #setup=… or #register=… (fragment: never sent to servers or
// logged). Clear it from the address bar.
const frag = new URLSearchParams(location.hash.slice(1));
// A new link opened in an existing tab only changes the fragment: start over cleanly.
addEventListener('hashchange', () => location.reload());
const ticket = frag.get('ticket');
const setupTicket = frag.get('setup');
const registerTicket = frag.get('register');
if (ticket || setupTicket || registerTicket) history.replaceState(null, '', location.pathname);
let roundId = frag.get('round') ?? params.get('round');
let person = params.get('person') ?? '';
/**
 * True only in the production signing page. Every bundler of this file defines it (build-lib.ts from
 * SIGNER_PRODUCTION, apps/demo-web/build.ts as false). It is used directly, not through a variable,
 * so the bundler can drop the development shortcuts from the production bundle: the x-dev-person
 * header, the /demo/* routes and the testnet setup panel. There, a person only ever arrives with one
 * of the console's one-time links.
 */
declare const __SIGNER_PRODUCTION__: boolean;
const DEMO = !__SIGNER_PRODUCTION__ && !ticket && !setupTicket && !registerTicket;
// The public browser demo (apps/demo-web) has no real wallets to offer: only the in-app key.
const IN_APP_ONLY = document.querySelector<HTMLMetaElement>('meta[name="wallets"]')?.content === 'in-app';

interface Round {
  roundId: string;
  state: string;
  network: NetworkName;
  networkPassphrase: string;
  txXdr: string;
  txHash: string;
  required: string;
  explanation: Explanation;
  explanationHash: string;
  explainContext: ExplainContext;
  signedBy: string[];
}

// ---------------------------------------------------------------------------------------------
const $ = (id: string) => document.getElementById(id)!;
function el(tag: string, attrs: Record<string, string> = {}, ...kids: (Node | string)[]): HTMLElement {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) k === 'class' ? (n.className = v) : n.setAttribute(k, v);
  // Every text on this page passes here: a memo or a name cannot hide or reorder what is being signed.
  for (const k of kids) n.append(k instanceof Node ? k : document.createTextNode(visible(k)));
  return n;
}
const status = (cls: 'ok' | 'stop' | 'info', text: string) => $('status').replaceChildren(el('div', { class: `banner ${cls}` }, text));
/** Only ever link to the testnet/mainnet explorer, never to anything from the server verbatim. */
const explorerLink = (kind: 'tx' | 'account', id: string, network: string) =>
  /^[0-9a-fA-F]{64}$|^G[A-Z2-7]{55}$/.test(id)
    ? el('a', { href: `https://stellar.expert/explorer/${network === 'mainnet' ? 'public' : 'testnet'}/${kind}/${id}`, target: '_blank', rel: 'noopener noreferrer' }, `View on stellar.expert`)
    : el('span');

/** An error answer from the API, with its stable code (e.g. KEY_TAKEN). */
class ApiError extends Error {
  constructor(
    readonly code: string | undefined,
    message: string,
  ) {
    super(message);
  }
}

async function api<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...(__SIGNER_PRODUCTION__ || ticket ? { authorization: `Bearer ${ticket}` } : { 'x-dev-person': person }) },
    ...(method === 'POST' ? { body: JSON.stringify(body ?? {}) } : {}),
  });
  const data = (await res.json()) as T & { error?: { code: string; message: string } };
  if (!res.ok) throw new ApiError(data.error?.code, data.error ? `${data.error.code}: ${data.error.message}` : `HTTP ${res.status}`);
  return data;
}

// ---------------------------------------------------------------------------------------------
// Setup (development demo): choose how you'll sign, then open a testnet payment.

async function setupPanel(): Promise<void> {
  const panel = $('setup');
  panel.hidden = false;
  const addr = el('input', { type: 'text', placeholder: 'Your wallet PUBLIC address (G…). Never a secret key.' }) as HTMLInputElement;
  const freighterBtn = el('button', { type: 'button' }, 'Connect Freighter');
  const go = el('button', { class: 'primary', type: 'button' }, 'Create a testnet vault with me as an approver');
  let inApp = await loadKey();
  const useInApp = el('button', { type: 'button' }, inApp ? 'Use my in-app key instead' : 'Create an in-app key instead');
  panel.replaceChildren(
    el('h2', {}, 'Set up a testnet payment'),
    el('p', { class: 'muted' }, 'This creates a real multisig vault on Stellar TESTNET (free test XLM, no real money) with you as one of two approvers, then proposes a 1 XLM payment for you to review and sign.'),
    el('div', { class: 'row' }, freighterBtn, useInApp),
    el('div', { class: 'row' }, addr),
    el('div', { class: 'row' }, go),
  );

  freighterBtn.addEventListener('click', async () => {
    try {
      if (!(await isConnected()).isConnected) throw new Error('Freighter is not installed in this browser');
      const access = await requestAccess();
      if (access.error) throw new Error(String(access.error.message ?? access.error));
      addr.value = access.address;
      const net = await getNetwork();
      status(net.network === 'TESTNET' ? 'ok' : 'stop', net.network === 'TESTNET' ? `Freighter connected: ${access.address}` : `Freighter is on ${net.network}. Switch Freighter to TESTNET before signing.`);
    } catch (e) {
      status('stop', `Freighter: ${(e as Error).message}`);
    }
  });

  useInApp.addEventListener('click', async () => {
    if (!inApp) {
      if (!(await ed25519Supported())) return status('stop', 'This browser cannot create in-app Ed25519 keys.');
      try {
        inApp = (await createKey()).key; // never replaces an existing key; refuses an exportable one
      } catch (e) {
        return status('stop', `In-app key: ${(e as Error).message}`);
      }
    }
    const key = inApp;
    // Development path: register the key for the demo person every time (a demo server restart
    // forgets it). 201 new, 200 already registered: both fine. Other errors are ignored here, as the
    // testnet demo registers the key itself; but a key that belongs to someone else stops.
    // The message is the development (v1) text of keyRegistrationMessage in @stellaros/kernel/messages.
    try {
      await api('POST', '/v1/signing-keys', { publicKey: key.publicKey, deviceClass: 'in_app', proof: await sep53SignInApp(key, `Treasury Console key registration (development)\nperson:${person}\nkey:${key.publicKey}`) });
    } catch (e) {
      if (e instanceof ApiError && e.code === 'KEY_TAKEN')
        return status('stop', "This browser's in-app key belongs to someone else. Use a separate browser profile for each person.");
    }
    addr.value = key.publicKey;
    status('ok', 'Using the in-app key on this device.');
  });

  go.addEventListener('click', async () => {
    const pub = addr.value.trim();
    if (!StrKey.isValidEd25519PublicKey(pub)) return status('stop', 'That is not a valid public address (it must start with G and be 56 characters).');
    if (pub.startsWith('S')) return status('stop', 'That looks like a SECRET key. Never paste it anywhere.');
    go.setAttribute('disabled', '');
    status('info', 'Creating the vault on testnet… (10–30 seconds)');
    try {
      const r = await fetch(`${API}/demo/use-my-key`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ publicKey: pub }) });
      const data = (await r.json()) as { roundId?: string; error?: { message: string } };
      if (!r.ok || !data.roundId) throw new Error(data.error?.message ?? `HTTP ${r.status}`);
      params.set('round', data.roundId);
      params.set('person', person);
      location.search = params.toString();
    } catch (e) {
      status('stop', `Setup failed: ${(e as Error).message}`);
      go.removeAttribute('disabled');
    }
  });
}

// ---------------------------------------------------------------------------------------------
function renderReview(round: Round, local: Explanation) {
  const review = $('review');
  review.hidden = false;
  const warnings = el('div', { class: 'panel' }, el('h2', {}, 'Warnings'));
  if (!local.warnings.length) warnings.append(el('p', { class: 'muted' }, 'None.'));
  for (const w of local.warnings) warnings.append(el('div', { class: `warn ${w.severity}` }, el('strong', {}, w.severity === 'danger' ? 'Danger ' : w.severity === 'caution' ? 'Check ' : 'Note '), w.message));
  const ops = el('ol');
  for (const op of local.operations) ops.append(el('li', {}, `[${op.threshold}] ${op.summary}`));
  const env = el('dl');
  const kv = (k: string, v: string | Node) => env.append(el('dt', {}, k), el('dd', {}, v));
  kv('Network', round.network);
  kv('Vault (source)', local.envelope.source.address);
  kv('Vault on explorer', explorerLink('account', local.envelope.source.address, round.network));
  kv('Memo', local.envelope.memo.type === 'none' ? 'none' : `${local.envelope.memo.type}: ${local.envelope.memo.value}`);
  kv('Maximum fee', `${local.envelope.maxFee.xlm} XLM`);
  kv('Valid until', local.envelope.preconditions.maxTime ?? 'never expires');
  kv('Sequence', `${local.envelope.sequence} (minimum account sequence ${local.envelope.preconditions.minSeqNum ?? 'none'})`);
  kv('Signatures needed', `${round.required} threshold`);
  kv('Already signed by', round.signedBy.length ? round.signedBy.join(', ') : 'nobody yet');
  kv('Transaction hash', local.txHash);
  review.replaceChildren(el('div', { class: 'panel' }, el('h2', {}, 'What you are signing'), ops), warnings, el('div', { class: 'panel' }, el('h2', {}, 'Details'), env));
}

/** Accept a wallet-signed envelope: must be byte-identical (same hash); extract only `publicKey`'s signature. */
async function submitWalletSigned(round: Round, tx: Transaction, signedXdr: string, publicKey: string, walletName: string) {
  let signed: Transaction;
  try {
    signed = TransactionBuilder.fromXDR(signedXdr.trim(), round.networkPassphrase) as Transaction;
  } catch {
    throw new Error(`${walletName} returned something that is not a transaction for this network.`);
  }
  if (Buffer.from(signed.hash()).toString('hex') !== round.txHash) {
    // SPIKE-8 finding path: the wallet changed the transaction (fee, time bounds, sequence or operations).
    throw new Error(`${walletName} returned a DIFFERENT transaction than the one you reviewed (hash changed). It was not submitted. Please report which wallet and version.`);
  }
  const kp = Keypair.fromPublicKey(publicKey);
  const hint = Buffer.from(kp.signatureHint());
  const sigs = signed.signatures as unknown as { hint: { value: Uint8Array }; signature: { value: Uint8Array } }[];
  const found = sigs.find((s) => Buffer.from(s.hint.value).equals(hint) && kp.verify(Buffer.from(tx.hash()), Buffer.from(s.signature.value)));
  if (!found) throw new Error(`No valid signature by ${publicKey} on what ${walletName} returned. Is the wallet using the same account?`);
  return api<{ state: string; coverage?: { needed: number; present: number } }>('POST', `/v1/rounds/${round.roundId}/signatures`, {
    publicKey,
    signature: Buffer.from(found.signature.value).toString('base64'),
  });
}

function signPanel(round: Round, tx: Transaction, inApp: InAppKey | null) {
  const panel = $('sign');
  panel.hidden = false;
  const confirm = el('input', { type: 'checkbox', id: 'confirm' }) as HTMLInputElement;
  const freighter = el('button', { class: 'primary', type: 'button', disabled: '' }, 'Approve and sign with Freighter');
  const inAppBtn = el('button', { type: 'button', disabled: '' }, inApp ? 'Approve and sign with my in-app key' : 'No in-app key on this device');
  const reject = el('button', { type: 'button' }, 'Reject');
  const xdrBox = el('textarea', { rows: '3', readonly: '' }) as HTMLTextAreaElement;
  xdrBox.value = round.txXdr;
  const copy = el('button', { type: 'button' }, 'Copy transaction XDR');
  const pasted = el('textarea', { rows: '3', placeholder: 'Paste the SIGNED transaction XDR from your wallet here…' }) as HTMLTextAreaElement;
  const pastedKey = el('input', { type: 'text', placeholder: 'Your public address (G…) that signed it' }) as HTMLInputElement;
  const submitPasted = el('button', { type: 'button', disabled: '' }, 'Submit signature from another wallet');
  const approve = [
    el('h2', {}, 'Approve'),
    el('label', { class: 'check' }, confirm, el('span', {}, 'I have read what this transaction does, checked the full destination address and amount, and I approve it.')),
  ];
  if (IN_APP_ONLY) panel.replaceChildren(...approve, el('div', { class: 'row' }, inAppBtn, reject));
  else
    panel.replaceChildren(
      ...approve,
      el('div', { class: 'row' }, freighter, inAppBtn, reject),
      el('h2', { class: 'spaced' }, 'Any other wallet (xBull, LOBSTR, Stellar Lab…)'),
      el('p', { class: 'muted' }, 'Copy the transaction below, open it in your wallet\'s "sign transaction" screen on TESTNET, check it shows the same payment, sign it (do not submit it), then paste the signed XDR back here.'),
      xdrBox,
      el('div', { class: 'row' }, copy),
      pasted,
      el('div', { class: 'row' }, pastedKey),
      el('div', { class: 'row' }, submitPasted),
    );
  confirm.addEventListener('change', () => {
    for (const b of [freighter, submitPasted, ...(inApp ? [inAppBtn] : [])]) confirm.checked ? b.removeAttribute('disabled') : b.setAttribute('disabled', '');
  });
  copy.addEventListener('click', async () => {
    await navigator.clipboard.writeText(round.txXdr).then(
      () => status('info', 'Transaction XDR copied. Sign it in your wallet on TESTNET, then paste the signed XDR below.'),
      () => {
        xdrBox.select();
        status('info', 'Select-all is active in the box: copy it with Ctrl+C.');
      },
    );
  });

  freighter.addEventListener('click', async () => {
    freighter.setAttribute('disabled', '');
    try {
      if (!(await isConnected()).isConnected) throw new Error('Freighter is not installed in this browser.');
      const net = await getNetwork();
      if (net.networkPassphrase !== round.networkPassphrase) throw new Error(`Freighter is on ${net.network}; switch it to ${round.network.toUpperCase()} and try again.`);
      const access = await requestAccess();
      if (access.error) throw new Error(String(access.error.message ?? access.error));
      const res = await signTransaction(round.txXdr, { networkPassphrase: round.networkPassphrase, address: access.address });
      if (res.error) throw new Error(String(res.error.message ?? res.error));
      await afterSign(round, await submitWalletSigned(round, tx, res.signedTxXdr, res.signerAddress || access.address, 'Freighter'));
    } catch (e) {
      status('stop', (e as Error).message);
      freighter.removeAttribute('disabled');
    }
  });

  inAppBtn.addEventListener('click', async () => {
    if (!inApp) return;
    inAppBtn.setAttribute('disabled', '');
    try {
      const sig = await signBytes(inApp, new Uint8Array(tx.hash()));
      if (!Keypair.fromPublicKey(inApp.publicKey).verify(Buffer.from(tx.hash()), Buffer.from(sig))) throw new Error('local verification of the new signature failed');
      await afterSign(round, await api('POST', `/v1/rounds/${round.roundId}/signatures`, { publicKey: inApp.publicKey, signature: Buffer.from(sig).toString('base64') }));
    } catch (e) {
      status('stop', `Signing failed: ${(e as Error).message}`);
      inAppBtn.removeAttribute('disabled');
    }
  });

  submitPasted.addEventListener('click', async () => {
    try {
      const pub = pastedKey.value.trim();
      if (!StrKey.isValidEd25519PublicKey(pub)) throw new Error('enter the public address (G…) that signed');
      await afterSign(round, await submitWalletSigned(round, tx, pasted.value, pub, 'Your wallet'));
    } catch (e) {
      status('stop', (e as Error).message);
    }
  });

  reject.addEventListener('click', async () => {
    try {
      await api('POST', `/v1/rounds/${round.roundId}/reject`, { reason: 'rejected on signing page' });
      status('info', 'You rejected this payment. The round is closed.');
      panel.hidden = true;
    } catch (e) {
      status('stop', (e as Error).message);
    }
  });
}

async function afterSign(round: Round, result: { state: string; coverage?: { needed: number; present: number } }) {
  if (result.state !== 'open') {
    status('ok', `Signed. Round is now ${result.state}.`);
    $('sign').replaceChildren(el('h2', {}, 'Done'), el('p', {}, `Round ${result.state}.`));
    return;
  }
  status('ok', `Your signature is accepted. ${result.coverage ? `Weight ${result.coverage.present} of ${result.coverage.needed} collected; ` : ''}waiting for the other approver.`);
  if (__SIGNER_PRODUCTION__ || !DEMO) {
    $('sign').replaceChildren(el('h2', {}, 'Signed'), el('p', {}, 'You can close this tab. The payment is submitted automatically once enough approvers have signed.'));
    return;
  }
  const ben = el('button', { class: 'primary', type: 'button' }, 'Demo: Ben (second approver) co-signs');
  $('sign').replaceChildren(el('h2', {}, 'Waiting for the other approver'), ben);
  ben.addEventListener('click', async () => {
    ben.setAttribute('disabled', '');
    status('info', 'Ben is signing and the payment is being submitted to the network…');
    const r = (await (await fetch(`${API}/demo/ben-signs`, { method: 'POST' })).json()) as { state: string; confirmed?: { state: string } | null };
    const ok = r.confirmed?.state === 'confirmed';
    status(ok ? 'ok' : 'info', ok ? `Payment confirmed on ${round.network}. Both approvals were enforced by the network.` : `Round ${r.state}${r.confirmed ? `, result: ${r.confirmed.state}` : ''}.`);
    $('sign').replaceChildren(el('h2', {}, 'Done'), el('p', {}, `Round ${r.state}. On-chain result: ${r.confirmed?.state ?? 'pending'}.`), explorerLink('tx', round.txHash, round.network));
  });
}

// ---------------------------------------------------------------------------------------------
// ---------------------------------------------------------------------------------------------
// Vault setup mode (#setup=<ticket>): a throwaway account key lives only in this function's memory.

/** A signer of the planned vault, as GET /v1/vault-setup describes it. */
interface PlanSigner {
  key: string;
  role: string;
  weight: number;
  displayName?: string;
  /** The device class the safety checker counts (a declared key is a wallet key while the pilot switch is off). */
  device?: string;
  /** Hardware the person only declared (ADR 023, D1): shown in red. */
  declared?: boolean;
}

/** Red, bold text: declared hardware and other warnings that must not be missed. */
const red = (text: string) => el('strong', { class: 'red' }, text);

/**
 * One signer of the vault: name, role and weight, the key code (computed here from the key, not taken
 * from the server), the device class in words, declared hardware in red, and whether it is this
 * device's in-app key. The first screen lists the plan's signers; the review screen lists the keys and
 * weights decoded from the setup transaction itself (with the plan's name and type matched by key), so
 * the codes people check with each key's owner (for example by phone) are those of the keys signed.
 */
function signerItem(s: PlanSigner, onThisDevice: boolean): HTMLElement {
  const code = keyCode(s.key);
  const type = s.declared
    ? red(`declared hardware, NOT verified${s.device && s.device !== 'hardware_other' ? ' (counts as a wallet key)' : ''}`)
    : el('span', {}, s.device ? deviceInWords(s.device, false) : 'device type not given');
  return el(
    'li',
    {},
    el('strong', {}, s.displayName ?? 'Unnamed signer'),
    ` (${s.role.replace('_', ' ')}, weight ${s.weight})`,
    el('br'),
    el('span', { class: 'mono' }, code ? `Key code ${code}` : `Not a valid key: ${s.key}`),
    ' · ',
    type,
    ...(onThisDevice ? [' · ', el('strong', {}, 'this is the key on this device')] : []),
  );
}

async function vaultSetupFlow(setup: string) {
  document.title = 'Create a Vault';
  document.querySelector('h1')!.textContent = 'Create a vault';
  const call = async <T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> => {
    const res = await fetch(`${API}${path}`, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${setup}` }, ...(method === 'POST' ? { body: JSON.stringify(body ?? {}) } : {}) });
    const data = (await res.json()) as T & { error?: { code: string; message: string } };
    if (!res.ok) throw Object.assign(new Error(data.error?.message ?? `HTTP ${res.status}`), { code: data.error?.code });
    return data;
  };
  let info: { purpose: string; network: NetworkName; completed: boolean; plan: { thresholds: { low: number; medium: number; high: number }; signers: (PlanSigner & SetupPlanSigner)[] } };
  try {
    info = await call('GET', '/v1/vault-setup');
  } catch (e) {
    return status('stop', (e as Error).message);
  }
  if (info.completed) return status('ok', 'This vault is already set up. You can close this tab.');
  // The key this page keeps is an in-app key for certain: a plan that lists it as another type is refused.
  const here = await loadKey().catch(() => null);
  // The rules shown are worked out here from the plan's thresholds and weights (not the server's own
  // description), and only for a plan that keeps every safety rule (src/setup-check.ts, unit-tested).
  const problem = planProblem(info.plan, here?.publicKey);
  if (problem) return status('stop', `STOP: this vault plan is not safe to set up: ${problem}. Nothing was signed.`);
  const panel = $('sign');
  panel.hidden = false;
  const list = el('ul');
  for (const s of planRulesInWords(info.plan)) list.append(el('li', {}, s));
  const signers = el('ol');
  for (const s of info.plan.signers) signers.append(signerItem(s, here?.publicKey === s.key));
  const start = el('button', { class: 'primary', type: 'button' }, `Create the ${info.purpose.replace('_', ' ')} vault on ${info.network}`);
  panel.replaceChildren(
    el('h2', {}, `New ${info.purpose.replace('_', ' ')} vault`),
    el('p', {}, 'Signing rules for the new vault, worked out on this device from the plan:'),
    list,
    el('p', { class: 'muted' }, 'Signers:'),
    signers,
    el('p', { class: 'muted' }, "Before anything is signed, this page checks that the setup transaction adds exactly these keys with these weights and sets these thresholds, and that the rules above hold for it, and stops if not. Each signer's name, role and type come from the server: check each key code and type with its owner, and that each role is the one you meant."),
    el('div', { class: 'row' }, start),
  );
  status('info', `Network: ${info.network}. A temporary key is generated in this tab only, used once, and discarded.`);

  start.addEventListener('click', async () => {
    start.setAttribute('disabled', '');
    let temp: Keypair | null = Keypair.random();
    try {
      status('info', 'Funding the new account with test XLM…');
      await call('POST', '/v1/vault-setup/fund', { publicKey: temp.publicKey() });
      let built: { txXdr: string; txHash: string; network: NetworkName; networkPassphrase: string; explanationHash: string; explainContext: ExplainContext } | null = null;
      for (let i = 0; i < 10 && !built; i++) {
        try {
          built = await call('POST', '/v1/vault-setup/build');
        } catch (e) {
          // ACCOUNT_NOT_FOUND: what servers answered before the code was renamed.
          const code = (e as { code?: string }).code;
          if (code !== 'ACCOUNT_NOT_READY' && code !== 'ACCOUNT_NOT_FOUND') throw e;
          await new Promise((r) => setTimeout(r, 2000));
        }
      }
      if (!built) throw new Error('the new account did not appear on the network in time; try again');
      const check = checkRound(built);
      if (!check.ok) throw new Error(`STOP: the setup transaction does not match what the server described (${check.reason}). Nothing was signed.`);
      // checkRound ties the network to the bytes (the passphrase they are signed for); it must be the one shown.
      const network = built.network;
      if (network !== info.network) throw new Error(`STOP: the setup transaction is for ${network}, not ${info.network} as shown on the first screen. Nothing was signed.`);
      if (check.tx.source !== temp.publicKey()) throw new Error('STOP: the setup transaction is for a different account. Nothing was signed.');
      // The transaction must add exactly the planned keys and weights, set the planned thresholds, do
      // nothing else, and keep the safety rules for what it sets (src/setup-check.ts, unit-tested): the
      // plan is the server's word, and so are the planned thresholds.
      const mismatch = setupPlanMismatch(check.tx, info.plan, temp.publicKey(), here?.publicKey);
      const read = readSetupTransaction(check.tx, temp.publicKey());
      if (mismatch || !read.ok)
        throw new Error(`STOP: the setup transaction failed the check on this device: ${mismatch ?? (read.ok ? 'unknown' : read.reason)}. Nothing was signed.`);
      const planned = new Map(info.plan.signers.map((s) => [s.key, s]));
      const added = el('ol');
      for (const s of read.setup.signers) added.append(signerItem({ ...planned.get(s.key)!, key: s.key, weight: s.weight }, here?.publicKey === s.key));
      const t = read.setup.thresholds;
      const ops = el('ol');
      for (const op of check.local.operations) ops.append(el('li', {}, op.summary));
      const confirm = el('input', { type: 'checkbox' }) as HTMLInputElement;
      const go = el('button', { class: 'primary', type: 'button', disabled: '' }, 'Sign once and create the vault');
      panel.replaceChildren(
        el('h2', {}, 'Review the setup transaction'),
        el('p', { class: 'muted' }, `Checked on this device: the transaction does exactly what the server described, adds exactly the planned keys with the planned weights, sets the planned thresholds, and keeps the rules shown on the first screen. New vault address: ${temp.publicKey()}`),
        el('p', {}, 'Signers this transaction adds. Each key code is computed on this device from the transaction itself. Before you sign, check each code and type with its owner (for example by phone), and that each role is the one you meant.'),
        added,
        el('p', {}, `Thresholds it sets: low ${t.low}, medium ${t.medium}, high ${t.high}. The temporary key's weight becomes 0.`),
        el('p', {}, `Network it is signed for: ${network}.`),
        el('p', { class: 'muted' }, 'Everything the transaction does, decoded on this device:'),
        ops,
        el('label', { class: 'check' }, confirm, el('span', {}, 'These are the right people and the right rules. After this, only they can move funds from this vault.')),
        el('div', { class: 'row' }, go),
      );
      status('ok', 'Setup transaction checked on this device: it matches the plan and keeps its rules.');
      confirm.addEventListener('change', () => (confirm.checked ? go.removeAttribute('disabled') : go.setAttribute('disabled', '')));
      let signedXdr: string | null = null;
      go.addEventListener('click', async () => {
        go.setAttribute('disabled', '');
        try {
          if (!signedXdr) {
            check.tx.sign(temp!);
            temp = null; // the temporary key is no longer needed; after setup its weight is 0
            signedXdr = check.tx.toXDR();
          }
          status('info', 'Submitting to the network…');
          const done = await call<{ walletId: string; status: string; address: string }>('POST', '/v1/vault-setup/submit', { signedXdr });
          status(done.status === 'active' ? 'ok' : 'stop', done.status === 'active' ? 'Vault created and verified against every safety rule. You can close this tab and refresh the console.' : 'Vault created, but its signer setup failed a safety check; it is read-only.');
          panel.replaceChildren(el('h2', {}, 'Done'), el('p', { class: 'mono' }, done.address), explorerLink('account', done.address, network));
        } catch (e) {
          status('stop', (e as Error).message);
          // Sending the same signed transaction again is safe: the server first checks whether it
          // already landed, and the network applies it at most once. Nothing is signed again.
          if (signedXdr) {
            go.textContent = 'Try again';
            go.removeAttribute('disabled');
          }
        }
      });
    } catch (e) {
      temp = null;
      status('stop', (e as Error).message);
      start.removeAttribute('disabled');
    }
  });
}

// ---------------------------------------------------------------------------------------------
// Signing-key registration mode (#register=<link>, ADR 023). The link comes from the console (Team →
// Register a signing key). It can only register a key: it never signs anything (invariant 3).

/** Ask the browser to keep this site's data (and so the in-app key) instead of clearing it under storage pressure. */
async function keepStorage(): Promise<boolean> {
  try {
    if (await navigator.storage?.persisted?.()) return true;
    return (await navigator.storage?.persist?.()) === true;
  } catch {
    return false;
  }
}

async function registerFlow(link: string) {
  document.title = 'Register a Signing Key';
  document.querySelector('h1')!.textContent = 'Register a signing key';
  document.querySelector('.sub')!.textContent =
    'Separate signing page. It builds the registration message on your device and checks the signature before sending it. Your private key never leaves this browser or your wallet.';
  const call = async <T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> => {
    let res: Response;
    try {
      res = await fetch(`${API}${path}`, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${link}` }, ...(method === 'POST' ? { body: JSON.stringify(body ?? {}) } : {}) });
    } catch (e) {
      throw new RegisterError(`Could not reach the server (${(e as Error).message}). Nothing was registered.`);
    }
    const data = (await res.json().catch(() => ({}))) as T & { error?: { code: string; message: string } };
    if (!res.ok) throw new ApiError(data.error?.code, registrationErrorInWords(data.error?.code, data.error?.message ?? `HTTP ${res.status}`));
    return data;
  };
  const stop = (e: unknown) => status('stop', e instanceof Error ? e.message : String(e));

  let info: RegistrationInfo;
  try {
    info = checkRegistrationInfo(await call('GET', '/v1/key-registration'));
  } catch (e) {
    return stop(e);
  }
  const here = await loadKey().catch(() => null);
  const hereCode = here ? keyCode(here.publicKey) : null;

  // Whose key: the person checks this before choosing a key.
  const existing = el('ul');
  for (const k of info.existingKeys)
    existing.append(
      el('li', {}, el('span', { class: 'mono' }, k.code), ' · ', k.declared ? red(deviceInWords(k.deviceClass, true)) : deviceInWords(k.deviceClass, false), ...(k.code === hereCode ? [' · ', el('strong', {}, 'this is the key on this device')] : [])),
    );
  const facts = el('dl');
  const kv = (k: string, v: string | Node) => facts.append(el('dt', {}, k), el('dd', {}, v));
  kv('Network', info.network);
  kv('This link expires', `${new Date(info.expiresAt).toLocaleString()} (it works once)`);
  kv('Keys already registered', info.existingKeys.length ? existing : 'none');
  $('review').hidden = false;
  $('review').replaceChildren(
    el(
      'div',
      { class: 'panel' },
      el('h2', {}, 'Whose key'),
      el('p', {}, el('strong', {}, `You are registering a signing key for ${info.displayName}${info.email ? ` (${info.email})` : ''} in ${info.orgName}.`)),
      facts,
      el('p', { class: 'muted' }, 'If this is not you, close this tab and tell your admin.'),
    ),
  );

  // Choose the key.
  const panel = $('sign');
  panel.hidden = false;
  const inAppBtn = el('button', { class: 'primary', type: 'button' }, here ? "Use this browser's in-app key" : 'Create an in-app key on this browser');
  const freighterBtn = el('button', { type: 'button' }, 'Use Freighter');
  const pasteBtn = el('button', { type: 'button' }, 'Use another wallet (paste a signature)');
  const declared = el('input', { type: 'checkbox', id: 'declared' }) as HTMLInputElement;
  const pubIn = el('input', { type: 'text', id: 'paste-key', autocomplete: 'off', spellcheck: 'false', placeholder: "Your wallet's PUBLIC address (G…). Never a secret key." }) as HTMLInputElement;
  const msgBox = el('textarea', { rows: '8', readonly: '', id: 'paste-message', placeholder: 'Enter your public address above first.' }) as HTMLTextAreaElement;
  const copyBtn = el('button', { type: 'button' }, 'Copy the message');
  const sigIn = el('textarea', { rows: '3', id: 'paste-signature', autocomplete: 'off', spellcheck: 'false', placeholder: 'The signature your wallet made (base64, 88 characters).' }) as HTMLTextAreaElement;
  const pasteGo = el('button', { class: 'primary', type: 'button' }, 'Check the signature and register');
  const pasteBox = el(
    'div',
    {},
    el('h2', { class: 'spaced' }, 'Another wallet'),
    el('label', { for: 'paste-key' }, "1. Your wallet's public address (G…)"),
    pubIn,
    el('p', {}, `2. In your wallet, sign this exact message as a signed message (SEP-53, "sign message"; not a transaction), on ${info.network.toUpperCase()}:`),
    msgBox,
    el('div', { class: 'row' }, copyBtn),
    el('p', {}, '3. Paste the signature here:'),
    sigIn,
    el('div', { class: 'row' }, pasteGo),
  );
  pasteBox.hidden = true;
  const buttons = [inAppBtn, freighterBtn, pasteBtn, pasteGo];
  const busy = (on: boolean) => buttons.forEach((b) => (on ? b.setAttribute('disabled', '') : b.removeAttribute('disabled')));
  panel.replaceChildren(
    el('h2', {}, 'Choose the key'),
    el('p', { class: 'muted' }, "In-app key: made by this browser, which never lets anyone read its private part, not even this page. It stays in this browser profile only, so use one browser profile per person."),
    el('p', { class: 'muted' }, 'Freighter or another wallet: your wallet signs a short message. That is not a transaction: it moves nothing and costs nothing.'),
    ...(info.declaredHardwareAllowed
      ? [
          el('label', { class: 'check' }, declared, el('span', {}, 'Declared hardware (not verified): this wallet key is on a hardware device.')),
          el(
            'p',
            {},
            red(
              'For the internal pilot test only. Ticking this marks the key as hardware, which lets it be a vault\'s hardware cold backup, on your word alone: nobody checks it. It shows in red everywhere. Only for Freighter or another wallet, never for an in-app key.',
            ),
          ),
        ]
      : []),
    el('div', { class: 'row' }, inAppBtn, ...(IN_APP_ONLY ? [] : [freighterBtn, pasteBtn])),
    pasteBox,
  );
  status('info', 'Choose the key to register. Nothing is sent until its signature checks out on this device.');

  /** Check the proof here, send it, and show the key code. */
  const finish = async (publicKey: string, method: RegistrationMethod, isDeclared: boolean, message: string, proof: string, notes: Node[] = []) => {
    if (!(await verifyProofLocally(publicKey, message, proof)))
      throw new RegisterError(
        'The signature does not match the registration message on this page, so nothing was sent. If you used a wallet: it may not support SEP-53 signed messages, or it signed with a different address.',
      );
    const sig = Buffer.from(signatureBytes(proof)!).toString('base64');
    status('info', 'Signature checked on this device. Registering…');
    const r = await call<{ status: 'registered' | 'already_registered'; code: string; deviceClass: string; declared: boolean; alertsEmailed?: boolean }>('POST', '/v1/key-registration', {
      publicKey,
      method,
      ...(isDeclared ? { declaredHardware: true } : {}),
      proof: sig,
    });
    // The code shown is computed here from the key, not taken from the server's answer.
    const code = keyCode(publicKey)!;
    const fresh = r.status === 'registered';
    // An email alert is mentioned only when the server says one is being sent (alertsEmailed).
    const alertLine = alertNote(r.status, r.alertsEmailed);
    status('ok', fresh ? 'Key registered.' : 'This key was already registered to you. Nothing changed.');
    $('review').hidden = true;
    panel.replaceChildren(
      el('h2', {}, fresh ? 'Key registered' : 'Already registered'),
      el('p', {}, `Signing key of ${info.displayName}${info.email ? ` (${info.email})` : ''}.`),
      el('p', {}, 'Your key code:'),
      el('p', { class: 'mono key-code', id: 'key-code' }, code),
      el('p', {}, el('strong', {}, 'Read this code to your admin when they phone you, and tell them what kind of key it is. They should check both before creating a vault.')),
      el('p', {}, 'Type: ', r.declared ? red(deviceInWords(r.deviceClass, true)) : deviceInWords(r.deviceClass, false)),
      ...notes,
      ...(alertLine ? [alertLine.emailed ? el('p', { class: 'muted' }, alertLine.text) : el('div', { class: 'warn caution' }, alertLine.text)] : []),
      el('p', { class: 'muted' }, 'You can close this tab.'),
    );
  };
  const failed = (e: unknown) => {
    busy(false);
    stop(e);
  };

  inAppBtn.addEventListener('click', async () => {
    busy(true);
    try {
      const device = deviceFor('in_app', declared.checked);
      let key = await loadKey();
      if (!key) {
        if (!(await ed25519Supported())) throw new RegisterError('This browser cannot create in-app keys. Use a current Chrome, or Freighter.');
        key = (await createKey()).key; // never replaces an existing key; refuses an exportable one
      }
      const notes = (await keepStorage())
        ? []
        : [el('div', { class: 'warn caution' }, 'This browser may delete the key if site data is cleared (for example "clear browsing data"; Safari also clears it after 7 days without a visit). Chrome is recommended.')];
      const message = buildRegistrationMessage(info, key.publicKey, device);
      await finish(key.publicKey, 'in_app', false, message, await sep53SignInApp(key, message), notes);
    } catch (e) {
      failed(e);
    }
  });

  freighterBtn.addEventListener('click', async () => {
    busy(true);
    try {
      if (!(await isConnected()).isConnected) throw new RegisterError('Freighter is not installed in this browser.');
      const passphrase = passphraseFor(info.network);
      const net = await getNetwork();
      if (net.error) throw new RegisterError(`Freighter: ${String(net.error.message ?? net.error)}`);
      if (net.networkPassphrase !== passphrase) throw new RegisterError(`Freighter is on ${net.network || 'another network'}. Switch it to ${info.network.toUpperCase()} and try again.`);
      const access = await requestAccess();
      if (access.error) throw new RegisterError(`Freighter: ${String(access.error.message ?? access.error)}`);
      if (!StrKey.isValidEd25519PublicKey(access.address)) throw new RegisterError('Freighter did not give a public address.');
      const isDeclared = declared.checked;
      const message = buildRegistrationMessage(info, access.address, deviceFor('freighter', isDeclared));
      status('info', 'Freighter is asking you to sign the registration message.');
      const res = await signMessage(message, { address: access.address, networkPassphrase: passphrase });
      if (res.error) throw new RegisterError(`Freighter: ${String(res.error.message ?? res.error)}`);
      if (res.signerAddress && res.signerAddress !== access.address) throw new RegisterError('Freighter signed with a different address than the one it gave. Nothing was registered.');
      await finish(access.address, 'freighter', isDeclared, message, normaliseFreighterSignature(res.signedMessage));
    } catch (e) {
      failed(e);
    }
  });

  // Paste: the message is rebuilt whenever the address or the declared box changes.
  const refreshMessage = () => {
    const pub = pubIn.value.trim();
    try {
      msgBox.value = StrKey.isValidEd25519PublicKey(pub) ? buildRegistrationMessage(info, pub, deviceFor('pasted', declared.checked)) : '';
    } catch (e) {
      msgBox.value = '';
      stop(e);
    }
  };
  /** Clear a pasted secret key at once: it never stays on the page and is never sent. */
  const guard = (input: HTMLInputElement | HTMLTextAreaElement) => {
    if (!looksLikeSecretKey(input.value)) return false;
    input.value = '';
    status('stop', SECRET_KEY_WARNING);
    return true;
  };
  pasteBtn.addEventListener('click', () => {
    pasteBox.hidden = false;
    pubIn.focus();
  });
  pubIn.addEventListener('input', () => {
    if (!guard(pubIn)) refreshMessage();
  });
  sigIn.addEventListener('input', () => void guard(sigIn));
  declared.addEventListener('change', refreshMessage);
  copyBtn.addEventListener('click', async () => {
    if (!msgBox.value) return status('stop', 'Enter your public address (G…) first.');
    await navigator.clipboard.writeText(msgBox.value).then(
      () => status('info', 'Message copied. Sign it in your wallet as a signed message, then paste the signature below.'),
      () => {
        msgBox.select();
        status('info', 'Select-all is active in the message box: copy it with Ctrl+C.');
      },
    );
  });
  pasteGo.addEventListener('click', async () => {
    if (guard(pubIn) || guard(sigIn)) return;
    busy(true);
    try {
      const pub = pubIn.value.trim();
      if (!StrKey.isValidEd25519PublicKey(pub)) throw new RegisterError('That is not a valid public address (it starts with G and has 56 characters).');
      if (!signatureBytes(sigIn.value)) throw new RegisterError('That is not a signature: expected base64 of 64 bytes (88 characters, ending in ==).');
      const isDeclared = declared.checked;
      const message = buildRegistrationMessage(info, pub, deviceFor('pasted', isDeclared));
      await finish(pub, 'pasted', isDeclared, message, sigIn.value);
    } catch (e) {
      failed(e);
    }
  });
}

async function main() {
  if (registerTicket) return registerFlow(registerTicket);
  if (setupTicket) return vaultSetupFlow(setupTicket);
  if (!ticket) {
    if (__SIGNER_PRODUCTION__) {
      document.title = 'Signing Page';
      document.querySelector('h1')!.textContent = 'Signing page';
      return status('info', 'Open this page from the console. Review and sign, Create vault and Register a signing key each bring you here with a one-time link.');
    }
    if (!person) {
      // Development convenience: the demo servers publish the demo person's id.
      const info = (await fetch(`${API}/demo/info`).then((r) => r.json()).catch(() => ({}))) as { personId?: string; anaPersonId?: string; roundId?: string | null };
      person = info.personId ?? info.anaPersonId ?? '';
      if (!roundId && info.roundId) roundId = info.roundId;
    }
    if (!/^[0-9a-f-]{36}$/.test(person)) return status('stop', 'Open this page from the console (Review and sign), or run a demo server.');
  }

  const inApp = await loadKey();
  if (!roundId) {
    // Written as a block the bundler can drop: the production page has no setup panel at all.
    if (!__SIGNER_PRODUCTION__ && DEMO) {
      status('info', 'No signing round yet.');
      return setupPanel();
    }
    return status('stop', 'This signing link is incomplete. Open it again from the console.');
  }

  let round: Round;
  try {
    round = await api<Round>('GET', `/v1/rounds/${roundId}`);
  } catch (e) {
    return status('stop', `Could not load the round: ${(e as Error).message}`);
  }

  // Independent re-decode and comparison (src/verify.ts, unit-tested).
  const check = checkRound(round);
  if (!check.ok) {
    const why: Record<string, string> = {
      NETWORK_MISMATCH: 'Network mismatch between the round and its passphrase. Do not sign.',
      XDR_INVALID: 'The transaction could not be decoded. Do not sign.',
      TX_HASH_MISMATCH: 'STOP: the transaction hash the server reported does not match the transaction you would sign. Do not sign.',
      EXPLANATION_MISMATCH: 'STOP: what the server showed does not match the transaction you would sign. Do not sign.',
      INCOMPLETE: 'This transaction cannot be fully explained. Signing is blocked.',
    };
    status('stop', why[check.reason]!);
    if (check.local) renderReview(round, check.local);
    return;
  }
  status('ok', `Verified on this device: the transaction below is exactly what the server described (${round.network}).`);
  renderReview(round, check.local);
  if (round.state !== 'open') return status('info', `This round is ${round.state}; nothing to sign.`);
  signPanel(round, check.tx, inApp);
}

void main();
