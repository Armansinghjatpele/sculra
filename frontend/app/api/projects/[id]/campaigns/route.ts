import { NextRequest, NextResponse } from 'next/server';
import { requireProjectPermission, PERMISSIONS } from '@/lib/authz';
import { toAuthErrorResponse } from '@/lib/authz/route-error';
import { getProjectCampaigns } from '@/services/db';

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    const { authContext } = await requireProjectPermission(req, id, PERMISSIONS.CAMPAIGNS_READ);

    const campaigns = await getProjectCampaigns(authContext.clerkToken, id);
    return NextResponse.json({ success: true, campaigns });
  } catch (err) {
    return toAuthErrorResponse(err, 'Failed fetching project campaigns.', 'API Projects/[id]/campaigns GET Error');
  }
}
