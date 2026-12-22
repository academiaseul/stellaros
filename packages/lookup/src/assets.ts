/**
 * The few issuers this project knows by heart, and what that lets it say about an asset.
 *
 * Anyone can issue an asset with any code, so a code alone proves nothing. On mainnet the only
 * issuers known here are Circle's for USDC and EURC (the same two the US dollar values use). An
 * asset with one of those codes from another issuer is a look-alike; every other asset is "not
 * verified", which is a statement about this tool, not about the asset. On testnet no issuer is
 * known, so every asset there is "not verified".
 */

/** Circle's issuing accounts on mainnet. */
export const CIRCLE_USDC = 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN';
export const CIRCLE_EURC = 'GDHU6WRG4IEQXM5NZ4BMPKOXHW76MZM4Y2IEMFDVXBSDP6SJY4ITNPP2';

const KNOWN: Record<'mainnet' | 'testnet', readonly { code: string; issuer: string; by: string }[]> = {
  mainnet: [
    { code: 'USDC', issuer: CIRCLE_USDC, by: 'Circle' },
    { code: 'EURC', issuer: CIRCLE_EURC, by: 'Circle' },
  ],
  testnet: [],
};

/** Is a known code and this one visually close enough to be a look-alike?
 *
 * Covers three patterns:
 * 1. Same length, at most one character differs — the difference must be a digit
 *    replacing a letter, a letter replacing a digit, or a Cyrillic character
 *    replacing a Latin one.
 * 2. `input` is one character longer than `known`: removing the extra character
 *    yields `known` (catches trailing dots, extra digits, etc.).
 * 3. `input` is one character shorter: the same check in reverse.
 */
function isNear(known: string, input: string): boolean {
  const SUBS = new Map<string, string>([
    ['0', 'O'],
    ['1', 'I'],
    ['5', 'S'],
    ['8', 'B'],
  ]);

  if (known === input) return false; // exact match → not a "near" miss

  if (known.length === input.length) {
    let diffs = 0;
    for (let i = 0; i < known.length; i += 1) {
      const a = String.fromCharCode(known.charCodeAt(i));
      const b = String.fromCharCode(input.charCodeAt(i));
      if (a !== b) {
        diffs += 1;
        if (diffs > 1) return false;
        if (SUBS.get(a) !== b && SUBS.get(b) !== a) {
          // check Cyrillic → Latin visual similarity
          const CYRILLIC = new Map<string, string>([
            ['А', 'A'],
            ['В', 'B'],
            ['С', 'C'],
            ['Е', 'E'],
            ['Н', 'H'],
            ['К', 'K'],
            ['М', 'M'],
            ['О', 'O'],
            ['Р', 'P'],
            ['Т', 'T'],
            ['Х', 'X'],
          ]);
          if (CYRILLIC.get(a.toUpperCase()) !== b.toUpperCase() && CYRILLIC.get(b.toUpperCase()) !== a.toUpperCase()) {
            return false;
          }
        }
      }
    }
    return true;
  }

  const lenDiff = known.length - input.length;
  if (lenDiff === 1) {
    // input is one shorter: deleting one char from known → input
    for (let i = 0; i < known.length; i += 1) {
      if (known.slice(0, i) + known.slice(i + 1) === input) return true;
    }
    return false;
  }
  if (lenDiff === -1) {
    // input is one longer: deleting one char from input → known
    for (let i = 0; i < input.length; i += 1) {
      if (input.slice(0, i) + input.slice(i + 1) === known) return true;
    }
    return false;
  }
  return false;
}

/** What to tell the Explainer about an asset: known, a look-alike of a known one, or neither. */
export function assetIdentity(code: string, issuer: string, network: 'mainnet' | 'testnet'): { verified: true } | { verified: false; lookalikeOf?: string } {
  // Codes are compared without regard to case: "usdc" and "USDc" are read as USDC by a person.
  const known = KNOWN[network].find((k) => k.code.toUpperCase() === code.toUpperCase());
  if (!known) {
    // A near code (e.g. "USDC." or "U5DC") may not match case-insensitively — check against all known codes.
    const near = KNOWN[network].find((k) => isNear(k.code, code));
    if (near) return { verified: false, lookalikeOf: `${near.code} issued by ${near.by} (${near.issuer})` };
    return { verified: false };
  }
  if (known.code === code && known.issuer === issuer) return { verified: true };
  return { verified: false, lookalikeOf: `${known.code} issued by ${known.by} (${known.issuer})` };
}

/** One sentence on what "not verified" means on this network, shown with the account checks. */
export const KNOWN_ISSUERS_NOTE: Record<'mainnet' | 'testnet', string> = {
  mainnet: "\"Not verified\" means only that this tool does not know the issuer: on mainnet it knows Circle's USDC and EURC and nothing else, and it does not read any issuer's home domain. Check the issuer yourself.",
  testnet: '"Not verified" is said of every asset on testnet: this tool knows no issuers there, and anyone can issue an asset with any code.',
};
