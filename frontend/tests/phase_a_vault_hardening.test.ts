import crypto from 'crypto';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  resolveVaultKey,
  encryptCredentialSecret,
  decryptCredentialSecret,
  rotateCredentialEnvelope,
  CredentialEncryptionConfigError,
  getActiveVaultKeyVersion,
} from '@/lib/credentials/crypto';
import { KeyManager } from '../../worker/src/credentials/crypto/key-manager';
import { SecretEncryptor } from '../../worker/src/credentials/crypto/secret-encryptor';

const HEX_KEY_V1 = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const HEX_KEY_V2 = 'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210';
const BASE64_32_V1 = crypto.randomBytes(32).toString('base64');
const BASE64_32_V2 = crypto.randomBytes(32).toString('base64');

describe('Prompt 93 Phase A — Cross-Implementation Vault Key Compatibility & Security', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    KeyManager.resetRegisteredKeys();
    process.env = { ...originalEnv };
    delete process.env.SCULRA_VAULT_ENCRYPTION_KEY;
    delete process.env.SCULRA_VAULT_KEYS;
    delete process.env.SCULRA_VAULT_KEY_V1;
    delete process.env.SCULRA_VAULT_KEY_V2;
    delete process.env.SCULRA_ACTIVE_KEY_VERSION;
    delete process.env.SCULRA_REQUIRE_VAULT_KEY;
  });

  afterEach(() => {
    KeyManager.resetRegisteredKeys();
    process.env = { ...originalEnv };
  });

  it('derives byte-for-byte identical 32-byte keys across frontend and worker for hex and base64 keys', () => {
    (process.env as Record<string, string>).NODE_ENV = 'production';
    process.env.SCULRA_VAULT_KEYS = JSON.stringify({
      v1: HEX_KEY_V1,
      v2: BASE64_32_V2,
    });

    const feV1 = resolveVaultKey('v1');
    const wkV1 = KeyManager.getKey('v1');
    expect(feV1).toHaveLength(32);
    expect(Buffer.compare(feV1, wkV1)).toBe(0);

    const feV2 = resolveVaultKey('V2');
    const wkV2 = KeyManager.getKey('v2');
    expect(feV2).toHaveLength(32);
    expect(Buffer.compare(feV2, wkV2)).toBe(0);
    expect(Buffer.compare(feV2, Buffer.from(BASE64_32_V2, 'base64'))).toBe(0);
  });

  it('interoperates encrypted envelopes cleanly in both directions (frontend <-> worker)', () => {
    (process.env as Record<string, string>).NODE_ENV = 'production';
    process.env.SCULRA_VAULT_KEY_V1 = BASE64_32_V1;
    process.env.SCULRA_VAULT_KEY_V2 = HEX_KEY_V2;
    process.env.SCULRA_ACTIVE_KEY_VERSION = 'v2';

    expect(getActiveVaultKeyVersion()).toBe('v2');
    expect(KeyManager.getActiveKeyVersion()).toBe('v2');

    // Frontend encrypt (v2 hex) -> Worker decrypt
    const feSecret = 'ghp_CrossCompatFrontendToWorkerSecret123';
    const feEnvelope = encryptCredentialSecret(feSecret, 'cred-cross-1');
    expect(feEnvelope.keyVersion).toBe('v2');
    expect(SecretEncryptor.decrypt(feEnvelope)).toBe(feSecret);

    // Worker encrypt (v1 base64) -> Frontend decrypt & rotate -> Worker decrypt
    const wkSecret = 'sk-proj-WorkerToFrontendSecret987654';
    const wkEnvelope = SecretEncryptor.encrypt(wkSecret, 'cred-cross-2', 'v1');
    expect(wkEnvelope.keyVersion).toBe('v1');
    expect(decryptCredentialSecret(wkEnvelope)).toBe(wkSecret);

    const rotatedByFe = rotateCredentialEnvelope(wkEnvelope, 'v2');
    expect(rotatedByFe.keyVersion).toBe('v2');
    expect(SecretEncryptor.decrypt(rotatedByFe)).toBe(wkSecret);
  });

  it('rejects weak 16-char strings, invalid base64, invalid lengths, and wrong active versions without key leaks', () => {
    (process.env as Record<string, string>).NODE_ENV = 'production';

    for (const badKey of [
      '1234567890abcdef',
      'weak-passphrase-16ch',
      'a'.repeat(63),
      'z'.repeat(64),
      'not!valid!base64!at!all!12345678901234567890',
      crypto.randomBytes(16).toString('base64'),
    ]) {
      process.env.SCULRA_VAULT_ENCRYPTION_KEY = badKey;
      try {
        resolveVaultKey('v1');
        expect.fail(`Expected resolveVaultKey to reject invalid key of length ${badKey.length}`);
      } catch (err: any) {
        expect(err).toBeInstanceOf(CredentialEncryptionConfigError);
        expect(err.message).not.toContain(badKey);
      }
    }

    process.env.SCULRA_VAULT_ENCRYPTION_KEY = HEX_KEY_V1;
    process.env.SCULRA_ACTIVE_KEY_VERSION = 'v99';
    expect(() => encryptCredentialSecret('top-secret', 'cred-x')).toThrow(
      CredentialEncryptionConfigError
    );

    // Rotation with missing old v1 key must throw cleanly without returning corrupted ciphertext
    process.env.SCULRA_VAULT_KEY_V1 = BASE64_32_V1;
    process.env.SCULRA_VAULT_KEY_V2 = BASE64_32_V2;
    const oldEnv = encryptCredentialSecret('rotate-me', 'cred-rot', 'v1');
    delete process.env.SCULRA_VAULT_KEY_V1;
    delete process.env.SCULRA_VAULT_ENCRYPTION_KEY;
    expect(() => rotateCredentialEnvelope(oldEnv, 'v2')).toThrow(CredentialEncryptionConfigError);
  });
});
