import { NextRequest, NextResponse } from 'next/server';
import { getAuthContext, requirePermission, requireProjectPermission, PERMISSIONS } from '@/lib/authz';
import { toAuthErrorResponse } from '@/lib/authz/route-error';
import { getCampaign, getCampaignTasks } from '@/services/db';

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

    const tasks = await getCampaignTasks(authContext.clerkToken, id);

    return NextResponse.json({
      success: true,
      campaignId: id,
      status: campaign.status,
      currentStage: campaign.currentStage,
      overallScore: campaign.overallScore,
      releaseVerdict: campaign.releaseVerdict,
      progress: campaign.progressSnapshot,
      budget: campaign.budgetStatus,
      tasksCount: tasks.length,
      tasksCompleted: tasks.filter((t) => t.status === 'COMPLETED').length,
      tasksRunning: tasks.filter((t) => t.status === 'RUNNING').length,
      tasksFailed: tasks.filter((t) => t.status === 'FAILED').length,
    });
  } catch (err) {
    return toAuthErrorResponse(err, 'Failed fetching campaign progress.', 'API Campaigns/[id]/progress GET Error');
  }
}
