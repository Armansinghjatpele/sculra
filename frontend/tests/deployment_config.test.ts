import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import nextConfig from '../next.config';
import { resolveVaultKey } from '@/lib/credentials/crypto';
import { getSupabaseServiceClient } from '@/lib/supabase';
import { getPlatformHealthStatus } from '@/lib/observability/health';

const REPO_ROOT = path.resolve(__dirname, '..', '..');

describe('Prompt 95 — Deployment Configuration & Staging Security Hardening', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    process.env = { ...originalEnv };
    delete process.env.SCULRA_VAULT_ENCRYPTION_KEY;
    delete process.env.SCULRA_VAULT_KEYS;
    delete process.env.SCULRA_VAULT_KEY_V1;
    delete process.env.NEXT_PUBLIC_SUPABASE_URL;
    delete process.env.SUPABASE_URL;
    delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    delete process.env.SCULRA_WORKER_HEALTH_URL;
  });

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  it('enforces frozen-lockfile install on Vercel and matching pnpm/Node versions across workspace manifests', () => {
    const rootPkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
    const vercelConfig = JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, 'frontend', 'vercel.json'), 'utf8')
    );

    expect(rootPkg.packageManager).toBe('pnpm@9.15.4');
    expect(rootPkg.engines?.node).toBe('>=22.0.0');
    expect(rootPkg.engines?.pnpm).toBe('>=9.15.4');
    expect(vercelConfig.installCommand).toContain('pnpm@9.15.4');
    expect(vercelConfig.installCommand).toContain('--frozen-lockfile');
    expect(vercelConfig.buildCommand).toBe('next build');
  });

  it('aligns Railway config and worker Dockerfile healthcheck to PORT || WORKER_HEALTH_PORT on /ready', () => {
    const railwayConfig = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'railway.json'), 'utf8'));
    const dockerfile = fs.readFileSync(path.join(REPO_ROOT, 'worker', 'Dockerfile'), 'utf8');

    expect(railwayConfig.build?.builder).toBe('DOCKERFILE');
    expect(railwayConfig.build?.dockerfilePath).toBe('worker/Dockerfile');
    expect(railwayConfig.deploy?.healthcheckPath).toBe('/ready');

    expect(dockerfile).toContain('USER pwuser');
    expect(dockerfile).toContain('EXPOSE 8080');
    expect(dockerfile).toContain("process.env.PORT || process.env.WORKER_HEALTH_PORT || 8080) + '/ready'");
    expect(dockerfile).not.toContain("/health'");
  });

  it('aligns GitHub Actions workflows with Node 24, pnpm 9.15.4, frozen-lockfile, and Playwright Chromium', () => {
    for (const relPath of ['.github/workflows/ci.yml', '.github/workflows/daily-maintenance.yml']) {
      const workflow = fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8');
      expect(workflow).toContain('node-version: 24');
      expect(workflow).toContain("version: '9.15.4'");
      expect(workflow).toContain('pnpm install --frozen-lockfile');
      expect(workflow).toContain('pnpm --filter @sculra/worker exec playwright install --with-deps chromium');
    }
  });

  it('excludes .env, .env.local, .env.staging, and .env.production from git while keeping .env.example', () => {
    const gitignore = fs.readFileSync(path.join(REPO_ROOT, '.gitignore'), 'utf8');
    const lines = gitignore.split(/\r?\n/).map((line) => line.trim());

    expect(lines).toContain('.env');
    expect(lines).toContain('.env.local');
    expect(lines).toContain('.env.staging');
    expect(lines).toContain('.env.production');
    expect(lines).toContain('!.env.example');
  });

  it('sets mandatory baseline browser security headers in Next.js config', async () => {
    expect(typeof nextConfig.headers).toBe('function');
    const rules = await nextConfig.headers!();
    const globalRule = rules.find((r) => r.source === '/:path*');
    expect(globalRule).toBeDefined();

    const headerMap = new Map(
      (globalRule?.headers || []).map((h) => [h.key.toLowerCase(), h.value])
    );
    expect(headerMap.get('x-content-type-options')).toBe('nosniff');
    expect(headerMap.get('x-frame-options')).toBe('DENY');
    expect(headerMap.get('referrer-policy')).toBe('strict-origin-when-cross-origin');
  });

  it('fails closed under simulated Vercel Preview staging (NODE_ENV=production, VERCEL_ENV=preview) for vault & anon-key guardrails', () => {
    (process.env as Record<string, string>).NODE_ENV = 'production';
    process.env.VERCEL_ENV = 'preview';

    expect(() => resolveVaultKey('v1')).toThrow(/not configured/i);

    process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://staging.supabase.local';
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-sentinel-key';
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'anon-sentinel-key';

    expect(() => getSupabaseServiceClient()).toThrow(
      /must not match NEXT_PUBLIC_SUPABASE_ANON_KEY in production/i
    );
  });

  it('reports unconfigured dependency status safely on /api/health without leaking URLs or secrets', async () => {
    process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://staging-secret-host.supabase.co';
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;

    const status = await getPlatformHealthStatus();
    expect(status.checks.api).toBe('ok');
    expect(status.checks.database).toBe('unconfigured');
    expect(status.checks.worker).toBe('unconfigured');
    expect(status.checks.telemetry).toBe('unconfigured');

    const serialized = JSON.stringify(status);
    expect(serialized).not.toContain('staging-secret-host');
    expect(serialized).not.toContain('supabase.co');
  });
});
