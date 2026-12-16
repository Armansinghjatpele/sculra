import { NextRequest, NextResponse } from 'next/server';
import { getAuthContext, requirePermission, requireProjectPermission, PERMISSIONS } from '@/lib/authz';
import { toAuthErrorResponse } from '@/lib/authz/route-error';
import { getCampaign } from '@/services/db';

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const authContext = await getAuthContext(req);
    requirePermission(authContext, PERMISSIONS.CAMPAIGNS_READ);

    const { id } = await params;
    if (!id) {
      return NextResponse.json(
        { success: false, error: 'Missing campaign id parameter.' },
        { status: 400 }
      );
    }

    const campaign = await getCampaign(authContext.clerkToken, id);
    if (!campaign) {
      return NextResponse.json(
        { success: false, error: 'Campaign not found or access denied.' },
        { status: 404 }
      );
    }

    await requireProjectPermission(req, campaign.projectId, PERMISSIONS.CAMPAIGNS_READ);

    return NextResponse.json({ success: true, campaign });
  } catch (err) {
    return toAuthErrorResponse(err, 'Failed fetching campaign details.', 'API Campaigns/[id] GET Error');
  }
}
