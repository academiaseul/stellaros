/**
 * The signing origin's core check, isolated so it can be tested without a browser:
 * re-decode the round's XDR locally and compare against what the server claimed.
 */
import { Networks, TransactionBuilder, type Transaction } from '@stellar/stellar-sdk';
import { explain, explanationHash, type ExplainContext, type Explanation, type NetworkName } from '@stellaros/explainer';

const PASSPHRASES: Record<NetworkName, string> = { mainnet: Networks.PUBLIC, testnet: Networks.TESTNET, local: Networks.STANDALONE };

export interface RoundForCheck {
  network: NetworkName;
  networkPassphrase: string;
  txXdr: string;
  txHash: string;
  explanationHash: string;
  explainContext: ExplainContext;
}

export type RoundCheck =
  | { ok: true; tx: Transaction; local: Explanation }
  | { ok: false; reason: 'NETWORK_MISMATCH' | 'XDR_INVALID' | 'TX_HASH_MISMATCH' | 'EXPLANATION_MISMATCH' | 'INCOMPLETE'; local?: Explanation };

export function checkRound(round: RoundForCheck): RoundCheck {
  if (round.networkPassphrase !== PASSPHRASES[round.network]) return { ok: false, reason: 'NETWORK_MISMATCH' };
  let tx: Transaction;
  let local: Explanation;
  try {
    tx = TransactionBuilder.fromXDR(round.txXdr, round.networkPassphrase) as Transaction;
    local = explain({ xdr: round.txXdr, network: round.network, context: round.explainContext });
  } catch {
    return { ok: false, reason: 'XDR_INVALID' };
  }
  if (Buffer.from(tx.hash()).toString('hex') !== round.txHash) return { ok: false, reason: 'TX_HASH_MISMATCH', local };
  if (explanationHash(local) !== round.explanationHash) return { ok: false, reason: 'EXPLANATION_MISMATCH', local };
  if (local.completeness !== 'full') return { ok: false, reason: 'INCOMPLETE', local };
  return { ok: true, tx, local };
}
