/**
 * Text taken from a transaction or an account (memos, home domains, escrow titles) is written by
 * whoever built it. Before it is shown, every control character, invisible character and
 * direction-changing character is replaced by its code, e.g. \u{1b} for Escape and \u{a} for a new
 * line. On a web page that stops hidden or reordered text; in a terminal it also stops escape
 * sequences (colours, cursor moves, title changes) and forged extra lines.
 *
 * "Invisible" is Unicode's own list (Default_Ignorable_Code_Point: Hangul fillers, variation selectors
 * and so on), the blank Braille pattern, and every space other than the ordinary one, which can pass
 * for it. An emoji that carries a variation selector is therefore followed by \u{fe0f}.
 *
 * UNSAFE_TEXT is the one list of those characters. Everything that shows such text uses it, so the
 * places cannot drift apart: the Explainer's quoted text, its page and raw JSON, the command and its
 * JSON output, the signing page and the console.
 */
export const UNSAFE_TEXT = String.raw`[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u{2800}\u{a0}\u{1680}\u{2000}-\u{200a}\u{202f}\u{205f}\u{3000}]`;
export const visible = (s: string) => s.replace(new RegExp(UNSAFE_TEXT, 'gu'), (c) => `\\u{${(c.codePointAt(0) ?? 0).toString(16)}}`);
