/** The signing page puts text on screen in one place, and that place shows hidden characters as codes. */
import { expect, it } from 'vitest';
import { readFileSync } from 'node:fs';

it('every text node on the signing page is made by el(), through visible()', () => {
  const main = readFileSync(new URL('../src/main.ts', import.meta.url), 'utf8');
  expect(main.match(/createTextNode\([^)]*\)+/g)).toEqual(['createTextNode(visible(k)))']);
  // Nothing takes markup, and textContent is only ever given the page's own fixed words.
  expect(main).not.toMatch(/innerHTML|insertAdjacent|outerHTML|innerText/);
  for (const [, value] of main.matchAll(/\.textContent =\s*(\S)/g)) expect(value).toBe("'");
});
