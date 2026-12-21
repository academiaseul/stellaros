/**
 * Register mode of the signing page (ADR 023): the pure helpers. Freighter result normalisation, the
 * local SEP-53 check, the secret-key guard, building the message from the GET fields, and parity
 * with the server's device rule and wording.
 */
import { describe, expect, it } from 'vitest';
import { Keypair, Networks, StrKey } from '@stellar/stellar-sdk';
import { KEY_REGISTRATION_V2_TITLE, keyFingerprint, keyRegistrationMessageV2, sep53Hash, sep53Sign, sep53Verify } from '@stellaros/kernel';
import { deviceInWords as serverWords, registrationDevice, type RegistrationMethod } from '../../api/src/key-registration.js';
import { sep53SignInApp, type InAppKey } from '../src/inapp-key.js';
import {
  RegisterError,
  SECRET_KEY_WARNING,
  alertNote,
  buildRegistrationMessage,
  checkRegistrationInfo,
  deviceFor,
  deviceInWords,
  keyCode,
  looksLikeSecretKey,
  normaliseFreighterSignature,
  passphraseFor,
  registrationErrorInWords,
  signatureBytes,
  verifyProofLocally,
  type RegistrationInfo,
} from '../src/register-helpers.js';

const kp = (n: number) => Keypair.fromRawEd25519Seed(Buffer.alloc(32, n));
const ana = kp(2);

const INFO: RegistrationInfo = {
  displayName: 'Ana',
  email: 'ana@acme.test',
  orgName: 'Acme',
  personId: '0b6f1f2e-6a43-4d7e-9a51-3f0c2d1e4b5a',
  network: 'testnet',
  nonce: '00112233445566778899aabbccddeeff',
  expiresAt: '2026-11-01T12:15:00.000Z',
  existingKeys: [{ code: keyFingerprint(kp(9).publicKey()), deviceClass: 'external_wallet', declared: false }],
  declaredHardwareAllowed: false,
};
const message = (device: 'in_app' | 'external_wallet' | 'hardware_other' = 'in_app', key = ana.publicKey()) => buildRegistrationMessage(INFO, key, device);

describe('register mode: Freighter result normalisation', () => {
  const sig = ana.sign(Buffer.from('x'));
  const b64 = Buffer.from(sig).toString('base64');

  it('accepts a Buffer (Freighter 3), a Uint8Array, an ArrayBuffer and a JSON-serialised Buffer', () => {
    expect(normaliseFreighterSignature(Buffer.from(sig))).toBe(b64);
    expect(normaliseFreighterSignature(new Uint8Array(sig))).toBe(b64);
    expect(normaliseFreighterSignature(new Uint8Array(sig).buffer)).toBe(b64);
    expect(normaliseFreighterSignature({ type: 'Buffer', data: [...sig] })).toBe(b64);
    expect(normaliseFreighterSignature([...sig])).toBe(b64);
    // A view onto part of a larger buffer: only the viewed bytes count.
    const big = new Uint8Array(80);
    big.set(sig, 8);
    expect(normaliseFreighterSignature(new DataView(big.buffer, 8, 64))).toBe(b64);
  });

  it('accepts a base64 string (Freighter 4 and later), with stray whitespace', () => {
    expect(normaliseFreighterSignature(b64)).toBe(b64);
    expect(normaliseFreighterSignature(` ${b64.slice(0, 40)}\n${b64.slice(40)} `)).toBe(b64);
  });

  it('refuses null, undefined or empty (the person declined) with a plain message', () => {
    for (const v of [null, undefined, '']) expect(() => normaliseFreighterSignature(v)).toThrow(/did not sign/);
  });

  it('refuses anything that is not exactly 64 bytes', () => {
    const wrong: unknown[] = [
      Buffer.alloc(63),
      Buffer.alloc(65),
      Buffer.alloc(32).toString('base64'),
      Buffer.alloc(65).toString('base64'),
      Buffer.from(sig).toString('hex'), // hex, not base64
      Buffer.from(sig).toString('base64url'),
      { type: 'Buffer', data: [...sig.subarray(1)] },
      { type: 'Buffer', data: [...sig.subarray(0, 63), 256] },
      { data: 'nope' },
      42,
      true,
      {},
    ];
    for (const v of wrong) expect(() => normaliseFreighterSignature(v), String(v)).toThrow(RegisterError);
  });
});

