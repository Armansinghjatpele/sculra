// ==============================================================================
// Sculra Project CI/CD Configuration & History API Route
// (frontend/app/api/projects/[id]/cicd/route.ts)
// ==============================================================================

import { NextRequest, NextResponse } from 'next/server';
import { randomBytes } from 'crypto';
import { requireProjectPermission, PERMISSIONS } from '@/lib/authz';
import { toAuthErrorResponse } from '@/lib/authz/route-error';
import {
  getProjectCIConfig,
  updateProjectCIConfig,
  getCICDWebhookEvents,
  getCICDGateResults,
  getProjectChangeAnalyses,
} from '@/services/db';

function maskWebhookSecret(secret?: string | null): { masked: string; hasSecret: boolean } {
  const raw = typeof secret === 'string' ? secret.trim() : '';
  if (!raw) {
    return { masked: '', hasSecret: false };
  }
  const suffix = raw.length > 4 ? raw.slice(-4) : '••••';
  return { masked: `whsec_••••••••${suffix}`, hasSecret: true };
}

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    const { authContext } = await requireProjectPermission(req, id, PERMISSIONS.CICD_READ);

    const [config, events, gateResults, changeAnalyses] = await Promise.all([
      getProjectCIConfig(authContext.clerkToken, id),
      getCICDWebhookEvents(authContext.clerkToken, id, 30),
      getCICDGateResults(authContext.clerkToken, id, 30),
      getProjectChangeAnalyses(authContext.clerkToken, id, 10),
    ]);

    const { masked, hasSecret } = maskWebhookSecret(config?.ciWebhookSecret);
    const sanitizedConfig = {
      ...config,
      ciWebhookSecret: masked,
      hasWebhookSecret: hasSecret,
    };

    return NextResponse.json({
      success: true,
      config: sanitizedConfig,
      events,
      gateResults,
      changeAnalyses,
    });
  } catch (err) {
    return toAuthErrorResponse(err, 'Failed fetching CI/CD settings.', 'API Project CI/CD GET Error');
  }
}

export async function PATCH(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    const { authContext } = await requireProjectPermission(req, id, PERMISSIONS.CICD_CONFIGURE);

    const body = await req.json().catch(() => ({}));
    const updates: Parameters<typeof updateProjectCIConfig>[2] = {};

    if (typeof body.ciEnabled === 'boolean') updates.ciEnabled = body.ciEnabled;
    if (typeof body.githubRepoOwner === 'string') updates.githubRepoOwner = body.githubRepoOwner;
    if (typeof body.githubRepoName === 'string') updates.githubRepoName = body.githubRepoName;
    if (typeof body.ciDefaultBranch === 'string') updates.ciDefaultBranch = body.ciDefaultBranch;
    if (typeof body.ciTriggerOnPush === 'boolean') updates.ciTriggerOnPush = body.ciTriggerOnPush;
    if (typeof body.ciTriggerOnPr === 'boolean') updates.ciTriggerOnPr = body.ciTriggerOnPr;
    if (
      typeof body.ciGatePolicy === 'string' &&
      ['BLOCK_ON_CRITICAL_ISSUE', 'STRICT', 'PERMISSIVE', 'BLOCK_ON_REGRESSION'].includes(body.ciGatePolicy)
    ) {
      updates.ciGatePolicy = body.ciGatePolicy;
    }

    let regeneratedSecret: string | null = null;
    if (body.regenerateSecret === true) {
      regeneratedSecret = `whsec_${randomBytes(24).toString('hex')}`;
      updates.ciWebhookSecret = regeneratedSecret;
    } else if (
      typeof body.ciWebhookSecret === 'string' &&
      body.ciWebhookSecret.trim().length > 0 &&
      !body.ciWebhookSecret.includes('••••')
    ) {
      updates.ciWebhookSecret = body.ciWebhookSecret.trim();
    }

    const updated = await updateProjectCIConfig(authContext.clerkToken, id, updates);
    const { ci_webhook_secret, ...restUpdated } = (updated || {}) as Record<string, any>;
    const { masked, hasSecret } = maskWebhookSecret(ci_webhook_secret);

    return NextResponse.json({
      success: true,
      config: {
        ...restUpdated,
        ciWebhookSecret: regeneratedSecret || masked,
        hasWebhookSecret: regeneratedSecret ? true : hasSecret,
        ...(regeneratedSecret ? { generatedWebhookSecret: regeneratedSecret } : {}),
      },
      message: 'Project CI/CD settings updated successfully.',
    });
  } catch (err) {
    return toAuthErrorResponse(err, 'Failed updating CI/CD settings.', 'API Project CI/CD PATCH Error');
  }
}
