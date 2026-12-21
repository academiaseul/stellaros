/** The small pure rules of key registration (ADR 023), without a database. */
import { describe, expect, it } from 'vitest';
import { Keypair } from '@stellar/stellar-sdk';
import { deviceInWords, looksLikeSecret, parseDeclaredHardwareSwitch, registrationDevice } from '../src/key-registration.js';
import { checkerDeviceClass } from '../src/service.js';

describe('key registration rules', () => {
  it('the device class is derived from the method, never typed by a person', () => {
    expect(registrationDevice('in_app', false, true)).toBe('in_app');
    expect(registrationDevice('freighter', false, false)).toBe('external_wallet');
    expect(registrationDevice('pasted', false, true)).toBe('external_wallet');
    expect(registrationDevice('freighter', true, true)).toBe('hardware_other');
    expect(registrationDevice('pasted', true, true)).toBe('hardware_other');
    expect(() => registrationDevice('pasted', true, false)).toThrow(expect.objectContaining({ code: 'DECLARED_HARDWARE_OFF' }));
    expect(() => registrationDevice('in_app', true, true)).toThrow(expect.objectContaining({ code: 'DECLARED_HARDWARE_IN_APP' }));
  });

  it('a declared-hardware key counts as hardware for the checker only while the switch is on (D1)', () => {
    expect(checkerDeviceClass({ device_class: 'hardware_other', declared_hardware: true }, true)).toBe('hardware_other');
    expect(checkerDeviceClass({ device_class: 'hardware_other', declared_hardware: true }, false)).toBe('external_wallet');
    // Keys that were not declared keep their class either way.
    for (const allow of [true, false]) {
      expect(checkerDeviceClass({ device_class: 'hardware_other', declared_hardware: false }, allow)).toBe('hardware_other');
      expect(checkerDeviceClass({ device_class: 'ledger' }, allow)).toBe('ledger');
      expect(checkerDeviceClass({ device_class: 'in_app', declared_hardware: null }, allow)).toBe('in_app');
    }
  });

  it('PILOT_ALLOW_DECLARED_HARDWARE accepts only unset, 0 or 1', () => {
    for (const v of [undefined, '', '0', ' 0 ']) expect(parseDeclaredHardwareSwitch(v)).toBe(false);
    expect(parseDeclaredHardwareSwitch('1')).toBe(true);
    for (const v of ['true', 'yes', 'on', '2', 'TRUE', '01']) expect(() => parseDeclaredHardwareSwitch(v)).toThrow('PILOT_ALLOW_DECLARED_HARDWARE must be unset, 0 or 1');
  });

  it('recognises a Stellar secret key, even with a typo or spaces', () => {
    const secret = Keypair.random().secret();
    expect(looksLikeSecret(secret)).toBe(true);
    expect(looksLikeSecret(` ${secret}\n`)).toBe(true);
    expect(looksLikeSecret(`${secret.slice(0, -1)}${secret.endsWith('A') ? 'B' : 'A'}`)).toBe(true);
    expect(looksLikeSecret(Keypair.random().publicKey())).toBe(false);
    expect(looksLikeSecret('Some text')).toBe(false);
    expect(looksLikeSecret(undefined)).toBe(false);
  });

  it('describes the device class in plain words for emails', () => {
    expect(deviceInWords('in_app', false)).toBe('in-app key');
    expect(deviceInWords('external_wallet', false)).toBe('Freighter or other wallet');
    expect(deviceInWords('hardware_other', true)).toBe('declared hardware, NOT verified');
    expect(deviceInWords('ledger', false)).toBe('Ledger');
  });
});
