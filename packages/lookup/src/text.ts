/**
 * Text taken from a transaction or an account (memos, home domains, escrow titles) is written by
 * whoever built it. Before it is shown, every control character, invisible character and
 * direction-changing character is replaced by its code, e.g. \u{1b} for Escape and \u{a} for a new
 * line. On a web page that stops hidden or reordered text; in a terminal it also stops escape
 * sequences (colours, cursor moves, title changes) and forged extra lines.
 *
 * UNSAFE_TEXT is the one list of those characters. Everything that shows such text (this function,
 * the command's JSON output, the page's raw JSON) uses it, so the places cannot drift apart.
 */
export const UNSAFE_TEXT = String.raw`[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]`;
export const visible = (s: string) => s.replace(new RegExp(UNSAFE_TEXT, 'gu'), (c) => `\\u{${(c.codePointAt(0) ?? 0).toString(16)}}`);
