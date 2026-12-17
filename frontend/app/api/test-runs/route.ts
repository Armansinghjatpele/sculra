import { NextRequest, NextResponse } from 'next/server';
import { requireProjectPermission, PERMISSIONS } from '@/lib/authz';
import { toAuthErrorResponse } from '@/lib/authz/route-error';
import { createTestRun, getTestRuns } from '@/services/db';
import { validateServerUrlWithDns } from '@/lib/security/url-ssrf';
import { checkUserRateLimit, rateLimitExceededResponse } from '@/lib/rate-limit';
import {
  EXECUTION_RATE_LIMITS,
  EXECUTION_CONCURRENCY_LIMITS,
  countActiveTestRunsForUser,
  concurrencyQuotaExceededResponse,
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

    // 4. Enforce user-keyed distributed rate limit & cross-project/cross-org concurrency cap
    const rateLimit = await checkUserRateLimit(
      authContext.userId,
      'test_runs_create',
      EXECUTION_RATE_LIMITS.testRunsCreate
    );
    if (!rateLimit.allowed) {
      return rateLimitExceededResponse(rateLimit, 'test run creation');
    }

    const visibleActiveRunsCount = existingRuns.filter(
      (r) => r.status === 'queued' || r.status === 'running'
    ).length;
    const totalUserActiveRuns = await countActiveTestRunsForUser(
      authContext.userId,
      visibleActiveRunsCount
    );
    if (totalUserActiveRuns >= EXECUTION_CONCURRENCY_LIMITS.maxActiveTestRunsPerUser) {
      return concurrencyQuotaExceededResponse(
        'CONCURRENT_RUN_LIMIT_EXCEEDED',
        `Concurrent execution limit reached (${totalUserActiveRuns}/${EXECUTION_CONCURRENCY_LIMITS.maxActiveTestRunsPerUser} active test runs). Wait for a run to finish or cancel one before starting another.`,
        EXECUTION_CONCURRENCY_LIMITS.maxActiveTestRunsPerUser,
        totalUserActiveRuns
      );
    }

    // 5. Create test_run record (Derived auth context: created_by and organization_id)
    const testRun = await createTestRun(authContext.clerkToken, {
      projectId,
      clerkUserId: authContext.userId,
      clerkOrgId: authContext.orgId,
      triggerType: 'manual',
    });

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
