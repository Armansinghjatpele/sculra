import { NextRequest, NextResponse } from 'next/server';
import { requireProjectPermission, PERMISSIONS } from '@/lib/authz';
import { toAuthErrorResponse } from '@/lib/authz/route-error';
import { createCampaign, getProjectCampaigns } from '@/services/db';
import { normalizeCampaignDomains } from '@/lib/campaigns/domains';
import { validateTestUrl } from '../../../../shared/utils/security';
import { checkUserRateLimit, rateLimitExceededResponse } from '@/lib/rate-limit';
import {
  EXECUTION_RATE_LIMITS,
  EXECUTION_CONCURRENCY_LIMITS,
  normalizeCampaignBudget,
  countActiveCampaignsForUser,
  concurrencyQuotaExceededResponse,
} from '@/lib/execution/budgets';

export async function POST(req: NextRequest) {
  try {
    const body = await req.json().catch(() => ({}));
    const {
      projectId,
      name,
      objective,
      enabledDomains,
      domains,
      budget,
      adaptiveInsertion,
      minReleaseScoreThreshold,
      targetUrl: explicitUrl,
      targetRole,
    } = body;

    if (!projectId) {
      return NextResponse.json(
        { success: false, error: 'Missing required parameter "projectId".' },
        { status: 400 }
      );
    }

    const { authContext, project } = await requireProjectPermission(
      req,
      projectId,
      PERMISSIONS.CAMPAIGNS_CREATE
    );

    const targetUrl = explicitUrl || project.url;
    if (!targetUrl) {
      return NextResponse.json(
        { success: false, error: 'Project does not have a configured target website URL.' },
        { status: 400 }
      );
    }

    const urlValidation = validateTestUrl(targetUrl);
    if (!urlValidation.valid) {
      return NextResponse.json(
        { success: false, error: `Invalid target URL: ${urlValidation.error}` },
        { status: 400 }
      );
    }

    const rateLimit = await checkUserRateLimit(
      authContext.userId,
      'campaigns_create',
      EXECUTION_RATE_LIMITS.campaignsCreate
    );
    if (!rateLimit.allowed) {
      return rateLimitExceededResponse(rateLimit, 'campaign creation');
    }

    const existingCampaigns =
      typeof getProjectCampaigns === 'function'
        ? await getProjectCampaigns(authContext.clerkToken, projectId)
        : [];
    const activeProjectCampaigns = (existingCampaigns || []).filter(
      (c: any) => c.status === 'QUEUED' || c.status === 'PLANNING' || c.status === 'RUNNING'
    ).length;

    if (activeProjectCampaigns >= EXECUTION_CONCURRENCY_LIMITS.maxActiveCampaignsPerProject) {
      return concurrencyQuotaExceededResponse(
        'CONCURRENT_CAMPAIGN_LIMIT_EXCEEDED',
        'An active autonomous campaign is already queued or running for this project.',
        EXECUTION_CONCURRENCY_LIMITS.maxActiveCampaignsPerProject,
        activeProjectCampaigns
      );
    }

    const totalUserActiveCampaigns = await countActiveCampaignsForUser(
      authContext.userId,
      activeProjectCampaigns
    );
    if (totalUserActiveCampaigns >= EXECUTION_CONCURRENCY_LIMITS.maxActiveCampaignsPerUser) {
      return concurrencyQuotaExceededResponse(
        'CONCURRENT_CAMPAIGN_LIMIT_EXCEEDED',
        `Concurrent campaign limit reached (${totalUserActiveCampaigns}/${EXECUTION_CONCURRENCY_LIMITS.maxActiveCampaignsPerUser} active campaigns).`,
        EXECUTION_CONCURRENCY_LIMITS.maxActiveCampaignsPerUser,
        totalUserActiveCampaigns
      );
    }

    const requestedDomains = domains !== undefined ? domains : enabledDomains;
    const canonicalDomains = normalizeCampaignDomains(requestedDomains, {
      allowUndefinedDefault: true,
    });

    const campaignConfig = {
      name: name || `${project.name} — Autonomous QA Campaign`,
      objective: objective || 'RELEASE_GATE',
      domains: canonicalDomains,
      enabledDomains: canonicalDomains,
      targetUrl,
      targetRole,
      budget: normalizeCampaignBudget(budget),
      adaptiveInsertion: adaptiveInsertion !== false,
      minReleaseScoreThreshold: minReleaseScoreThreshold !== undefined ? Number(minReleaseScoreThreshold) : 80,
      environment: project.environment || 'Staging',
      branch: project.branch || 'main',
    };

    const campaign = await createCampaign(authContext.clerkToken, projectId, campaignConfig);

    return NextResponse.json(
      {
        success: true,
        campaign,
        message: 'Autonomous QA campaign initialized successfully.',
      },
      { status: 201 }
    );
  } catch (err: any) {
    return toAuthErrorResponse(
      err,
      'Internal server error while initializing campaign.',
      'API Campaigns POST Error'
    );
  }
}

export async function GET(req: NextRequest) {
  try {
    const { searchParams } = new URL(req.url);
    const projectId = searchParams.get('projectId');

    if (!projectId) {
      return NextResponse.json(
        { success: false, error: 'Missing required query parameter "projectId".' },
        { status: 400 }
      );
    }

    const { authContext } = await requireProjectPermission(
      req,
      projectId,
      PERMISSIONS.CAMPAIGNS_READ
    );

    const campaigns = await getProjectCampaigns(authContext.clerkToken, projectId);
    return NextResponse.json({ success: true, campaigns });
  } catch (err: any) {
    console.error('[API Campaigns GET Error]:', err);
    return NextResponse.json(
      { success: false, error: err.message || 'Failed fetching QA campaigns.' },
      { status: err.statusCode || 500 }
    );
  }
}
