// ==============================================================================
// Sculra Credential Vault Key Manager (worker/src/credentials/crypto/key-manager.ts)
// ==============================================================================
// Invariants:
// - Encryption keys are stored in server environment variables only.
// - Keys MUST decode strictly to 32 bytes (64-char hex or canonical 32-byte base64).
// - Encryption keys are NEVER persisted in Supabase, logged, or returned in errors.

import crypto from 'crypto';
import { CredentialKeyVersionUnavailableError } from '../errors';
import { CREDENTIAL_POLICY } from '../policy';

export function decodeStrictVaultKeyMaterial(raw: string | Buffer, sourceLabel = 'configured key'): Buffer {
  if (Buffer.isBuffer(raw)) {
    if (raw.length !== 32) {
      throw new CredentialKeyVersionUnavailableError(sourceLabel);
    }
    return Buffer.from(raw);
  }

  if (typeof raw !== 'string') {
    throw new CredentialKeyVersionUnavailableError(sourceLabel);
  }

  const trimmed = raw.trim();
  if (!trimmed || /[\x00-\x1f\x7f\s]/.test(trimmed)) {
    throw new CredentialKeyVersionUnavailableError(sourceLabel);
  }

  // 1. Unambiguous 64-character hex string -> 32 bytes
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    const hexBuf = Buffer.from(trimmed, 'hex');
    if (hexBuf.length === 32) {
      return hexBuf;
    }
  }

  // 2. Canonical 32-byte base64 or base64url (44-char padded with '=' or 43-char unpadded)
  const isBase64Shape = /^(?:[A-Za-z0-9+/]{43}=|[A-Za-z0-9+/]{43}|[A-Za-z0-9_-]{43}=|[A-Za-z0-9_-]{43})$/.test(
    trimmed
  );
  if (isBase64Shape) {
    const stdUnpadded = trimmed.replace(/-/g, '+').replace(/_/g, '/').replace(/=+$/, '');
    const canonicalBase64 = `${stdUnpadded}=`;
    const decoded = Buffer.from(canonicalBase64, 'base64');
    if (decoded.length === 32 && decoded.toString('base64') === canonicalBase64) {
      return decoded;
    }
  }

  throw new CredentialKeyVersionUnavailableError(sourceLabel);
}

export class KeyManager {
  private static registeredKeys: Map<string, Buffer> = new Map();

  /**
   * Registers a specific 32-byte key buffer or valid hex/base64 key for a version.
   */
  public static registerKey(version: string, keyMaterial: string | Buffer): void {
    const normalizedVer = version.trim().toLowerCase();
    if (!normalizedVer) {
      throw new CredentialKeyVersionUnavailableError('empty_version');
    }
    const buf = decodeStrictVaultKeyMaterial(keyMaterial, normalizedVer);
    this.registeredKeys.set(normalizedVer, buf);
  }

  /**
   * Clears dynamically registered keys (for test resets).
   */
  public static resetRegisteredKeys(): void {
    this.registeredKeys.clear();
  }

  /**
   * Resolves the 32-byte symmetric AES-256 key buffer for the given key version.
   */
  public static getKey(version: string = this.getActiveKeyVersion()): Buffer {
    const normalizedVer = (version || '').trim().toLowerCase();
    if (!normalizedVer || !/^[a-z0-9_-]{1,32}$/.test(normalizedVer)) {
      throw new CredentialKeyVersionUnavailableError(version || 'invalid');
    }

    // 1. Check dynamically registered keys
    if (this.registeredKeys.has(normalizedVer)) {
      return this.registeredKeys.get(normalizedVer)!;
    }

    // 2. Check environment variable: SCULRA_VAULT_KEY_<VERSION>
    const envKeyName = `SCULRA_VAULT_KEY_${normalizedVer.toUpperCase()}`;
    const envVal = process.env[envKeyName];
    if (envVal !== undefined && envVal.trim() !== '') {
      return decodeStrictVaultKeyMaterial(envVal, envKeyName);
    }

    // 3. Check JSON map in SCULRA_VAULT_KEYS
    if (process.env.SCULRA_VAULT_KEYS) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(process.env.SCULRA_VAULT_KEYS);
      } catch {
        throw new CredentialKeyVersionUnavailableError(normalizedVer);
      }
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const entry = Object.entries(parsed as Record<string, unknown>).find(
          ([k]) => k.trim().toLowerCase() === normalizedVer
        );
        if (entry && typeof entry[1] === 'string' && entry[1].trim() !== '') {
          return decodeStrictVaultKeyMaterial(entry[1], `SCULRA_VAULT_KEYS[${normalizedVer}]`);
        }
      }
    }

    // 4. Check fallback SCULRA_VAULT_ENCRYPTION_KEY for 'v1'
    if (
      normalizedVer === 'v1' &&
      process.env.SCULRA_VAULT_ENCRYPTION_KEY !== undefined &&
      process.env.SCULRA_VAULT_ENCRYPTION_KEY.trim() !== ''
    ) {
      return decodeStrictVaultKeyMaterial(
        process.env.SCULRA_VAULT_ENCRYPTION_KEY,
        'SCULRA_VAULT_ENCRYPTION_KEY'
      );
    }

    // 5. In test or explicit local development environments (never in production or unset NODE_ENV), allow deterministic v1 seed
    const isLocalTestOrDev = process.env.NODE_ENV === 'test' || process.env.NODE_ENV === 'development';
    if (isLocalTestOrDev && process.env.SCULRA_REQUIRE_VAULT_KEY !== 'true') {
      if (normalizedVer === 'v1') {
        const testSeed = 'sculra-test-vault-key-seed-v1-deterministic-32b';
        return crypto.createHash('sha256').update(testSeed).digest();
      }
    }

    // If key version cannot be resolved, throw typed error
    throw new CredentialKeyVersionUnavailableError(normalizedVer);
  }

  /**
   * Returns whether a key exists for the version without exposing the key material.
   */
  public static hasKey(version: string): boolean {
    try {
      this.getKey(version);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Returns the current active default key version for new encryptions.
   */
  public static getActiveKeyVersion(): string {
    return (process.env.SCULRA_ACTIVE_KEY_VERSION || CREDENTIAL_POLICY.DEFAULT_KEY_VERSION)
      .trim()
      .toLowerCase();
  }
}
