// ==============================================================================
// Sculra Campaign Autonomous Decisions API (GET)
// (frontend/app/api/campaigns/[id]/decisions/route.ts)
// ==============================================================================

import { NextRequest, NextResponse } from 'next/server';
import { getAuthContext, requirePermission, requireProjectPermission, PERMISSIONS } from '@/lib/authz';
import { toAuthErrorResponse } from '@/lib/authz/route-error';
import { getCampaign, getCampaignAutonomousDecisions } from '@/services/db';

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

    const decisions = await getCampaignAutonomousDecisions(authContext.clerkToken, id);

    return NextResponse.json({
      success: true,
      campaignId: id,
      count: decisions.length,
      decisions,
    });
  } catch (err) {
    return toAuthErrorResponse(err, 'Failed fetching campaign decisions.', 'API Campaigns/[id]/decisions GET Error');
  }
}
