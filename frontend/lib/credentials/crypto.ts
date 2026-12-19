// ==============================================================================
// Sculra Server-Side Credential Vault Cryptography
// (frontend/lib/credentials/crypto.ts)
// ==============================================================================
// Format-compatible with worker/src/credentials/crypto/secret-encryptor.ts
// so secrets encrypted at rest in PostgreSQL `credential_secrets` can be
// verified, rotated, and resolved securely across frontend APIs and workers.

import crypto from 'crypto';

const ALGORITHM = 'AES-256-GCM';
const IV_LENGTH_BYTES = 12;
const DEFAULT_KEY_VERSION = 'v1';

export class CredentialEncryptionConfigError extends Error {
  public readonly statusCode = 500;
  public readonly code = 'CREDENTIAL_ENCRYPTION_CONFIG_ERROR';

  constructor(message: string) {
    super(message);
    this.name = 'CredentialEncryptionConfigError';
  }
}

export class CredentialDecryptionError extends Error {
  public readonly statusCode = 500;
  public readonly code = 'CREDENTIAL_DECRYPTION_FAILED';

  constructor(message = 'Failed to decrypt encrypted credential envelope.') {
    super(message);
    this.name = 'CredentialDecryptionError';
  }
}

export interface EncryptedSecretEnvelope {
  credentialId: string;
  encryptedData: string;
  iv: string;
  authTag: string;
  keyVersion: string;
  algorithm: string;
}

const SENSITIVE_PATTERNS: Array<{ regex: RegExp; replacement: string }> = [
  { regex: /ghp_[A-Za-z0-9_]{10,}/g, replacement: '[REDACTED_GITHUB_PAT]' },
  { regex: /gho_[A-Za-z0-9_]{10,}/g, replacement: '[REDACTED_OAUTH_TOKEN]' },
  { regex: /github_pat_[A-Za-z0-9_]{20,}/g, replacement: '[REDACTED_GITHUB_TOKEN]' },
  { regex: /sk-[A-Za-z0-9_-]{12,}/g, replacement: '[REDACTED_API_KEY]' },
  { regex: /AKIA[0-9A-Z]{16}/g, replacement: '[REDACTED_AWS_KEY]' },
  { regex: /eyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, replacement: '[REDACTED_JWT]' },
  { regex: /bearer\s+[A-Za-z0-9\-._~+/]+=*/gi, replacement: 'Bearer [REDACTED_TOKEN]' },
  { regex: /basic\s+[A-Za-z0-9+/=]{8,}/gi, replacement: 'Basic [REDACTED_AUTH]' },
  { regex: /whsec_[A-Za-z0-9_-]{10,}/g, replacement: '[REDACTED_WEBHOOK_SECRET]' },
  { regex: /password["']?\s*[:=]\s*["']?[^"',\s}]+/gi, replacement: 'password="[REDACTED]"' },
  { regex: /secret["']?\s*[:=]\s*["']?[^"',\s}]+/gi, replacement: 'secret="[REDACTED]"' },
];

export function redactCredentialSecrets(text: string, explicitSecret?: string | null): string {
  if (!text || typeof text !== 'string') return text;
  let sanitized = text;
  if (explicitSecret && explicitSecret.length >= 4) {
    sanitized = sanitized.split(explicitSecret).join('[REDACTED_SECRET]');
  }
  for (const { regex, replacement } of SENSITIVE_PATTERNS) {
    sanitized = sanitized.replace(regex, replacement);
  }
  return sanitized;
}

export function getActiveVaultKeyVersion(): string {
  return (process.env.SCULRA_ACTIVE_KEY_VERSION || DEFAULT_KEY_VERSION).trim().toLowerCase();
}

function decodeVaultKeyMaterial(raw: string, sourceLabel: string): Buffer {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new CredentialEncryptionConfigError(`Vault encryption key from ${sourceLabel} is empty.`);
  }
  if (/[\x00-\x1f\x7f\s]/.test(trimmed)) {
    throw new CredentialEncryptionConfigError(
      `Vault encryption key from ${sourceLabel} is malformed (contains whitespace or control characters).`
    );
  }

  // 1. Unambiguous 64-character hex string -> exact 32-byte key
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    const hexBuf = Buffer.from(trimmed, 'hex');
    if (hexBuf.length !== 32) {
      throw new CredentialEncryptionConfigError(
        `Vault encryption key from ${sourceLabel} did not decode to 32 bytes.`
      );
    }
    return hexBuf;
  }

  // 2. Canonical 32-byte base64 or base64url (44 chars ending '=' or 43 unpadded chars)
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

  throw new CredentialEncryptionConfigError(
    `Vault encryption key from ${sourceLabel} is invalid: requires a 64-character hex key or a canonical 32-byte base64 key.`
  );
}

