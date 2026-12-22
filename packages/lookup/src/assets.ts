/**
 * The few issuers this project knows by heart, and what that lets it say about an asset.
 *
 * Anyone can issue an asset with any code, so a code alone proves nothing. On mainnet the only
 * issuers known here are Circle's for USDC and EURC (the same two the US dollar values use). An
 * asset with one of those codes from another issuer, or with a code easily read as one of them, is a
 * look-alike; every other asset is "not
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

/** Characters that are easily read as a Latin capital: digits, and Cyrillic and Greek letters. */
const READ_AS: Record<string, string> = { '0': 'O', '1': 'I', '5': 'S', '8': 'B', '\u0421': 'C', '\u0405': 'S', '\u0415': 'E', '\u0395': 'E' };

/** A code as a person reads it at a glance: capitals, with look-alike characters replaced. */
const readAs = (code: string) => [...code.toUpperCase()].map((c) => READ_AS[c] ?? c).join('');

/**
 * Whether a code that is not a known one is easily read as it: a swapped character ("U5DC", a
 * Cyrillic "\u0421"), or one extra character that is not a letter ("USDC0", "USDC.").
 *
 * An extra, missing or different letter is not flagged: "yUSDC", "USD" and "USDT" are other names,
 * not disguises, and get "not verified" like any unknown asset.
 */
function isNear(known: string, code: string): boolean {
  if (readAs(code) === known) return true;
  const chars = [...code];
  return chars.some((c, i) => !/\p{L}/u.test(c) && readAs(chars.filter((_, j) => j !== i).join('')) === known);
}

/** What to tell the Explainer about an asset: known, a look-alike of a known one, or neither. */
export function assetIdentity(code: string, issuer: string, network: 'mainnet' | 'testnet'): { verified: true } | { verified: false; lookalikeOf?: string } {
  // Codes are compared without regard to case: "usdc" and "USDc" are read as USDC by a person.
  const known = KNOWN[network].find((k) => k.code.toUpperCase() === code.toUpperCase()) ?? KNOWN[network].find((k) => isNear(k.code, code));
  if (!known) return { verified: false };
  if (known.code === code && known.issuer === issuer) return { verified: true };
  return { verified: false, lookalikeOf: `${known.code} issued by ${known.by} (${known.issuer})` };
}

/** One sentence on what "not verified" means on this network, shown with the account checks. */
export const KNOWN_ISSUERS_NOTE: Record<'mainnet' | 'testnet', string> = {
  mainnet: "\"Not verified\" means only that this tool does not know the issuer: on mainnet it knows Circle's USDC and EURC and nothing else, and it does not read any issuer's home domain. Check the issuer yourself.",
  testnet: '"Not verified" is said of every asset on testnet: this tool knows no issuers there, and anyone can issue an asset with any code.',
};
