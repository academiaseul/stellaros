/**
 * Text taken from a transaction or an account (memos, home domains, escrow titles) is written by
 * whoever built it. Before it is shown, every control character, invisible character and
 * direction-changing character is replaced by its code, e.g. \u{1b} for Escape and \u{a} for a new
 * line. On a web page that stops hidden or reordered text; in a terminal it also stops escape
 * sequences (colours, cursor moves, title changes) and forged extra lines.
 */
export const visible = (s: string) => s.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\u{3164}\u{2800}\u{115F}\u{1160}\u{FFA0}\u{FE00}-\u{FE0F}\u{E0100}-\u{E01EF}]/gu, (c) => `\\u{${(c.codePointAt(0) ?? 0).toString(16)}}`);
