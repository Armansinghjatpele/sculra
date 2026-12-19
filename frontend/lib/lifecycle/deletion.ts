import { clerkClient } from '@clerk/nextjs/server';
import { getSupabaseServiceClient } from '@/lib/supabase';
import { EVIDENCE_BUCKET_NAME } from '@/lib/storage/evidence-url';

export class LifecycleDeletionError extends Error {
  public readonly statusCode: number;
  public readonly code: string;
  public readonly details?: Record<string, unknown>;

  constructor(
    message: string,
    code: string,
    statusCode = 400,
    details?: Record<string, unknown>
  ) {
    super(message);
    this.name = 'LifecycleDeletionError';
    this.code = code;
    this.statusCode = statusCode;
    this.details = details;
  }
}

export interface ProjectDeletionResult {
  projectId: string;
  storageObjectsDeleted: number;
  cancelledTestRuns: number;
  cancelledCampaigns: number;
  deletedCredentialsCount: number;
}

export interface AccountDeletionResult {
  userId: string;
  deletedPersonalProjects: number;
  storageObjectsDeleted: number;
  revokedMembershipsCount: number;
  clerkDeleted: boolean;
}

function normalizeBucketObjectKey(rawPath: string | null | undefined): string | null {
  if (!rawPath || typeof rawPath !== 'string') return null;
  const trimmed = rawPath.trim();
  if (
    !trimmed ||
    trimmed.includes('..') ||
    trimmed.startsWith('http://') ||
    trimmed.startsWith('https://') ||
    trimmed.startsWith('inline://') ||
    trimmed.startsWith('unavailable://') ||
    trimmed.startsWith('rejected://')
  ) {
    return null;
  }
  const key = trimmed.startsWith(`${EVIDENCE_BUCKET_NAME}/`)
    ? trimmed.slice(EVIDENCE_BUCKET_NAME.length + 1)
    : trimmed;

  if (!key.startsWith('org/') && !key.startsWith('personal/')) {
    return null;
  }
  return key;
}

async function listStoragePrefixRecursive(
  storageBucket: any,
  prefix: string,
  depth = 0
): Promise<string[]> {
  if (!storageBucket?.list || depth > 3) {
    return [];
  }

  const { data, error } = await storageBucket.list(prefix, { limit: 100 });
  if (error) {
    const msg = String(error.message || '').toLowerCase();
    if (msg.includes('not found') || msg.includes('bucket')) {
      return [];
    }
    throw new LifecycleDeletionError(
      `Failed enumerating Storage objects for purge: ${error.message}`,
      'STORAGE_ENUMERATION_FAILED',
      502
    );
  }

  if (!Array.isArray(data) || data.length === 0) {
    return [];
  }

  const keys: string[] = [];
  for (const item of data) {
    if (!item?.name) continue;
    const fullPath = `${prefix}/${item.name}`;
    // Supabase Storage directory placeholders carry null/missing `id` or metadata
    if (item.id === null || item.id === undefined) {
      const nested = await listStoragePrefixRecursive(storageBucket, fullPath, depth + 1);
      keys.push(...nested);
    } else {
      keys.push(fullPath);
    }
  }
  return keys;
}

const SAFE_AUDIT_ENUM = /^[A-Z0-9_:-]{1,64}$/;

/**
 * Ensures deletion audit metadata contains strictly numeric counts, booleans,
 * and uppercase status/reason codes—never emails, URLs, tokens, or freeform PII.
 */
function sanitizeAuditMetadata(raw?: Record<string, unknown>): Record<string, unknown> {
  if (!raw || typeof raw !== 'object') return {};
  const clean: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value === 'number' && Number.isFinite(value)) {
      clean[key] = value;
    } else if (typeof value === 'boolean') {
      clean[key] = value;
    } else if (typeof value === 'string' && SAFE_AUDIT_ENUM.test(value.trim())) {
      clean[key] = value.trim();
    }
  }
  return clean;
}

async function recordDeletionAuditSafe(
  service: any,
  params: {
    targetType: 'PROJECT' | 'ACCOUNT';
    targetId: string;
    actorUserId: string;
    organizationId: string | null;
    status: 'STARTED' | 'COMPLETED' | 'FAILED' | 'BLOCKED';
    storageObjectsDeleted?: number;
    metadata?: Record<string, unknown>;
  }
): Promise<void> {
  if (typeof service?.rpc !== 'function') return;
  try {
    await service.rpc('record_deletion_audit', {
      p_target_type: params.targetType,
      p_target_id: params.targetId,
      p_actor_user_id: params.actorUserId,
      p_organization_id: params.organizationId,
      p_status: params.status,
      p_storage_objects_deleted: params.storageObjectsDeleted ?? 0,
      p_metadata: sanitizeAuditMetadata(params.metadata),
    });
  } catch {
    // Audit logging should not crash cleanup when RPC isn't present in mocked tests
  }
}

