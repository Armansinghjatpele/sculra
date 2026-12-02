// ==============================================================================
// Sculra Isolated Supabase RLS Test Runner
// (scripts/run-isolated-supabase-rls.ts)
// ==============================================================================
// Safe-by-default execution orchestrator for database-level Row-Level Security
// (RLS) integration tests. Enforces strict fail-closed production protection,
// target isolation verification, and authentic JWT token requirements.
//
// ENVIRONMENT CONFIGURATION:
// ------------------------------------------------------------------------------
// Local Docker Stack (Recommended):
//   TEST_SUPABASE_URL=http://127.0.0.1:54321
//   TEST_SUPABASE_ANON_KEY=<local-anon-key>
//   TEST_SUPABASE_SERVICE_ROLE_KEY=<local-service-role-key>
//   TEST_JWT_TENANT_A=<clerk-jwt-for-tenant-a>
//   TEST_JWT_TENANT_B=<clerk-jwt-for-tenant-b>
//   TEST_JWT_USER_C=<clerk-jwt-for-user-c>
//
// Remote Dedicated Non-Production Instance:
//   TEST_SUPABASE_URL=https://<isolated-test-project>.supabase.co
//   CONFIRM_ISOLATED_TEST_DB=true
//   ... (keys and tokens as above)
//
// Dynamic Clerk Token Acquisition (Optional):
//   CLERK_SECRET_KEY=sk_test_...
//   TEST_USER_A_ID=user_test_a_...
//   TEST_USER_B_ID=user_test_b_...
//   TEST_USER_C_ID=user_test_c_...
//
// PRODUCTION SAFEGUARDS:
// ------------------------------------------------------------------------------
// - Strictly refuses execution against production (vycrimzpywqyjhtvvuax.supabase.co,
//   sculra.com, api.sculra.com).
// - Remote databases fail closed unless CONFIRM_ISOLATED_TEST_DB=true is provided.
// - Placeholder tokens (mock_jwt_*) are rejected; only authentic 3-part base64url
//   JWTs with a valid 'sub' claim are permitted.
// ==============================================================================

import { spawn } from 'child_process';
import * as path from 'path';
import {
  validateRlsPreflight,
  formatPreflightReport,
  isProductionDatabaseUrl,
  isLocalDatabaseUrl,
  verifyServiceRoleConnection,
  sanitizeErrorMessage,
  PreflightResult,
  DEFAULT_LOCAL_SUPABASE_URL,
  DEFAULT_LOCAL_JWT_SECRET,
  DEFAULT_LOCAL_ANON_KEY,
  DEFAULT_LOCAL_SERVICE_ROLE_KEY,
  generateLocalTestCredentials,
  queryLocalDatabaseProvenance,
} from '../frontend/tests/helpers/supabase_rls_preflight';

export interface RlsRunnerConfig {
  env: Record<string, string | undefined>;
  checkOnly: boolean;
  verbose: boolean;
  local?: boolean;
  spawnFn?: typeof spawn;
}

export interface RunnerExecutionResult {
  exitCode: number;
  isReady: boolean;
  isBlocked: boolean;
  isProductionAttempt: boolean;
  message: string;
}

/**
 * Resolves CLI arguments and environment variables into runner configuration.
 */
export function resolveRunnerConfig(
  env: Record<string, string | undefined> = process.env,
  argv: string[] = process.argv.slice(2)
): RlsRunnerConfig {
  const checkOnly = argv.includes('--check-only') || argv.includes('--dry-run');
  const verbose = argv.includes('--verbose') || argv.includes('-v');
  const local = argv.includes('--local') || argv.includes('-l');

  return {
    env: { ...env },
    checkOnly,
    verbose,
    local,
  };
}

/**
 * Optionally acquires authentic Clerk session tokens via Backend API
 * if credentials and user IDs are supplied.
 */