describe('register mode: local SEP-53 check before posting', () => {
  it('accepts a real SEP-53 signature made by the kernel (sep53Sign) and the in-app signer', async () => {
    const m = message('external_wallet');
    const proof = sep53Sign(ana, m);
    expect(sep53Verify(ana.publicKey(), m, proof)).toBe(true);
    expect(await verifyProofLocally(ana.publicKey(), m, proof)).toBe(true);

    // The in-app signer (WebCrypto Ed25519, as in the browser) produces a proof both checks accept.
    const pair = (await crypto.subtle.generateKey({ name: 'Ed25519' }, false, ['sign', 'verify'])) as CryptoKeyPair;
    const raw = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
    const publicKey = StrKey.encodeEd25519PublicKey(Buffer.from(raw));
    const key: InAppKey = { publicKey, pair, createdAt: '2026-11-01T12:00:00.000Z' };
    const m2 = message('in_app', publicKey);
    const inApp = await sep53SignInApp(key, m2);
    expect(await verifyProofLocally(publicKey, m2, inApp)).toBe(true);
    expect(sep53Verify(publicKey, m2, inApp)).toBe(true);
  });

  it('rejects a tampered message, another key, the raw message without the SEP-53 prefix, and bad encodings', async () => {
    const m = message('external_wallet');
    const proof = sep53Sign(ana, m);
    // One character changed anywhere: the nonce, the device class, the person.
    expect(await verifyProofLocally(ana.publicKey(), m.replace('nonce:0', 'nonce:1'), proof)).toBe(false);
    expect(await verifyProofLocally(ana.publicKey(), message('hardware_other'), proof)).toBe(false);
    expect(await verifyProofLocally(ana.publicKey(), m.replace('person:0', 'person:1'), proof)).toBe(false);
    expect(await verifyProofLocally(ana.publicKey(), `${m}\n`, proof)).toBe(false);
    // Signed by someone else, or checked against someone else's key.
    expect(await verifyProofLocally(ana.publicKey(), m, sep53Sign(kp(3), m))).toBe(false);
    expect(await verifyProofLocally(kp(3).publicKey(), m, proof)).toBe(false);
    // A wallet that signs the bare message (no "Stellar Signed Message:\n" prefix) or its hash.
    expect(await verifyProofLocally(ana.publicKey(), m, Buffer.from(ana.sign(Buffer.from(m))).toString('base64'))).toBe(false);
    expect(await verifyProofLocally(ana.publicKey(), m, Buffer.from(ana.sign(sep53Hash(m).subarray(1))).toString('base64'))).toBe(false);
    // Not base64 of 64 bytes, or not a public key.
    expect(await verifyProofLocally(ana.publicKey(), m, proof.slice(0, -4))).toBe(false);
    expect(await verifyProofLocally(ana.publicKey(), m, Buffer.from(proof, 'base64').toString('hex'))).toBe(false);
    expect(await verifyProofLocally(ana.secret(), m, proof)).toBe(false);
    expect(signatureBytes(proof)).toHaveLength(64);
    expect(signatureBytes(`${proof}A`)).toBeNull();
  });
});

describe('register mode: secret-key guard', () => {
  it('spots a secret key, even with spaces or a typo', () => {
    const secret = ana.secret();
    expect(looksLikeSecretKey(secret)).toBe(true);
    expect(looksLikeSecretKey(`  ${secret}\n`)).toBe(true);
    expect(looksLikeSecretKey(`${secret.slice(0, 20)} ${secret.slice(20)}`)).toBe(true);
    const typo = `${secret.slice(0, 30)}${secret[30] === 'A' ? 'B' : 'A'}${secret.slice(31)}`;
    expect(looksLikeSecretKey(typo)).toBe(true);
    expect(looksLikeSecretKey(secret.slice(0, 52))).toBe(true); // cut short
    expect(SECRET_KEY_WARNING).toBe('That is a SECRET key. Never paste it anywhere.');
  });

  it('leaves public keys, signatures and ordinary text alone', () => {
    expect(looksLikeSecretKey(ana.publicKey())).toBe(false);
    expect(looksLikeSecretKey(sep53Sign(ana, 'x'))).toBe(false);
    expect(looksLikeSecretKey('SGVsbG8gd29ybGQsIHRoaXMgaXMgYmFzZTY0IG9mIHNvbWUgdGV4dCBvbmx5Lg==')).toBe(false);
    expect(looksLikeSecretKey('Sam')).toBe(false);
    expect(looksLikeSecretKey('')).toBe(false);
  });
});

