import { NextRequest, NextResponse } from 'next/server';
import { getAuthContext, requirePermission, PERMISSIONS } from '@/lib/authz';
import { toAuthErrorResponse } from '@/lib/authz/route-error';
import { getProjects, createProject, createProjectSource } from '@/services/db';
import { validateServerUrlWithDns } from '@/lib/security/url-ssrf';

export async function GET(req: NextRequest) {
  try {
    const authContext = await getAuthContext(req);
    requirePermission(authContext, PERMISSIONS.PROJECTS_READ);

    const projects = await getProjects(authContext.clerkToken, authContext.orgId);
    return NextResponse.json({ success: true, projects });
  } catch (err) {
    return toAuthErrorResponse(err, 'Failed fetching projects.', 'API Projects GET Error');
  }
}

export async function POST(req: NextRequest) {
  try {
    const authContext = await getAuthContext(req);
    requirePermission(authContext, PERMISSIONS.PROJECTS_CREATE);

    const body = await req.json().catch(() => ({}));
    const { name, type, url, repoUrl, environment, branch } = body;

    if (!name || typeof name !== 'string' || !name.trim()) {
      return NextResponse.json({ success: false, error: 'Project name is required.' }, { status: 400 });
    }

    const targetType = (type || 'website').toLowerCase();
    const validTypes = ['website', 'github', 'zip', 'desktop', 'api'];
    if (!validTypes.includes(targetType)) {
      return NextResponse.json({
        success: false,
        error: `Invalid project source type "${targetType}". Supported types: website, github, api.`,
      }, { status: 400 });
    }

    // SSRF & URL validation for website / API (including DNS rebinding check)
    if (targetType === 'website' || targetType === 'api') {
      const targetUrl = typeof url === 'string' ? url.trim() : '';
      if (!targetUrl) {
        return NextResponse.json({ success: false, error: 'Target URL is required for website/api projects.' }, { status: 400 });
      }

      const urlValidation = await validateServerUrlWithDns(targetUrl, {
        allowLocalhost: process.env.NODE_ENV === 'development',
      });

      if (!urlValidation.valid) {
        return NextResponse.json({
          success: false,
          error: `Invalid target URL: ${urlValidation.error}`,
        }, { status: 400 });
      }
    }

    // GitHub repository URL validation
    if (targetType === 'github') {
      const gitHubUrl = typeof (repoUrl || url) === 'string' ? (repoUrl || url).trim() : '';
      if (!gitHubUrl) {
        return NextResponse.json({ success: false, error: 'GitHub repository URL is required.' }, { status: 400 });
      }

      const gitHubRegex = /^(https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+|git@github\.com:[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\.git)$/;
      if (!gitHubRegex.test(gitHubUrl)) {
        return NextResponse.json({
          success: false,
          error: 'Must be a valid GitHub repository URL (e.g. https://github.com/company/project).',
        }, { status: 400 });
      }
    }

    const targetBranch = typeof branch === 'string' && branch.trim() ? branch.trim() : undefined;
    const targetEnv = typeof environment === 'string' && environment.trim() ? environment.trim() : undefined;

    const project = await createProject(authContext.clerkToken, {
      name: name.trim(),
      type: targetType as any,
      url: targetType === 'website' || targetType === 'api' ? url?.trim() : undefined,
      repoUrl: targetType === 'github' ? (repoUrl || url)?.trim() : undefined,
      clerkOrgId: authContext.orgId,
      clerkUserId: authContext.userId,
      environment: targetEnv,
      branch: targetBranch,
    });

    // Also register the project source record with honest status
    try {
      await createProjectSource(authContext.clerkToken, {
        projectId: project.id,
        type: targetType.toUpperCase() as any,
        locator: targetType === 'github' ? (repoUrl || url)?.trim() : url?.trim(),
        branch: targetBranch,
        environment: targetEnv,
        status: targetType === 'website' || targetType === 'api' ? 'AVAILABLE' : 'CONFIGURED',
      });
    } catch (srcErr) {
      console.warn('[ProjectSource registration warning]:', srcErr);
    }

    return NextResponse.json({
      success: true,
      project,
    }, { status: 201 });

  } catch (err) {
    return toAuthErrorResponse(err, 'Internal error creating project.', 'API Projects POST Error');
  }
}
