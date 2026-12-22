/**
 * The audit log verifier (verify.html, decision D7): load an audit export, recompute its hash chain
 * in the browser with the same verifyChain the server runs (packages/audit), and show the result.
 * The page's CSP allows no network requests (connect-src 'none'): the file never leaves the device.
 *
 * The tamper buttons work on a copy in memory: 'Change one record' edits one record and the chain
 * breaks there; 'Recompute every hash after it' does what someone who controls the database could
 * do, and the chain verifies again, but it no longer reaches the head hash the visitor kept.
 * Everything from the file is shown with textContent, never parsed as HTML.
 */
import { GENESIS, hashRecord, verifyChain, type AuditRecord, type VerifyResult } from '@stellaros/audit';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const HEX64 = /^[0-9a-f]{64}$/;

/** The records as loaded, the copy the tamper buttons edit, and what was done to it. */
let original: AuditRecord[] = [];
let originalHead = '';
let current: AuditRecord[] = [];
let fileName = '';
let changed: { seq: number; what: string } | null = null;
let rewritten = false;

const clone = (rs: AuditRecord[]) => JSON.parse(JSON.stringify(rs)) as AuditRecord[];
const bySeq = (rs: AuditRecord[]) => [...rs].sort((a, b) => a.seq - b.seq);
const short = (h: string) => `${h.slice(0, 6)}…${h.slice(-6)}`;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

/** Accept what the demo's download saves (the API's { records, verification, head }) or a bare list. */
function parseExport(text: string): AuditRecord[] {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error('This file is not JSON. Choose the file that "Download the audit export" saved.');
  }
  const records = Array.isArray(data) ? data : (data as { records?: unknown } | null)?.records;
  if (!Array.isArray(records)) throw new Error('No audit records in this file: expected an object with a "records" list, as the demo saves it.');
  if (records.length === 0) throw new Error('This export has no records, so there is nothing to verify.');
  records.forEach((raw, i) => {
    const r = (raw ?? {}) as Record<string, unknown>;
    const isStr = (k: string) => typeof r[k] === 'string';
    const bad = [
      !Number.isInteger(r.seq) && 'seq',
      !(isStr('prevHash') && HEX64.test(r.prevHash as string)) && 'prevHash',
      !(isStr('hash') && HEX64.test(r.hash as string)) && 'hash',
      ...['orgId', 'eventType', 'subjectRef', 'actor', 'at'].map((k) => !isStr(k) && k),
      !(r.payload && typeof r.payload === 'object' && !Array.isArray(r.payload)) && 'payload',
    ].filter(Boolean);
    if (bad.length) throw new Error(`Entry ${i + 1} in the file is not an audit record (missing or malformed: ${bad.join(', ')}).`);
  });
  if (new Set(records.map((r) => (r as AuditRecord).orgId)).size > 1)
    throw new Error('This file mixes records of more than one organisation. Each organisation has its own chain: export one at a time.');
  return records as AuditRecord[];
}

/** Edit one record: the payment amount if the log has a payment, otherwise a record's time. */
function changeOne(rs: AuditRecord[]): { seq: number; what: string } {
  const sorted = bySeq(rs);
  const pay = sorted.find((r) => r.eventType === 'proposal.created' && typeof (r.payload as { intent?: { amount?: unknown } }).intent?.amount === 'string');
  if (pay) {
    const intent = (pay.payload as { intent: { amount: string } }).intent;
    const was = intent.amount;
    intent.amount = was.replace(/^\d+/, (d) => `${d}0`);
    return { seq: pay.seq, what: `the payment amount in record ${pay.seq} (${pay.eventType}) from ${was} to ${intent.amount}` };
  }
  const r = sorted[Math.floor((sorted.length - 1) / 2)]!;
  const t = Date.parse(r.at);
  r.at = Number.isNaN(t) ? `${r.at} ` : new Date(t - 3_600_000).toISOString();
  return { seq: r.seq, what: `the time of record ${r.seq} (${r.eventType}) to one hour earlier` };
}

/** What someone who controls the database could do after an edit: recompute every later hash. */
function rehashFrom(rs: AuditRecord[], seq: number) {
  const sorted = bySeq(rs);
  let prev = sorted.find((r) => r.seq === seq - 1)?.hash ?? GENESIS;
  for (const r of sorted) {
    if (r.seq < seq) continue;
    r.prevHash = prev;
    r.hash = hashRecord(prev, r);
    prev = r.hash;
  }
}

function verify(rs: AuditRecord[]): VerifyResult {
  try {
    return verifyChain(rs);
  } catch (e) {
    return { ok: false, brokenAt: 0, reason: `the records could not be read (${(e as Error).message})` };
  }
}

const verdict = (res: VerifyResult) =>
  res.ok ? `Chain intact: ${res.count} records.` : res.brokenAt ? `Chain broken at record ${res.brokenAt}: ${res.reason}.` : `Chain not verified: ${res.reason}.`;

