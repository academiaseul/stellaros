import { describe, expect, it } from 'vitest';
import { visible } from '../src/text.js';

describe('visible() escapes every invisible character as a code', () => {
  it('U+3164 (HANGUL FILL)', () => {
    expect(visible('\u{3164}')).toBe('\\u{3164}');
  });
  it('U+2800 (BRAILLE PATTERN BLANK)', () => {
    expect(visible('\u{2800}')).toBe('\\u{2800}');
  });
  it('U+115F (HANGUL CHOsang Yeorin)', () => {
    expect(visible('\u{115F}')).toBe('\\u{115f}');
  });
  it('U+1160 (HANGUL Jongsung Killut)', () => {
    expect(visible('\u{1160}')).toBe('\\u{1160}');
  });
  it('U+FFA0 (HALFWIDTH HANGUL FILL)', () => {
    expect(visible('\u{FFA0}')).toBe('\\u{ffa0}');
  });
  it('variation selectors U+FE00–U+FE0F', () => {
    for (let cp = 0xfe00; cp <= 0xfe0f; cp += 1) {
      expect(visible(String.fromCodePoint(cp))).toBe(`\\u{${cp.toString(16)}}`);
    }
  });
  it('variation selectors U+E0100–U+E01EF', () => {
    for (let cp = 0xe0100; cp <= 0xe01ef; cp += 1) {
      expect(visible(String.fromCodePoint(cp))).toBe(`\\u{${cp.toString(16)}}`);
    }
  });
  it('keeps normal characters untouched', () => {
    expect(visible('hello world 你好 🌍')).toBe('hello world 你好 🌍');
  });
  it('escapes the existing ranges too (control, format, line/para sep)', () => {
    expect(visible('a\x1b[31m\r\n\t\x7f\u009b\u{200b}\u{202e}\u{2028}é…·'))
      .toBe('a\\u{1b}[31m\\u{d}\\u{a}\\u{9}\\u{7f}\\u{9b}\\u{200b}\\u{202e}\\u{2028}é…·');
  });
});
