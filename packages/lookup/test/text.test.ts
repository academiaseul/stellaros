import { describe, expect, it } from 'vitest';
import { visible } from '../src/text.js';

const code = (cp: number) => `\\u{${cp.toString(16)}}`;
/** Every code point that `property` matches. */
const all = (property: RegExp) => Array.from({ length: 0x110000 }, (_, cp) => cp).filter((cp) => property.test(String.fromCodePoint(cp)));

describe('visible() shows as a code', () => {
  it('every character Unicode lists as ignorable when displayed', () => {
    const ignorable = all(/\p{Default_Ignorable_Code_Point}/u);
    expect(ignorable).toEqual(expect.arrayContaining([0x34f, 0x115f, 0x1160, 0x180b, 0x2065, 0x3164, 0xfe0f, 0xffa0, 0xfff0, 0xe0100]));
    expect(ignorable.filter((cp) => visible(`a${String.fromCodePoint(cp)}b`) !== `a${code(cp)}b`)).toEqual([]);
  });
  it('every control, format and separator character except the ordinary space', () => {
    const others = all(/[\p{Cc}\p{Cf}\p{Z}]/u).filter((cp) => cp !== 0x20);
    expect(others).toEqual(expect.arrayContaining([0x1b, 0xa0, 0x2009, 0x200b, 0x2028, 0x202e, 0x3000]));
    expect(others.filter((cp) => visible(String.fromCodePoint(cp)) !== code(cp))).toEqual([]);
  });
  it('the blank Braille pattern', () => expect(visible('\u{2800}')).toBe('\\u{2800}'));
});

it('visible() leaves ordinary text alone', () => {
  const text = 'Pago n.º 7 · año, "señal" 你好 한글 ⠿ 🌍';
  expect(visible(text)).toBe(text);
});
