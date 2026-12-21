/**
 * Build-time checks for the translated pages (used by build.ts; never bundled into site.js).
 *
 * Structure: a translation must have exactly its English page's structure. That means the same
 * elements in the same order, with the same ids, classes, roles, ARIA references and link targets,
 * and text in the same places. Only the words may differ: the text itself, the attributes that hold
 * words (alt, aria-label, title, content, placeholder), and lang and hreflang. Links are compared by
 * where they lead. A link to a page that exists in every language must stay in the page's own
 * language (or, like the language switcher, go to the other one on both sides): a Spanish page's
 * "security.html" matches the English "security.html", but "../security.html" (the English page)
 * does not. Links to everything else (images, the demo, the Explainer) are compared by their path,
 * so the Spanish "../img/a.jpg" matches the English "img/a.jpg". A mailto: link is compared without
 * its subject and body, and the alternate-language links in <head> are left to build.ts, which
 * writes them.
 *
 * Freshness: a translation records a fingerprint of the English template it was translated from.
 * When the English page changes, the build fails until the translation says the same again and
 * records the new fingerprint.
 */
import { createHash } from 'node:crypto';

/** Language folders: a translated page lives at /<lang>/ and mirrors the page at /. */
export const LANG_DIRS = ['es'] as const;
/** The pages that exist in every language, by their path at /. */
export const TRANSLATED: ReadonlySet<string> = new Set(['/', '/security.html']);

/** The language folder a site path is in, if any. */
const langOf = (path: string) => LANG_DIRS.find((d) => path === `/${d}` || path.startsWith(`/${d}/`));

/** Attributes whose values are words in the page's language, or name a language. */
const WORDS = new Set(['alt', 'aria-label', 'aria-roledescription', 'title', 'content', 'placeholder', 'lang', 'hreflang']);
/** Attributes that hold a URL. */
const URLS = new Set(['href', 'src']);

/** The English template's fingerprint: every character except comments and runs of whitespace. */
export function fingerprint(template: string): string {
  const canonical = template.replace(/<!--[\s\S]*?-->/g, '').replace(/\s+/g, ' ').trim();
  return createHash('sha256').update(canonical).digest('hex').slice(0, 16);
}

/** The fingerprint a translation records in a comment: "English fingerprint 0123456789abcdef". */
export const recorded = (translation: string): string | undefined => /English fingerprint ([0-9a-f]{16})\b/.exec(translation)?.[1];

/** Where a link leads, the same for a page and its translation. A page that exists in every language
 * is its path at / (plus any #fragment), marked "[other language]" when the link leaves the linking
 * page's language. Anything else on the site is its path; a URL off the site stays as it is.
 * `page` is the linking page's path, such as '/es/security.html'. */
export function target(url: string, page: string, site: string): string {
  const raw = url.replaceAll('&amp;', '&');
  if (/^mailto:/i.test(raw)) return raw.split('?')[0]!.toLowerCase();
  if (/^(data|javascript):/i.test(raw)) return raw;
  const home = new URL(site);
  const u = new URL(raw, new URL(page.replace(/^\//, ''), home));
  if (u.origin !== home.origin || !u.pathname.startsWith(home.pathname)) return u.href;
  const path = `/${u.pathname.slice(home.pathname.length)}`;
  const lang = langOf(path);
  const base = (lang ? path.slice(lang.length + 1) || '/' : path).replace(/\/index\.html$/, '/');
  const rest = u.search + u.hash;
  if (!TRANSLATED.has(base)) return base + rest;
  return `${lang === langOf(page) ? '' : '[other language]'}${base}${rest}`;
}

export type Token = { text: string; line: number };

/** A page's structure: one token per tag (its name and non-word attributes, sorted) and one per run
 * of text, each with its line number. Comments are ignored. */
export function skeleton(html: string, page: string, site: string): Token[] {
  const tokens: Token[] = [];
  // Blank out comments but keep their newlines, so line numbers still match the file.
  const src = html.replace(/<!--[\s\S]*?-->/g, (c) => c.replace(/[^\n]/g, ' '));
  const tag = /<(\/?)([a-zA-Z][\w:-]*)((?:\s+[^\s=>/]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?)*)\s*\/?>/g;
  const attr = /([^\s=>/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let line = 1;
  let pos = 0;
  const advance = (to: number) => {
    for (let i = pos; i < to; i++) if (src.charCodeAt(i) === 10) line++;
    pos = to;
  };
  for (const m of src.matchAll(tag)) {
    const text = src.slice(pos, m.index);
    if (text.trim()) {
      const lead = text.length - text.trimStart().length;
      advance(pos + lead);
      tokens.push({ text: '#text', line });
    }
    advance(m.index);
    const [, close, name, attrs] = m;
    if (close) {
      tokens.push({ text: `</${name!.toLowerCase()}>`, line });
    } else {
      const kept: string[] = [];
      // <link rel="alternate" hreflang> in <head>: build.ts writes the same list on every page.
      const alternate = name!.toLowerCase() === 'link' && /\shreflang=/i.test(attrs!);
      for (const a of attrs!.matchAll(attr)) {
        const key = a[1]!.toLowerCase();
        if (WORDS.has(key) || (alternate && key === 'href')) continue;
        const value = a[2] ?? a[3] ?? a[4];
        if (value === undefined) kept.push(key);
        else kept.push(`${key}="${URLS.has(key) ? target(value, page, site) : value}"`);
      }
      kept.sort();
      tokens.push({ text: `<${name!.toLowerCase()}${kept.length ? ` ${kept.join(' ')}` : ''}>`, line });
    }
    advance(m.index + m[0].length);
  }
  if (src.slice(pos).trim()) tokens.push({ text: '#text', line });
  return tokens;
}

/** The first place where a translation's structure differs from its English page's, as a message,
 * or undefined when they match. */
export function compare(en: Token[], tr: Token[], names: readonly [en: string, tr: string]): string | undefined {
  const show = (t: Token | undefined, name: string) => (t ? `${name}:${t.line}  ${t.text}` : `${name}: (the page ends here)`);
  for (let i = 0; i < Math.max(en.length, tr.length); i++) {
    if (en[i]?.text === tr[i]?.text) continue;
    return `${names[1]} does not have the structure of ${names[0]} (token ${i + 1}):\n    ${show(en[i], names[0])}\n    ${show(tr[i], names[1])}`;
  }
  return undefined;
}
