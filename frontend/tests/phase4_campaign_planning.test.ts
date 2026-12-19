import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';

const { mockAuth, mockUserClient, mockServiceClient } = vi.hoisted(() => ({
  mockAuth: vi.fn(),
  mockUserClient: vi.fn(),
  mockServiceClient: vi.fn(),
}));

vi.mock('@clerk/nextjs/server', () => ({
  auth: mockAuth,
}));

vi.mock('../lib/supabase', () => ({
  getSupabaseUserClient: mockUserClient,
  getSupabaseServiceClient: mockServiceClient,
}));

import {
  normalizeCampaignDomains,
  CampaignDomainValidationError,
} from '../lib/campaigns/domains';
import { resetMemoryConcurrencySlotsForTests } from '../lib/execution/budgets';
import { POST as createCampaignRoute, GET as listCampaignsRoute } from '../app/api/campaigns/route';

describe('Phase 4 — Campaign Domain Normalization & Creation Integrity', () => {
  const ORG_UUID = 'aaaaaaaa-1111-2222-3333-444444444444';
  const PROJ_UUID = 'pppppppp-1111-2222-3333-444444444444';
  const ORG_CLERK = 'org_camp_1';

  let insertedCampaigns: any[];

  beforeEach(() => {
    vi.clearAllMocks();
    resetMemoryConcurrencySlotsForTests();
    insertedCampaigns = [];

    mockAuth.mockResolvedValue({
      userId: 'user_qa_lead',
      orgId: ORG_CLERK,
      orgRole: 'qa_lead',
      getToken: async () => 'jwt_qa_lead',
    });

    mockUserClient.mockImplementation(() => ({
      from: (table: string) => {
        const filters: Record<string, any> = {};
        let op: 'select' | 'insert' = 'select';
        let insertData: any = null;

        const exec = async (mode: 'single' | 'maybeSingle' | 'many') => {
          if (table === 'organizations') {
            return { data: { id: ORG_UUID, clerk_organization_id: ORG_CLERK }, error: null };
          }
          if (table === 'organization_memberships') {
            const requestedUser = filters.clerk_user_id || 'user_qa_lead';
            return {
              data: {
                id: `mem_${requestedUser}`,
                organization_id: ORG_UUID,
                clerk_user_id: requestedUser,
                role: requestedUser === 'user_viewer' ? 'viewer' : 'qa_lead',
                status: 'active',
              },
              error: null,
            };
          }
          if (table === 'projects') {
            if (filters.id && filters.id !== PROJ_UUID) {
              return { data: null, error: null };
            }
            return {
              data: {
                id: PROJ_UUID,
                name: 'Target App',
                url: 'https://app.example.com',
                source_url: 'https://app.example.com',
                organization_id: ORG_UUID,
                created_by: 'user_owner',
                organizations: { clerk_organization_id: ORG_CLERK },
              },
              error: null,
            };
          }
          if (table === 'qa_campaigns') {
            if (op === 'insert') {
              const row = {
                id: 'camp_created_1',
                created_at: new Date().toISOString(),
                updated_at: new Date().toISOString(),
                ...insertData,
              };
              insertedCampaigns.push(row);
              return { data: row, error: null };
            }
            return mode === 'many' ? { data: insertedCampaigns, error: null } : { data: null, error: null };
          }
          return mode === 'many' ? { data: [], error: null } : { data: null, error: null };
        };

        const chain: any = {
          select: vi.fn(() => chain),
          eq: vi.fn((col: string, val: any) => {
            filters[col] = val;
            return chain;
          }),
          in: vi.fn(() => chain),
          order: vi.fn(() => chain),
          limit: vi.fn(() => chain),
          insert: vi.fn((p: any) => {
            op = 'insert';
            insertData = p;
            return chain;
          }),
          single: vi.fn(() => exec('single')),
          maybeSingle: vi.fn(() => exec('maybeSingle')),
          then: (res: any, rej: any) => exec('many').then(res, rej),
        };
        return chain;
      },
    }));
  });

  it('normalizes lowercase domains, mixed case, and UI aliases (auth, strategy, a11y, journeys) into canonical uppercase CampaignDomains', () => {
    const res = normalizeCampaignDomains([
      'discovery',
      'Product',
      'auth',
      'strategy',
      'journeys',
      'a11y',
      'api_qa',
      'SECURITY',
      'release',
      'discovery', // duplicate removed cleanly
    ]);

    expect(res).toEqual([
      'DISCOVERY',
      'PRODUCT',
      'AUTHORIZATION',
      'FUNCTIONAL',
      'JOURNEY',
      'ACCESSIBILITY',
      'API',
      'SECURITY',
      'RELEASE',
    ]);
  });

  it('rejects empty array and invalid domain names cleanly', () => {
    expect(() => normalizeCampaignDomains([])).toThrow(CampaignDomainValidationError);
    expect(() => normalizeCampaignDomains(['invalid_domain_xyz'])).toThrow(/Unsupported campaign domain/);
    expect(() => normalizeCampaignDomains('DISCOVERY' as any)).toThrow(/non-empty array/);
  });

  it('POST /api/campaigns stores canonical uppercase domains from frontend lowercase UI defaults & rejects invalid domains with 400', async () => {
    const validReq = new NextRequest('http://localhost:3000/api/campaigns', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        projectId: PROJ_UUID,
        objective: 'RELEASE_GATE',
        enabledDomains: ['discovery', 'product', 'auth', 'strategy', 'journey', 'api', 'security', 'release'],
      }),
    });

    const validRes = await createCampaignRoute(validReq);
    expect(validRes.status).toBe(201);
    expect(insertedCampaigns).toHaveLength(1);
    expect(insertedCampaigns[0].configuration.domains).toEqual([
      'DISCOVERY',
      'PRODUCT',
      'AUTHORIZATION',
      'FUNCTIONAL',
      'JOURNEY',
      'API',
      'SECURITY',
      'RELEASE',
    ]);
    expect(insertedCampaigns[0].configuration.enabledDomains).toEqual(
      insertedCampaigns[0].configuration.domains
    );

    const emptyReq = new NextRequest('http://localhost:3000/api/campaigns', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        projectId: PROJ_UUID,
        enabledDomains: [],
      }),
    });
    expect((await createCampaignRoute(emptyReq)).status).toBe(400);

    const bogusReq = new NextRequest('http://localhost:3000/api/campaigns', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        projectId: PROJ_UUID,
        enabledDomains: ['bogus_domain'],
      }),
    });
    expect((await createCampaignRoute(bogusReq)).status).toBe(400);
  });

  it('GET/POST /api/campaigns enforces CAMPAIGNS_CREATE / CAMPAIGNS_READ RBAC and rejects cross-project access', async () => {
    mockAuth.mockResolvedValue({
      userId: 'user_viewer',
      orgId: ORG_CLERK,
      orgRole: 'viewer',
      getToken: async () => 'jwt_viewer',
    });

    // Viewer cannot create campaign
    const viewerCreate = await createCampaignRoute(
      new NextRequest('http://localhost:3000/api/campaigns', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectId: PROJ_UUID }),
      })
    );
    expect(viewerCreate.status).toBe(403);

    // Cross-project GET rejected (404)
    const crossGet = await listCampaignsRoute(
      new NextRequest('http://localhost:3000/api/campaigns?projectId=99999999-9999-9999-9999-999999999999')
    );
    expect(crossGet.status).toBe(404);
  });
});
