/**
 * Register mode of the signing page (ADR 023): the pure parts, kept free of DOM side effects so they
 * can be unit-tested. main.ts wires them to the page.
 *
 * The page never signs text the server sends as a whole. It takes the separate fields from
 * GET /v1/key-registration, decides the device class itself from how it got the key (the same rule
 * as the server), builds the v2 message with the shared kernel module, parses it back strictly, and
 * checks the signature locally before anything is posted.
 */
import { Keypair, Networks, StrKey } from '@stellar/stellar-sdk';
import {
  keyFingerprint,
  keyRegistrationMessageV2,
  parseKeyRegistrationMessageV2,
  type RegistrationDevice,
  type RegistrationNetwork,
} from '@stellaros/kernel/messages';

export type RegistrationMethod = 'in_app' | 'freighter' | 'pasted';

/** What GET /v1/key-registration answers, checked field by field (checkRegistrationInfo). */
export interface RegistrationInfo {
  displayName: string;
  email: string | null;
  orgName: string;
  personId: string;
  network: RegistrationNetwork;
  nonce: string;
  expiresAt: string;
  existingKeys: { code: string; deviceClass: string; declared: boolean }[];
  declaredHardwareAllowed: boolean;
}

/** The page could not go on safely; the message is for people. */
export class RegisterError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RegisterError';
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Refuse an answer that is not exactly the expected shape (a wrong server, or a changed API). */
export function checkRegistrationInfo(raw: unknown): RegistrationInfo {
  const bad = (field: string) => new RegisterError(`The server's answer is not what this page expects (${field}). Nothing was signed.`);
  const r = raw as Record<string, unknown> | null;
  if (!r || typeof r !== 'object') throw bad('answer');
  const text = (k: string) => {
    if (typeof r[k] !== 'string' || !(r[k] as string).length) throw bad(k);
    return r[k] as string;
  };
  const displayName = text('displayName');
  const orgName = text('orgName');
  if (r.email !== null && typeof r.email !== 'string') throw bad('email');
  const personId = text('personId');
  if (!UUID.test(personId)) throw bad('personId');
  const network = text('network');
  if (network !== 'testnet' && network !== 'mainnet') throw bad('network');
  const nonce = text('nonce');
  if (!/^[0-9a-f]{32}$/.test(nonce)) throw bad('nonce');
  const expiresAt = text('expiresAt');
  if (Number.isNaN(Date.parse(expiresAt)) || new Date(expiresAt).toISOString() !== expiresAt) throw bad('expiresAt');
  if (!Array.isArray(r.existingKeys)) throw bad('existingKeys');
  const existingKeys = (r.existingKeys as unknown[]).map((k) => {
    const o = k as Record<string, unknown> | null;
    if (!o || typeof o.code !== 'string' || typeof o.deviceClass !== 'string' || typeof o.declared !== 'boolean') throw bad('existingKeys');
    return { code: o.code, deviceClass: o.deviceClass, declared: o.declared };
  });
  if (typeof r.declaredHardwareAllowed !== 'boolean') throw bad('declaredHardwareAllowed');
  return { displayName, email: (r.email as string | null) ?? null, orgName, personId, network, nonce, expiresAt, existingKeys, declaredHardwareAllowed: r.declaredHardwareAllowed };
}

/**
 * The device class a registration claims, from how this page got the key. The same rule as the
 * server (registrationDevice in apps/api/src/key-registration.ts; a test checks they agree): an
 * in-app key is always in_app and never declared hardware; a wallet or pasted key is external_wallet,
 * or hardware_other when the person declares it hardware (pilot switch, ADR 023 D1).
 */
export function deviceFor(method: RegistrationMethod, declaredHardware: boolean): RegistrationDevice {
  if (method === 'in_app') {
    if (declaredHardware) throw new RegisterError('An in-app key is never a hardware key.');
    return 'in_app';
  }
  return declaredHardware ? 'hardware_other' : 'external_wallet';
}