function render() {
  const loaded = current.length > 0;
  // The tamper demo needs a file that verifies to begin with.
  $<HTMLButtonElement>('change').disabled = !loaded || changed !== null || !originalHead;
  $<HTMLButtonElement>('rewrite').disabled = !changed || rewritten;
  $<HTMLButtonElement>('restore').disabled = !changed;
  $<HTMLButtonElement>('keep').disabled = !originalHead;
  const out = $('result');
  out.replaceChildren();
  if (!loaded) return renderKept(null);

  const res = verify(current);
  if (res.ok) {
    const sorted = bySeq(current);
    const banner = el('div', 'banner ok', rewritten ? `Chain intact again: ${res.count} records, because every hash from record ${changed!.seq} on was recomputed.` : `Chain intact: ${res.count} records. Every hash matches its record and the hash before it.`);
    const head = el('span', 'mono', res.head);
    head.setAttribute('data-head', '');
    const copy = el('button', 'ghost small', 'Copy');
    copy.type = 'button';
    copy.addEventListener('click', () => {
      void navigator.clipboard?.writeText(res.head).then(
        () => {
          copy.textContent = 'Copied';
          setTimeout(() => (copy.textContent = 'Copy'), 1500);
        },
        () => getSelection()?.selectAllChildren(head),
      );
    });
    const headRow = el('dd', 'head-row');
    headRow.append(head, copy);
    const facts = el('dl', 'facts');
    facts.append(
      el('dt', '', 'Head hash'), headRow,
      el('dt', '', 'Records'), el('dd', '', `${res.count}, from ${sorted[0]!.at} to ${sorted[sorted.length - 1]!.at}`),
      el('dt', '', 'File'), el('dd', 'mono', fileName),
    );
    out.append(banner, facts);
    if (rewritten)
      out.append(el('div', 'banner caution', `The head is now ${short(res.head)}, not ${short(originalHead)}. Nothing inside the file shows the rewrite. Only a head hash kept from before does: the original head is no longer in this chain.`));
    else if (!changed)
      out.append(el('p', 'muted', "The console's audit page shows the start and end of the same head hash. Any verdict stored in the file is ignored: every hash is recomputed here."));
  } else {
    out.append(el('div', 'banner stop', verdict(res)));
    if (changed) out.append(el('p', 'muted', `Only record ${changed.seq} was edited. Its stored hash no longer matches its contents, and every record after it hangs on that hash.`));
    else if (!originalHead) out.append(el('p', 'muted', 'This file already fails verification, so the tamper demo is off.'));
  }
  renderKept(res);
}

/** Does the chain, if it verifies, still pass through a head hash the visitor kept? */
function renderKept(res: VerifyResult | null) {
  const out = $('kept-result');
  out.replaceChildren();
  out.className = 'kept-result';
  const kept = $<HTMLInputElement>('kept').value.trim().toLowerCase();
  if (!kept) return;
  const say = (cls: string, text: string) => {
    out.classList.add(cls);
    out.textContent = text;
  };
  if (!HEX64.test(kept)) return say('note', 'A head hash is 64 characters, 0–9 and a–f.');
  if (!res) return say('note', 'Load an export first.');
  if (!res.ok) return say('bad', 'The chain does not verify, so it cannot vouch for any head hash.');
  const at = current.find((r) => r.hash === kept);
  if (!at) return say('bad', 'Not in this chain: records up to the point where you kept it were changed, removed or reordered, or the hash comes from another log.');
  say(
    'good',
    at.seq === res.count
      ? `Match: this is the current head (record ${at.seq}). Nothing in the chain has changed since you kept it.`
      : `Found at record ${at.seq} of ${res.count}: records 1 to ${at.seq} are exactly as they were when you kept it, and ${res.count - at.seq} were added since.`,
  );
}

async function load(file: File) {
  fileName = file.name;
  changed = null;
  rewritten = false;
  $('change-note').textContent = '';
  try {
    original = parseExport(await file.text());
    current = clone(original);
    const res = verify(original);
    originalHead = res.ok ? res.head : '';
    $('load-error').textContent = '';
  } catch (e) {
    original = current = [];
    originalHead = '';
    $('load-error').textContent = (e as Error).message;
  }
  render();
}

$<HTMLInputElement>('file').addEventListener('change', (e) => {
  const f = (e.target as HTMLInputElement).files?.[0];
  if (f) void load(f);
});

$('change').addEventListener('click', () => {
  current = clone(original);
  changed = changeOne(current);
  rewritten = false;
  render();
  $('change-note').textContent = `Changed ${changed.what}, in this page's memory only (your file is not touched). Verified again: ${verdict(verify(current))}`;
  $('rewrite').focus();
});

$('rewrite').addEventListener('click', () => {
  if (!changed) return;
  rehashFrom(current, changed.seq);
  rewritten = true;
  render();
  const res = verify(current);
  $('change-note').textContent = `Recomputed the hash of record ${changed.seq} and of every record after it, as someone who controls the database could. Verified again: ${verdict(res)} But the head is now ${res.ok ? short(res.head) : '?'}, not ${short(originalHead)}.`;
  $('restore').focus();
});

$('restore').addEventListener('click', () => {
  current = clone(original);
  changed = null;
  rewritten = false;
  render();
  $('change-note').textContent = `Restored the records exactly as loaded. Verified again: ${verdict(verify(current))}`;
  $('change').focus();
});

$('keep').addEventListener('click', () => {
  $<HTMLInputElement>('kept').value = originalHead;
  renderKept(verify(current));
});
$('kept').addEventListener('input', () => renderKept(current.length ? verify(current) : null));

render();
