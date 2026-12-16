// ==============================================================================
// Sculra Credentials API (GET / POST)
// (frontend/app/api/credentials/route.ts)
// ==============================================================================
// Invariants:
// - Plaintext secrets are write-only.
// - Plaintext secrets are NEVER returned in GET or POST responses.
// - Enforces organization multi-tenant isolation and role-based policies.

import { NextRequest, NextResponse } from 'next/server';
import {
  getAuthContext,
  requireOrganizationMembership,
  requireProjectAccess,
  PERMISSIONS,
  PolicyManager,
} from '@/lib/authz';
import { redactCredentialSecrets } from '@/lib/credentials/crypto';
import {
  getCredentialRecords,
  createCredentialRecord,
} from '@/services/db';

export async function GET(req: NextRequest) {
  try {
    const authContext = await getAuthContext(req);
    requireOrganizationMembership(authContext);

    if (!authContext.permissions.has(PERMISSIONS.CREDENTIALS_READ)) {
      return NextResponse.json(
        { success: false, error: 'Permission denied to view credentials.' },
        { status: 403 }
      );
    }

    const { searchParams } = new URL(req.url);
    const requestedOrgId = searchParams.get('orgId');
    if (
      requestedOrgId &&
      requestedOrgId !== authContext.internalOrgId &&
      requestedOrgId !== authContext.orgId
    ) {
      return NextResponse.json(
        { success: false, error: 'Cross-organization credential lookup is prohibited.' },
        { status: 403 }
      );
    }

    const projectId = searchParams.get('projectId') || undefined;
    if (projectId) {
      await requireProjectAccess(authContext, projectId);
    }

    const credentials = await getCredentialRecords(
      authContext.clerkToken,
      authContext.internalOrgId!,
      projectId
    );

    return NextResponse.json({
      success: true,
      credentials,
      count: credentials.length,
    });
  } catch (err: any) {
    const status = err.statusCode || 500;
    return NextResponse.json(
      { success: false, error: err.message || 'Failed fetching credentials.' },
      { status }
    );
  }
}

export async function POST(req: NextRequest) {
  let rawSecret: string | null = null;
  try {
    const authContext = await getAuthContext(req);
    requireOrganizationMembership(authContext);

    // Evaluate mutation role requirements (OWNER or ADMIN only)
    PolicyManager.evaluateCredentialMutation({
      callerRole: authContext.role,
      action: 'CREATE',
    });

    const body = await req.json();
    const {
      provider,
      credentialType,
      displayName,
      secret,
      scope,
      expiresAt,
      projectId,
      organizationId,
      metadata,
    } = body;
    rawSecret = typeof secret === 'string' ? secret : null;

    if (!provider || !credentialType || !displayName || !secret || typeof secret !== 'string') {
      return NextResponse.json(
        { success: false, error: 'provider, credentialType, displayName, and secret are required.' },
        { status: 400 }
      );
    }

    if (
      organizationId &&
      organizationId !== authContext.internalOrgId &&
      organizationId !== authContext.orgId
    ) {
      return NextResponse.json(
        { success: false, error: 'Cannot create credential for another organization.' },
        { status: 403 }
      );
    }

    if (projectId) {
      await requireProjectAccess(authContext, projectId);
    }

    // Secret is encrypted server-side immediately using AES-256-GCM and stored in credential_secrets
    const created = await createCredentialRecord(authContext.clerkToken, {
      organizationId: authContext.internalOrgId!,
      projectId: projectId || null,
      provider,
      credentialType,
      displayName,
      secret,
      scope: scope || 'READ_ONLY',
      expiresAt: expiresAt || null,
      createdBy: authContext.userId,
      metadata: metadata || {},
    });

    // Notice: plaintext secret is omitted from the response
    return NextResponse.json(
      {
        success: true,
        credential: created,
        message: 'Credential saved securely. The secret will not be displayed again.',
      },
      { status: 201 }
    );
  } catch (err: any) {
    const status = err.statusCode || 500;
    const safeError = redactCredentialSecrets(
      err?.message || 'Failed storing credential.',
      rawSecret
    );
    return NextResponse.json(
      { success: false, error: safeError },
      { status }
    );
  }
}
