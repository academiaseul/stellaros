/**
 * The verdict: one answer to "may this be signed without a closer look?", computed in one place
 * for the web page and for the command line, so the two can never disagree.
 *
 *   block   a danger warning, or the transaction is not fully explained: do not sign
 *   review  fully explained, with cautions a person should read first
 *   clear   fully explained and nothing to flag from the checks that were run
 *
 * It counts the Explainer's warnings and, when account checks were run, their findings and the
 * signer facts. The page and the command line list the Explainer's warnings under "Warnings" and
 * the findings under "Account checks", so the sentence says how many of the serious warnings it
 * counts are in the second list: "2 serious warnings (1 from the account checks)".
 *
 * A transaction already on the ledger (looked up by its hash) cannot be signed any more, so its
 * sentence is worded as a record: "Already on the ledger: it succeeded. ...". The level is still
 * computed the same way, from what the transaction does, so it keeps one meaning everywhere:
 * "would this have been safe to sign without a closer look?". Two things differ for a record:
 *   - the warnings are first adjusted by recordedWarnings (an expiry that passed after it was
 *     recorded is a note, not a danger);
 *   - a transaction that FAILED gets a caution of its own (code TX_FAILED), so a failed
 *     transaction is never "clear" and nobody reads "clear" as "it went through";
 *   - account checks read the accounts as they are TODAY, not as they were when the transaction
 *     was recorded (the account it closed is gone, of course). Their findings are labelled
 *     "Today's state:" in the reasons, and the sentence says so instead of counting them as
 *     warnings "about what it does".
 * Whether it succeeded is `onLedger.status`, not the level.
 */
import type { Explanation, Warning } from '@stellaros/explainer';
import type { AccountChecks, AccountState, Fact } from './accounts.js';
import { recordedWarnings, type OnLedger } from './lookup.js';

/** Put before each account-check finding of a transaction that is already on the ledger. */
export const TODAY = "Today's state:";
/** Prefix a finding about ledger state for a recorded transaction; explanatory notes (which start with a quote) are left alone. */
export const asToday = <T extends { text: string }>(f: T): T => (f.text.startsWith('"') ? f : { ...f, text: `${TODAY} ${f.text}` });

export type VerdictLevel = 'clear' | 'review' | 'block';

export interface VerdictReason {
  severity: 'caution' | 'danger';
  /** Where it comes from: the Explainer's warning code, "NOT_FULLY_EXPLAINED", "TX_FAILED", "ACCOUNT_CHECK" or "ACCOUNT_NOT_FOUND". */
  code: string;
  message: string;
  /** Zero-based operation index, when the warning is about one operation. */
  opIndex?: number;
}

export interface Verdict {
  level: VerdictLevel;
  /** One sentence for people. */
  text: string;
  /** Every danger and caution behind the level, dangers first. Empty when the level is "clear". */
  reasons: VerdictReason[];
}

const bySeverity = (reasons: VerdictReason[]) => [...reasons.filter((r) => r.severity === 'danger'), ...reasons.filter((r) => r.severity === 'caution')];
const fromFacts = (facts: readonly Fact[], code: string): VerdictReason[] => facts.flatMap((f) => (f.severity === 'info' ? [] : [{ severity: f.severity, code, message: f.text }]));

