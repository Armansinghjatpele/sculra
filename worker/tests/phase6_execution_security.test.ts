import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'http';
import { chromium, Browser } from 'playwright';
import { attachPlaywrightSsrfGuard, evaluatePlaywrightRequestUrl } from '../src/security/playwright-guard';
import { TestRunner, buildSafeTestRunnerEnv, validateTestRunnerCommand } from '../src/fix-agent/test-runner';

describe('Phase 6 — Playwright Egress Guard, Redirect Interception & FixAgent Child Env Isolation', () => {
  let server: http.Server;
  let serverPort: number;
  let browser: Browser;

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      if (req.url === '/redirect-metadata') {
        res.writeHead(302, { Location: 'http://169.254.169.254/latest/meta-data' });
        res.end();
        return;
      }
      if (req.url === '/subresource-ssrf') {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end(`
          <!doctype html>
          <html>
            <body>
              <h1>Subresource Probe</h1>
              <img id="img" src="http://10.0.0.5/internal.png" />
              <script>
                window.__fetchBlocked = false;
                fetch('http://evil.enterprise.internal/secret')
                  .then(() => { window.__fetchBlocked = false; })
                  .catch(() => { window.__fetchBlocked = true; });
              </script>
            </body>
          </html>
        `);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<html><body><main>Safe Loopback Page</main></body></html>');
    });

    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address() as any;
        serverPort = addr.port;
        resolve();
      });
    });

    browser = await chromium.launch({
      headless: true,
      args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'],
    });
  }, 30000);

  afterAll(async () => {
    await browser?.close().catch(() => {});
    server?.closeAllConnections?.();
    await new Promise<void>((resolve) => server?.close(() => resolve()));
  }, 30000);

  it('evaluatePlaywrightRequestUrl blocks DNS rebinding, .internal, metadata, file://, and ws:// metadata URLs', async () => {
    const mockRebindDns = async (host: string) => {
      if (host === 'rebind.attacker.example') {
        return [{ address: '169.254.169.254', family: 4 }];
      }
      if (host === 'public.attacker.example') {
        return [{ address: '93.184.216.34', family: 4 }];
      }
      return [];
    };

    const rebound = await evaluatePlaywrightRequestUrl('https://rebind.attacker.example/latest', {
      dnsLookup: mockRebindDns,
    });
    expect(rebound.allowed).toBe(false);
    expect(rebound.reason).toMatch(/DNS rebinding/i);

    const internalSub = await evaluatePlaywrightRequestUrl('https://secret.enterprise.internal/admin', {
      allowLocalhost: true,
      dnsLookup: mockRebindDns,
    });
    expect(internalSub.allowed).toBe(false);

    const fileReq = await evaluatePlaywrightRequestUrl('file:///etc/passwd', {
      allowLocalhost: true,
    });
    expect(fileReq.allowed).toBe(false);

    const wsMeta = await evaluatePlaywrightRequestUrl('ws://169.254.169.254/ws', {
      allowLocalhost: true,
    });
    expect(wsMeta.allowed).toBe(false);

    const safePub = await evaluatePlaywrightRequestUrl('https://public.attacker.example/app', {
      dnsLookup: mockRebindDns,
    });
    expect(safePub.allowed).toBe(true);
  });

  it('real headless Chromium with attachPlaywrightSsrfGuard aborts 302 redirects to 169.254.169.254 and blocks private subresource requests', async () => {
    const blocked: Array<{ url: string; resourceType: string; reason: string }> = [];
    const context = await browser.newContext();
    await attachPlaywrightSsrfGuard(context, {
      allowLocalhost: true, // permits 127.0.0.1 fixture server ONLY; still blocks metadata/LAN/internal!
      dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
      onBlocked: (ev) => blocked.push(ev),
    });

    try {
      const page = await context.newPage();

      // 1. Allowed loopback fixture page succeeds
      const okRes = await page.goto(`http://127.0.0.1:${serverPort}/ok`, { waitUntil: 'domcontentloaded' });
      expect(okRes?.status()).toBe(200);

      // 2. HTTP 302 redirect from safe host -> 169.254.169.254 is intercepted & aborted by Playwright route guard
      await expect(
        page.goto(`http://127.0.0.1:${serverPort}/redirect-metadata`, { waitUntil: 'domcontentloaded' })
      ).rejects.toThrow();
      expect(blocked.some((b) => b.url.includes('169.254.169.254'))).toBe(true);

      // 3. Subresource <img> and JS fetch() to private RFC1918 & .enterprise.internal are intercepted & aborted
      // Open a new page on the same guarded context so step 2's aborted navigation error page cannot race with goto().
      blocked.length = 0;
      const subPage = await context.newPage();
      await subPage.goto(`http://127.0.0.1:${serverPort}/subresource-ssrf`, { waitUntil: 'networkidle' });
      const fetchWasBlocked = await subPage.evaluate(() => (window as any).__fetchBlocked);
      expect(fetchWasBlocked).toBe(true);
      expect(blocked.some((b) => b.url.includes('10.0.0.5'))).toBe(true);
      expect(blocked.some((b) => b.url.includes('evil.enterprise.internal'))).toBe(true);
    } finally {
      await context.close();
    }
  }, 30000);

  it('FixAgent TestRunner strips sensitive parent process secrets from child env and rejects shell chaining/injection', async () => {
    const prevEnv = { ...process.env };
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'secret-service-role-sentinel';
    process.env.SCULRA_VAULT_ENCRYPTION_KEY = 'secret-vault-master-key-sentinel';
    process.env.CLERK_SECRET_KEY = 'sk_test_clerk_secret_sentinel';
    process.env.OPENAI_API_KEY = 'sk-openai-secret-sentinel';
    process.env.STRIPE_SECRET_KEY = 'sk_live_stripe_sentinel';

    try {
      const safeEnv = buildSafeTestRunnerEnv(process.env);
      expect(safeEnv.NODE_ENV).toBe('test');
      expect(safeEnv.CI).toBe('true');
      expect(safeEnv.SUPABASE_SERVICE_ROLE_KEY).toBeUndefined();
      expect(safeEnv.SCULRA_VAULT_ENCRYPTION_KEY).toBeUndefined();
      expect(safeEnv.CLERK_SECRET_KEY).toBeUndefined();
      expect(safeEnv.OPENAI_API_KEY).toBeUndefined();
      expect(safeEnv.STRIPE_SECRET_KEY).toBeUndefined();

      // Command validation rejects chaining & non-allowlisted shells
      expect(validateTestRunnerCommand('npm test && curl https://evil.example').valid).toBe(false);
      expect(validateTestRunnerCommand('vitest run; cat /etc/passwd').valid).toBe(false);
      expect(validateTestRunnerCommand('bash -c "env"').valid).toBe(false);
      expect(validateTestRunnerCommand('pnpm test').valid).toBe(true);

      // Spawn a real child Node process via TestRunner.runCommand() and assert secret env keys are absent
      const runner = new TestRunner();
      const childRes = await runner.runCommand(
        `node -e "process.stdout.write(JSON.stringify({supa:Boolean(process.env.SUPABASE_SERVICE_ROLE_KEY),vault:Boolean(process.env.SCULRA_VAULT_ENCRYPTION_KEY),clerk:Boolean(process.env.CLERK_SECRET_KEY),openai:Boolean(process.env.OPENAI_API_KEY),stripe:Boolean(process.env.STRIPE_SECRET_KEY)}))"`,
        process.cwd(),
        15
      );
      expect(childRes.passed).toBe(true);
      const parsed = JSON.parse(childRes.stdoutSnippet.trim());
      expect(parsed).toEqual({
        supa: false,
        vault: false,
        clerk: false,
        openai: false,
        stripe: false,
      });

      const rejectedExec = await runner.runCommand('npm test && echo pwned', process.cwd(), 10);
      expect(rejectedExec.passed).toBe(false);
      expect(rejectedExec.exitCode).toBe(126);
    } finally {
      process.env = prevEnv;
    }
  });
});