export async function purgeProjectStorageObjects(
  service: any,
  projectId: string,
  organizationId: string | null
): Promise<number> {
  const keys = new Set<string>();

  const { data: evidenceRows, error: evFetchErr } = await service
    .from('test_evidence')
    .select('storage_path')
    .eq('project_id', projectId);

  if (evFetchErr) {
    throw new LifecycleDeletionError(
      `Failed enumerating project evidence records for purge: ${evFetchErr.message}`,
      'EVIDENCE_ENUMERATION_FAILED',
      502
    );
  }

  if (Array.isArray(evidenceRows)) {
    for (const row of evidenceRows) {
      const normalized = normalizeBucketObjectKey(row?.storage_path);
      if (normalized) {
        keys.add(normalized);
      }
    }
  }

  const storageBucket = service.storage?.from?.(EVIDENCE_BUCKET_NAME);
  if (storageBucket) {
    const scopePrefix = organizationId
      ? `org/${organizationId}/${projectId}`
      : `personal/${projectId}`;

    const listedKeys = await listStoragePrefixRecursive(storageBucket, scopePrefix);
    for (const k of listedKeys) {
      keys.add(k);
    }

    const allKeys = Array.from(keys);
    for (let i = 0; i < allKeys.length; i += 100) {
      const batch = allKeys.slice(i, i + 100);
      const { error: removeError } = await storageBucket.remove(batch);
      if (removeError) {
        throw new LifecycleDeletionError(
          `Failed removing private Storage objects (${removeError.message || 'unknown error'}).`,
          'STORAGE_CLEANUP_FAILED',
          502
        );
      }
    }
  }

  return keys.size;
}

export async function executeProjectDeletion(params: {
  service: any;
  actorUserId: string;
  projectId: string;
  organizationId: string | null;
}): Promise<ProjectDeletionResult> {
  const { service, actorUserId, projectId, organizationId } = params;
  const now = new Date().toISOString();

  await recordDeletionAuditSafe(service, {
    targetType: 'PROJECT',
    targetId: projectId,
    actorUserId,
    organizationId,
    status: 'STARTED',
  });

  try {
    // 1. Cancel active test runs cleanly so workers stop processing promptly
    const { data: cancelledRuns, error: runCancelErr } = await service
      .from('test_runs')
      .update({
        status: 'cancelled',
        completed_at: now,
      })
      .eq('project_id', projectId)
      .in('status', ['queued', 'running'])
      .select('id');

    if (runCancelErr) {
      throw new LifecycleDeletionError(
        `Failed cancelling active test runs before project deletion: ${runCancelErr.message}`,
        'PROJECT_RUN_CANCEL_FAILED',
        502
      );
    }

    // 2. Cancel active autonomous campaigns for this project
    const { data: cancelledCampaigns, error: campCancelErr } = await service
      .from('qa_campaigns')
      .update({
        status: 'CANCELLED',
        completed_at: now,
        updated_at: now,
      })
      .eq('project_id', projectId)
      .in('status', ['QUEUED', 'PLANNING', 'RUNNING', 'PAUSED'])
      .select('id');

    if (campCancelErr) {
      throw new LifecycleDeletionError(
        `Failed cancelling active campaigns before project deletion: ${campCancelErr.message}`,
        'PROJECT_CAMPAIGN_CANCEL_FAILED',
        502
      );
    }

    // 3. Purge private `test-evidence` Storage binaries (fail-closed if removal fails)
    const storageObjectsDeleted = await purgeProjectStorageObjects(
      service,
      projectId,
      organizationId
    );

    // 4. Delete project credential records explicitly (cascades encrypted credential_secrets)
    const { data: deletedCreds, error: credDelErr } = await service
      .from('credential_records')
      .delete()
      .eq('project_id', projectId)
      .select('id');

    if (credDelErr) {
      throw new LifecycleDeletionError(
        `Failed deleting project credential records: ${credDelErr.message}`,
        'CREDENTIAL_DELETE_FAILED',
        502
      );
    }

    // 5. Delete project (DB foreign keys cascade remaining telemetry, issues, releases, evidence)
    const { data: deletedProj, error: projDelErr } = await service
      .from('projects')
      .delete()
      .eq('id', projectId)
      .select('id');

    if (projDelErr) {
      throw new LifecycleDeletionError(
        `Failed deleting project record: ${projDelErr.message}`,
        'PROJECT_DELETE_FAILED',
        502
      );
    }

    if (!Array.isArray(deletedProj) || deletedProj.length === 0) {
      throw new LifecycleDeletionError(
        'Project record was already deleted or no longer exists.',
        'PROJECT_ALREADY_DELETED',
        404
      );
    }

    const result: ProjectDeletionResult = {
      projectId,
      storageObjectsDeleted,
      cancelledTestRuns: Array.isArray(cancelledRuns) ? cancelledRuns.length : 0,
      cancelledCampaigns: Array.isArray(cancelledCampaigns) ? cancelledCampaigns.length : 0,
      deletedCredentialsCount: Array.isArray(deletedCreds) ? deletedCreds.length : 0,
    };

    await recordDeletionAuditSafe(service, {
      targetType: 'PROJECT',
      targetId: projectId,
      actorUserId,
      organizationId,
      status: 'COMPLETED',
      storageObjectsDeleted,
      metadata: {
        cancelledTestRuns: result.cancelledTestRuns,
        cancelledCampaigns: result.cancelledCampaigns,
        deletedCredentialsCount: result.deletedCredentialsCount,
      },
    });

    return result;
  } catch (err: any) {
    await recordDeletionAuditSafe(service, {
      targetType: 'PROJECT',
      targetId: projectId,
      actorUserId,
      organizationId,
      status: 'FAILED',
      metadata: {
        code: err?.code || 'PROJECT_DELETE_ERROR',
      },
    });
    throw err;
  }
}

