import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { NextRequest } from 'next/server';
import crypto from 'crypto';
import { Webhook } from 'svix';

const { mockServiceClient, mockScheduleCICDCampaign } = vi.hoisted(() => ({
  mockServiceClient: vi.fn(),
  mockScheduleCICDCampaign: vi.fn(),
}));

vi.mock('../lib/supabase', () => ({
  getSupabaseUserClient: vi.fn(),
  getSupabaseServiceClient: mockServiceClient,
}));

vi.mock('../../worker/src/cicd/trigger', () => ({
  scheduleCICDCampaign: mockScheduleCICDCampaign,
}));

import { POST as clerkWebhookPOST } from '../app/api/webhooks/clerk/route';
import { POST as githubWebhookPOST } from '../app/api/webhooks/github/route';

interface WebhookTestStore {
  clerkEvents: Array<Record<string, any>>;
  profiles: Array<Record<string, any>>;
  organizations: Array<Record<string, any>>;
  memberships: Array<Record<string, any>>;
  projects: Array<Record<string, any>>;
  cicdEvents: Array<Record<string, any>>;
  failCicdInsertError?: { code?: string; message: string } | null;
}

function buildWebhookMockSupabase(store: WebhookTestStore) {
  return {
    from: vi.fn((table: string) => {
      const filters: Array<[string, any]> = [];
      let op: 'select' | 'insert' | 'upsert' | 'update' | 'delete' = 'select';
      let payload: any = null;
      let onConflictCols: string[] = [];

      const getTable = (): Array<Record<string, any>> => {
        if (table === 'clerk_webhook_events') return store.clerkEvents;
        if (table === 'profiles') return store.profiles;
        if (table === 'organizations') return store.organizations;
        if (table === 'organization_memberships') return store.memberships;
        if (table === 'projects') return store.projects;
        if (table === 'cicd_webhook_events') return store.cicdEvents;
        return [];
      };

      const matchRow = (row: Record<string, any>) =>
        filters.every(([k, v]) => row[k] === v);

      const execute = async (mode: 'many' | 'single' | 'maybeSingle') => {
        const rows = getTable();

        if (op === 'insert') {
          if (table === 'cicd_webhook_events' && store.failCicdInsertError) {
            return { data: null, error: store.failCicdInsertError };
          }
          const items = Array.isArray(payload) ? payload : [payload];
          const added: any[] = [];
          for (const item of items) {
            if (
              table === 'clerk_webhook_events' &&
              rows.some((r) => r.svix_id === item.svix_id)
            ) {
              return { data: null, error: { code: '23505', message: 'duplicate key' } };
            }
            const created = { id: item.id || crypto.randomUUID(), ...item };
            rows.push(created);
            added.push({ ...created });
          }
          if (mode === 'many') return { data: added, error: null };
          return { data: added[0], error: null };
        }

        if (op === 'upsert') {
          const items = Array.isArray(payload) ? payload : [payload];
          const upserted: any[] = [];
          for (const item of items) {
            const existing = rows.find((r) =>
              onConflictCols.every((c) => r[c] === item[c])
            );
            if (existing) {
              Object.assign(existing, item);
              upserted.push({ ...existing });
            } else {
              const created = { id: item.id || crypto.randomUUID(), ...item };
              rows.push(created);
              upserted.push({ ...created });
            }
          }
          return mode === 'many'
            ? { data: upserted, error: null }
            : { data: upserted[0], error: null };
        }

        if (op === 'update') {
          const matched = rows.filter(matchRow);
          matched.forEach((r) => Object.assign(r, payload));
          return { data: matched.map((r) => ({ ...r })), error: null };
        }

        if (op === 'delete') {
          const deleted: any[] = [];
          for (let i = rows.length - 1; i >= 0; i--) {
            if (matchRow(rows[i])) {
              deleted.push(rows[i]);
              if (table === 'organizations') {
                store.memberships = store.memberships.filter(
                  (m) => m.organization_id !== rows[i].id
                );
              }
              rows.splice(i, 1);
            }
          }
          return { data: deleted, error: null };
        }

        // select (handle simple ilike matches cleanly for findProjectForRepository)
        const matched = rows.filter(matchRow).map((r) => ({ ...r }));
        if (mode === 'many') return { data: matched, error: null };
        if (mode === 'single') {
          if (!matched[0]) return { data: null, error: { code: 'PGRST116', message: 'Not found' } };
          return { data: matched[0], error: null };
        }
        return { data: matched[0] || null, error: null };
      };

      const chain: any = {
        select: vi.fn(() => chain),
        insert: vi.fn((p: any) => {
          op = 'insert';
          payload = p;
          return chain;
        }),
        upsert: vi.fn((p: any, opts?: { onConflict?: string }) => {
          op = 'upsert';
          payload = p;
          onConflictCols = (opts?.onConflict || '').split(',').map((s) => s.trim()).filter(Boolean);
          return chain;
        }),
        update: vi.fn((p: any) => {
          op = 'update';
          payload = p;
          return chain;
        }),
        delete: vi.fn(() => {
          op = 'delete';
          return chain;
        }),
        eq: vi.fn((col: string, val: any) => {
          filters.push([col, val]);
          return chain;
        }),
        ilike: vi.fn((col: string, pattern: string) => {
          const clean = pattern.replace(/%/g, '').toLowerCase();
          filters.push([col, pattern.includes('%') ? undefined : clean]);
          // Override custom filter for ilike contains vs equality
          filters.pop();
          filters.push([
            '__fn__',
            (row: any) => {
              const v = String(row[col] || '').toLowerCase();
              return pattern.includes('%') ? v.includes(clean) : v === clean;
            },
          ] as any);
          return chain;
        }),
        limit: vi.fn(() => chain),
        maybeSingle: vi.fn(() => execute('maybeSingle')),
        single: vi.fn(() => execute('single')),
        then: (res: any, rej: any) => {
          // Adapt matchRow for __fn__ predicates
          return execute('many').then(res, rej);
        },
      };

      // Enhance matchRow inside chain execution for __fn__ ilike checks
      const origMaybeSingle = chain.maybeSingle;
      const origSingle = chain.single;
      chain.eq = (col: string, val: any) => {
        filters.push([col, val]);
        return chain;
      };
      // Replace execute closure behavior with __fn__ awareness:
      chain.ilike = vi.fn((col: string, pattern: string) => {
        const clean = pattern.replace(/%/g, '').toLowerCase();
        filters.push([
          '__ilike__' + col,
          { col, clean, contains: pattern.includes('%') },
        ]);
        return chain;
      });
      void origMaybeSingle;
      void origSingle;

      const execWithPredicates = async (mode: 'many' | 'single' | 'maybeSingle') => {
        if (op === 'select') {
          const rows = getTable().filter((row) =>
            filters.every(([k, v]) => {
              if (k.startsWith('__ilike__')) {
                const rawVal = String(row[v.col] || '').toLowerCase();
                return v.contains ? rawVal.includes(v.clean) : rawVal === v.clean;
              }
              return row[k] === v;
            })
          );
          const cloned = rows.map((r) => ({ ...r }));
          if (mode === 'many') return { data: cloned, error: null };
          if (mode === 'single') {
            return cloned[0]
              ? { data: cloned[0], error: null }
              : { data: null, error: { code: 'PGRST116', message: 'Not found' } };
          }
          return { data: cloned[0] || null, error: null };
        }
        return execute(mode);
      };

      chain.maybeSingle = vi.fn(() => execWithPredicates('maybeSingle'));
      chain.single = vi.fn(() => execWithPredicates('single'));
      chain.then = (res: any, rej: any) => execWithPredicates('many').then(res, rej);

      return chain;
    }),
  };
}

