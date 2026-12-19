import { NextRequest, NextResponse } from 'next/server';
import { getAuthContext, requirePermission, PERMISSIONS } from '@/lib/authz';
import { toAuthErrorResponse } from '@/lib/authz/route-error';
import { getCampaign, getProject, getProjectCampaigns } from '@/services/db';
import { getSupabaseUserClient } from '@/lib/supabase';
import { checkUserRateLimit, rateLimitExceededResponse } from '@/lib/rate-limit';
import {
  getExecutionRateLimits,
  getExecutionConcurrencyLimits,
  acquireExecutionConcurrencySlot,
  attachExecutionConcurrencySlot,
  releaseExecutionConcurrencySlot,
  concurrencyQuotaExceededResponse,
} from '@/lib/execution/budgets';

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const authContext = await getAuthContext(req);
    requirePermission(authContext, PERMISSIONS.CAMPAIGNS_START);

    const { id } = await params;
    const campaign = await getCampaign(authContext.clerkToken, id);
    if (!campaign) {
      return NextResponse.json(
        { success: false, error: 'Campaign not found or access denied.' },
        { status: 404 }
      );
    }

    // Verify project multi-tenant access (IDOR defense)
    const project = await getProject(authContext.clerkToken, campaign.projectId);
    if (!project) {
      return NextResponse.json(
        { success: false, error: 'Campaign not found or access denied.' },
        { status: 404 }
      );
    }

    if (campaign.status === 'RUNNING' || (campaign.status as string) === 'QUEUED') {
      return NextResponse.json(
        { success: false, error: 'Campaign is already queued or running.' },
        { status: 400 }
      );
    }

    const rateLimits = getExecutionRateLimits();
    const concurrencyLimits = getExecutionConcurrencyLimits();
    const rateLimit = await checkUserRateLimit(
      authContext.userId,
      'campaigns_start',
      rateLimits.campaignsStart
    );
    if (!rateLimit.allowed) {
      return rateLimitExceededResponse(rateLimit, 'campaign execution start');
    }

    const projectCampaigns =
      typeof getProjectCampaigns === 'function'
        ? await getProjectCampaigns(authContext.clerkToken, campaign.projectId)
        : [];
    const activeProjectCampaigns = (projectCampaigns || []).filter(
      (c: any) => c.id !== id && (c.status === 'QUEUED' || c.status === 'PLANNING' || c.status === 'RUNNING')
    ).length;

    const slot = await acquireExecutionConcurrencySlot({
      userId: authContext.userId,
      scope: 'CAMPAIGN_USER',
      limit: concurrencyLimits.maxActiveCampaignsPerUser,
      visibleActiveCount: activeProjectCampaigns,
    });
    if (!slot.acquired) {
      return concurrencyQuotaExceededResponse(
        'CONCURRENT_CAMPAIGN_LIMIT_EXCEEDED',
        `Concurrent campaign limit reached (${slot.activeCount}/${concurrencyLimits.maxActiveCampaignsPerUser} active campaigns).`,
        concurrencyLimits.maxActiveCampaignsPerUser,
        slot.activeCount
      );
    }

    const supabase = getSupabaseUserClient(authContext.clerkToken);
    const { error: updateError } = await supabase
      .from('qa_campaigns')
      .update({
        status: 'QUEUED',
        started_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      })
      .eq('id', id);

    if (updateError) {
      await releaseExecutionConcurrencySlot(slot);
      console.warn('[Supabase update campaign start]:', updateError.message);
      return NextResponse.json(
        { success: false, error: `Failed to queue campaign execution: ${updateError.message}` },
        { status: 500 }
      );
    }

    await attachExecutionConcurrencySlot(slot, id);

    return NextResponse.json({
      success: true,
      message: 'Campaign execution queued successfully.',
    });
  } catch (err: any) {
    return toAuthErrorResponse(
      err,
      'Failed starting campaign execution.',
      'API Campaigns/[id]/start POST Error'
    );
  }
}
