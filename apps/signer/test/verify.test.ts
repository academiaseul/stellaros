import { describe, expect, it } from 'vitest';
import { Account, Asset, Keypair, Networks, Operation, TransactionBuilder } from '@stellar/stellar-sdk';
import { explain, explanationHash } from '@stellaros/explainer';
import { checkRound, type RoundForCheck } from '../src/verify.js';

const kp = (n: number) => Keypair.fromRawEd25519Seed(Buffer.alloc(32, n));
const NOW = 1_791_000_000;

function honestRound(amount = '42.5', dest = kp(8).publicKey()): RoundForCheck {
  const tx = new TransactionBuilder(new Account(kp(1).publicKey(), '7000'), { fee: '1000', networkPassphrase: Networks.TESTNET })
    .addOperation(Operation.payment({ destination: dest, asset: Asset.native(), amount }))
    .setMinAccountSequence('7000')
    .setTimebounds(0, NOW + 3600)
    .build();
  const explainContext = { now: NOW, accounts: [{ address: kp(1).publicKey(), thresholds: { low: 4, medium: 4, high: 8 }, signers: [{ key: kp(2).publicKey(), weight: 2 }] }] };
  const e = explain({ xdr: tx.toXDR(), network: 'testnet', context: explainContext });
  return { network: 'testnet', networkPassphrase: Networks.TESTNET, txXdr: tx.toXDR(), txHash: Buffer.from(tx.hash()).toString('hex'), explanationHash: explanationHash(e), explainContext };
}

describe('signing origin: checkRound', () => {
  it('accepts an honest round', () => {
    const r = checkRound(honestRound());
    expect(r.ok).toBe(true);
  });

  it('STOPS when the server swaps the transaction but keeps the old explanation (attacker changes the payee)', () => {
    const shown = honestRound('42.5', kp(8).publicKey());
    const swapped = honestRound('42.5', kp(66).publicKey());
    const attack = { ...shown, txXdr: swapped.txXdr, txHash: swapped.txHash }; // server shows Ben-approved explanation, sends different bytes
    expect(checkRound(attack)).toMatchObject({ ok: false, reason: 'EXPLANATION_MISMATCH' });
  });

  it('STOPS when the reported hash does not match the bytes', () => {
    const r = honestRound();
    expect(checkRound({ ...r, txHash: '00'.repeat(32) })).toMatchObject({ ok: false, reason: 'TX_HASH_MISMATCH' });
  });

  it('STOPS on a network mismatch (mainnet passphrase on a testnet round)', () => {
    expect(checkRound({ ...honestRound(), networkPassphrase: Networks.PUBLIC })).toMatchObject({ ok: false, reason: 'NETWORK_MISMATCH' });
  });

  it('STOPS when the context is tampered (e.g. lying about thresholds changes the explanation)', () => {
    const r = honestRound();
    const lie = { ...r, explainContext: { ...r.explainContext, accounts: [{ ...r.explainContext.accounts![0]!, thresholds: { low: 1, medium: 1, high: 1 } }] } };
    expect(checkRound(lie)).toMatchObject({ ok: false, reason: 'EXPLANATION_MISMATCH' });
  });

  it('rejects garbage XDR', () => {
    expect(checkRound({ ...honestRound(), txXdr: 'AAAA' })).toMatchObject({ ok: false, reason: 'XDR_INVALID' });
  });
});