export async function deleteClerkUserIdentity(userId: string): Promise<boolean> {
  if (!process.env.CLERK_SECRET_KEY) {
    if (process.env.NODE_ENV === 'production') {
      throw new LifecycleDeletionError(
        'Upstream identity provider deletion is not configured (missing CLERK_SECRET_KEY).',
        'CLERK_DELETION_UNCONFIGURED',
        503
      );
    }
    return false;
  }

  try {
    const client = await clerkClient();
    await client.users.deleteUser(userId);
    return true;
  } catch (err: any) {
    const status = err?.status ?? err?.statusCode;
    if (status === 404) {
      return true; // Idempotent if already removed upstream
    }
    throw new LifecycleDeletionError(
      `Upstream identity deletion failed: ${err?.message || 'Clerk API error'}`,
      'CLERK_DELETION_FAILED',
      502
    );
  }
}

export async function executeAccountDeletion(params: {
  service: any;
  userId: string;
  deleteClerkUserFn?: (userId: string) => Promise<boolean>;
}): Promise<AccountDeletionResult> {
  const { service, userId } = params;
  const now = new Date().toISOString();

  // Fail closed early in production if upstream Clerk deletion cannot execute
  if (!params.deleteClerkUserFn && process.env.NODE_ENV === 'production' && !process.env.CLERK_SECRET_KEY) {
    throw new LifecycleDeletionError(
      'Account self-deletion cannot complete without CLERK_SECRET_KEY configured in production.',
      'CLERK_DELETION_UNCONFIGURED',
      503
    );
  }

  // 1. Verify the user is NOT the sole active owner of any organization (409 fail-closed)
  const { data: userMemberships, error: membFetchErr } = await service
    .from('organization_memberships')
    .select('id, organization_id, role, status')
    .eq('clerk_user_id', userId);

  if (membFetchErr) {
    throw new LifecycleDeletionError(
      `Failed verifying organization ownership constraints: ${membFetchErr.message}`,
      'MEMBERSHIP_CHECK_FAILED',
      502
    );
  }

  const activeOwnerOrgIds: string[] = Array.isArray(userMemberships)
    ? userMemberships
        .filter((m: any) => m.status === 'active' && m.role === 'owner' && m.organization_id)
        .map((m: any) => m.organization_id)
    : [];

  const blockedOrganizations: string[] = [];
  for (const orgId of activeOwnerOrgIds) {
    const { count: otherOwnersCount, error: countErr } = await service
      .from('organization_memberships')
      .select('id', { count: 'exact', head: true })
      .eq('organization_id', orgId)
      .eq('status', 'active')
      .eq('role', 'owner')
      .neq('clerk_user_id', userId);

    if (countErr) {
      throw new LifecycleDeletionError(
        `Failed checking co-owners for organization ${orgId}: ${countErr.message}`,
        'MEMBERSHIP_CHECK_FAILED',
        502
      );
    }

    if (!otherOwnersCount || otherOwnersCount < 1) {
      blockedOrganizations.push(orgId);
    }
  }

  if (blockedOrganizations.length > 0) {
    await recordDeletionAuditSafe(service, {
      targetType: 'ACCOUNT',
      targetId: userId,
      actorUserId: userId,
      organizationId: blockedOrganizations[0] || null,
      status: 'BLOCKED',
      metadata: {
        reason: 'SOLE_ORG_OWNER',
        blockedOrganizationCount: blockedOrganizations.length,
      },
    });
    throw new LifecycleDeletionError(
      `Cannot delete account while you are the sole active owner of ${blockedOrganizations.length} organization(s). Transfer organization ownership or delete the organization first.`,
      'SOLE_ORG_OWNER',
      409,
      { blockedOrganizationIds: blockedOrganizations }
    );
  }

  await recordDeletionAuditSafe(service, {
    targetType: 'ACCOUNT',
    targetId: userId,
    actorUserId: userId,
    organizationId: null,
    status: 'STARTED',
  });

  try {
    // 2. Delete all personal-workspace projects owned strictly by this user
    const { data: personalProjects, error: projFetchErr } = await service
      .from('projects')
      .select('id')
      .is('organization_id', null)
      .eq('created_by', userId);

    if (projFetchErr) {
      throw new LifecycleDeletionError(
        `Failed retrieving personal projects for deletion: ${projFetchErr.message}`,
        'PERSONAL_PROJECTS_FETCH_FAILED',
        502
      );
    }

    let storageObjectsDeleted = 0;
    let deletedPersonalProjects = 0;
    for (const proj of personalProjects || []) {
      const projRes = await executeProjectDeletion({
        service,
        actorUserId: userId,
        projectId: proj.id,
        organizationId: null,
      });
      deletedPersonalProjects++;
      storageObjectsDeleted += projRes.storageObjectsDeleted;
    }

    // 3. Revoke non-sole organization memberships immediately
    const { data: updatedMemberships, error: revokeErr } = await service
      .from('organization_memberships')
      .update({ status: 'removed', updated_at: now })
      .eq('clerk_user_id', userId)
      .neq('status', 'removed')
      .select('id');

    if (revokeErr) {
      throw new LifecycleDeletionError(
        `Failed revoking organization memberships: ${revokeErr.message}`,
        'MEMBERSHIP_REVOKE_FAILED',
        502
      );
    }

    // 4. Clean user-scoped notification & profile records idempotently
    // (Clerk upstream deletion runs last so transient Clerk/DB errors leave the user able to safely retry.)
    const { error: notifDelErr } = await service
      .from('notifications')
      .delete()
      .eq('clerk_user_id', userId);

    if (notifDelErr) {
      throw new LifecycleDeletionError(
        `Failed deleting user notifications: ${notifDelErr.message}`,
        'NOTIFICATIONS_DELETE_FAILED',
        502
      );
    }

    const { error: profileDelErr } = await service
      .from('profiles')
      .delete()
      .eq('clerk_user_id', userId);

    if (profileDelErr) {
      throw new LifecycleDeletionError(
        `Failed deleting user profile: ${profileDelErr.message}`,
        'PROFILE_DELETE_FAILED',
        502
      );
    }

    // 5. Delete Clerk user upstream (idempotent if already removed)
    const clerkDeleted = params.deleteClerkUserFn
      ? await params.deleteClerkUserFn(userId)
      : await deleteClerkUserIdentity(userId);

    const result: AccountDeletionResult = {
      userId,
      deletedPersonalProjects,
      storageObjectsDeleted,
      revokedMembershipsCount: Array.isArray(updatedMemberships) ? updatedMemberships.length : 0,
      clerkDeleted,
    };

    await recordDeletionAuditSafe(service, {
      targetType: 'ACCOUNT',
      targetId: userId,
      actorUserId: userId,
      organizationId: null,
      status: 'COMPLETED',
      storageObjectsDeleted,
      metadata: {
        deletedPersonalProjects,
        revokedMembershipsCount: result.revokedMembershipsCount,
        clerkDeleted,
      },
    });

    return result;
  } catch (err: any) {
    await recordDeletionAuditSafe(service, {
      targetType: 'ACCOUNT',
      targetId: userId,
      actorUserId: userId,
      organizationId: null,
      status: 'FAILED',
      metadata: { code: err?.code || 'ACCOUNT_DELETE_ERROR' },
    });
    throw err;
  }
}

export function getRequiredServiceClientOrThrow(): any {
  try {
    return getSupabaseServiceClient();
  } catch {
    throw new LifecycleDeletionError(
      'Deletion service is temporarily unavailable: missing service-role DB credentials.',
      'SERVICE_CLIENT_UNAVAILABLE',
      503
    );
  }
}
