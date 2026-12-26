/** The console's one filter for text on screen (src/safe-text.ts): hidden characters are shown as codes. */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { h } from 'preact';
import '../src/safe-text.js';

const props = (v: { props: unknown }) => v.props as Record<string, unknown>;

describe('text on the console', () => {
  it('shows hidden and direction-changing characters as codes, in children and in text attributes', () => {
    expect(props(h('dd', null, 'Invoice\u202e2401')).children).toBe('Invoice\\u{202e}2401');
    expect(props(h('p', null, 'a\u3164b', h('strong', null, 'c'), ['d\u200be'])).children).toEqual(['a\\u{3164}b', expect.objectContaining({ type: 'strong' }), ['d\\u{200b}e']]);
    expect(props(h('span', { title: 'x\u2066y', 'aria-label': 'x\u00a0y' }))).toMatchObject({ title: 'x\\u{2066}y', 'aria-label': 'x\\u{a0}y' });
  });
  it('leaves ordinary text, numbers, handlers and typed values as they are', () => {
    const onInput = () => undefined;
    expect(props(h('input', { value: 'a\u202eb', onInput }))).toMatchObject({ value: 'a\u202eb', onInput });
    expect(props(h('td', null, 'Pago añó · 1,250.50')).children).toBe('Pago añó · 1,250.50');
    expect(props(h('td', null, 3)).children).toBe(3);
  });
  it('is loaded by the console before anything is drawn', () => {
    const main = readFileSync(new URL('../src/main.tsx', import.meta.url), 'utf8');
    expect(main.match(/^import .*$/m)![0]).toBe("import './safe-text.js';");
  });
});
