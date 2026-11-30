// ==============================================================================
// Sculra Supabase RLS Preflight & Safety Engine
// (frontend/tests/helpers/supabase_rls_preflight.ts)
// ==============================================================================

import crypto from 'crypto';
import { SupabaseClient } from '@supabase/supabase-js';

export const DEFAULT_LOCAL_SUPABASE_URL = 'http://127.0.0.1:54321';
export const DEFAULT_LOCAL_JWT_SECRET = 'super-secret-jwt-token-with-at-least-32-characters-long';
export const DEFAULT_LOCAL_ANON_KEY =
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6ImFub24iLCJleHAiOjE5ODM4MTI5OTZ9.CRXP1A7WOeoJeXxjNni43kdQwgnWNReilDMblYTn_I0';
export const DEFAULT_LOCAL_SERVICE_ROLE_KEY =
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6InNlcnZpY2Vfcm9sZSIsImV4cCI6MTk4MzgxMjk5Nn0.EGIM96RAZx35lJzdJsyH-qQwv8Hdp7fsn3W0YpN81IU';

export interface LocalTestCredentials {
  jwtA: string;
  jwtB: string;
  jwtC: string;
  jwtD: string;
  userAId: string;
  userBId: string;
  userCId: string;
  userDId: string;
  orgAId: string;
  orgBId: string;
}

export interface DatabaseProvenance {
  database: string;
  version: string;
  serverVersion: string;
  containerImage?: string;
}

/**
 * Attempts to inspect the local database server provenance (database name, version string, server_version, container image).
 * Strictly runs only for verified local test targets (127.0.0.1/localhost).
 * Returns null if not running locally or if provenance cannot be queried.
 */
export function queryLocalDatabaseProvenance(): DatabaseProvenance | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { execFileSync } = require('child_process');
    const sql = `SELECT json_build_object('database', current_database(), 'version', version(), 'server_version', current_setting('server_version'));`;
    const out = execFileSync(
      'docker',
      ['exec', 'supabase_db_sculra', 'psql', '-U', 'postgres', '-d', 'postgres', '-t', '-A', '-c', sql],
      { encoding: 'utf8', timeout: 5000 }
    );
    const parsed = JSON.parse(out.trim());

    let containerImage: string | undefined;
    try {
      const imgOut = execFileSync(
        'docker',
        ['inspect', '--format', '{{.Config.Image}}', 'supabase_db_sculra'],
        { encoding: 'utf8', timeout: 3000 }
      );
      containerImage = imgOut.trim();
    } catch {
      // ignore
    }

    return {
      database: parsed.database,
      version: parsed.version,
      serverVersion: parsed.server_version,
      containerImage,
    };
  } catch {
    return null;
  }
}

/**
 * Signs an HS256 JWT using a local secret.
 * Used exclusively for local test environments (127.0.0.1/localhost).
 */
export function signHs256Jwt(payload: Record<string, any>, secret: string): string {
  const header = { alg: 'HS256', typ: 'JWT' };
  const encode = (obj: any) => Buffer.from(JSON.stringify(obj)).toString('base64url');
  const unsignedToken = `${encode(header)}.${encode(payload)}`;
  const signature = crypto.createHmac('sha256', secret).update(unsignedToken).digest('base64url');
  return `${unsignedToken}.${signature}`;
}

/**
 * Dynamically generates valid, distinct test credentials in-memory for local Supabase RLS testing.
 * Strictly used only for local test targets (127.0.0.1/localhost).
 * Generates distinct user and organization claims for:
 * - Tenant A (user_local_tenant_a_*, org_local_tenant_a_*)
 * - Tenant B (user_local_tenant_b_*, org_local_tenant_b_*)
 * - Personal User C (user_local_personal_c_*, no org)
 * - Negative-control User D (user_local_personal_d_*, no org)
 */
export function generateLocalTestCredentials(
  secret: string = DEFAULT_LOCAL_JWT_SECRET,
  options: { runId?: string } = {}
): LocalTestCredentials {
  const runId = options.runId || crypto.randomUUID().slice(0, 8);
  const now = Math.floor(Date.now() / 1000);
  const exp = now + 86400; // 24 hours

  const userAId = `user_local_tenant_a_${runId}`;
  const orgAId = `org_local_tenant_a_${runId}`;
  const userBId = `user_local_tenant_b_${runId}`;
  const orgBId = `org_local_tenant_b_${runId}`;
  const userCId = `user_local_personal_c_${runId}`;
  const userDId = `user_local_personal_d_${runId}`;

  const jwtA = signHs256Jwt(
    {
      sub: userAId,
      org_id: orgAId,
      role: 'authenticated',
      aud: 'authenticated',
      app_metadata: { provider: 'clerk' },
      exp,
      iat: now,
    },
    secret
  );

  const jwtB = signHs256Jwt(
    {
      sub: userBId,
      org_id: orgBId,
      role: 'authenticated',
      aud: 'authenticated',
      app_metadata: { provider: 'clerk' },
      exp,
      iat: now,
    },
    secret
  );

  const jwtC = signHs256Jwt(
    {
      sub: userCId,
      role: 'authenticated',
      aud: 'authenticated',
      app_metadata: { provider: 'clerk' },
      exp,
      iat: now,
    },
    secret
  );

  const jwtD = signHs256Jwt(
    {
      sub: userDId,
      role: 'authenticated',
      aud: 'authenticated',
      app_metadata: { provider: 'clerk' },
      exp,
      iat: now,
    },
    secret
  );

  return {
    jwtA,
    jwtB,
    jwtC,
    jwtD,
    userAId,
    userBId,
    userCId,
    userDId,
    orgAId,
    orgBId,
  };
}

