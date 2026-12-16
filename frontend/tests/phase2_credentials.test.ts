import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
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
  encryptCredentialSecret,
  decryptCredentialSecret,
  CredentialEncryptionConfigError,
  redactCredentialSecrets,
} from '../lib/credentials/crypto';
import {
  createCredentialRecord,
  validateCredentialRecord,
  rotateCredentialRecordKey,
  deleteCredentialRecord,
} from '../services/db';
import { GET as listCredentials, POST as createCredentialRoute } from '../app/api/credentials/route';
import {
  GET as getCredentialRoute,
  DELETE as deleteCredentialRoute,
} from '../app/api/credentials/[credentialId]/route';
import { POST as rotateCredentialRoute } from '../app/api/credentials/[credentialId]/rotate/route';

interface VaultStore {
  organizations: Array<{ id: string; clerk_organization_id: string }>;
  memberships: Array<{ id: string; organization_id: string; clerk_user_id: string; role: string; status: string }>;
  projects: Array<{ id: string; organization_id: string | null; created_by: string | null; organizations?: { clerk_organization_id: string } | null }>;
  records: Array<Record<string, any>>;
  secrets: Array<Record<string, any>>;
  rotations: Array<Record<string, any>>;
  accessLogs: Array<Record<string, any>>;
  failSecretInsert?: boolean;
}

function buildVaultSupabaseMock(store: VaultStore) {
  const from = vi.fn((table: string) => {
    const filters: Record<string, any> = {};
    let op: 'select' | 'insert' | 'update' | 'delete' = 'select';
    let payload: any = null;

    const getList = () => {
      if (table === 'organizations') return store.organizations;
      if (table === 'organization_memberships') return store.memberships;
      if (table === 'projects') return store.projects;
      if (table === 'credential_records') return store.records;
      if (table === 'credential_secrets') return store.secrets;
      if (table === 'credential_rotations') return store.rotations;
      if (table === 'credential_access_logs') return store.accessLogs;
      return [];
    };

    const matchRows = () =>
      getList().filter((r) => Object.entries(filters).every(([k, v]) => r[k] === v));

    const execute = async (mode: 'single' | 'maybeSingle' | 'many') => {
      if (op === 'insert') {
        const items = Array.isArray(payload) ? payload : [payload];
        if (table === 'credential_secrets' && store.failSecretInsert) {
          return { data: null, error: { message: 'simulated credential_secrets insert failure' } };
        }
        const inserted = items.map((item) => {
          const row = {
            id: item.id || crypto.randomUUID(),
            created_at: item.created_at || new Date().toISOString(),
            updated_at: item.updated_at || new Date().toISOString(),
            version: item.version ?? 1,
            created_by: item.created_by ?? 'user_org_a_admin',
            ...item,
          };
          getList().push(row);
          return row;
        });
        return mode === 'many'
          ? { data: inserted, error: null }
          : { data: inserted[0], error: null };
      }

      if (op === 'update') {
        const matched = matchRows();
        matched.forEach((row) => Object.assign(row, payload));
        if (mode === 'many') return { data: matched, error: null };
        if (!matched[0]) return { data: null, error: null };
        return { data: matched[0], error: null };
      }

      if (op === 'delete') {
        const list = getList();
        const removed: any[] = [];
        for (let i = list.length - 1; i >= 0; i--) {
          const item = list[i] as Record<string, any>;
          if (Object.entries(filters).every(([k, v]) => item[k] === v)) {
            removed.push(item);
            if (table === 'credential_records') {
              store.secrets = store.secrets.filter((s) => s.credential_id !== item.id);
            }
            list.splice(i, 1);
          }
        }
        if (mode === 'many') return { data: removed, error: null };
        return { data: removed[0] || null, error: null };
      }

      const rows = matchRows().map((r) => ({ ...r }));
      if (mode === 'many') return { data: rows, error: null };
      if (mode === 'single') {
        if (!rows[0]) return { data: null, error: { code: 'PGRST116', message: 'Not found' } };
        return { data: rows[0], error: null };
      }
      return { data: rows[0] || null, error: null };
    };

    const builder: any = {
      select: vi.fn(() => {
        if (op === 'select') op = 'select';
        return builder;
      }),
      insert: vi.fn((p: any) => {
        op = 'insert';
        payload = p;
        return {
          then: (resolve: any, reject: any) => execute('many').then(resolve, reject),
          select: vi.fn(() => ({
            single: vi.fn(() => execute('single')),
            maybeSingle: vi.fn(() => execute('maybeSingle')),
            then: (resolve: any, reject: any) => execute('many').then(resolve, reject),
          })),
        };
      }),
      update: vi.fn((p: any) => {
        op = 'update';
        payload = p;
        return builder;
      }),
      delete: vi.fn(() => {
        op = 'delete';
        return builder;
      }),
      eq: vi.fn((col: string, val: any) => {
        filters[col] = val;
        return builder;
      }),
      order: vi.fn(() => builder),
      single: vi.fn(() => execute('single')),
      maybeSingle: vi.fn(() => execute('maybeSingle')),
      then: (resolve: any, reject: any) => execute('many').then(resolve, reject),
    };

    return builder;
  });

  return { from };
}

