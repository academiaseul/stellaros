// Explainer front end. Every value from the transaction is untrusted (memos, asset codes,
// data entries), so we only ever set textContent, never innerHTML.
'use strict';

const $ = (id) => document.getElementById(id);

// The same list as UNSAFE_TEXT in packages/lookup/src/text.ts (a test compares them): control,
// invisible and direction-changing characters are shown as their code, e.g. \u{202e}.
const UNSAFE_TEXT = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u{2800}\u{a0}\u{1680}\u{2000}-\u{200a}\u{202f}\u{205f}\u{3000}]/gu;
const visible = (s) => String(s).replace(UNSAFE_TEXT, (c) => `\\u{${c.codePointAt(0).toString(16)}}`);
// Indented JSON: the line breaks of the indentation stay, anything else unsafe becomes \uXXXX.
const rawJson = (value) =>
  JSON.stringify(value, null, 2).replace(UNSAFE_TEXT, (c) => (c === '\n' ? c : Array.from({ length: c.length }, (_, i) => `\\u${c.charCodeAt(i).toString(16).padStart(4, '0')}`).join('')));

function el(tag, attrs, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (k === 'class') node.className = v;
    else node.setAttribute(k, v);
  }
  for (const c of children) node.append(c instanceof Node ? c : document.createTextNode(visible(c)));
  return node;
}

function kv(dl, key, value) {
  dl.append(el('dt', {}, key), el('dd', {}, value));
}

function render(data) {
  const e = data.explanation;
  const dangers = e.warnings.filter((w) => w.severity === 'danger');
  const verdict = $('verdict');
  if (e.completeness === 'partial' || dangers.length) {
    verdict.className = 'verdict block';
    verdict.textContent = e.completeness === 'partial'
      ? 'Not fully explained: do not sign without independent verification.'
      : `${dangers.length} serious warning${dangers.length === 1 ? '' : 's'}: read them before signing.`;
  } else if (e.warnings.some((w) => w.severity === 'caution')) {
    verdict.className = 'verdict review';
    verdict.textContent = 'Fully explained, with points to check.';
  } else {
    verdict.className = 'verdict clear';
    verdict.textContent = 'Fully explained. No warnings from the checks this tool can run without account context.';
  }

  const warnings = $('warnings');
  warnings.replaceChildren();
  if (!e.warnings.length) warnings.append(el('p', { class: 'hint' }, 'None.'));
  for (const w of e.warnings) {
    warnings.append(
      el('div', { class: `warn ${w.severity}` },
        el('strong', {}, w.severity === 'danger' ? 'Danger' : w.severity === 'caution' ? 'Check' : 'Note'),
        ' ',
        w.opIndex !== undefined ? `(operation ${w.opIndex + 1}) ` : '',
        w.message, ' ', el('code', {}, w.code)),
    );
  }

  const ops = $('ops');
  ops.replaceChildren();
  for (const op of e.operations) {
    const badges = [el('span', { class: `badge ${op.threshold === 'high' ? 'high' : ''}` }, `${op.threshold} threshold`)];
    if (!op.fullyExplained) badges.push(el('span', { class: 'badge partial' }, 'partially explained'));
    ops.append(el('li', {}, ...badges, op.summary));
  }

  const th = $('thresholds');
  th.replaceChildren();
  for (const t of e.thresholds) {
    const via = t.via === 'soroban_auth' ? ' (signs a contract authorisation entry)' : '';
    const weight = t.weightNeeded !== undefined ? `; weight needed ${t.weightNeeded}, present ${t.weightPresent}` : '';
    kv(th, t.account, `${t.required} threshold${via}${weight}`);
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
  const p = e.envelope.preconditions;
  kv(env, 'Valid until', p.maxTime || 'never expires');
  if (p.minSeqNum) kv(env, 'Minimum account sequence', p.minSeqNum);
  kv(env, 'Signatures attached', String(e.envelope.signatureCount));
  kv(env, 'Explanation hash', data.explanationHash);
  $('raw').textContent = rawJson(e);
  $('result').hidden = false;
}

async function go() {
  const button = $('go');
  const error = $('error');
  error.hidden = true;
  button.disabled = true;
  try {
    const res = await fetch('/api/explain', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ input: $('input').value, network: $('network').value }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error ? data.error.message : `request failed (${res.status})`);
    render(data);
  } catch (err) {
    $('result').hidden = true;
    error.textContent = visible(err.message);
    error.hidden = false;
  } finally {
    button.disabled = false;
  }
}

document.addEventListener('DOMContentLoaded', () => {
  $('go').addEventListener('click', go);
  $('input').addEventListener('keydown', (ev) => { if ((ev.ctrlKey || ev.metaKey) && ev.key === 'Enter') go(); });
});
