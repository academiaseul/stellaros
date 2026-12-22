import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { Keypair } from '@stellar/stellar-sdk';
import {
  KEY_REGISTRATION_V2_TITLE,
  RegistrationMessageError,
  keyFingerprint,
  keyRegistrationMessage,
  keyRegistrationMessageV2,
  parseKeyRegistrationMessageV2,
  type KeyRegistrationFields,
} from '../src/messages.js';
import * as kernel from '../src/index.js';

const KEY = 'GCFIRY65OQE7DFP5KLNS2PF2LVZMUZYJX4OZIEQ36N2IQANUB5XVYOJR'; // seed 0x01 × 32
const fields: KeyRegistrationFields = {
  network: 'testnet',
  person: '0b5f6c1e-2d3a-4b5c-8d9e-0f1a2b3c4d5e',
  key: KEY,
  device: 'external_wallet',
  nonce: '00112233445566778899aabbccddeeff',
  expires: '2026-11-01T12:15:00.000Z',
};
const GOLDEN = [
  'Treasury Console signing-key registration v2',
  'network:testnet',
  'person:0b5f6c1e-2d3a-4b5c-8d9e-0f1a2b3c4d5e',
  'key:GCFIRY65OQE7DFP5KLNS2PF2LVZMUZYJX4OZIEQ36N2IQANUB5XVYOJR',
  'device:external_wallet',
  'nonce:00112233445566778899aabbccddeeff',
  'expires:2026-11-01T12:15:00.000Z',
].join('\n');

describe('signing-key registration message v2', () => {
  it('is exactly the golden text (changing it invalidates every stored proof)', () => {
    expect(KEY_REGISTRATION_V2_TITLE).toBe('Treasury Console signing-key registration v2');
    expect(keyRegistrationMessageV2(fields)).toBe(GOLDEN);
    expect(parseKeyRegistrationMessageV2(GOLDEN)).toEqual(fields);
  });

  it('round-trips every network and device value', () => {
    for (const network of ['testnet', 'mainnet'] as const)
      for (const device of ['in_app', 'external_wallet', 'hardware_other'] as const) {
        const f = { ...fields, network, device };
        expect(parseKeyRegistrationMessageV2(keyRegistrationMessageV2(f))).toEqual(f);
      }
  });

  it('holds no email or other personal data, and never the codename', () => {
    expect(GOLDEN).not.toMatch(/@/);
    expect(GOLDEN.toLowerCase()).not.toContain('stellaros');
    expect(keyRegistrationMessage(fields.person, KEY).toLowerCase()).not.toContain('stellaros');
  });

  const line = (i: number, replacement: string) => GOLDEN.split('\n').map((l, j) => (j === i ? replacement : l)).join('\n');
  const malformed: [string, string][] = [
    ['empty text', ''],
    ['wrong title', line(0, 'Treasury Console signing-key registration v1')],
    ['title with a trailing space', line(0, `${KEY_REGISTRATION_V2_TITLE} `)],
    ['the old codename title', line(0, 'StellarOS key registration')],
    ['unknown network', line(1, 'network:futurenet')],
    ['network in capitals', line(1, 'network:TESTNET')],
    ['person not a uuid', line(2, 'person:ana@example.com')],
    ['person in capitals', line(2, `person:${fields.person.toUpperCase()}`)],
    ['key not a G-address', line(3, 'key:GNOTAKEY')],
    ['key with a bad checksum', line(3, `key:${KEY.slice(0, -1)}A`)],
    ['a secret key instead of a public key', line(3, `key:${Keypair.random().secret()}`)],
    ['unknown device', line(4, 'device:ledger')],
    ['service device', line(4, 'device:stellaros_service')],
    ['nonce too short', line(5, 'nonce:0011223344556677')],
    ['nonce in capitals', line(5, 'nonce:00112233445566778899AABBCCDDEEFF')],
    ['nonce not hex', line(5, 'nonce:00112233445566778899aabbccddeefg')],
    ['expiry without milliseconds', line(6, 'expires:2026-11-01T12:15:00Z')],
    ['expiry with an offset', line(6, 'expires:2026-11-01T12:15:00.000+00:00')],
    ['expiry on a day that does not exist', line(6, 'expires:2026-02-30T12:15:00.000Z')],
    ['expiry not a date', line(6, 'expires:tomorrow')],
    ['fields out of order', [GOLDEN.split('\n')[0], ...GOLDEN.split('\n').slice(1).reverse()].join('\n')],
    ['a missing line', GOLDEN.split('\n').slice(0, 6).join('\n')],
    ['an extra line', `${GOLDEN}\nemail:ana@example.com`],
    ['a trailing newline', `${GOLDEN}\n`],
    ['a leading newline', `\n${GOLDEN}`],
    ['CRLF line ends', GOLDEN.split('\n').join('\r\n')],
    ['a carriage return inside a value', line(2, `person:${fields.person}\r`)],
    ['a space after the colon', line(1, 'network: testnet')],
    ['a trailing space', line(5, `nonce:${fields.nonce} `)],
    ['a tab', line(4, 'device:\texternal_wallet')],
    ['a field label in capitals', line(1, 'Network:testnet')],
    ['a blank line between fields', [...GOLDEN.split('\n').slice(0, 3), '', ...GOLDEN.split('\n').slice(3, 6)].join('\n')],
  ];
  it.each(malformed)('refuses %s', (_name, text) => {
    expect(() => parseKeyRegistrationMessageV2(text)).toThrow(RegistrationMessageError);
  });

  it('refuses to build a message from bad fields', () => {
    expect(() => keyRegistrationMessageV2({ ...fields, nonce: 'short' })).toThrow(RegistrationMessageError);
    expect(() => keyRegistrationMessageV2({ ...fields, person: `${fields.person}\nkey:${KEY}` })).toThrow(RegistrationMessageError);
    expect(() => keyRegistrationMessageV2({ ...fields, device: 'ledger' as never })).toThrow(RegistrationMessageError);
    expect(() => keyRegistrationMessageV2({ ...fields, expires: new Date('2026-11-01T12:15:00Z').toString() })).toThrow(RegistrationMessageError);
  });
});

describe('development registration message v1', () => {
  it('has the neutral wording, and the kernel index exports the same function', () => {
    expect(keyRegistrationMessage(fields.person, KEY)).toBe(`Treasury Console key registration (development)\nperson:${fields.person}\nkey:${KEY}`);
    expect(kernel.keyRegistrationMessage).toBe(keyRegistrationMessage);
  });
});

describe('key code', () => {
  it('is the first 8 and the last 8 characters in groups of 4', () => {
    expect(keyFingerprint(KEY)).toBe('GCFI RY65 … B5XV YOJR');
    const code = keyFingerprint(KEY);
    expect(code.replace(/[ …]/g, '')).toHaveLength(16);
    expect(code.replace(/[ …]/g, '')).toBe(KEY.slice(0, 8) + KEY.slice(-8));
  });

  it('refuses anything but a public key', () => {
    expect(() => keyFingerprint('GNOTAKEY')).toThrow(RegistrationMessageError);
    expect(() => keyFingerprint(Keypair.random().secret())).toThrow(RegistrationMessageError);
  });
});

describe('browser safety', () => {
  it('messages.ts imports nothing from node: (the signing page bundles it)', () => {
    const src = readFileSync(new URL('../src/messages.ts', import.meta.url), 'utf8');
    const imports = [...src.matchAll(/^import .* from '([^']+)';$/gm)].map((m) => m[1]);
    expect(imports).toEqual(['@stellar/stellar-sdk']);
  });
});