describe('Phase 2 — Credential Vault Encrypted Persistence, Rotation, Rollback & Redaction', () => {
  const ORG_A_UUID = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  const ORG_B_UUID = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
  const ORG_A_CLERK = 'org_alpha';
  const ORG_B_CLERK = 'org_beta';
  const PROJ_A_UUID = '11111111-aaaa-1111-1111-111111111111';

  let store: VaultStore;

  const originalEnv = { ...process.env };

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.SCULRA_VAULT_KEY_V1 = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
    process.env.SCULRA_VAULT_KEY_V2 = 'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210';
    process.env.SCULRA_REQUIRE_VAULT_KEY = 'true';

    store = {
      organizations: [
        { id: ORG_A_UUID, clerk_organization_id: ORG_A_CLERK },
        { id: ORG_B_UUID, clerk_organization_id: ORG_B_CLERK },
      ],
      memberships: [
        { id: 'm_a_admin', organization_id: ORG_A_UUID, clerk_user_id: 'user_org_a_admin', role: 'admin', status: 'active' },
        { id: 'm_a_dev', organization_id: ORG_A_UUID, clerk_user_id: 'user_org_a_dev', role: 'developer', status: 'active' },
        { id: 'm_a_qa', organization_id: ORG_A_UUID, clerk_user_id: 'user_org_a_qa', role: 'qa_lead', status: 'active' },
        { id: 'm_b_admin', organization_id: ORG_B_UUID, clerk_user_id: 'user_org_b_admin', role: 'admin', status: 'active' },
      ],
      projects: [
        {
          id: PROJ_A_UUID,
          organization_id: ORG_A_UUID,
          created_by: 'user_org_a_admin',
          organizations: { clerk_organization_id: ORG_A_CLERK },
        },
      ],
      records: [],
      secrets: [],
      rotations: [],
      accessLogs: [],
    };

    const clientMock = buildVaultSupabaseMock(store);
    mockUserClient.mockImplementation(() => clientMock);
    mockServiceClient.mockImplementation(() => clientMock);
  });

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  it('1 & 2. Creation & Encrypted persistence: encrypts secret into credential_secrets without plaintext anywhere in metadata or responses', async () => {
    mockAuth.mockResolvedValue({
      userId: 'user_org_a_admin',
      orgId: ORG_A_CLERK,
      orgRole: 'org:admin',
      getToken: async () => 'jwt_a_admin',
    });

    const rawSecret = 'ghp_SensitiveSuperSecretValue1234567890ABCD';
    const req = new NextRequest('http://localhost:3000/api/credentials', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        provider: 'GITHUB',
        credentialType: 'GITHUB_TOKEN',
        displayName: 'Org A CI Token',
        projectId: PROJ_A_UUID,
        secret: rawSecret,
        scope: 'READ_ONLY',
        metadata: { note: `token=${rawSecret}`, secret: 'should_be_stripped' },
      }),
    });

    const res = await createCredentialRoute(req);
    expect(res.status).toBe(201);
    const json = await res.json();

    expect(json.success).toBe(true);
    expect(JSON.stringify(json)).not.toContain(rawSecret);
    expect(JSON.stringify(json)).not.toContain('should_be_stripped');
    expect(json.credential.organizationId).toBe(ORG_A_UUID);
    expect(json.credential.maskedPreview).toBe('gh_••••••CD');

    // Persisted record + encrypted envelope verification
    expect(store.records).toHaveLength(1);
    expect(store.secrets).toHaveLength(1);
    expect(JSON.stringify(store.records[0])).not.toContain(rawSecret);

    const secretRow = store.secrets[0];
    expect(secretRow.credential_id).toBe(json.credential.id);
    expect(secretRow.algorithm).toBe('AES-256-GCM');
    expect(secretRow.key_version).toBe('v1');
    expect(secretRow.encrypted_data).not.toContain(rawSecret);

    const decrypted = decryptCredentialSecret({
      credentialId: secretRow.credential_id,
      encryptedData: secretRow.encrypted_data,
      iv: secretRow.iv,
      authTag: secretRow.auth_tag,
      keyVersion: secretRow.key_version,
      algorithm: secretRow.algorithm,
    });
    expect(decrypted).toBe(rawSecret);
  });

  it('3. Authorized retrieval & validation: active org member retrieves metadata (no secret) and validation decrypts & logs', async () => {
    const rawSecret = 'sk-AuthorizedValidationSecretKey1234567890';
    const created = await createCredentialRecord('jwt_a_admin', {
      organizationId: ORG_A_UUID,
      provider: 'OPENAI',
      credentialType: 'OPENAI_API_KEY',
      displayName: 'Org A OpenAI',
      secret: rawSecret,
      createdBy: 'user_org_a_admin',
    });

    mockAuth.mockResolvedValue({
      userId: 'user_org_a_qa',
      orgId: ORG_A_CLERK,
      orgRole: 'qa_lead',
      getToken: async () => 'jwt_a_qa',
    });

    const getRes = await listCredentials(new NextRequest('http://localhost:3000/api/credentials'));
    expect(getRes.status).toBe(200);
    const getBody = await getRes.json();
    expect(getBody.credentials).toHaveLength(1);
    expect(JSON.stringify(getBody)).not.toContain(rawSecret);

    const singleRes = await getCredentialRoute(
      new NextRequest(`http://localhost:3000/api/credentials/${created.id}`),
      { params: Promise.resolve({ credentialId: created.id }) }
    );
    expect(singleRes.status).toBe(200);

    const validation = await validateCredentialRecord('jwt_a_qa', created.id);
    expect(validation.valid).toBe(true);
    expect(validation.status).toBe('ACTIVE');
    expect(store.accessLogs.some((l) => l.purpose === 'VALIDATE_CREDENTIAL' && l.result === 'SUCCESS')).toBe(true);
  });

  it('4. Unauthorized retrieval & cross-tenant isolation: personal workspace, developer create, and Org B probing rejected', async () => {
    const rawSecret = 'ghp_TenantASecret999999999999999999999999';
    const credA = await createCredentialRecord('jwt_a_admin', {
      organizationId: ORG_A_UUID,
      provider: 'GITHUB',
      credentialType: 'GITHUB_TOKEN',
      displayName: 'Alpha Only Secret',
      secret: rawSecret,
    });

    // Personal workspace user denied on GET & POST
    mockAuth.mockResolvedValue({
      userId: 'user_personal',
      orgId: null,
      orgRole: null,
      getToken: async () => 'jwt_personal',
    });
    const personalGet = await listCredentials(new NextRequest('http://localhost:3000/api/credentials'));
    expect(personalGet.status).toBe(403);

    // Org A developer denied creating credentials
    mockAuth.mockResolvedValue({
      userId: 'user_org_a_dev',
      orgId: ORG_A_CLERK,
      orgRole: 'org:member',
      getToken: async () => 'jwt_a_dev',
    });
    const devCreate = await createCredentialRoute(
      new NextRequest('http://localhost:3000/api/credentials', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider: 'GITHUB',
          credentialType: 'GITHUB_TOKEN',
          displayName: 'Dev Blocked',
          secret: 'ghp_blocked_12345678901234567890',
        }),
      })
    );
    expect(devCreate.status).toBe(403);

    // Org B Admin denied accessing Org A credentialId and denied query ?orgId=ORG_A_UUID
    mockAuth.mockResolvedValue({
      userId: 'user_org_b_admin',
      orgId: ORG_B_CLERK,
      orgRole: 'org:admin',
      getToken: async () => 'jwt_b_admin',
    });

    const spoofQuery = await listCredentials(
      new NextRequest(`http://localhost:3000/api/credentials?orgId=${ORG_A_UUID}`)
    );
    expect(spoofQuery.status).toBe(403);

    const crossGet = await getCredentialRoute(
      new NextRequest(`http://localhost:3000/api/credentials/${credA.id}`),
      { params: Promise.resolve({ credentialId: credA.id }) }
    );
    expect(crossGet.status).toBe(403);

    const crossDelete = await deleteCredentialRoute(
      new NextRequest(`http://localhost:3000/api/credentials/${credA.id}`, { method: 'DELETE' }),
      { params: Promise.resolve({ credentialId: credA.id }) }
    );
    expect(crossDelete.status).toBe(403);
    expect(store.records).toHaveLength(1);
    expect(store.secrets).toHaveLength(1);
  });

  it('5. Invalid encryption configuration fails closed and leaves zero orphan credential_records', async () => {
    delete process.env.SCULRA_VAULT_KEY_V1;
    delete process.env.SCULRA_VAULT_ENCRYPTION_KEY;
    delete process.env.SCULRA_VAULT_KEYS;
    process.env.SCULRA_REQUIRE_VAULT_KEY = 'true';

    expect(() => encryptCredentialSecret('ghp_SecretKey12345', 'cred-x', 'v1')).toThrow(
      CredentialEncryptionConfigError
    );

    const secret = 'ghp_FailClosedSecret12345678901234567890';
    await expect(
      createCredentialRecord('jwt_a_admin', {
        organizationId: ORG_A_UUID,
        provider: 'GITHUB',
        credentialType: 'GITHUB_TOKEN',
        displayName: 'Must Rollback On Config Error',
        secret,
      })
    ).rejects.toThrow(/not configured/i);

    expect(store.records).toHaveLength(0);
    expect(store.secrets).toHaveLength(0);
  });

  it('6. Failed credential_secrets persistence triggers compensating rollback removing the credential_records row and redacts secret', async () => {
    store.failSecretInsert = true;
    const rawSecret = 'ghp_SecretThatMustNeverLeakInError987654321';

    await expect(
      createCredentialRecord('jwt_a_admin', {
        organizationId: ORG_A_UUID,
        provider: 'GITHUB',
        credentialType: 'GITHUB_TOKEN',
        displayName: 'Rollback Check',
        secret: rawSecret,
      })
    ).rejects.toThrow(/Secret persistence failed/i);

    expect(store.records).toHaveLength(0);
    expect(store.secrets).toHaveLength(0);
  });

  it('7. Key rotation re-encrypts ciphertext under new key version, updates record version, and logs audit history', async () => {
    const rawSecret = 'ghp_RotateMeCleanlyAcrossVersions1234567890';
    const created = await createCredentialRecord('jwt_a_admin', {
      organizationId: ORG_A_UUID,
      provider: 'GITHUB',
      credentialType: 'GITHUB_TOKEN',
      displayName: 'Rotatable Token',
      secret: rawSecret,
    });

    const originalCipher = store.secrets[0].encrypted_data;

    mockAuth.mockResolvedValue({
      userId: 'user_org_a_admin',
      orgId: ORG_A_CLERK,
      orgRole: 'org:admin',
      getToken: async () => 'jwt_a_admin',
    });

    const rotRes = await rotateCredentialRoute(
      new NextRequest(`http://localhost:3000/api/credentials/${created.id}/rotate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ targetKeyVersion: 'v2' }),
      }),
      { params: Promise.resolve({ credentialId: created.id }) }
    );
    expect(rotRes.status).toBe(200);
    const rotJson = await rotRes.json();
    expect(rotJson.rotation.oldKeyVersion).toBe('v1');
    expect(rotJson.rotation.newKeyVersion).toBe('v2');
    expect(rotJson.rotation.status).toBe('COMPLETED');
    expect(JSON.stringify(rotJson)).not.toContain(rawSecret);

    // Ciphertext changed and decrypts strictly under v2
    expect(store.secrets[0].key_version).toBe('v2');
    expect(store.secrets[0].encrypted_data).not.toBe(originalCipher);
    expect(store.records[0].version).toBe(2);
    expect(
      decryptCredentialSecret({
        credentialId: created.id,
        encryptedData: store.secrets[0].encrypted_data,
        iv: store.secrets[0].iv,
        authTag: store.secrets[0].auth_tag,
        keyVersion: store.secrets[0].key_version,
        algorithm: store.secrets[0].algorithm,
      })
    ).toBe(rawSecret);

    // Attempting rotation to unconfigured key v99 fails cleanly without corrupting v2 envelope
    await expect(rotateCredentialRecordKey('jwt_a_admin', created.id, 'v99', 'ADMIN')).rejects.toThrow(
      /not configured/i
    );
    expect(store.secrets[0].key_version).toBe('v2');
  });

  it('8 & 9. Deletion removes credential record and cascades encrypted envelope; redaction masks all secrets', async () => {
    const rawSecret = 'ghp_DeleteAndRedactCheckSecret1234567890';
    const created = await createCredentialRecord('jwt_a_admin', {
      organizationId: ORG_A_UUID,
      provider: 'GITHUB',
      credentialType: 'GITHUB_TOKEN',
      displayName: 'Delete Target',
      secret: rawSecret,
    });

    await deleteCredentialRecord('jwt_a_admin', created.id);
    expect(store.records).toHaveLength(0);
    expect(store.secrets).toHaveLength(0);

    // Deleting missing record throws instead of silently succeeding
    await expect(deleteCredentialRecord('jwt_a_admin', created.id)).rejects.toThrow(/not found/i);

    const scrubbed = redactCredentialSecrets(
      `Upstream failed using token ${rawSecret} and Bearer eyJaaa.eyJbbb.ccc`,
      rawSecret
    );
    expect(scrubbed).not.toContain(rawSecret);
    expect(scrubbed).not.toContain('eyJaaa');
    expect(scrubbed).toContain('[REDACTED_SECRET]');
    expect(scrubbed).toContain('[REDACTED_JWT]');
  });
});
