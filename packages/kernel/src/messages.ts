/**
 * The texts a key signs to prove it belongs to a person (SEP-53 signed messages), and the short
 * key code people compare by eye. One source of truth for the server, the signing page and the demo.
 *
 * Browser-safe on purpose: no `node:` imports and nothing that pulls in Node-only code. The signing
 * page bundles this file (as `@stellaros/kernel/messages`) to build and check the message itself.
 *
 * Wording rule: these texts show up in wallet pop-ups and in public bundles, so they use the neutral
 * product name "Treasury Console" and never the internal codename.
 */
import { StrKey } from '@stellar/stellar-sdk';

/**
 * Development and demo registration (v1): what the development route, the local demos and the
 * public browser demo sign. Production registration uses v2 (keyRegistrationMessageV2).
 */
export function keyRegistrationMessage(personId: string, publicKey: string): string {
  return `Treasury Console key registration (development)\nperson:${personId}\nkey:${publicKey}`;
}

/** First line of the v2 registration message, exactly. */
export const KEY_REGISTRATION_V2_TITLE = 'Treasury Console signing-key registration v2';

export type RegistrationNetwork = 'testnet' | 'mainnet';
/** The device classes a registration can claim. `hardware_other` only as declared hardware (ADR 023, D1). */
export type RegistrationDevice = 'in_app' | 'external_wallet' | 'hardware_other';

/** The fields of a v2 registration message, in message order. No email or other personal data. */
export interface KeyRegistrationFields {
  network: RegistrationNetwork;
  /** The person's id (uuid, lowercase). */
  person: string;
  /** The key being registered (G…). */
  key: string;
  device: RegistrationDevice;
  /** 16 random bytes from the registration ticket, as 32 lowercase hex characters. */
  nonce: string;
  /** When the registration ticket expires: ISO 8601 UTC with milliseconds, as Date.toISOString() writes it. */
  expires: string;
}

export class RegistrationMessageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RegistrationMessageError';
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const NONCE = /^[0-9a-f]{32}$/;
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const NETWORKS: readonly string[] = ['testnet', 'mainnet'];
const DEVICES: readonly string[] = ['in_app', 'external_wallet', 'hardware_other'];
const FIELDS = ['network', 'person', 'key', 'device', 'nonce', 'expires'] as const;

/** Throws RegistrationMessageError unless every field has exactly the allowed form. */
function checkFields(f: KeyRegistrationFields): KeyRegistrationFields {
  const bad = (field: string) => new RegistrationMessageError(`registration message: bad ${field}`);
  if (!NETWORKS.includes(f.network)) throw bad('network');
  if (!UUID.test(f.person)) throw bad('person');
  if (typeof f.key !== 'string' || !StrKey.isValidEd25519PublicKey(f.key)) throw bad('key');
  if (!DEVICES.includes(f.device)) throw bad('device');
  if (!NONCE.test(f.nonce)) throw bad('nonce');
  // The regex fixes the form; the round trip refuses dates that do not exist (2026-02-30, 25:00).
  if (!ISO_UTC.test(f.expires) || Number.isNaN(Date.parse(f.expires)) || new Date(f.expires).toISOString() !== f.expires) throw bad('expires');
  return f;
}

/**
 * The exact text a key signs to register for a person in production:
 *
 *   Treasury Console signing-key registration v2
 *   network:testnet
 *   person:<uuid>
 *   key:<G…>
 *   device:<in_app|external_wallet|hardware_other>
 *   nonce:<32 lowercase hex>
 *   expires:<ISO 8601 UTC>
 *
 * Lines are separated by a single "\n", with no trailing newline. Throws on any malformed field, so
 * nothing builds a message the parser would refuse.
 */
export function keyRegistrationMessageV2(fields: KeyRegistrationFields): string {
  const f = checkFields(fields);
  return [KEY_REGISTRATION_V2_TITLE, ...FIELDS.map((name) => `${name}:${f[name]}`)].join('\n');
}

/**
 * Parse a v2 registration message strictly: exactly seven lines in the fixed order, the exact title,
 * known network and device values, no extra spaces, no carriage returns, no trailing newline.
 * Returns the fields or throws RegistrationMessageError.
 */
export function parseKeyRegistrationMessageV2(text: string): KeyRegistrationFields {
  if (typeof text !== 'string') throw new RegistrationMessageError('registration message: not text');
  if (text.includes('\r')) throw new RegistrationMessageError('registration message: carriage return');
  const lines = text.split('\n');
  if (lines.length !== FIELDS.length + 1) throw new RegistrationMessageError(`registration message: expected ${FIELDS.length + 1} lines, found ${lines.length}`);
  if (lines[0] !== KEY_REGISTRATION_V2_TITLE) throw new RegistrationMessageError('registration message: wrong title');
  const values: Record<string, string> = {};
  FIELDS.forEach((name, i) => {
    const line = lines[i + 1]!;
    const prefix = `${name}:`;
    if (!line.startsWith(prefix)) throw new RegistrationMessageError(`registration message: line ${i + 2} must start with "${prefix}"`);
    const value = line.slice(prefix.length);
    if (value !== value.trim() || /\s/.test(value)) throw new RegistrationMessageError(`registration message: whitespace in ${name}`);
    values[name] = value;
  });
  const fields = checkFields(values as unknown as KeyRegistrationFields);
  // Same text back from the fields: nothing ambiguous slipped through.
  if (keyRegistrationMessageV2(fields) !== text) throw new RegistrationMessageError('registration message: not in canonical form');
  return fields;
}

/**
 * The key code people compare by eye (on the phone, in emails, in the console): the first 8 and the
 * last 8 characters of the address, in groups of 4, e.g. "GABC DEFG … WXYZ 2345". Never shorter:
 * fewer characters could be matched by a lookalike address generated on purpose.
 */
export function keyFingerprint(publicKey: string): string {
  if (typeof publicKey !== 'string' || !StrKey.isValidEd25519PublicKey(publicKey)) throw new RegistrationMessageError('key code: not a public key (G…)');
  return `${publicKey.slice(0, 4)} ${publicKey.slice(4, 8)} … ${publicKey.slice(-8, -4)} ${publicKey.slice(-4)}`;
}