export function verdictFor(
  e: Explanation,
  opts: { /** Set for a transaction read from the ledger by its hash. */ onLedger?: Pick<OnLedger, 'status' | 'resultCode'>; checks?: Pick<AccountChecks, 'findings' | 'signing'> } = {},
): Verdict & { /** The warnings to show: the Explainer's, adjusted for a recorded transaction. */ warnings: Warning[] } {
  const rec = opts.onLedger;
  const failed = rec?.status === 'FAILED';
  const warnings = rec ? recordedWarnings(e.warnings) : e.warnings;
  // Account checks add their own findings; they count in the verdict like the Explainer's warnings.
  const found = opts.checks ? [...opts.checks.findings, ...opts.checks.signing.flatMap((a) => a.facts)] : [];
  const partial = e.completeness === 'partial';
  const reasons = bySeverity([
    ...(partial ? [{ severity: 'danger' as const, code: 'NOT_FULLY_EXPLAINED', message: 'Some of what this transaction does could not be explained.' }] : []),
    ...(failed ? [{ severity: 'caution' as const, code: 'TX_FAILED', message: `This transaction is on the ledger but failed (${rec.resultCode}): nothing it does took effect, apart from the fee.` }] : []),
    // The Explainer's own PARTIAL_EXPLANATION warning says the same as NOT_FULLY_EXPLAINED above; it stays in the list as it is.
    ...warnings.flatMap((w): VerdictReason[] => (w.severity === 'info' ? [] : [{ severity: w.severity, code: w.code, message: w.message, ...(w.opIndex !== undefined ? { opIndex: w.opIndex } : {}) }])),
    ...fromFacts(found, 'ACCOUNT_CHECK').map((r) => (rec && !r.message.startsWith('"') ? { ...r, message: `${TODAY} ${r.message}` } : r)),
  ]);
  const serious = reasons.filter((r) => r.severity === 'danger' && r.code !== 'NOT_FULLY_EXPLAINED');
  const dangers = serious.length;
  const fromChecks = serious.filter((r) => r.code === 'ACCOUNT_CHECK').length;
  const level: VerdictLevel = partial || dangers ? 'block' : reasons.length ? 'review' : 'clear';
  const s = dangers === 1 ? '' : 's';
  // How many serious warnings, and how many of them are listed under the account checks.
  const count = fromChecks === 0 ? `${dangers} serious warning${s}` : fromChecks === dangers ? `${dangers} serious warning${s}, from the account checks` : `${dangers} serious warnings (${fromChecks} from the account checks)`;
  let text: string;
  if (rec) {
    // A record: nothing here can be signed any more, so no "before signing" and no "do not sign".
    // With account checks, part of what is counted is about the accounts today, not about what it did.
    const today = opts.checks ? ' The account checks describe the accounts as they are today, not as they were when it was recorded.' : '';
    const what = partial
      ? 'Not fully explained: part of what it does could not be read.'
      : dangers
        ? `${opts.checks ? count : `${count} about what it does`}.${today}`
        : reasons.some((r) => r.code !== 'TX_FAILED')
          ? `Fully explained, with points to note.${today}`
          : opts.checks
            ? 'Fully explained. No warnings, including the account checks (today\'s state).'
            : 'Fully explained. No warnings from the checks this tool can run without account context.';
    text = `Already on the ledger: it ${failed ? `failed (${rec.resultCode}), so nothing it does took effect, apart from the fee` : 'succeeded'}. ${what}`;
  } else if (partial) text = 'Not fully explained: do not sign without independent verification.';
  else if (dangers) text = `${count}: read ${dangers === 1 ? 'it' : 'them'} before signing.`;
  else if (reasons.length) text = 'Fully explained, with points to check.';
  else text = opts.checks ? 'Fully explained. No warnings, including the account checks.' : 'Fully explained. No warnings from the checks this tool can run without account context.';
  return { level, text, reasons, warnings };
}

/** The same three levels for one account looked up on its own, from its signer facts. */
export function accountVerdict(state: AccountState | undefined, facts: readonly Fact[]): Verdict {
  if (!state) return { level: 'review', text: 'This account does not exist on this network.', reasons: [{ severity: 'caution', code: 'ACCOUNT_NOT_FOUND', message: 'There is no such account on this network. A payment to it fails; "create account" with XLM creates it.' }] };
  const reasons = bySeverity(fromFacts(facts, 'ACCOUNT_CHECK'));
  const dangers = reasons.filter((r) => r.severity === 'danger').length;
  if (dangers) return { level: 'block', text: `${dangers} serious finding${dangers === 1 ? '' : 's'} about this account's signers.`, reasons };
  if (reasons.length) return { level: 'review', text: "The account exists, with points to check about its signers.", reasons };
  return { level: 'clear', text: 'The account exists. Nothing to flag about its signers.', reasons };
}