describe('register mode: the message is built here, from the separate fields', () => {
  it('is exactly the v2 message the server rebuilds, first line included', () => {
    const m = message('external_wallet');
    expect(m).toBe(keyRegistrationMessageV2({ network: 'testnet', person: INFO.personId, key: ana.publicKey(), device: 'external_wallet', nonce: INFO.nonce, expires: INFO.expiresAt }));
    expect(m.split('\n')[0]).toBe('Treasury Console signing-key registration v2');
    expect(m.split('\n')[0]).toBe(KEY_REGISTRATION_V2_TITLE);
    expect(m).not.toMatch(/@|StellarOS|Ana|Acme/i); // no email, name or org in what the wallet shows
  });

  it('refuses fields that would not survive the strict parser', () => {
    expect(() => buildRegistrationMessage({ ...INFO, personId: INFO.personId.toUpperCase() }, ana.publicKey(), 'in_app')).toThrow(RegisterError);
    expect(() => buildRegistrationMessage({ ...INFO, nonce: `${INFO.nonce}\nkey:${kp(3).publicKey()}` }, ana.publicKey(), 'in_app')).toThrow(RegisterError);
    expect(() => buildRegistrationMessage(INFO, ana.secret(), 'in_app')).toThrow(RegisterError);
    expect(() => buildRegistrationMessage(INFO, ana.publicKey(), 'ledger' as never)).toThrow(RegisterError);
  });

  it('checks the GET answer field by field', () => {
    const good = { ...INFO };
    expect(checkRegistrationInfo(good)).toEqual(INFO);
    expect(checkRegistrationInfo({ ...good, email: null }).email).toBeNull();
    // Extra fields are dropped: only the expected ones are used.
    expect(checkRegistrationInfo({ ...good, message: 'sign me' })).not.toHaveProperty('message');
    const bad: Record<string, unknown>[] = [
      { ...good, personId: 'ana' },
      { ...good, network: 'pubnet' },
      { ...good, nonce: 'ABCDEF00112233445566778899AABBCC' },
      { ...good, expiresAt: '2026-11-01T12:15:00Z' },
      { ...good, expiresAt: 'soon' },
      { ...good, displayName: '' },
      { ...good, orgName: 3 },
      { ...good, email: 5 },
      { ...good, existingKeys: 'none' },
      { ...good, existingKeys: [{ code: 'x', deviceClass: 'in_app' }] },
      { ...good, declaredHardwareAllowed: 'yes' },
    ];
    for (const b of bad) expect(() => checkRegistrationInfo(b), JSON.stringify(b)).toThrow(RegisterError);
    expect(() => checkRegistrationInfo(null)).toThrow(RegisterError);
    expect(() => checkRegistrationInfo('text')).toThrow(RegisterError);
  });

  it('picks the network passphrase a wallet must use', () => {
    expect(passphraseFor('testnet')).toBe(Networks.TESTNET);
    expect(passphraseFor('mainnet')).toBe(Networks.PUBLIC);
  });
});

describe('register mode: the same rules and words as the server', () => {
  it('derives the device class exactly as the server does (switch on)', () => {
    for (const method of ['in_app', 'freighter', 'pasted'] as RegistrationMethod[])
      for (const declared of [false, true]) {
        let server: string;
        try {
          server = registrationDevice(method, declared, true);
        } catch {
          server = 'refused';
        }
        let page: string;
        try {
          page = deviceFor(method, declared);
        } catch {
          page = 'refused';
        }
        expect(page, `${method} declared=${declared}`).toBe(server);
      }
    expect(() => deviceFor('in_app', true)).toThrow('never a hardware key');
  });

  it('describes device classes in the same words as the alert emails', () => {
    for (const device of ['in_app', 'external_wallet', 'ledger', 'hardware_other'] as const)
      for (const declared of [false, true]) expect(deviceInWords(device, declared)).toBe(serverWords(device, declared));
  });

  it('shows the 16-character key code, and null for anything else', () => {
    expect(keyCode(ana.publicKey())).toBe(keyFingerprint(ana.publicKey()));
    expect(keyCode(ana.publicKey())!.replace(/[ …]/g, '')).toHaveLength(16);
    expect(keyCode(ana.secret())).toBeNull();
    expect(keyCode('G-NEW-ACCOUNT')).toBeNull();
  });

  it('puts API errors in plain words', () => {
    expect(registrationErrorInWords('KEY_TAKEN', 'x')).toBe('This key is registered to someone else. Use a separate browser profile for each person.');
    expect(registrationErrorInWords('REGISTRATION_INVALID', 'x')).toMatch(/already used, has expired/);
    expect(registrationErrorInWords('SECRET_KEY', 'x')).toMatch(/^That is a SECRET key/);
    expect(registrationErrorInWords('SOMETHING_NEW', 'the server said so')).toBe('the server said so');
    expect(registrationErrorInWords(undefined, 'HTTP 502')).toBe('HTTP 502');
  });

  it('mentions an alert email only when the server says one is being sent (alertsEmailed)', () => {
    expect(alertNote('registered', true)).toEqual({ emailed: true, text: expect.stringMatching(/^An email alert about this new key is being sent/) });
    const none = alertNote('registered', false)!;
    expect(none).toEqual({ emailed: false, text: expect.stringMatching(/^This server does not send email alerts yet, so nobody was emailed about this new key\. Tell your organisations' owners and admins yourself/) });
    // An answer without the field promises nothing either way.
    for (const v of [undefined, null, 'true', 1]) {
      const note = alertNote('registered', v)!;
      expect(note.emailed).toBe(false);
      expect(note.text).not.toMatch(/email/i);
    }
    // A key that was already registered: no alert is sent, and none is mentioned.
    for (const v of [true, false, undefined]) expect(alertNote('already_registered', v)).toBeNull();
  });
});
