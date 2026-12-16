// ==============================================================================
// Sculra Campaign Autonomous Timeline API (GET)
// (frontend/app/api/campaigns/[id]/timeline/route.ts)
// ==============================================================================

import { NextRequest, NextResponse } from 'next/server';
import { getAuthContext, requirePermission, requireProjectPermission, PERMISSIONS } from '@/lib/authz';
import { toAuthErrorResponse } from '@/lib/authz/route-error';
import { getCampaign, getCampaignAutonomousTimeline } from '@/services/db';

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const authContext = await getAuthContext(req);
    requirePermission(authContext, PERMISSIONS.CAMPAIGNS_READ);

    const { id } = await params;
    const campaign = await getCampaign(authContext.clerkToken, id);
    if (!campaign) {
      return NextResponse.json(
        { success: false, error: 'Campaign not found or access denied.' },
        { status: 404 }
      );
    }

    await requireProjectPermission(req, campaign.projectId, PERMISSIONS.CAMPAIGNS_READ);

    const timeline = await getCampaignAutonomousTimeline(authContext.clerkToken, id);

    return NextResponse.json({
      success: true,
      campaignId: id,
      count: timeline.length,
      timeline,
    });
  } catch (err) {
    return toAuthErrorResponse(err, 'Failed fetching campaign timeline.', 'API Campaigns/[id]/timeline GET Error');
  }
}