export interface PreflightConfig {
  url: string;
  anonKey: string;
  serviceRoleKey: string;
  isLocal: boolean;
  tenantA: { jwt: string; sub: string; orgId: string };
  tenantB: { jwt: string; sub: string; orgId: string };
  userC: { jwt: string; sub: string; orgId?: string };
  userD?: { jwt: string; sub: string; orgId?: string };
}

export interface PreflightResult {
  isReady: boolean;
  isBlocked: boolean;
  isProductionAttempt: boolean;
  blockedReasons: string[];
  config?: PreflightConfig;
}

export interface VerificationResult {
  clean: boolean;
  lingering: string[];
  verificationErrors: string[];
}

export const KNOWN_PRODUCTION_HOSTS = [
  'vycrimzpywqyjhtvvuax.supabase.co',
  'sculra.com',
  'api.sculra.com',
];

const PLACEHOLDER_TOKENS = new Set([
  'mock_jwt_a',
  'mock_jwt_b',
  'mock_jwt_c',
  'mock_jwt_d',
  'mock_jwt',
  'dummy',
  'test',
  'token',
  'placeholder',
  'undefined',
  'null',
]);

/**
 * Sanitizes error messages by scrubbing credentials, JWTs, authorization headers,
 * connection string passwords, API keys, and sensitive tokens before logging or reporting.
 * Preserves PostgreSQL diagnostics, constraint names, table names, and status codes.
 */