export async function acquireClerkTokensIfConfigured(
  env: Record<string, string | undefined>
): Promise<{
  jwtA?: string;
  jwtB?: string;
  jwtC?: string;
  errors: string[];
}> {
  const errors: string[] = [];
  const clerkKey = env.CLERK_SECRET_KEY?.trim();

  const userA = env.TEST_USER_A_ID?.trim();
  const userB = env.TEST_USER_B_ID?.trim();
  const userC = env.TEST_USER_C_ID?.trim();

  let jwtA = env.TEST_JWT_TENANT_A?.trim();
  let jwtB = env.TEST_JWT_TENANT_B?.trim();
  let jwtC = env.TEST_JWT_USER_C?.trim();

  if (!clerkKey || (!userA && !userB && !userC)) {
    return { jwtA, jwtB, jwtC, errors };
  }

  async function fetchTokenForUser(userId: string): Promise<string | undefined> {
    try {
      const sessRes = await fetch('https://api.clerk.com/v1/sessions', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${clerkKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ user_id: userId }),
      });
      if (!sessRes.ok) {
        errors.push(`Clerk session creation failed for user ${userId} (HTTP ${sessRes.status})`);
        return undefined;
      }
      const sess = await sessRes.json();
      if (!sess?.id) {
        errors.push(`Clerk session response missing ID for user ${userId}`);
        return undefined;
      }

      const tokRes = await fetch(`https://api.clerk.com/v1/sessions/${sess.id}/tokens`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${clerkKey}`,
          'Content-Type': 'application/json',
        },
      });
      if (!tokRes.ok) {
        errors.push(`Clerk session token fetch failed for user ${userId} (HTTP ${tokRes.status})`);
        return undefined;
      }
      const tok = await tokRes.json();
      return tok?.jwt;
    } catch (e: any) {
      errors.push(`Clerk token request exception: ${sanitizeErrorMessage(e?.message)}`);
      return undefined;
    }
  }

  if (!jwtA && userA) jwtA = await fetchTokenForUser(userA);
  if (!jwtB && userB) jwtB = await fetchTokenForUser(userB);
  if (!jwtC && userC) jwtC = await fetchTokenForUser(userC);

  return { jwtA, jwtB, jwtC, errors };
}

/**
 * Runs preflight safety checks, resolves tokens, and executes the suite if safe.
 */
export async function runIsolatedSupabaseRls(
  config: RlsRunnerConfig
): Promise<RunnerExecutionResult> {
  const activeEnv = { ...config.env };

  // If --local was explicitly passed and TEST_SUPABASE_URL is not set, default to local URL
  if (config.local && !activeEnv.TEST_SUPABASE_URL) {
    activeEnv.TEST_SUPABASE_URL = DEFAULT_LOCAL_SUPABASE_URL;
  }

  // 1. Check for attempt against protected production target
  const targetUrl = activeEnv.TEST_SUPABASE_URL?.trim();
  if (targetUrl && isProductionDatabaseUrl(targetUrl)) {
    const errorMsg =
      'CRITICAL SECURITY ALERT: Target database matches protected production instance ' +
      '(vycrimzpywqyjhtvvuax.supabase.co). Execution strictly refused to prevent data destruction.';
    console.error('\n' + errorMsg + '\n');
    return {
      exitCode: 1,
      isReady: false,
      isBlocked: true,
      isProductionAttempt: true,
      message: errorMsg,
    };
  }

  const isTargetLocal = targetUrl ? isLocalDatabaseUrl(targetUrl) : false;
  const isRemoteConfirmed =
    activeEnv.CONFIRM_ISOLATED_TEST_DB === 'true' || activeEnv.ALLOW_REMOTE_TEST_DB === 'true';

  // 2. If running against a verified local test database, auto-configure local credentials if missing
  if (targetUrl && isTargetLocal) {
    if (!activeEnv.TEST_SUPABASE_ANON_KEY) {
      activeEnv.TEST_SUPABASE_ANON_KEY = DEFAULT_LOCAL_ANON_KEY;
    }
    if (!activeEnv.TEST_SUPABASE_SERVICE_ROLE_KEY) {
      activeEnv.TEST_SUPABASE_SERVICE_ROLE_KEY = DEFAULT_LOCAL_SERVICE_ROLE_KEY;
    }

    const needsTokens =
      !activeEnv.TEST_JWT_TENANT_A ||
      !activeEnv.TEST_JWT_TENANT_B ||
      !activeEnv.TEST_JWT_USER_C;

    if (needsTokens) {
      const secret =
        activeEnv.LOCAL_SUPABASE_JWT_SECRET?.trim() ||
        activeEnv.SUPABASE_JWT_SECRET?.trim() ||
        DEFAULT_LOCAL_JWT_SECRET;
      const creds = generateLocalTestCredentials(secret);
      if (!activeEnv.TEST_JWT_TENANT_A) activeEnv.TEST_JWT_TENANT_A = creds.jwtA;
      if (!activeEnv.TEST_JWT_TENANT_B) activeEnv.TEST_JWT_TENANT_B = creds.jwtB;
      if (!activeEnv.TEST_JWT_USER_C) activeEnv.TEST_JWT_USER_C = creds.jwtC;
      if (!activeEnv.TEST_JWT_USER_D) activeEnv.TEST_JWT_USER_D = creds.jwtD;
      if (config.verbose) {
        console.log('[Runner] Provisioned in-memory local test JWTs signed with local secret.');
      }
    }
  }

  // 3. Attempt dynamic Clerk token acquisition ONLY if target URL is specified,
  // safe (non-production), and confirmed isolated or local.
  if (
    targetUrl &&
    !isProductionDatabaseUrl(targetUrl) &&
    (isTargetLocal || isRemoteConfirmed) &&
    activeEnv.CLERK_SECRET_KEY
  ) {
    const tokenAcquisition = await acquireClerkTokensIfConfigured(activeEnv);
    if (tokenAcquisition.jwtA) activeEnv.TEST_JWT_TENANT_A = tokenAcquisition.jwtA;
    if (tokenAcquisition.jwtB) activeEnv.TEST_JWT_TENANT_B = tokenAcquisition.jwtB;
    if (tokenAcquisition.jwtC) activeEnv.TEST_JWT_USER_C = tokenAcquisition.jwtC;
    if (tokenAcquisition.errors.length > 0 && config.verbose) {
      console.warn('Notice during dynamic token acquisition:', tokenAcquisition.errors.join('; '));
    }
  }

  // 3. Validate Preflight
  const preflight = validateRlsPreflight(activeEnv);

  if (preflight.isBlocked) {
    console.log('\n' + formatPreflightReport(preflight) + '\n');
    return {
      exitCode: 2,
      isReady: false,
      isBlocked: true,
      isProductionAttempt: preflight.isProductionAttempt,
      message: 'Integration test prerequisites are missing or unsatisfied.',
    };
  }

  // 4. If check-only flag is set, return ready without running tests
  if (config.checkOnly) {
    console.log('\n[RLS PREFLIGHT AUDIT: READY]');
    console.log(`Target URL: ${preflight.config?.url} (Local: ${preflight.config?.isLocal})`);
    if (preflight.config?.isLocal) {
      const provenance = queryLocalDatabaseProvenance();
      if (provenance) {
        console.log(`Database Provenance:`);
        console.log(`  Database:       ${provenance.database}`);
        console.log(`  Server Version: ${provenance.serverVersion}`);
        console.log(`  Version String: ${provenance.version}`);
        if (provenance.containerImage) {
          console.log(`  Docker Image:   ${provenance.containerImage}`);
        }
      }
    }
    console.log('All required authentic tenant JWTs and service keys validated successfully.\n');
    return {
      exitCode: 0,
      isReady: true,
      isBlocked: false,
      isProductionAttempt: false,
      message: 'Preflight validation successful. Environment is ready for RLS integration tests.',
    };
  }

  // 5. Execute integration tests with vitest
  console.log('\n[EXECUTING REAL SUPABASE TENANT-ISOLATION RLS INTEGRATION SUITE]');
  console.log(`Target: ${preflight.config?.url} (Local: ${preflight.config?.isLocal})`);
  if (preflight.config?.isLocal) {
    const provenance = queryLocalDatabaseProvenance();
    if (provenance) {
      console.log(`Database Provenance:`);
      console.log(`  Database:       ${provenance.database}`);
      console.log(`  Server Version: ${provenance.serverVersion}`);
      console.log(`  Version String: ${provenance.version}`);
      if (provenance.containerImage) {
        console.log(`  Docker Image:   ${provenance.containerImage}`);
      }
    }
  }
  console.log('Exercising real PostgreSQL Row-Level Security policies across all 29 scenarios (Prompt 81 remediations & Prompt 82 Tier 1/2 coverage)...\n');

  const frontendDir = path.resolve(__dirname, '../frontend');
  const vitestArgs = [
    'test',
    'tests/supabase_tenant_isolation.integration.test.ts',
  ];

  const pnpmCommand = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm';
  const spawnProcess = config.spawnFn || spawn;

  return new Promise((resolve) => {
    let resolved = false;

    const child = spawnProcess(pnpmCommand, vitestArgs, {
      cwd: frontendDir,
      stdio: 'inherit',
      shell: process.platform === 'win32',
      env: {
        ...process.env,
        ...activeEnv,
      },
    });

    child.on('close', (code) => {
      if (resolved) return;
      resolved = true;
      const exitCode = code ?? 1;
      resolve({
        exitCode,
        isReady: true,
        isBlocked: false,
        isProductionAttempt: false,
        message: exitCode === 0 ? 'All RLS integration scenarios passed.' : 'One or more RLS tests failed.',
      });
    });

    child.on('error', (err) => {
      if (resolved) return;
      resolved = true;
      resolve({
        exitCode: 1,
        isReady: true,
        isBlocked: false,
        isProductionAttempt: false,
        message: `Failed to spawn test process: ${sanitizeErrorMessage(err.message)}`,
      });
    });
  });
}

// CLI entry point
if (require.main === module) {
  const config = resolveRunnerConfig();
  runIsolatedSupabaseRls(config).then((result) => {
    process.exit(result.exitCode);
  });
}
