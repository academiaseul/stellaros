import { describe, expect, it } from 'vitest';
import { compare, fingerprint, recorded, skeleton, target } from '../src/translations.js';

const SITE = 'https://example.org/';
const shape = (html: string, page: string) => skeleton(html, page, SITE).map((t) => t.text);

describe('where a link leads', () => {
  it('compares links within a language by their path at /', () => {
    expect(target('security.html', '/', SITE)).toBe('/security.html');
    expect(target('security.html', '/es/', SITE)).toBe('/security.html');
    expect(target('./#product', '/security.html', SITE)).toBe('/#product');
    expect(target('./#product', '/es/security.html', SITE)).toBe('/#product');
    expect(target('#faq', '/es/', SITE)).toBe('/#faq');
    expect(target('index.html', '/es/security.html', SITE)).toBe('/');
  });

  it('marks a link to the other language, so the switchers match and a stray English link does not', () => {
    expect(target('es/', '/', SITE)).toBe('[other language]/');
    expect(target('../', '/es/', SITE)).toBe('[other language]/');
    expect(target('es/security.html', '/security.html', SITE)).toBe(target('../security.html', '/es/security.html', SITE));
    expect(target('../security.html', '/es/', SITE)).not.toBe(target('security.html', '/', SITE));
  });

  it('compares shared files and English-only pages by their path', () => {
    expect(target('img/a.jpg', '/', SITE)).toBe('/img/a.jpg');
    expect(target('../img/a.jpg', '/es/', SITE)).toBe('/img/a.jpg');
    expect(target('../demo/', '/es/', SITE)).toBe('/demo/');
    // A Spanish 'demo/' (missing '../') matches too: the link check reports es/demo/ as missing.
    expect(target('demo/', '/es/', SITE)).toBe('/demo/');
  });

  it('reads absolute links on the site, and leaves other sites and mailto subjects alone', () => {
    expect(target('https://example.org/es/', '/es/', SITE)).toBe('/');
    expect(target('https://example.org/', '/', SITE)).toBe('/');
    expect(target('https://example.org/', '/es/', SITE)).toBe('[other language]/');
    expect(target('https://developers.stellar.org/docs', '/es/', SITE)).toBe('https://developers.stellar.org/docs');
    expect(target('mailto:jay@example.org?subject=Security', '/', SITE)).toBe('mailto:jay@example.org');
    expect(target('mailto:jay@example.org?subject=Seguridad&amp;body=x', '/es/', SITE)).toBe('mailto:jay@example.org');
  });
});

describe('page structure', () => {
  const en = `<!doctype html>
<html lang="en"><head><title>Team approvals</title><link rel="alternate" hreflang="es" href="es/"></head>
<body><!-- note --><a class="skip" href="#main">Skip to content</a>
<nav aria-label="Primary"><a href="security.html">Security</a><a class="lang-link" href="es/" hreflang="es" lang="es">Español</a></nav>
<main id="main"><h1>Stablecoin payments. <span><em>Keys stay with your signers.</em></span></h1>
<img src="img/a.jpg" alt="A payment" width="10" height="10" loading="lazy"></main></body></html>`;
  const es = `<!doctype html>
<html lang="es"><head><title>Aprobaciones en equipo</title><link rel="alternate" hreflang="es" href="../es/"></head>
<body><a class="skip" href="#main">Saltar al contenido</a>
<nav aria-label="Principal"><a href="security.html">Seguridad</a><a class="lang-link" href="../" hreflang="en" lang="en">English</a></nav>
<main id="main"><h1>Pagos en stablecoins. <span><em>Las claves quedan con tus firmantes.</em></span></h1>
<img src="../img/a.jpg" alt="Un pago" width="10" height="10" loading="lazy"></main></body></html>`;

  it('ignores words, comments, languages and the language folder', () => {
    expect(compare(skeleton(en, '/', SITE), skeleton(es, '/es/', SITE), ['en', 'es'])).toBeUndefined();
  });

  it('keeps ids, classes, link targets and where text is', () => {
    expect(shape(en, '/')).toContain('<a class="lang-link" href="[other language]/">');
    expect(shape(en, '/')).toContain('<link rel="alternate">');
    expect(shape(en, '/')).toContain('<img height="10" loading="lazy" src="/img/a.jpg" width="10">');
    expect(shape('<p>One <b>two</b> three</p>', '/')).toEqual(['<p>', '#text', '<b>', '#text', '</b>', '#text', '</p>']);
    expect(shape('<p>\n  <b>two</b>\n</p>', '/')).toEqual(['<p>', '<b>', '#text', '</b>', '</p>']);
  });

  it('names the first difference with both line numbers', () => {
    const missing = es.replace('<span><em>Las claves quedan con tus firmantes.</em></span>', '');
    const msg = compare(skeleton(en, '/', SITE), skeleton(missing, '/es/', SITE), ['index.html', 'es/index.html']);
    expect(msg).toContain('es/index.html does not have the structure of index.html');
    expect(msg).toContain('index.html:5  <span>');
    expect(msg).toContain('es/index.html:5  </h1>');
  });

  it('catches a changed link, class or id, and an empty element', () => {
    const differs = (tr: string) => compare(skeleton(en, '/', SITE), skeleton(tr, '/es/', SITE), ['en', 'es']);
    expect(differs(es.replace('href="security.html"', 'href="../security.html"'))).toBeDefined();
    expect(differs(es.replace('<a class="lang-link" href="../"', '<a class="lang-link" href="./"'))).toBeDefined();
    expect(differs(es.replace('class="skip"', 'class="skip-link"'))).toBeDefined();
    expect(differs(es.replace('id="main"', 'id="principal"'))).toBeDefined();
    expect(differs(es.replace('Saltar al contenido', ''))).toBeDefined();
  });
});

describe('translation freshness', () => {
  it('fingerprints the English template, not its comments or line breaks', () => {
    const page = '<p>Keys stay with your signers.</p>\n<!-- why -->\n<p>Testnet preview.</p>';
    expect(fingerprint(page)).toMatch(/^[0-9a-f]{16}$/);
    expect(fingerprint(page.replace('<!-- why -->', '<!-- because -->'))).toBe(fingerprint(page));
    expect(fingerprint(page.replaceAll('\n', '\n\n  '))).toBe(fingerprint(page));
    expect(fingerprint(page.replace('Testnet preview.', 'Mainnet.'))).not.toBe(fingerprint(page));
  });

  it('reads the fingerprint a translation records', () => {
    expect(recorded('<!-- Translated from src/index.html (English fingerprint 0123456789abcdef). -->')).toBe('0123456789abcdef');
    expect(recorded('<!-- no fingerprint -->')).toBeUndefined();
  });
});