export function sanitizeErrorMessage(message?: unknown): string {
  if (!message && message !== 0) return 'Unknown error';
  let sanitized =
    typeof message === 'string'
      ? message
      : (message as any)?.message
      ? String((message as any).message)
      : String(message);

  if (!sanitized.trim()) return 'Unknown error';

  // 1. Redact URI user:password credentials (e.g. postgresql://user:pass@host or redis://:pass@host)
  sanitized = sanitized.replace(
    /([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^:\s"'@\/]*):([^@\s"']+)@/g,
    '$1$2:[REDACTED]@'
  );

  // 2. Redact Sentry DSN client credentials in URLs (e.g. https://<key>@...ingest.sentry.io/...)
  sanitized = sanitized.replace(
    /([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)[a-zA-Z0-9_-]+@([a-zA-Z0-9.-]*ingest(?:\.[a-z0-9-]+)*\.sentry\.io)/gi,
    '$1[REDACTED]@$2'
  );

  // 3. Redact sensitive query parameters in URLs (e.g. ?apikey=... or &token=...)
  sanitized = sanitized.replace(
    /([?&](?:api[_-]?key|access[_-]?token|token|secret|password|pwd|auth)=)[^&\s"'#]+/gi,
    '$1[REDACTED]'
  );

  // 4. Redact standalone Bearer tokens
  sanitized = sanitized.replace(/Bearer\s+[^\s"',;]+/gi, 'Bearer [REDACTED]');

  // 5. Redact Authorization headers (both multiline and single-line, colon or equals)
  sanitized = sanitized.replace(
    /(?:\b(?:authorization|auth)\s*[:=]\s*(?:\r?\n\s*)?)[^\s"',;&]+/gi,
    'authorization=[REDACTED]'
  );

  // 6. Redact API key header values (e.g. apikey: ..., x-api-key: ..., Apikey=...)
  sanitized = sanitized.replace(
    /(?:\b(?:x[_-]api[_-]key|api[_-]key|apikey)\s*[:=]\s*(?:\r?\n\s*)?)[^\s"',;&]+/gi,
    'apikey=[REDACTED]'
  );

  // 7. Redact sensitive string values in JSON bodies (e.g. "apiKey": "...", "serviceRoleKey": "...")
  sanitized = sanitized.replace(
    /("(?:\w*?)(?:key|secret|token|password|pwd|auth|credential|authorization)"\s*:\s*)"[^"]*"/gi,
    '$1"[REDACTED]"'
  );

  // 8. Redact realistic key formats used in Sculra:
  // Clerk & Stripe publishable and secret keys
  sanitized = sanitized.replace(/\b(?:sk|pk)_(?:test|live)_[a-zA-Z0-9_]+\b/g, '[REDACTED_KEY]');
  // Webhook secrets
  sanitized = sanitized.replace(/\bwhsec_[a-zA-Z0-9_]+\b/g, '[REDACTED_KEY]');
  // Supabase management/service tokens
  sanitized = sanitized.replace(/\bsbp_[a-zA-Z0-9_]+\b/g, '[REDACTED_KEY]');
  // Sentry auth tokens
  sanitized = sanitized.replace(/\bsntry[su]_[a-zA-Z0-9_]+\b/g, '[REDACTED_KEY]');
  // PostHog keys
  sanitized = sanitized.replace(/\bph[cs]_[a-zA-Z0-9_]+\b/g, '[REDACTED_KEY]');
  // OpenAI & Anthropic keys
  sanitized = sanitized.replace(/\bsk-(?:proj|ant)-[a-zA-Z0-9_-]+\b/g, '[REDACTED_KEY]');
  // Google AI keys
  sanitized = sanitized.replace(/\bAIzaSy[a-zA-Z0-9_-]{33}\b/g, '[REDACTED_KEY]');

  // 9. Redact standard 3-part base64url JWTs
  sanitized = sanitized.replace(/\beyJ[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+\b/g, '[REDACTED_JWT]');

  // 10. Redact long base64 secret tokens starting with ey
  sanitized = sanitized.replace(/\bey[a-zA-Z0-9_-]{30,}\b/g, '[REDACTED_KEY]');

  return sanitized;
}

/**
 * Safely decodes a JWT payload without verifying cryptographic signature.
 *
 * IMPORTANT SECURITY NOTICE:
 * This function ONLY inspects the unverified JSON claims of a 3-part base64url JWT.
 * It DOES NOT cryptographically verify the signature, issuer (iss), or expiration (exp)
 * against Clerk's JWKS or Supabase JWT secrets.
 *
 * Cryptographic signature verification and authorization enforcement are performed
 * strictly at the database boundary (Supabase PostgREST / GoTrue / PostgreSQL pg_jwt)
 * when requests are executed against the database.
 *
 * Returns null if the token is missing, not a string, or not a valid 3-part base64url token.
 */
export function decodeJwtPayload(token: string): Record<string, any> | null {
  if (!token || typeof token !== 'string') return null;
  const parts = token.trim().split('.');
  if (parts.length !== 3) return null;
  try {
    const jsonStr = Buffer.from(parts[1], 'base64url').toString('utf8');
    return JSON.parse(jsonStr);
  } catch {
    return null;
  }
}

/**
 * Determines if a token is a known placeholder/mock string.
 */
export function isPlaceholderToken(token?: string): boolean {
  if (!token) return true;
  const trimmed = token.trim();
  if (PLACEHOLDER_TOKENS.has(trimmed.toLowerCase())) return true;
  if (
    trimmed.startsWith('mock_') ||
    trimmed.startsWith('test_jwt_') ||
    trimmed.startsWith('placeholder_')
  ) {
    return true;
  }
  return false;
}

/**
 * Validates a JWT string for preflight requirements without logging secrets.
 *
 * IMPORTANT:
 * This preflight validation performs claim inspection only (confirming the token is
 * properly formatted and contains required claims such as 'sub' and optional 'org_id').
 * It does NOT perform cryptographic signature verification; cryptographic verification
 * is delegated to the Supabase PostgREST gateway during test query execution.
 *
 * Rejects empty tokens, known mock/placeholder tokens, malformed tokens,
 * and tokens missing the required 'sub' claim or required 'org_id' claim.
 */
export function validateTenantJwt(
  token?: string,
  identifierName: string = 'JWT',
  options: { requireOrgId?: boolean } = {}
): { valid: boolean; error?: string; sub?: string; orgId?: string } {
  if (!token || !token.trim()) {
    return { valid: false, error: `${identifierName} is missing or empty` };
  }
  if (isPlaceholderToken(token)) {
    return {
      valid: false,
      error: `${identifierName} is a placeholder/mock value. Real authenticated tokens are required.`,
    };
  }
  const payload = decodeJwtPayload(token);
  if (!payload) {
    return { valid: false, error: `${identifierName} is not a valid 3-part base64url encoded JWT` };
  }
  if (!payload.sub || typeof payload.sub !== 'string') {
    return { valid: false, error: `${identifierName} payload is missing required 'sub' claim` };
  }

  const rawOrgId = payload.org_id || payload.orgId;
  const orgId = typeof rawOrgId === 'string' && rawOrgId.trim() ? rawOrgId.trim() : undefined;

  if (options.requireOrgId && !orgId) {
    return {
      valid: false,
      error: `${identifierName} payload is missing required organization claim ('org_id' or 'orgId'). Tenant tokens must identify their organization context.`,
    };
  }

  return {
    valid: true,
    sub: payload.sub,
    orgId,
  };
}

/**
 * Normalizes a URL hostname: lowers case, strips trailing dot (FQDN root),
 * and unwraps IPv6 brackets.
 */
export function normalizeHostname(url: URL): string {
  let host = url.hostname.toLowerCase().replace(/\.$/, '');
  if (host.startsWith('[') && host.endsWith(']')) {
    host = host.slice(1, -1);
  }
  return host;
}

/**
 * Detects whether a database target URL points to a known production database.
 * Uses exact and subdomain matching on parsed hostnames to prevent substring false-positives.
 */
export function isProductionDatabaseUrl(url?: string): boolean {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return false;
    }
    const host = normalizeHostname(parsed);

    // Exact match or subdomain of known production hosts
    for (const prodHost of KNOWN_PRODUCTION_HOSTS) {
      if (host === prodHost || host.endsWith('.' + prodHost)) {
        return true;
      }
    }

    // Match production project ref on supabase.co
    if (host === 'vycrimzpywqyjhtvvuax' || host.endsWith('.vycrimzpywqyjhtvvuax') || host === 'vycrimzpywqyjhtvvuax.supabase.co') {
      return true;
    }

    // Check against configured production environment URL if present
    const prodEnvUrl = process.env.NEXT_PUBLIC_SUPABASE_URL || process.env.SUPABASE_URL;
    if (prodEnvUrl) {
      try {
        const parsedEnv = new URL(prodEnvUrl);
        const envHost = normalizeHostname(parsedEnv);
        if (host === envHost || host.endsWith('.' + envHost)) {
          return true;
        }
      } catch {
        // ignore malformed env URL
      }
    }

    return false;
  } catch {
    return false;
  }
}

/**
 * Identifies if a target URL points to a genuine local test database.
 * Strict hostname check: exactly 'localhost', '127.0.0.1', or IPv6 '::1'.
 * Port 54321 alone NEVER makes a remote host local.
 * Malformed URLs and unsupported protocols return false.
 */
export function isLocalDatabaseUrl(url?: string): boolean {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return false;
    }
    const host = normalizeHostname(parsed);
    return host === 'localhost' || host === '127.0.0.1' || host === '::1';
  } catch {
    return false;
  }
}

/**
 * Validates the full preflight configuration for the RLS integration test suite.
 * Enforces fail-closed safety, production URL blocks, and authentic JWT requirements.
 */
export function validateRlsPreflight(env: Record<string, string | undefined>): PreflightResult {
  const blockedReasons: string[] = [];
  let isProductionAttempt = false;

  const url = env.TEST_SUPABASE_URL?.trim();
  const anonKey = env.TEST_SUPABASE_ANON_KEY?.trim();
  const serviceRoleKey = env.TEST_SUPABASE_SERVICE_ROLE_KEY?.trim();
  const jwtTenantA = env.TEST_JWT_TENANT_A?.trim();
  const jwtTenantB = env.TEST_JWT_TENANT_B?.trim();
  const jwtUserC = env.TEST_JWT_USER_C?.trim();
  const jwtUserD = env.TEST_JWT_USER_D?.trim();

  // 1. Validate Target Database URL
  if (!url) {
    blockedReasons.push('TEST_SUPABASE_URL is missing. A dedicated Supabase test instance is required.');
  } else {
    let parsedUrl: URL | null = null;
    try {
      parsedUrl = new URL(url);
      if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
        blockedReasons.push(
          `TEST_SUPABASE_URL protocol '${parsedUrl.protocol}' is unsupported. Only HTTP and HTTPS are permitted.`
        );
      }
    } catch {
      blockedReasons.push('TEST_SUPABASE_URL is malformed. A valid HTTP or HTTPS URL is required.');
    }

    if (isProductionDatabaseUrl(url)) {
      isProductionAttempt = true;
      blockedReasons.push(
        'Target URL matches protected production database (vycrimzpywqyjhtvvuax.supabase.co). Refusing execution.'
      );
    } else if (parsedUrl && (parsedUrl.protocol === 'http:' || parsedUrl.protocol === 'https:')) {
      const isLocal = isLocalDatabaseUrl(url);
      const isConfirmedRemote =
        env.CONFIRM_ISOLATED_TEST_DB === 'true' || env.ALLOW_REMOTE_TEST_DB === 'true';

      if (!isLocal && !isConfirmedRemote) {
        blockedReasons.push(
          'Remote Supabase test target specified without explicit acknowledgement. Set CONFIRM_ISOLATED_TEST_DB=true to verify this is a dedicated non-production instance.'
        );
      }
    }
  }

  // 2. Validate API Keys
  if (!anonKey) {
    blockedReasons.push('TEST_SUPABASE_ANON_KEY is missing.');
  }
  if (!serviceRoleKey) {
    blockedReasons.push('TEST_SUPABASE_SERVICE_ROLE_KEY is missing. Cleanup and fixture provisioning require service role.');
  }

  // 3. Validate Authentic Tenant JWTs (Reject all placeholders & require organization claims for tenants)
  let tenantAData: { sub: string; orgId: string } | undefined;
  let tenantBData: { sub: string; orgId: string } | undefined;
  let userCData: { sub: string; orgId?: string } | undefined;
  let userDData: { sub: string; orgId?: string } | undefined;

  const valA = validateTenantJwt(jwtTenantA, 'TEST_JWT_TENANT_A', { requireOrgId: true });
  if (!valA.valid) {
    blockedReasons.push(valA.error!);
  } else {
    tenantAData = { sub: valA.sub!, orgId: valA.orgId! };
  }

  const valB = validateTenantJwt(jwtTenantB, 'TEST_JWT_TENANT_B', { requireOrgId: true });
  if (!valB.valid) {
    blockedReasons.push(valB.error!);
  } else {
    tenantBData = { sub: valB.sub!, orgId: valB.orgId! };
  }

  const valC = validateTenantJwt(jwtUserC, 'TEST_JWT_USER_C', { requireOrgId: false });
  if (!valC.valid) {
    blockedReasons.push(valC.error!);
  } else {
    userCData = { sub: valC.sub!, orgId: valC.orgId };
  }

  if (jwtUserD) {
    const valD = validateTenantJwt(jwtUserD, 'TEST_JWT_USER_D', { requireOrgId: false });
    if (!valD.valid) {
      blockedReasons.push(valD.error!);
    } else {
      userDData = { sub: valD.sub!, orgId: valD.orgId };
    }
  }

  // 4. Verify Distinct Tenant and User Identities
  // Tenant A and Tenant B must represent separate tenants (distinct users and distinct organizations).
  // User C (and optional User D) must represent separate personal identities and not borrow tenant org contexts.
  if (tenantAData && tenantBData) {
    if (tenantAData.sub === tenantBData.sub) {
      blockedReasons.push('Tenant A and Tenant B must have distinct user identities (sub claims are identical).');
    }
    if (tenantAData.orgId === tenantBData.orgId) {
      blockedReasons.push('Tenant A and Tenant B must belong to distinct organizations (org_id claims are identical).');
    }
  }

  if (tenantAData && userCData) {
    if (tenantAData.sub === userCData.sub) {
      blockedReasons.push('Tenant A and User C must have distinct user identities (sub claims are identical).');
    }
    if (userCData.orgId && userCData.orgId === tenantAData.orgId) {
      blockedReasons.push('User C must not borrow Tenant A organization context (org_id claims match). Personal user tokens must be independent.');
    }
  }

  if (tenantBData && userCData) {
    if (tenantBData.sub === userCData.sub) {
      blockedReasons.push('Tenant B and User C must have distinct user identities (sub claims are identical).');
    }
    if (userCData.orgId && userCData.orgId === tenantBData.orgId) {
      blockedReasons.push('User C must not borrow Tenant B organization context (org_id claims match). Personal user tokens must be independent.');
    }
  }

  if (userDData) {
    if (tenantAData && tenantAData.sub === userDData.sub) {
      blockedReasons.push('Tenant A and User D must have distinct user identities (sub claims are identical).');
    }
    if (tenantBData && tenantBData.sub === userDData.sub) {
      blockedReasons.push('Tenant B and User D must have distinct user identities (sub claims are identical).');
    }
    if (userCData && userCData.sub === userDData.sub) {
      blockedReasons.push('User C and User D must have distinct user identities (sub claims are identical).');
    }
    if (tenantAData && userDData.orgId && userDData.orgId === tenantAData.orgId) {
      blockedReasons.push('User D must not borrow Tenant A organization context (org_id claims match).');
    }
    if (tenantBData && userDData.orgId && userDData.orgId === tenantBData.orgId) {
      blockedReasons.push('User D must not borrow Tenant B organization context (org_id claims match).');
    }
  }

  if (blockedReasons.length > 0) {
    return {
      isReady: false,
      isBlocked: true,
      isProductionAttempt,
      blockedReasons,
    };
  }

  return {
    isReady: true,
    isBlocked: false,
    isProductionAttempt: false,
    blockedReasons: [],
    config: {
      url: url!,
      anonKey: anonKey!,
      serviceRoleKey: serviceRoleKey!,
      isLocal: isLocalDatabaseUrl(url!),
      tenantA: { jwt: jwtTenantA!, sub: tenantAData!.sub, orgId: tenantAData!.orgId },
      tenantB: { jwt: jwtTenantB!, sub: tenantBData!.sub, orgId: tenantBData!.orgId },
      userC: { jwt: jwtUserC!, sub: userCData!.sub, orgId: userCData!.orgId },
      userD: userDData ? { jwt: jwtUserD!, sub: userDData.sub, orgId: userDData.orgId } : undefined,
    },
  };
}

/**
 * Generates an informative, safe console report without leaking sensitive credentials.
 */
export function formatPreflightReport(result: PreflightResult): string {
  const lines: string[] = [
    '==============================================================================',
    '[REAL SUPABASE TENANT-ISOLATION INTEGRATION TESTS: BLOCKED]',
    'Reason: Integration test infrastructure requirements are not satisfied.',
    'Safety & Configuration Audit:',
  ];

  if (result.isProductionAttempt) {
    lines.push('  ✖ CRITICAL: Production database protection triggered.');
  } else {
    lines.push('  ✔ Production Protection: Safe (No production URLs targeted).');
  }

  for (const reason of result.blockedReasons) {
    lines.push(`  - ${reason}`);
  }

  lines.push('');
  lines.push('Notice:');
  lines.push('  Never attempting authenticated database queries with mock/placeholder JWT tokens.');
  lines.push('  To run real Supabase RLS integration tests, configure:');
  lines.push('    TEST_SUPABASE_URL=http://127.0.0.1:54321');
  lines.push('    TEST_SUPABASE_ANON_KEY=<test-anon-key>');
  lines.push('    TEST_SUPABASE_SERVICE_ROLE_KEY=<test-service-key>');
  lines.push('    TEST_JWT_TENANT_A=<clerk-jwt-for-tenant-a-with-org-a-claim>');
  lines.push('    TEST_JWT_TENANT_B=<clerk-jwt-for-tenant-b-with-org-b-claim>');
  lines.push('    TEST_JWT_USER_C=<clerk-jwt-for-personal-user-c>');
  lines.push('    (Optional) CONFIRM_ISOLATED_TEST_DB=true (if remote test project)');
  lines.push('==============================================================================');

  return lines.join('\n');
}

/**
 * Validates service role client connectivity before any fixture setup is attempted.
 * Sanitizes errors before returning to ensure credentials/headers are never leaked.
 */
export async function verifyServiceRoleConnection(
  adminClient: SupabaseClient
): Promise<{ ok: boolean; error?: string }> {
  try {
    const { error } = await adminClient.from('projects').select('id').limit(1);
    if (error) {
      return { ok: false, error: sanitizeErrorMessage(error.message) };
    }
    return { ok: true };
  } catch (err: any) {
    return { ok: false, error: sanitizeErrorMessage(err?.message || 'Unknown network/connection failure') };
  }
}

/**
 * Fixture lifecycle registry ensuring complete rollback, dependency-safe deletion,
 * and fail-closed post-cleanup verification across all recorded categories.
 */
export class TestFixtureRegistry {
  private organizations: string[] = [];
  private memberships: { organization_id: string; clerk_user_id: string }[] = [];
  private projects: string[] = [];
  private testRuns: string[] = [];
  private issues: string[] = [];
  private incidents: string[] = [];
  private preferences: string[] = [];
  private releaseGatePolicies: string[] = [];
  private deployments: string[] = [];
  private environments: string[] = [];

  recordOrg(id: string) {
    this.organizations.push(id);
  }

  recordMembership(organizationId: string, clerkUserId: string) {
    this.memberships.push({ organization_id: organizationId, clerk_user_id: clerkUserId });
  }

  recordProject(id: string) {
    this.projects.push(id);
  }

  recordTestRun(id: string) {
    this.testRuns.push(id);
  }

  recordIssue(id: string) {
    this.issues.push(id);
  }

  recordIncident(id: string) {
    this.incidents.push(id);
  }

  recordPreference(projectId: string) {
    this.preferences.push(projectId);
  }

  recordReleaseGatePolicy(id: string) {
    this.releaseGatePolicies.push(id);
  }

  recordDeployment(id: string) {
    this.deployments.push(id);
  }

  recordEnvironment(id: string) {
    this.environments.push(id);
  }

  /**
   * Cleans up all recorded fixtures in reverse dependency order.
   * Reports errors for any failed delete query.
   */
  async cleanup(adminClient: SupabaseClient): Promise<{ success: boolean; errors: string[] }> {
    const errors: string[] = [];

    // 1. Delete notification preferences
    if (this.preferences.length > 0) {
      try {
        const { error } = await adminClient
          .from('notification_preferences')
          .delete()
          .in('project_id', this.preferences);
        if (error) errors.push(`Notification preferences deletion failed: ${sanitizeErrorMessage(error.message)}`);
      } catch (e: any) {
        errors.push(`Notification preferences deletion exception: ${sanitizeErrorMessage(e?.message)}`);
      }
    }

    // 2. Delete notification incidents
    if (this.incidents.length > 0) {
      try {
        const { error } = await adminClient
          .from('notification_incidents')
          .delete()
          .in('id', this.incidents);
        if (error) errors.push(`Notification incidents deletion failed: ${sanitizeErrorMessage(error.message)}`);
      } catch (e: any) {
        errors.push(`Notification incidents deletion exception: ${sanitizeErrorMessage(e?.message)}`);
      }
    }

    // 3. Delete issues
    if (this.issues.length > 0) {
      try {
        const { error } = await adminClient
          .from('issues')
          .delete()
          .in('id', this.issues);
        if (error) errors.push(`Issues deletion failed: ${sanitizeErrorMessage(error.message)}`);
      } catch (e: any) {
        errors.push(`Issues deletion exception: ${sanitizeErrorMessage(e?.message)}`);
      }
    }

    // 3a. Delete release gate policies
    if (this.releaseGatePolicies.length > 0) {
      try {
        const { error } = await adminClient
          .from('release_gate_policies')
          .delete()
          .in('id', this.releaseGatePolicies);
        if (error) errors.push(`Release gate policies deletion failed: ${sanitizeErrorMessage(error.message)}`);
      } catch (e: any) {
        errors.push(`Release gate policies deletion exception: ${sanitizeErrorMessage(e?.message)}`);
      }
    }

    // 3b. Delete deployments
    if (this.deployments.length > 0) {
      try {
        const { error } = await adminClient
          .from('deployments')
          .delete()
          .in('id', this.deployments);
        if (error) errors.push(`Deployments deletion failed: ${sanitizeErrorMessage(error.message)}`);
      } catch (e: any) {
        errors.push(`Deployments deletion exception: ${sanitizeErrorMessage(e?.message)}`);
      }
    }

    // 3c. Delete environments
    if (this.environments.length > 0) {
      try {
        const { error } = await adminClient
          .from('project_environments')
          .delete()
          .in('id', this.environments);
        if (error) errors.push(`Project environments deletion failed: ${sanitizeErrorMessage(error.message)}`);
      } catch (e: any) {
        errors.push(`Project environments deletion exception: ${sanitizeErrorMessage(e?.message)}`);
      }
    }

    // 4. Delete test runs
    if (this.testRuns.length > 0) {
      try {
        const { error } = await adminClient
          .from('test_runs')
          .delete()
          .in('id', this.testRuns);
        if (error) errors.push(`Test runs deletion failed: ${sanitizeErrorMessage(error.message)}`);
      } catch (e: any) {
        errors.push(`Test runs deletion exception: ${sanitizeErrorMessage(e?.message)}`);
      }
    }

    // 5. Delete projects
    if (this.projects.length > 0) {
      try {
        const { error } = await adminClient
          .from('projects')
          .delete()
          .in('id', this.projects);
        if (error) errors.push(`Projects deletion failed: ${sanitizeErrorMessage(error.message)}`);
      } catch (e: any) {
        errors.push(`Projects deletion exception: ${sanitizeErrorMessage(e?.message)}`);
      }
    }

    // 6. Delete organization memberships
    // Delete only the exact membership rows created by this test run using both key fields: (organization_id, clerk_user_id).
    // This avoids broad deletion by organization_id alone and preserves pre-existing or unrelated records.
    if (this.memberships.length > 0) {
      for (const m of this.memberships) {
        try {
          const { error } = await adminClient
            .from('organization_memberships')
            .delete()
            .eq('organization_id', m.organization_id)
            .eq('clerk_user_id', m.clerk_user_id);
          if (error) {
            errors.push(
              `Organization membership deletion failed for org ${m.organization_id}, user ${m.clerk_user_id}: ${sanitizeErrorMessage(error.message)}`
            );
          }
        } catch (e: any) {
          errors.push(
            `Organization membership deletion exception for org ${m.organization_id}, user ${m.clerk_user_id}: ${sanitizeErrorMessage(e?.message)}`
          );
        }
      }
    } else if (this.organizations.length > 0) {
      // Fallback if only organizations were recorded without specific memberships
      try {
        const { error } = await adminClient
          .from('organization_memberships')
          .delete()
          .in('organization_id', this.organizations);
        if (error) errors.push(`Organization memberships deletion failed: ${sanitizeErrorMessage(error.message)}`);
      } catch (e: any) {
        errors.push(`Organization memberships deletion exception: ${sanitizeErrorMessage(e?.message)}`);
      }
    }

    // 7. Delete organizations
    if (this.organizations.length > 0) {
      try {
        const { error } = await adminClient
          .from('organizations')
          .delete()
          .in('id', this.organizations);
        if (error) errors.push(`Organizations deletion failed: ${sanitizeErrorMessage(error.message)}`);
      } catch (e: any) {
        errors.push(`Organizations deletion exception: ${sanitizeErrorMessage(e?.message)}`);
      }
    }

    return { success: errors.length === 0, errors };
  }

  /**
   * Verifies that all recorded fixture categories are completely removed.
   * Fails closed: if any query fails or records linger, clean is false.
   */
  async verifyCleanedUp(
    adminClient: SupabaseClient
  ): Promise<VerificationResult> {
    const lingering: string[] = [];
    const verificationErrors: string[] = [];

    // 1. Verify notification preferences
    if (this.preferences.length > 0) {
      try {
        const { data, error } = await adminClient
          .from('notification_preferences')
          .select('project_id')
          .in('project_id', this.preferences);
        if (error) {
          verificationErrors.push(`Notification preferences verification query failed: ${sanitizeErrorMessage(error.message)}`);
        } else if (data && data.length > 0) {
          lingering.push(`Notification preferences lingering (${data.length} records): ${data.map((d: any) => d.project_id).join(', ')}`);
        }
      } catch (e: any) {
        verificationErrors.push(`Notification preferences verification query exception: ${sanitizeErrorMessage(e?.message)}`);
      }
    }

    // 2. Verify notification incidents
    if (this.incidents.length > 0) {
      try {
        const { data, error } = await adminClient
          .from('notification_incidents')
          .select('id')
          .in('id', this.incidents);
        if (error) {
          verificationErrors.push(`Notification incidents verification query failed: ${sanitizeErrorMessage(error.message)}`);
        } else if (data && data.length > 0) {
          lingering.push(`Notification incidents lingering (${data.length} records): ${data.map((d: any) => d.id).join(', ')}`);
        }
      } catch (e: any) {
        verificationErrors.push(`Notification incidents verification query exception: ${sanitizeErrorMessage(e?.message)}`);
      }
    }

    // 3. Verify issues
    if (this.issues.length > 0) {
      try {
        const { data, error } = await adminClient
          .from('issues')
          .select('id')
          .in('id', this.issues);
        if (error) {
          verificationErrors.push(`Issues verification query failed: ${sanitizeErrorMessage(error.message)}`);
        } else if (data && data.length > 0) {
          lingering.push(`Issues lingering (${data.length} records): ${data.map((d: any) => d.id).join(', ')}`);
        }
      } catch (e: any) {
        verificationErrors.push(`Issues verification query exception: ${sanitizeErrorMessage(e?.message)}`);
      }
    }

    // 3a. Verify release gate policies
    if (this.releaseGatePolicies.length > 0) {
      try {
        const { data, error } = await adminClient
          .from('release_gate_policies')
          .select('id')
          .in('id', this.releaseGatePolicies);
        if (error) {
          verificationErrors.push(`Release gate policies verification query failed: ${sanitizeErrorMessage(error.message)}`);
        } else if (data && data.length > 0) {
          lingering.push(`Release gate policies lingering (${data.length} records): ${data.map((d: any) => d.id).join(', ')}`);
        }
      } catch (e: any) {
        verificationErrors.push(`Release gate policies verification query exception: ${sanitizeErrorMessage(e?.message)}`);
      }
    }

    // 3b. Verify deployments
    if (this.deployments.length > 0) {
      try {
        const { data, error } = await adminClient
          .from('deployments')
          .select('id')
          .in('id', this.deployments);
        if (error) {
          verificationErrors.push(`Deployments verification query failed: ${sanitizeErrorMessage(error.message)}`);
        } else if (data && data.length > 0) {
          lingering.push(`Deployments lingering (${data.length} records): ${data.map((d: any) => d.id).join(', ')}`);
        }
      } catch (e: any) {
        verificationErrors.push(`Deployments verification query exception: ${sanitizeErrorMessage(e?.message)}`);
      }
    }

    // 3c. Verify environments
    if (this.environments.length > 0) {
      try {
        const { data, error } = await adminClient
          .from('project_environments')
          .select('id')
          .in('id', this.environments);
        if (error) {
          verificationErrors.push(`Project environments verification query failed: ${sanitizeErrorMessage(error.message)}`);
        } else if (data && data.length > 0) {
          lingering.push(`Project environments lingering (${data.length} records): ${data.map((d: any) => d.id).join(', ')}`);
        }
      } catch (e: any) {
        verificationErrors.push(`Project environments verification query exception: ${sanitizeErrorMessage(e?.message)}`);
      }
    }

    // 4. Verify test runs
    if (this.testRuns.length > 0) {
      try {
        const { data, error } = await adminClient
          .from('test_runs')
          .select('id')
          .in('id', this.testRuns);
        if (error) {
          verificationErrors.push(`Test runs verification query failed: ${sanitizeErrorMessage(error.message)}`);
        } else if (data && data.length > 0) {
          lingering.push(`Test runs lingering (${data.length} records): ${data.map((d: any) => d.id).join(', ')}`);
        }
      } catch (e: any) {
        verificationErrors.push(`Test runs verification query exception: ${sanitizeErrorMessage(e?.message)}`);
      }
    }

    // 5. Verify projects
    if (this.projects.length > 0) {
      try {
        const { data, error } = await adminClient
          .from('projects')
          .select('id')
          .in('id', this.projects);
        if (error) {
          verificationErrors.push(`Projects verification query failed: ${sanitizeErrorMessage(error.message)}`);
        } else if (data && data.length > 0) {
          lingering.push(`Projects lingering (${data.length} records): ${data.map((d: any) => d.id).join(', ')}`);
        }
      } catch (e: any) {
        verificationErrors.push(`Projects verification query exception: ${sanitizeErrorMessage(e?.message)}`);
      }
    }

    // 6. Verify organization memberships
    if (this.memberships.length > 0) {
      for (const m of this.memberships) {
        try {
          const { data, error } = await adminClient
            .from('organization_memberships')
            .select('organization_id, clerk_user_id')
            .eq('organization_id', m.organization_id)
            .eq('clerk_user_id', m.clerk_user_id);
          if (error) {
            verificationErrors.push(
              `Organization membership verification query failed for org ${m.organization_id}, user ${m.clerk_user_id}: ${sanitizeErrorMessage(error.message)}`
            );
          } else if (data && data.length > 0) {
            lingering.push(
              `Organization membership lingering: org ${m.organization_id}, user ${m.clerk_user_id}`
            );
          }
        } catch (e: any) {
          verificationErrors.push(
            `Organization membership verification query exception for org ${m.organization_id}, user ${m.clerk_user_id}: ${sanitizeErrorMessage(e?.message)}`
          );
        }
      }
    } else if (this.organizations.length > 0) {
      try {
        const { data, error } = await adminClient
          .from('organization_memberships')
          .select('id, organization_id')
          .in('organization_id', this.organizations);
        if (error) {
          verificationErrors.push(`Organization memberships verification query failed: ${sanitizeErrorMessage(error.message)}`);
        } else if (data && data.length > 0) {
          lingering.push(`Organization memberships lingering (${data.length} records): ${data.map((d: any) => d.organization_id || d.id).join(', ')}`);
        }
      } catch (e: any) {
        verificationErrors.push(`Organization memberships verification query exception: ${sanitizeErrorMessage(e?.message)}`);
      }
    }

    // 7. Verify organizations
    if (this.organizations.length > 0) {
      try {
        const { data, error } = await adminClient
          .from('organizations')
          .select('id')
          .in('id', this.organizations);
        if (error) {
          verificationErrors.push(`Organizations verification query failed: ${sanitizeErrorMessage(error.message)}`);
        } else if (data && data.length > 0) {
          lingering.push(`Organizations lingering (${data.length} records): ${data.map((d: any) => d.id).join(', ')}`);
        }
      } catch (e: any) {
        verificationErrors.push(`Organizations verification query exception: ${sanitizeErrorMessage(e?.message)}`);
      }
    }

    const clean = verificationErrors.length === 0 && lingering.length === 0;
    return { clean, lingering, verificationErrors };
  }
}
