import crypto from 'crypto';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { validateWorkerConfig, getSafeWorkerConfig } from '../src/config';
import { StartupConfigurationError } from '../src/errors';
import { KeyManager, decodeStrictVaultKeyMaterial } from '../src/credentials/crypto/key-manager';
import { SecretEncryptor } from '../src/credentials/crypto/secret-encryptor';

const HEX_KEY_V1 = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const HEX_KEY_V2 = 'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210';
const BASE64_32_V1 = crypto.randomBytes(32).toString('base64');
const BASE64URL_32_V2 = crypto.randomBytes(32).toString('base64url');

describe('Prompt 93 Phase A — Strict Vault Key Derivation, Validation & Rotation Safety', () => {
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

  it('decodes unambiguous 64-char hex and canonical 32-byte base64/base64url keys to exact 32-byte buffers', () => {
    const hexBuf = decodeStrictVaultKeyMaterial(HEX_KEY_V1, 'hex');
    expect(hexBuf).toHaveLength(32);
    expect(hexBuf.toString('hex')).toBe(HEX_KEY_V1);

    const b64Buf = decodeStrictVaultKeyMaterial(BASE64_32_V1, 'b64');
    expect(b64Buf).toHaveLength(32);
    expect(b64Buf.toString('base64')).toBe(BASE64_32_V1);

    const b64UrlBuf = decodeStrictVaultKeyMaterial(BASE64URL_32_V2, 'b64url');
    expect(b64UrlBuf).toHaveLength(32);
    expect(b64UrlBuf.toString('base64url')).toBe(BASE64URL_32_V2);
  });

  it('rejects 16-char strings, invalid lengths, non-canonical/invalid base64, and embedded whitespace at startup and runtime', () => {
    const invalidInputs = [
      '1234567890abcdef', // weak 16-char ASCII string previously accepted
      'short_key',
      '0123456789abcdef0123456789abcdef', // 32 hex chars = 16 bytes (AES-128, not AES-256)
      'g'.repeat(64), // non-hex 64 chars
      '!' + BASE64_32_V1.slice(1), // invalid base64 char
      Buffer.from(crypto.randomBytes(16)).toString('base64'), // 16-byte base64 (not 32 bytes)
      'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAB', // invalid trailing bit in last base64 char (non-canonical)
      `${HEX_KEY_V1.slice(0, 32)} ${HEX_KEY_V1.slice(32)}`, // embedded whitespace
    ];

    for (const bad of invalidInputs) {
      expect(() => decodeStrictVaultKeyMaterial(bad, 'test')).toThrow();
      try {
        validateWorkerConfig({
          NODE_ENV: 'production',
          SUPABASE_URL: 'https://valid-supabase.supabase.co',
          SUPABASE_SERVICE_ROLE_KEY: 'service-role-key-1234567890',
          SCULRA_VAULT_ENCRYPTION_KEY: bad,
        });
        expect.fail(`Expected invalid vault key (${bad.length} chars) to fail startup`);
      } catch (err: any) {
        expect(err).toBeInstanceOf(StartupConfigurationError);
        expect(err.message).not.toContain(bad);
      }
    }

    expect(() => KeyManager.registerKey('v1', Buffer.alloc(16, 1))).toThrow();
  });

  it('rejects incorrect SCULRA_ACTIVE_KEY_VERSION and empty SCULRA_VAULT_KEYS without leaking key values', () => {
    expect(() =>
      validateWorkerConfig({
        NODE_ENV: 'development',
        SCULRA_ACTIVE_KEY_VERSION: 'v99',
        SCULRA_VAULT_ENCRYPTION_KEY: HEX_KEY_V1,
      })
    ).toThrow(StartupConfigurationError);

    expect(() =>
      validateWorkerConfig({
        NODE_ENV: 'production',
        SUPABASE_URL: 'https://valid-supabase.supabase.co',
        SUPABASE_SERVICE_ROLE_KEY: 'service-role-key-1234567890',
        SCULRA_VAULT_KEYS: '{}',
      })
    ).toThrow(StartupConfigurationError);

    const cfg = validateWorkerConfig({
      NODE_ENV: 'production',
      SUPABASE_URL: 'https://valid-supabase.supabase.co',
      SUPABASE_SERVICE_ROLE_KEY: 'service-role-key-1234567890',
      SCULRA_ACTIVE_KEY_VERSION: 'V2',
      SCULRA_VAULT_KEYS: JSON.stringify({ v1: HEX_KEY_V1, v2: BASE64_32_V1 }),
    });
    expect(cfg.activeVaultKeyVersion).toBe('v2');
    const safeLog = JSON.stringify(getSafeWorkerConfig(cfg));
    expect(safeLog).not.toContain(HEX_KEY_V1);
    expect(safeLog).not.toContain(BASE64_32_V1);
  });

  it('encrypts with active key version, decrypts legacy key versions, and fails safely when old key is missing', () => {
    process.env.NODE_ENV = 'production';
    process.env.SCULRA_VAULT_KEY_V1 = BASE64_32_V1;
    process.env.SCULRA_VAULT_KEY_V2 = HEX_KEY_V2;
    process.env.SCULRA_ACTIVE_KEY_VERSION = 'v2';

    const v1Env = SecretEncryptor.encrypt('legacy-secret', 'cred-1', 'v1');
    expect(v1Env.keyVersion).toBe('v1');
    expect(SecretEncryptor.decrypt(v1Env)).toBe('legacy-secret');

    const rotated = SecretEncryptor.rotate(v1Env, 'v2');
    expect(rotated.keyVersion).toBe('v2');
    expect(SecretEncryptor.decrypt(rotated)).toBe('legacy-secret');

    // Removing old v1 key must fail safely while active v2 remains usable
    delete process.env.SCULRA_VAULT_KEY_V1;
    expect(() => SecretEncryptor.decrypt(v1Env)).toThrow(/not available/i);
    expect(() => SecretEncryptor.rotate(v1Env, 'v2')).toThrow(/not available/i);
    expect(SecretEncryptor.decrypt(rotated)).toBe('legacy-secret');
  });
});
