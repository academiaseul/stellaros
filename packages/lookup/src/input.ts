/**
 * What a visitor pasted, or what a script passed on the command line: a transaction hash, an
 * account ID, a SEP-7 link or transaction XDR. The page and the command line both use this, so
 * they read the same input the same way.
 */
import { Networks, StrKey } from '@stellar/stellar-sdk';
import type { NetworkName } from '@stellaros/explainer';
import { asTxHash } from './lookup.js';

const PASSPHRASE_TO_NETWORK: Record<string, NetworkName> = {
  [Networks.PUBLIC]: 'mainnet',
  [Networks.TESTNET]: 'testnet',
};

/** Raw XDR, or a SEP-7 "web+stellar:tx?xdr=…" link (callback and other parameters are ignored). */
export function parseInput(text: string, selected: NetworkName): { xdr: string; network: NetworkName; fromSep7: boolean } {
  const t = text.trim();
  if (!t) throw new Error('Paste a transaction XDR or a SEP-7 link.');
  if (t.toLowerCase().startsWith('web+stellar:')) {
    const [op, query = ''] = t.slice('web+stellar:'.length).split('?', 2) as [string, string?];
    if (op !== 'tx') throw new Error('Only SEP-7 "tx" links are supported.');
    const q = new URLSearchParams(query);
    const xdr = q.get('xdr');
    if (!xdr) throw new Error('The SEP-7 link has no xdr parameter.');
    const pass = q.get('network_passphrase');
    const network = pass ? PASSPHRASE_TO_NETWORK[pass] : 'mainnet';
    if (!network) throw new Error('The SEP-7 link names an unknown network.');
    return { xdr, network, fromSep7: true };
  }
  return { xdr: t, network: selected, fromSep7: false };
}

export type Input =
  | { kind: 'hash'; hash: string }
  | { kind: 'account'; address: string }
  /** `network` is the link's own for a SEP-7 link (mainnet when it names none), else the selected one. */
  | { kind: 'xdr' | 'sep7'; xdr: string; network: NetworkName };

/**
 * Tried in this order: a 64-character transaction hash, a G… account ID, then a SEP-7 link or XDR.
 * Only the last two can be explained without the network. Throws on empty input or a bad SEP-7 link;
 * whether the XDR is a valid transaction is for explain() to say.
 */
export function classifyInput(text: string, selected: NetworkName): Input {
  const hash = asTxHash(text);
  if (hash) return { kind: 'hash', hash };
  const t = text.trim();
  if (StrKey.isValidEd25519PublicKey(t)) return { kind: 'account', address: t };
  const { xdr, network, fromSep7 } = parseInput(text, selected);
  return { kind: fromSep7 ? 'sep7' : 'xdr', xdr, network };
}