export function resolveVaultKey(version: string = getActiveVaultKeyVersion()): Buffer {
  const normalizedVer = version.trim().toLowerCase();
  if (!normalizedVer || !/^[a-z0-9_-]{1,32}$/.test(normalizedVer)) {
    throw new CredentialEncryptionConfigError('Encryption key version must be a valid non-empty identifier.');
  }

  const envKeyName = `SCULRA_VAULT_KEY_${normalizedVer.toUpperCase()}`;
  const versionedEnv = process.env[envKeyName];
  if (versionedEnv !== undefined && versionedEnv !== '') {
    return decodeVaultKeyMaterial(versionedEnv, envKeyName);
  }

  if (process.env.SCULRA_VAULT_KEYS) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(process.env.SCULRA_VAULT_KEYS);
    } catch {
      throw new CredentialEncryptionConfigError('SCULRA_VAULT_KEYS is not valid JSON.');
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new CredentialEncryptionConfigError('SCULRA_VAULT_KEYS must be a JSON object mapping versions to keys.');
    }
    const matchingEntry = Object.entries(parsed as Record<string, unknown>).find(
      ([k]) => k.trim().toLowerCase() === normalizedVer
    );
    if (matchingEntry && typeof matchingEntry[1] === 'string') {
      return decodeVaultKeyMaterial(matchingEntry[1], `SCULRA_VAULT_KEYS[${normalizedVer}]`);
    }
  }

  if (normalizedVer === 'v1' && process.env.SCULRA_VAULT_ENCRYPTION_KEY !== undefined && process.env.SCULRA_VAULT_ENCRYPTION_KEY !== '') {
    return decodeVaultKeyMaterial(process.env.SCULRA_VAULT_ENCRYPTION_KEY, 'SCULRA_VAULT_ENCRYPTION_KEY');
  }

  // Deterministic seed allowed only in explicit local dev/test unless SCULRA_REQUIRE_VAULT_KEY is enabled.
  const isLocalDevOrTest = process.env.NODE_ENV === 'test' || process.env.NODE_ENV === 'development';
  const strictRequired = process.env.SCULRA_REQUIRE_VAULT_KEY === 'true';
  if (isLocalDevOrTest && !strictRequired && normalizedVer === 'v1') {
    const testSeed = 'sculra-test-vault-key-seed-v1-deterministic-32b';
    return crypto.createHash('sha256').update(testSeed).digest();
  }

  throw new CredentialEncryptionConfigError(
    `Encryption key version "${version}" is not configured in server environment.`
  );
}

export function hasVaultKey(version: string): boolean {
  try {
    resolveVaultKey(version);
    return true;
  } catch {
    return false;
  }
}

export function encryptCredentialSecret(
  secret: string,
  credentialId: string,
  keyVersion: string = getActiveVaultKeyVersion()
): EncryptedSecretEnvelope {
  if (!secret || typeof secret !== 'string' || !secret.trim()) {
    throw new Error('Credential secret must be a non-empty string.');
  }
  const normalizedVer = keyVersion.trim().toLowerCase();
  const key = resolveVaultKey(normalizedVer);
  const iv = crypto.randomBytes(IV_LENGTH_BYTES);

  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();

  return {
    credentialId,
    encryptedData: ciphertext.toString('hex'),
    iv: iv.toString('hex'),
    authTag: authTag.toString('hex'),
    keyVersion: normalizedVer,
    algorithm: ALGORITHM,
  };
}

export function decryptCredentialSecret(envelope: EncryptedSecretEnvelope): string {
  if (!envelope || !envelope.encryptedData || !envelope.iv || !envelope.authTag || !envelope.keyVersion) {
    throw new CredentialDecryptionError('Corrupted or incomplete encrypted secret envelope.');
  }

  const key = resolveVaultKey(envelope.keyVersion);
  try {
    const iv = Buffer.from(envelope.iv, 'hex');
    const authTag = Buffer.from(envelope.authTag, 'hex');
    const ciphertext = Buffer.from(envelope.encryptedData, 'hex');

    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(authTag);

    const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return decrypted.toString('utf8');
  } catch (err: any) {
    if (err instanceof CredentialEncryptionConfigError) {
      throw err;
    }
    throw new CredentialDecryptionError(
      `Decryption failed for key version ${envelope.keyVersion}: Authentication tag verification failed.`
    );
  }
}

export function rotateCredentialEnvelope(
  envelope: EncryptedSecretEnvelope,
  targetKeyVersion: string
): EncryptedSecretEnvelope {
  const plaintext = decryptCredentialSecret(envelope);
  return encryptCredentialSecret(plaintext, envelope.credentialId, targetKeyVersion);
}