/**
 * The exact v2 registration message for this link, key and device, built here from the separate
 * fields and then parsed back with the strict parser: every field must come back unchanged.
 */
export function buildRegistrationMessage(info: RegistrationInfo, publicKey: string, device: RegistrationDevice): string {
  let message: string;
  try {
    message = keyRegistrationMessageV2({ network: info.network, person: info.personId, key: publicKey, device, nonce: info.nonce, expires: info.expiresAt });
    const back = parseKeyRegistrationMessageV2(message);
    if (back.network !== info.network || back.person !== info.personId || back.key !== publicKey || back.device !== device || back.nonce !== info.nonce || back.expires !== info.expiresAt)
      throw new Error('fields changed');
  } catch (e) {
    throw new RegisterError(`The registration message could not be built safely (${(e as Error).message}). Nothing was signed.`);
  }
  return message;
}

const PREFIX = 'Stellar Signed Message:\n';

/** SEP-53: SHA-256 of "Stellar Signed Message:\n" + the message (UTF-8), with WebCrypto. */
export async function sep53Digest(message: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${PREFIX}${message}`)));
}

/** Standard base64 of exactly 64 bytes (an ed25519 signature), or null. */
export function signatureBytes(b64: string): Uint8Array | null {
  const v = b64.replace(/\s+/g, '');
  if (!/^[A-Za-z0-9+/]{86}==$/.test(v)) return null;
  const bytes = new Uint8Array(Buffer.from(v, 'base64'));
  return bytes.length === 64 ? bytes : null;
}

/**
 * Check a SEP-53 proof here, before it is sent: `publicKey` signed exactly `message`. Same prefix and
 * encoding as the kernel's sep53Verify (packages/kernel/src/sep53.ts) and the in-app signer
 * (sep53SignInApp in inapp-key.ts).
 */
export async function verifyProofLocally(publicKey: string, message: string, signatureB64: string): Promise<boolean> {
  if (!StrKey.isValidEd25519PublicKey(publicKey)) return false;
  const sig = signatureBytes(signatureB64);
  if (!sig) return false;
  return Keypair.fromPublicKey(publicKey).verify(Buffer.from(await sep53Digest(message)), Buffer.from(sig));
}

/**
 * Freighter's signMessage result as base64 of the 64-byte signature. Freighter 3 answers a Buffer
 * (which arrives as a byte array, or as {type:'Buffer', data:[…]} after JSON), Freighter 4 and later a
 * base64 string, and null when the person declines. Anything that is not exactly 64 bytes is refused.
 */
export function normaliseFreighterSignature(signed: unknown): string {
  if (signed === null || signed === undefined || signed === '') throw new RegisterError('Freighter did not sign (you declined, or it gave no answer). Nothing was registered.');
  let bytes: Uint8Array | null = null;
  if (typeof signed === 'string') bytes = signatureBytes(signed);
  else if (signed instanceof Uint8Array) bytes = new Uint8Array(signed);
  else if (signed instanceof ArrayBuffer) bytes = new Uint8Array(signed);
  else if (ArrayBuffer.isView(signed)) bytes = new Uint8Array(signed.buffer, signed.byteOffset, signed.byteLength);
  else if (Array.isArray(signed) || (typeof signed === 'object' && Array.isArray((signed as { data?: unknown }).data))) {
    const data = (Array.isArray(signed) ? signed : (signed as { data: unknown[] }).data) as unknown[];
    if (data.every((b) => Number.isInteger(b) && (b as number) >= 0 && (b as number) <= 255)) bytes = Uint8Array.from(data as number[]);
  }
  if (!bytes || bytes.length !== 64) throw new RegisterError('Freighter returned something that is not a 64-byte signature. Nothing was registered.');
  return Buffer.from(bytes).toString('base64');
}

/** The network passphrase a wallet must be on for this server's network. */
export const passphraseFor = (network: RegistrationNetwork) => (network === 'mainnet' ? Networks.PUBLIC : Networks.TESTNET);

/**
 * True when the text is (or looks like) a Stellar SECRET key: S and 55 more base32 characters, even
 * with a typo or spaces in it. Such input is cleared from the page and never sent.
 */
export function looksLikeSecretKey(value: string): boolean {
  const v = value.replace(/\s+/g, '');
  return v.startsWith('S') && (StrKey.isValidEd25519SecretSeed(v) || /^S[A-Z2-7]{50,60}$/.test(v));
}

export const SECRET_KEY_WARNING = 'That is a SECRET key. Never paste it anywhere.';

/** The device class in plain words (the console and the alert emails use the same words). */
export function deviceInWords(device: string, declared: boolean): string {
  if (declared) return 'declared hardware, NOT verified';
  switch (device) {
    case 'in_app':
      return 'in-app key';
    case 'external_wallet':
      return 'Freighter or other wallet';
    case 'ledger':
      return 'Ledger';
    case 'hardware_other':
      return 'hardware key';
    default:
      return device;
  }
}

/** The 16-character key code, or null for something that is not a public key. */
export function keyCode(publicKey: string): string | null {
  try {
    return keyFingerprint(publicKey);
  } catch {
    return null;
  }
}

/**
 * What the page says about alert emails after a registration, from POST /v1/key-registration's answer.
 * It says an email is being sent only when the server says so (`alertsEmailed: true`). A new key on a
 * server that does not email (the pilot's log mailer, ALLOW_LOG_MAILER=1) gets a plain note telling
 * the person to tell their admins. A key that was already registered gets no alert sentence (none is
 * sent). An answer without the field (an older server) promises nothing either way.
 */
export function alertNote(status: 'registered' | 'already_registered', alertsEmailed: unknown): { emailed: boolean; text: string } | null {
  if (status !== 'registered') return null;
  if (alertsEmailed === true)
    return { emailed: true, text: "An email alert about this new key is being sent to you and to your organisations' owners and admins. If they do not receive it, tell them." };
  if (alertsEmailed === false)
    return { emailed: false, text: "This server does not send email alerts yet, so nobody was emailed about this new key. Tell your organisations' owners and admins yourself that you registered it." };
  return { emailed: false, text: "Tell your organisations' owners and admins that you registered this key." };
}

/** API error codes of the registration routes in plain words. */
export function registrationErrorInWords(code: string | undefined, fallback: string): string {
  switch (code) {
    case 'REGISTRATION_INVALID':
      return 'This registration link was already used, has expired (links last 15 minutes), or you signed out of the console. Open a new one from the console: Team, then "Register a signing key".';
    case 'UNAUTHENTICATED':
      return 'This page needs a registration link from the console: Team, then "Register a signing key".';
    case 'STEP_UP_REQUIRED':
      return 'Adding a key needs a fresh sign-in. Sign in to the console again from the email link, then ask for a new registration link.';
    case 'KEY_TAKEN':
      return 'This key is registered to someone else. Use a separate browser profile for each person.';
    case 'KEY_LIMIT':
      return 'You already have 5 signing keys, the most a person can register. Nothing was added.';
    case 'BAD_PROOF':
      return 'The signature does not match the registration message, so the key was not registered. If you used a wallet, check it signed this exact message with this address.';
    case 'SECRET_KEY':
      return `${SECRET_KEY_WARNING} If you sent one, treat it as exposed and stop using it.`;
    case 'INVALID_KEY':
      return 'That is not a valid public address (it starts with G and has 56 characters).';
    case 'DECLARED_HARDWARE_OFF':
      return 'This server does not accept declared hardware keys. Register the key without the "declared hardware" box.';
    case 'DECLARED_HARDWARE_IN_APP':
      return 'An in-app key can never be declared as hardware.';
    case 'NOT_A_MEMBER':
      return 'You are no longer a member of this organisation.';
    case 'FORBIDDEN':
      return 'Your role cannot hold a signing key. Only owners, admins and approvers can.';
    case 'RATE_LIMITED':
      return 'Too many registration links in the last hour. Try again later.';
    default:
      return fallback;
  }
}