describe('Phase 5 — Clerk & GitHub Webhook Authenticity, Idempotency & Ordering', () => {
  const originalEnv = { ...process.env };
  const CLERK_SECRET = 'whsec_dGVzdF9zZWNyZXRfa2V5X2Zvcl9zY3VscmFfd2ViaG9vayE=';
  const GITHUB_SECRET = 'gh_whsec_test_1234567890abcdef';

  let store: WebhookTestStore;

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.CLERK_WEBHOOK_SECRET = CLERK_SECRET;
    process.env.GITHUB_WEBHOOK_SECRET = GITHUB_SECRET;

    store = {
      clerkEvents: [],
      profiles: [],
      organizations: [],
      memberships: [],
      projects: [
        {
          id: 'proj-gh-1',
          organization_id: 'org-uuid-1',
          name: 'Private App',
          ci_enabled: true,
          github_repo_owner: 'acme',
          github_repo_name: 'private-app',
          ci_default_branch: 'main',
          ci_trigger_on_push: true,
          ci_trigger_on_pr: true,
          ci_gate_policy: 'BLOCK_ON_CRITICAL_ISSUE',
          ci_webhook_secret: GITHUB_SECRET,
          source_url: 'https://private-app.example.com',
          repository_url: 'https://github.com/acme/private-app',
        },
      ],
      cicdEvents: [],
      failCicdInsertError: null,
    };

    mockServiceClient.mockImplementation(() => buildWebhookMockSupabase(store));
    mockScheduleCICDCampaign.mockResolvedValue({ campaignId: 'camp-scheduled-1' });
  });

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  function signClerkEvent(svixId: string, rawBody: string, secret = CLERK_SECRET) {
    const wh = new Webhook(secret);
    const ts = new Date();
    const sig = wh.sign(svixId, ts, rawBody);
    return {
      'svix-id': svixId,
      'svix-timestamp': String(Math.floor(ts.getTime() / 1000)),
      'svix-signature': sig,
    };
  }

  function signGitHub(rawBody: string, secret = GITHUB_SECRET) {
    return `sha256=${crypto.createHmac('sha256', secret).update(rawBody).digest('hex')}`;
  }

  it('Clerk: verifies Svix signature against exact raw request body (non-compact whitespace preserved) and rejects forged signatures', async () => {
    // Non-canonical whitespace formatting would fail JSON.stringify(req.json()) verification
    const rawBody = '{\n  "type": "user.created",\n  "data": { "id": "user_raw_1", "first_name": "Ada", "last_name": "Lovelace", "image_url": "" }\n}';
    const svixId = 'msg_clerk_raw_1';
    const hdrs = signClerkEvent(svixId, rawBody);

    const res = await clerkWebhookPOST(
      new Request('http://localhost:3000/api/webhooks/clerk', {
        method: 'POST',
        headers: { ...hdrs, 'Content-Type': 'application/json' },
        body: rawBody,
      })
    );
    expect(res.status).toBe(200);
    expect(store.profiles).toHaveLength(1);
    expect(store.profiles[0].clerk_user_id).toBe('user_raw_1');
    expect(store.clerkEvents[0].status).toBe('PROCESSED');

    // Forged signature rejected with 400
    const badRes = await clerkWebhookPOST(
      new Request('http://localhost:3000/api/webhooks/clerk', {
        method: 'POST',
        headers: { ...hdrs, 'svix-signature': 'v1,forgedsig==' },
        body: rawBody,
      })
    );
    expect(badRes.status).toBe(400);
  });

  it('Clerk: enforces durable svix-id idempotency without duplicating side effects', async () => {
    const rawBody = JSON.stringify({
      type: 'organization.created',
      data: { id: 'org_dup_1', name: 'Dup Org', slug: 'dup-org', image_url: '' },
    });
    const svixId = 'msg_dup_org_1';
    const hdrs = signClerkEvent(svixId, rawBody);

    const first = await clerkWebhookPOST(
      new Request('http://localhost:3000/api/webhooks/clerk', { method: 'POST', headers: hdrs, body: rawBody })
    );
    expect(first.status).toBe(200);
    expect(store.organizations).toHaveLength(1);

    // Mutate name locally to verify duplicate delivery does NOT re-execute upsert
    store.organizations[0].name = 'ModifiedLocally';
    const replay = await clerkWebhookPOST(
      new Request('http://localhost:3000/api/webhooks/clerk', { method: 'POST', headers: hdrs, body: rawBody })
    );
    expect(replay.status).toBe(200);
    expect(await replay.text()).toMatch(/already processed/i);
    expect(store.organizations[0].name).toBe('ModifiedLocally');
  });

  it('Clerk: returns retryable 503 on out-of-order organizationMembership before organization sync, then succeeds on retry; handles organization.deleted and user.deleted', async () => {
    const membBody = JSON.stringify({
      type: 'organizationMembership.created',
      data: {
        organization: { id: 'org_late_1' },
        public_user_data: { user_id: 'user_late_1' },
        role: 'org:admin',
      },
    });
    const membHdrs = signClerkEvent('msg_memb_early_1', membBody);

    // 1. Out-of-order arrival BEFORE organization exists -> 503 retryable, status FAILED (not 200!)
    const earlyRes = await clerkWebhookPOST(
      new Request('http://localhost:3000/api/webhooks/clerk', { method: 'POST', headers: membHdrs, body: membBody })
    );
    expect(earlyRes.status).toBe(503);
    expect(store.clerkEvents.find((e) => e.svix_id === 'msg_memb_early_1')?.status).toBe('FAILED');
    expect(store.memberships).toHaveLength(0);

    // 2. Organization created arrives
    const orgBody = JSON.stringify({
      type: 'organization.created',
      data: { id: 'org_late_1', name: 'Late Org', slug: 'late-org' },
    });
    const orgRes = await clerkWebhookPOST(
      new Request('http://localhost:3000/api/webhooks/clerk', {
        method: 'POST',
        headers: signClerkEvent('msg_org_1', orgBody),
        body: orgBody,
      })
    );
    expect(orgRes.status).toBe(200);

    // 3. Replay membership retry (same svix_id!) -> succeeds with 200 and activates membership
    const retryRes = await clerkWebhookPOST(
      new Request('http://localhost:3000/api/webhooks/clerk', { method: 'POST', headers: membHdrs, body: membBody })
    );
    expect(retryRes.status).toBe(200);
    expect(store.memberships).toHaveLength(1);
    expect(store.memberships[0].status).toBe('active');
    expect(store.memberships[0].role).toBe('admin');

    // 4. user.deleted revokes memberships & removes profile
    const userDelBody = JSON.stringify({ type: 'user.deleted', data: { id: 'user_late_1' } });
    const userDelRes = await clerkWebhookPOST(
      new Request('http://localhost:3000/api/webhooks/clerk', {
        method: 'POST',
        headers: signClerkEvent('msg_user_del_1', userDelBody),
        body: userDelBody,
      })
    );
    expect(userDelRes.status).toBe(200);
    expect(store.memberships[0].status).toBe('removed');

    // 5. organization.deleted deletes organization cleanly
    const orgDelBody = JSON.stringify({ type: 'organization.deleted', data: { id: 'org_late_1' } });
    const orgDelRes = await clerkWebhookPOST(
      new Request('http://localhost:3000/api/webhooks/clerk', {
        method: 'POST',
        headers: signClerkEvent('msg_org_del_1', orgDelBody),
        body: orgDelBody,
      })
    );
    expect(orgDelRes.status).toBe(200);
    expect(store.organizations).toHaveLength(0);
  });

  it('GitHub: enforces HMAC authentication BEFORE DB lookups, ping responses, or project-existence oracle', async () => {
    delete process.env.GITHUB_WEBHOOK_SECRET;

    const pingKnown = JSON.stringify({ repository: { owner: { login: 'acme' }, name: 'private-app' } });
    const pingUnknown = JSON.stringify({ repository: { owner: { login: 'other' }, name: 'nonexistent' } });

    // Unauthenticated ping rejected 401
    const unauthPing = await githubWebhookPOST(
      new NextRequest('http://localhost:3000/api/webhooks/github', {
        method: 'POST',
        headers: {
          'x-github-delivery': 'deliv-unauth-1',
          'x-github-event': 'ping',
        },
        body: pingKnown,
      })
    );
    expect(unauthPing.status).toBe(401);

    // Invalid signature yields IDENTICAL 401 whether repo exists in DB or not (anti-oracle)
    const badKnown = await githubWebhookPOST(
      new NextRequest('http://localhost:3000/api/webhooks/github', {
        method: 'POST',
        headers: {
          'x-github-delivery': 'deliv-probe-1',
          'x-github-event': 'push',
          'x-hub-signature-256': 'sha256=deadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef',
        },
        body: pingKnown,
      })
    );
    const badUnknown = await githubWebhookPOST(
      new NextRequest('http://localhost:3000/api/webhooks/github', {
        method: 'POST',
        headers: {
          'x-github-delivery': 'deliv-probe-2',
          'x-github-event': 'push',
          'x-hub-signature-256': 'sha256=deadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef',
        },
        body: pingUnknown,
      })
    );
    expect(badKnown.status).toBe(401);
    expect(badUnknown.status).toBe(401);
    expect(await badKnown.json()).toEqual(await badUnknown.json());
  });

  it('GitHub: processes authenticated delivery once, respects delivery idempotency, and fails closed if audit persistence errors', async () => {
    const pushBody = JSON.stringify({
      ref: 'refs/heads/main',
      after: 'abc1234567890',
      repository: { owner: { login: 'acme' }, name: 'private-app', full_name: 'acme/private-app' },
      head_commit: { id: 'abc1234567890', message: 'Deploy fix', author: { name: 'Dev' } },
    });
    const sig = signGitHub(pushBody);

    // DB audit failure -> fails closed (500) without calling scheduleCICDCampaign
    store.failCicdInsertError = { message: 'db write refused' };
    const failAuditRes = await githubWebhookPOST(
      new NextRequest('http://localhost:3000/api/webhooks/github', {
        method: 'POST',
        headers: { 'x-github-delivery': 'deliv-ok-1', 'x-github-event': 'push', 'x-hub-signature-256': sig },
        body: pushBody,
      })
    );
    expect(failAuditRes.status).toBe(500);
    expect(mockScheduleCICDCampaign).not.toHaveBeenCalled();

    // Valid ingestion schedules once
    store.failCicdInsertError = null;
    const okRes = await githubWebhookPOST(
      new NextRequest('http://localhost:3000/api/webhooks/github', {
        method: 'POST',
        headers: { 'x-github-delivery': 'deliv-ok-1', 'x-github-event': 'push', 'x-hub-signature-256': sig },
        body: pushBody,
      })
    );
    expect(okRes.status).toBe(202);
    expect(mockScheduleCICDCampaign).toHaveBeenCalledTimes(1);

    // Replay returns already_processed without re-scheduling
    const replayRes = await githubWebhookPOST(
      new NextRequest('http://localhost:3000/api/webhooks/github', {
        method: 'POST',
        headers: { 'x-github-delivery': 'deliv-ok-1', 'x-github-event': 'push', 'x-hub-signature-256': sig },
        body: pushBody,
      })
    );
    expect(replayRes.status).toBe(200);
    expect((await replayRes.json()).status).toBe('already_processed');
    expect(mockScheduleCICDCampaign).toHaveBeenCalledTimes(1);
  });
});
