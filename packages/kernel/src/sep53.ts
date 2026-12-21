/**
 * SEP-53 signed messages (Final): sign SHA-256("Stellar Signed Message:\n" + message) with ed25519.
 * Used to prove possession of a key before it is registered as an approver key. The prefix means
 * a message signature can never be mistaken for a transaction signature.
 */
import { createHash } from 'node:crypto';
import { Keypair, StrKey } from '@stellar/stellar-sdk';

const PREFIX = 'Stellar Signed Message:\n';

export function sep53Hash(message: string | Uint8Array): Buffer {
  const body = typeof message === 'string' ? Buffer.from(message, 'utf8') : Buffer.from(message);
  return createHash('sha256').update(Buffer.concat([Buffer.from(PREFIX, 'utf8'), body])).digest();
}

export function sep53Sign(keypair: Keypair, message: string): string {
  return Buffer.from(keypair.sign(sep53Hash(message))).toString('base64');
}

export function sep53Verify(publicKey: string, message: string, signatureB64: string): boolean {
  if (!StrKey.isValidEd25519PublicKey(publicKey)) return false;
  const sig = Buffer.from(signatureB64, 'base64');
  if (sig.length !== 64) return false;
  return Keypair.fromPublicKey(publicKey).verify(sep53Hash(message), sig);
}
