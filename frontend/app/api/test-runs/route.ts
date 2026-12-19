import { NextRequest, NextResponse } from 'next/server';
import { requireProjectPermission, PERMISSIONS } from '@/lib/authz';
import { toAuthErrorResponse } from '@/lib/authz/route-error';
import { createTestRun, getTestRuns } from '@/services/db';
import { validateServerUrlWithDns } from '@/lib/security/url-ssrf';
import { checkUserRateLimit, rateLimitExceededResponse } from '@/lib/rate-limit';
import {
  getExecutionRateLimits,
  getExecutionConcurrencyLimits,
  acquireExecutionConcurrencySlot,
  attachExecutionConcurrencySlot,
  releaseExecutionConcurrencySlot,
  concurrencyQuotaExceededResponse,
  ConcurrencySlotHandle,
} from '@/lib/execution/budgets';

export async function POST(req: NextRequest) {
  try {
    const body = await req.json().catch(() => ({}));
    const { projectId } = body;

    if (!projectId) {
      return NextResponse.json(
        { success: false, error: 'Missing required parameter "projectId".' },
        { status: 400 }
      );
    }

    // 1. Authenticate user, validate org membership & project access, and check TESTS_RUN RBAC
    const { authContext, project } = await requireProjectPermission(
      req,
      projectId,
      PERMISSIONS.TESTS_RUN
    );

    // 2. Verify project is testable
    if (project.type !== 'website' && project.type !== 'api') {
      return NextResponse.json(
        {
          success: false,
          error: `Project type "${project.type}" is not currently testable. Only website targets are supported.`,
        },
        { status: 400 }
      );
    }

    const targetUrl = project.url;
    if (!targetUrl) {
      return NextResponse.json(
        { success: false, error: 'Project does not have a configured target website URL.' },
        { status: 400 }
      );
    }

    // Validate URL against SSRF, DNS rebinding, and protocol policies
    const urlValidation = await validateServerUrlWithDns(targetUrl, {
      allowLocalhost: process.env.NODE_ENV === 'development',
    });

    if (!urlValidation.valid) {
      return NextResponse.json(
        { success: false, error: `Invalid project URL: ${urlValidation.error}` },
        { status: 400 }
      );
    }

    // 3. Duplicate Run Protection: Prevent rapid double-clicking / duplicate in-flight runs
    const existingRuns = await getTestRuns(authContext.clerkToken, authContext.orgId);
    const activeRun = existingRuns.find(
      (r) =>
        r.projectId === projectId &&
        (r.status === 'queued' || r.status === 'running')
    );

    if (activeRun) {
      return NextResponse.json(
        {
          success: true,
          testRunId: activeRun.id,
          message: 'An active test run is already queued or running for this project.',
        },
        { status: 200 }
      );
    }

    // 4. Enforce user-keyed distributed rate limit & atomic concurrency reservation
    const rateLimits = getExecutionRateLimits();
    const concurrencyLimits = getExecutionConcurrencyLimits();
    const rateLimit = await checkUserRateLimit(
      authContext.userId,
      'test_runs_create',
      rateLimits.testRunsCreate
    );
    if (!rateLimit.allowed) {
      return rateLimitExceededResponse(rateLimit, 'test run creation');
    }

    const visibleActiveRunsCount = existingRuns.filter(
      (r) => r.status === 'queued' || r.status === 'running'
    ).length;

    const slot = await acquireExecutionConcurrencySlot({
      userId: authContext.userId,
      scope: 'TEST_RUN_USER',
      limit: concurrencyLimits.maxActiveTestRunsPerUser,
      visibleActiveCount: visibleActiveRunsCount,
    });

    if (!slot.acquired) {
      return concurrencyQuotaExceededResponse(
        'CONCURRENT_RUN_LIMIT_EXCEEDED',
        `Concurrent execution limit reached (${slot.activeCount}/${concurrencyLimits.maxActiveTestRunsPerUser} active test runs). Wait for a run to finish or cancel one before starting another.`,
        concurrencyLimits.maxActiveTestRunsPerUser,
        slot.activeCount
      );
    }

    // 5. Create test_run record cleanly inside atomic reservation lifecycle
    let testRun: { id: string; status: string };
    try {
      testRun = await createTestRun(authContext.clerkToken, {
        projectId,
        clerkUserId: authContext.userId,
        clerkOrgId: authContext.orgId,
        triggerType: 'manual',
      });
      await attachExecutionConcurrencySlot(slot, testRun.id);
    } catch (createErr) {
      await releaseExecutionConcurrencySlot(slot);
      throw createErr;
    }

    // Keep unused import type satisfied across build configs
    void (null as ConcurrencySlotHandle | null);

    // 5. Return test run ID immediately to client without blocking
    return NextResponse.json(
      {
        success: true,
        testRunId: testRun.id,
        status: testRun.status,
      },
      { status: 201 }
    );

  } catch (err) {
    return toAuthErrorResponse(err, 'Internal error creating test run', 'API /api/test-runs Exception');
  }
}
