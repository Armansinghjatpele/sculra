// ==============================================================================
// Sculra Test Worker Job Executor (worker/src/executor.ts)
// ==============================================================================
// Orchestrates test job execution: updates DB states, invokes Playwright runner,
// saves evidence rows, and reports final status.

import { SupabaseClient } from '@supabase/supabase-js';
import { createConfiguredSupabaseClient } from './config';
import { BrowserRunner } from './runner';
import { SupabaseEvidenceStorage, IEvidenceStorage, LocalEvidenceStorage } from './storage';
import { WorkerLogger } from './logger';
import { CancellationToken } from './types';
import { IssueManager } from './issues';
import {
  DeterministicReleaseScorer,
  ReleaseAnalyzer,
  ReleaseReportGenerator,
  ReleaseAssessment,
} from './release';
import { createAIQAProvider, AIQABudgetTracker } from './ai-qa';
import {
  HistoricalAnalyzer,
  RunNormalizer,
  HistoricalEvidenceFormatter,
  HistoricalRun,
} from './history';
import { CampaignExecutor, CampaignSummary } from './campaign';

export interface ExecutorConfig {
  supabaseUrl?: string;
  supabaseServiceKey?: string;
  supabaseClient?: SupabaseClient;
  storage?: IEvidenceStorage;
}

export class JobExecutor {
  private supabase: SupabaseClient | null = null;
  private storage: IEvidenceStorage;

  constructor(config: ExecutorConfig = {}) {
    this.supabase = createConfiguredSupabaseClient({
      supabaseUrl: config.supabaseUrl,
      supabaseServiceKey: config.supabaseServiceKey,
      supabaseClient: config.supabaseClient,
    });

    if (config.storage) {
      this.storage = config.storage;
    } else if (this.supabase) {
      this.storage = new SupabaseEvidenceStorage(this.supabase);
    } else {
      this.storage = new LocalEvidenceStorage();
    }
  }

  async executeTestRun(
    testRunId: string,
    cancellationToken?: CancellationToken
  ): Promise<{
    success: boolean;
    status: string;
    error?: string;
    releaseScore?: number;
    releaseVerdict?: string;
    evidenceStatus?: 'COMPLETE' | 'DEGRADED' | 'FAILED' | 'NONE';
    evidenceUploadFailedCount?: number;
    evidenceDbFailedCount?: number;
  }> {
    const logger = new WorkerLogger(testRunId);
    logger.log('job_execution_initiated');

    if (!this.supabase) {
      logger.error('supabase_client_missing', 'Supabase credentials are not configured.');
      return { success: false, status: 'failed', error: 'Database client not configured' };
    }

    // 1. Fetch Test Run & Project details
    const { data: testRun, error: trError } = await this.supabase
      .from('test_runs')
      .select('*, projects(*)')
      .eq('id', testRunId)
      .single();

    if (trError || !testRun) {
      logger.error('test_run_fetch_failed', trError?.message || 'Test run not found');
      return { success: false, status: 'failed', error: 'Test run record not found' };
    }

    const project = testRun.projects;
    if (!project) {
      logger.error('project_not_found', 'Associated project record is missing.');
      await this.updateTestRunState(testRunId, 'failed', {
        completed_at: new Date().toISOString(),
      });
      return { success: false, status: 'failed', error: 'Project record not found' };
    }

    // 2. Validate Project Source Type
    if (project.source_type !== 'website' && project.source_type !== 'api') {
      logger.error('unsupported_source_type', `Source type "${project.source_type}" is not supported for automated testing.`);
      await this.updateTestRunState(testRunId, 'failed', {
        completed_at: new Date().toISOString(),
      });
      return {
        success: false,
        status: 'failed',
        error: `Only "website" and "api" projects can be automated (got ${project.source_type}).`,
      };
    }

    const targetUrl = project.source_url || project.url;
    if (!targetUrl) {
      logger.error('missing_target_url', 'Project does not have a source_url configured.');
      await this.updateTestRunState(testRunId, 'failed', {
        completed_at: new Date().toISOString(),
      });
      return { success: false, status: 'failed', error: 'Target URL is missing.' };
    }

    // 3. Mark Test Run as RUNNING
    const startedAt = new Date().toISOString();
    await this.updateTestRunState(testRunId, 'running', {
      started_at: startedAt,
    });
    logger.log('test_run_state_updated_to_running');

    // 4. Execute Browser Test Runner with run-wide shared AI budget tracker
    const runAiBudgetTracker = new AIQABudgetTracker();
    const runner = new BrowserRunner(testRunId, project.id, {
      aiBudgetTracker: runAiBudgetTracker,
    });
    const result = await runner.run(targetUrl, cancellationToken);

    // 5. Persist Evidence Records
    const completedAt = new Date().toISOString();
    let attemptedScreenshots = 0;
    let evidenceUploadSucceededCount = 0;
    let evidenceUploadFailedCount = 0;
    let evidenceDbFailedCount = 0;
    let evidenceCancelled = false;

    try {
      // 5a. Save Screenshots into private `test-evidence` bucket with tenant/project scoping
      const maxScreenshots = Math.max(
        1,
        Math.floor(Number(process.env.SCULRA_MAX_SCREENSHOTS_PER_RUN || 100))
      );
      const boundedScreenshots = result.screenshots.slice(0, maxScreenshots);
      attemptedScreenshots = boundedScreenshots.length;
      if (result.screenshots.length > maxScreenshots) {
        logger.warn('screenshot_evidence_capped', {
          captured: result.screenshots.length,
          maxAllowed: maxScreenshots,
        });
      }

      for (let i = 0; i < boundedScreenshots.length; i++) {
        if (cancellationToken?.isCancelled) {
          evidenceCancelled = true;
          logger.warn('screenshot_evidence_upload_aborted_cancelled', {
            uploadedSoFar: evidenceUploadSucceededCount,
            skippedCount: boundedScreenshots.length - i,
          });
          break;
        }

        const item = boundedScreenshots[i];
        try {
          const upload = await this.storage.uploadScreenshot(
            testRunId,
            `screenshot_${i + 1}.png`,
            item.buffer,
            item.mimeType,
            {
              organizationId: project.organization_id ?? null,
              projectId: project.id,
            }
          );

          const binaryUploaded = upload.uploaded !== false;
          if (!binaryUploaded) {
            evidenceUploadFailedCount++;
            logger.warn('screenshot_evidence_upload_degraded', {
              index: i + 1,
              storagePath: upload.storagePath,
              error: upload.error || 'Storage binary upload failed',
            });
          } else {
            evidenceUploadSucceededCount++;
          }

          const persistedMessage = !binaryUploaded
            ? upload.publicUrl || 'Screenshot capture recorded; binary upload unavailable.'
            : 'Stored in private test-evidence storage';

          const insertRes = await this.supabase.from('test_evidence').insert({
            test_run_id: testRunId,
            project_id: project.id,
            type: 'screenshot',
            title: item.title || `Viewport Capture ${i + 1}`,
            url: result.finalUrl || targetUrl,
            storage_path: upload.storagePath,
            message: persistedMessage,
            metadata: {
              width: 1280,
              height: 720,
              bucket: upload.bucket || 'test-evidence',
              mimeType: item.mimeType || 'image/png',
              sizeBytes: item.buffer.byteLength,
              uploaded: binaryUploaded,
            },
          });
          if (insertRes?.error) {
            evidenceDbFailedCount++;
            logger.warn('screenshot_evidence_db_insert_failed', {
              index: i + 1,
              error: insertRes.error.message,
            });
          }
        } catch (uploadErr: any) {
          evidenceUploadFailedCount++;
          logger.warn('screenshot_evidence_upload_rejected', {
            index: i + 1,
            error: uploadErr?.message || 'Evidence validation failed',
          });
        }
      }

      if (evidenceUploadFailedCount > 0 || evidenceDbFailedCount > 0) {
        try {
          await this.supabase.from('test_evidence').insert({
            test_run_id: testRunId,
            project_id: project.id,
            type: 'observation',
            title: 'Evidence Persistence Degraded',
            url: result.finalUrl || targetUrl,
            message: `${evidenceUploadFailedCount} screenshot upload(s) and ${evidenceDbFailedCount} evidence metadata insert(s) failed; test verdict remains independent of evidence storage availability.`,
            metadata: {
              attemptedScreenshots,
              evidenceUploadSucceededCount,
              evidenceUploadFailedCount,
              evidenceDbFailedCount,
              evidenceCancelled,
            },
          });
        } catch {
          // Do not mask the primary test outcome if observation insert fails
        }
      }

      // 5b. Save Console Errors
      for (const err of result.consoleErrors) {
        await this.supabase.from('test_evidence').insert({
          test_run_id: testRunId,
          project_id: project.id,
          type: 'console_error',
          title: 'Browser Console Error',
          url: err.url || targetUrl,
          message: err.message,
          metadata: {
            location: err.location,
            timestamp: err.timestamp,
          },
        });
      }

      // 5c. Save Network Errors
      for (const net of result.networkErrors) {
        await this.supabase.from('test_evidence').insert({
          test_run_id: testRunId,
          project_id: project.id,
          type: 'network_error',
          title: `Network Failure (${net.method} ${net.status || 'Failed'})`,
          url: net.url,
          message: net.errorText || 'Request failed',
          metadata: {
            method: net.method,
            status: net.status,
            resourceType: net.resourceType,
            timestamp: net.timestamp,
          },
        });
      }

      // 5d. Save Navigation Snapshot
      await this.supabase.from('test_evidence').insert({
        test_run_id: testRunId,
        project_id: project.id,
        type: 'navigation',
        title: 'Initial Page Navigation',
        url: result.finalUrl || targetUrl,
        message: result.pageTitle || 'Navigation Completed',
        metadata: {
          targetUrl,
          finalUrl: result.finalUrl,
          pageTitle: result.pageTitle,
          statusCode: result.statusCode,
          durationMs: result.durationMs,
        },
      });

      // 5e. Save Application Discovery Map
      if (result.applicationMap) {
        await this.supabase.from('test_evidence').insert({
          test_run_id: testRunId,
          project_id: project.id,
          type: 'application_map',
          title: `Application Discovery Map (${result.applicationMap.totalPages} Pages Mapped)`,
          url: result.applicationMap.startUrl,
          message: `Discovered ${result.applicationMap.totalPages} pages, ${result.applicationMap.totalForms} forms, ${result.applicationMap.totalButtons} buttons, and ${result.applicationMap.totalLinks} links.`,
          metadata: {
            applicationMap: result.applicationMap,
          },
        });
      }

      // 5f. Save User Journey Results
      if (result.journeyResults && result.journeyResults.length > 0) {
        for (const jRes of result.journeyResults) {
          await this.supabase.from('test_evidence').insert({
            test_run_id: testRunId,
            project_id: project.id,
            type: 'journey_result',
            title: `User Journey: ${jRes.name}`,
            url: result.finalUrl || targetUrl,
            message: `Journey [${jRes.status}] - ${jRes.actionsPassed} passed, ${jRes.actionsFailed} failed, ${jRes.actionsSkipped} skipped across ${jRes.steps.length} steps.`,
            metadata: {
              journeyResult: jRes,
            },
          });
        }
      }

      // 5g. Save Visual & Responsive QA Evidence
      if (result.visualResult) {
        // Visual Comparisons
        for (const comp of result.visualResult.comparisons) {
          await this.supabase.from('test_evidence').insert({
            test_run_id: testRunId,
            project_id: project.id,
            type: 'visual_comparison',
            title: `Visual Comparison: ${comp.viewport.name.toUpperCase()} (${comp.status})`,
            url: comp.pageUrl,
            message: `Visual diff ratio: ${(comp.pixelDifferenceRatio * 100).toFixed(2)}% (${comp.changedPixelCount} px changed) - Status: ${comp.status}`,
            metadata: {
              comparison: comp,
            },
          });
        }

        // Responsive Observations
        for (const obs of result.visualResult.observations) {
          await this.supabase.from('test_evidence').insert({
            test_run_id: testRunId,
            project_id: project.id,
            type: 'responsive_observation',
            title: `Responsive QA: ${obs.type} on ${obs.viewport.name}`,
            url: obs.pageUrl,
            message: obs.description,
            metadata: {
              observation: obs,
            },
          });
        }
      }

      // 5h. Persist Deterministic Bug Observations & Issues
      if (result.bugObservations && result.bugObservations.length > 0) {
        const issueManager = new IssueManager(logger);
        await issueManager.persistBugs(
          this.supabase,
          result.bugObservations,
          testRunId,
          project.id,
          project.organization_id
        );
      }

      // 5i. Persist AI QA Plans & Results
      if (result.aiQaPlans && result.aiQaPlans.length > 0) {
        for (const plan of result.aiQaPlans) {
          await this.supabase.from('test_evidence').insert({
            test_run_id: testRunId,
            project_id: project.id,
            type: 'ai_qa_plan',
            title: `AI QA Plan (Iter ${plan.iteration}) - ${plan.priority.toUpperCase()}`,
            url: result.finalUrl || targetUrl,
            message: plan.reasoningSummary,
            metadata: {
              plan,
            },
          });
        }
      }

      if (result.aiQaResults && result.aiQaResults.length > 0) {
        for (const res of result.aiQaResults) {
          await this.supabase.from('test_evidence').insert({
            test_run_id: testRunId,
            project_id: project.id,
            type: 'ai_qa_result',
            title: `AI QA Result (Iter ${res.iteration}) - ${res.stopReason}`,
            url: result.finalUrl || targetUrl,
            message: `Iteration ${res.iteration} (${res.provider}/${res.model}): ${res.approvedActions.length} approved, ${res.rejectedActions.length} rejected, ${res.issuesIdentified.length} issues identified.`,
            metadata: {
              result: res,
            },
          });
        }
      }

      // 5j. Persist AI QA State Summary
      if (result.aiQaStateSummary) {
        const summary = result.aiQaStateSummary;
        await this.supabase.from('test_evidence').insert({
          test_run_id: testRunId,
          project_id: project.id,
          type: 'ai_qa_state_summary',
          title: `Adaptive AI QA State Summary (Iter ${summary.iteration})`,
          url: result.finalUrl || targetUrl,
          message: `Coverage: ${summary.coverage.pages.visited}/${summary.coverage.pages.discovered} pages, ${summary.coverage.forms.exercised}/${summary.coverage.forms.discovered} forms, ${summary.coverage.buttons.exercised}/${summary.coverage.buttons.discovered} buttons. Hypotheses: ${summary.coverage.hypotheses.confirmed} confirmed, ${summary.coverage.hypotheses.disproven} disproven.`,
          metadata: {
            stateSummary: summary,
          },
        });
      }

      // 5k. Persist AI QA Stop Summary
      if (result.aiQaResults && result.aiQaResults.length > 0) {
        const lastResult = result.aiQaResults[result.aiQaResults.length - 1];
        await this.supabase.from('test_evidence').insert({
          test_run_id: testRunId,
          project_id: project.id,
          type: 'ai_qa_stop',
          title: `AI QA Execution Stopped: ${lastResult.stopReason}`,
          url: result.finalUrl || targetUrl,
          message: `Orchestration concluded after ${result.aiQaResults.length} iterations with reason: ${lastResult.stopReason}.`,
          metadata: {
            stopReason: lastResult.stopReason,
            totalIterations: result.aiQaResults.length,
            provider: lastResult.provider,
            model: lastResult.model,
          },
        });
      }

      // 5l. Persist Strategy Decisions
      if (result.strategyDecisions && result.strategyDecisions.length > 0) {
        for (const decision of result.strategyDecisions) {
          await this.supabase.from('test_evidence').insert({
            test_run_id: testRunId,
            project_id: project.id,
            type: 'strategy_decision',
            title: `AI Test Strategy (Iter ${decision.iteration}) — ${decision.mode}`,
            url: result.finalUrl || targetUrl,
            message: `Strategy Mode: ${decision.mode}. Selected ${decision.selectedTargets.length} target(s). Fallback: ${decision.isFallback ? 'Yes' : 'No'}. ${decision.aiRecommendation?.strategyRationale || ''}`,
            metadata: {
              decision,
              mode: decision.mode,
              iteration: decision.iteration,
              selectedTargets: decision.selectedTargets,
              isFallback: decision.isFallback,
            },
          });
        }
      }

      // 5m. Persist AI Product Understanding & Workflow Discovery Evidence
      if (result.productModel) {
        const pm = result.productModel;
        await this.supabase.from('test_evidence').insert({
          test_run_id: testRunId,
          project_id: project.id,
          type: 'product_model',
          title: `AI Product Model — ${pm.applicationProfile.primaryType} (${pm.features.length} features, ${pm.workflows.length} workflows)`,
          url: result.finalUrl || targetUrl,
          message: `Identified as "${pm.applicationProfile.primaryType}" with ${pm.features.length} feature capabilities, ${pm.workflows.length} workflows (${pm.coverage.highCriticalityWorkflowsTotal} high/critical), ${pm.roles.length} roles. Workflow Coverage: ${(pm.coverage.workflowCoverageRatio * 100).toFixed(0)}%.`,
          metadata: {
            productModel: pm,
            applicationProfile: pm.applicationProfile,
            coverage: pm.coverage,
            featuresCount: pm.features.length,
            workflowsCount: pm.workflows.length,
            rolesCount: pm.roles.length,
          },
        });

        // Persist individual high-criticality workflows
        for (const wf of pm.workflows) {
          await this.supabase.from('test_evidence').insert({
            test_run_id: testRunId,
            project_id: project.id,
            type: 'product_workflow',
            title: `Product Workflow: ${wf.name} [${wf.criticality.level}] (${wf.executionStatus})`,
            url: wf.entryPoint || result.finalUrl || targetUrl,
            message: `Goal: ${wf.goal}. Role: ${wf.roleName || 'User'}. Steps: ${wf.steps.length}. Status: ${wf.executionStatus}. Criticality Score: ${wf.criticality.score}/100.`,
            metadata: {
              workflow: wf,
              criticality: wf.criticality,
              steps: wf.steps,
              executionStatus: wf.executionStatus,
            },
          });
        }
      }

      // 5n. Persist Authenticated Sessions & Role Context Evidence
      if (result.authenticatedSessions && result.authenticatedSessions.length > 0) {
        for (const session of result.authenticatedSessions) {
          await this.supabase.from('test_evidence').insert({
            test_run_id: testRunId,
            project_id: project.id,
            type: 'authenticated_session',
            title: `Authenticated Session: ${session.role} [${session.outcome}]`,
            url: session.finalUrl || targetUrl,
            message: `Identity "${session.identityId}" (${session.role}): ${session.outcome}. Discovered ${session.discoveredPagesCount || 0} authenticated page(s).`,
            metadata: {
              identityId: session.identityId,
              role: session.role,
              outcome: session.outcome,
              authenticated: session.authenticated,
              authenticatedAt: session.authenticatedAt,
              discoveredPagesCount: session.discoveredPagesCount,
              telemetryEvidence: session.telemetryEvidence,
            },
          });
        }
      }

      if (result.roleContexts && result.roleContexts.length > 0) {
        for (const roleCtx of result.roleContexts) {
          await this.supabase.from('test_evidence').insert({
            test_run_id: testRunId,
            project_id: project.id,
            type: 'role_context',
            title: `Role Context: ${roleCtx.roleName}`,
            url: targetUrl,
            message: `Role "${roleCtx.roleName}" (${roleCtx.roleId}): ${roleCtx.capabilities.length} capabilities, ${roleCtx.discoveredPageUrls.length} pages mapped.`,
            metadata: {
              roleContext: roleCtx,
            },
          });
        }
      }

      // 5o. Persist Authorization Checks & Security Findings
      if (result.authorizationResults && result.authorizationResults.length > 0) {
        for (const authRes of result.authorizationResults) {
          await this.supabase.from('test_evidence').insert({
            test_run_id: testRunId,
            project_id: project.id,
            type: authRes.isUnauthorizedAccess ? 'unauthorized_access' : 'authorization_check',
            title: authRes.isUnauthorizedAccess
              ? `SECURITY VIOLATION: Unauthorized Access (${authRes.role} -> ${authRes.path})`
              : `Authorization Check: ${authRes.role} -> ${authRes.path} [${authRes.status}]`,
            url: authRes.finalUrl || targetUrl,
            message: `Expected: ${authRes.expectedAccess}, Observed: ${authRes.observedAccess} (${authRes.denialReason || `HTTP ${authRes.statusCode || '200'}`}). Status: ${authRes.status}.`,
            metadata: {
              authorizationCheck: authRes,
            },
          });
        }
      }

      // 5p. Persist Role Differences
      if (result.roleComparisons && result.roleComparisons.length > 0) {
        for (const comp of result.roleComparisons) {
          await this.supabase.from('test_evidence').insert({
            test_run_id: testRunId,
            project_id: project.id,
            type: 'role_difference',
            title: `Role Surface Comparison: ${comp.roleA} vs ${comp.roleB}`,
            url: targetUrl,
            message: comp.comparisonSummary,
            metadata: {
              comparison: comp,
            },
          });
        }
      }

      // 5q. Persist API QA Evidence (Endpoints, Coverage, Results)
      if (result.apiEndpoints && result.apiEndpoints.length > 0) {
        for (const ep of result.apiEndpoints) {
          await this.supabase.from('test_evidence').insert({
            test_run_id: testRunId,
            project_id: project.id,
            type: 'api_endpoint',
            title: `API Endpoint: ${ep.method} ${ep.path}`,
            url: ep.url || targetUrl,
            message: `Source: ${ep.source}. Requires Safe Config: ${ep.requiresExplicitSafeConfig ? 'Yes' : 'No'}. Params: ${ep.parameters?.length || 0}.`,
            metadata: {
              endpoint: ep,
            },
          });
        }
      }

      if (result.apiCoverage) {
        await this.supabase.from('test_evidence').insert({
          test_run_id: testRunId,
          project_id: project.id,
          type: 'api_coverage_summary',
          title: `API Coverage: ${result.apiCoverage.endpointsTested}/${result.apiCoverage.endpointsDiscovered} (${(result.apiCoverage.coverageRatio * 100).toFixed(0)}%)`,
          url: targetUrl,
          message: `Tested ${result.apiCoverage.endpointsTested} of ${result.apiCoverage.endpointsDiscovered} discovered API endpoints. Failed: ${result.apiCoverage.failedEndpoints}.`,
          metadata: {
            coverage: result.apiCoverage,
          },
        });
      }

      if (result.apiTestResults && result.apiTestResults.length > 0) {
        for (const res of result.apiTestResults) {
          await this.supabase.from('test_evidence').insert({
            test_run_id: testRunId,
            project_id: project.id,
            type: res.status === 'FAILED' ? 'api_failure' : 'api_response',
            title: `API Test: ${res.method} ${res.url} [${res.status}]`,
            url: res.url,
            message: `Status: HTTP ${res.observation?.status || 0} (${res.observation?.statusText || 'N/A'}) in ${res.durationMs}ms. ${res.errorMessage || ''}`,
            metadata: {
              testResult: res,
              observation: res.observation,
            },
          });
        }
      }

      // 5r. Persist Security QA Evidence (Findings & Summary)
      if (result.securityResult) {
        const sec = result.securityResult;
        await this.supabase.from('test_evidence').insert({
          test_run_id: testRunId,
          project_id: project.id,
          type: 'security_summary',
          title: `Security QA Summary: ${sec.findings.length} finding(s) [${sec.coverage.criticalFindings} critical, ${sec.coverage.highFindings} high]`,
          url: targetUrl,
          message: `Executed ${sec.coverage.checksExecuted} deterministic security checks across ${sec.coverage.targetsDiscovered} targets. Found ${sec.coverage.criticalFindings} critical, ${sec.coverage.highFindings} high, ${sec.coverage.mediumFindings} medium security weaknesses.`,
          metadata: {
            coverage: sec.coverage,
            findingsCount: sec.findings.length,
          },
        });

        // Persist individual security findings
        for (const finding of sec.findings) {
          await this.supabase.from('test_evidence').insert({
            test_run_id: testRunId,
            project_id: project.id,
            type: 'security_finding',
            title: `[${finding.severity.toUpperCase()}] Security Finding: ${finding.title}`,
            url: finding.targetUrl || targetUrl,
            message: `${finding.description} Remediation: ${finding.remediation || 'N/A'}`,
            metadata: {
              finding,
              type: finding.type,
              severity: finding.severity,
              confidence: finding.confidence,
              remediation: finding.remediation,
              evidence: finding.evidence,
            },
          });
        }
      }

      // 5s. Persist Performance & Reliability QA Evidence (Findings & Summary)
      if (result.performanceResult) {
        const perf = result.performanceResult;
        await this.supabase.from('test_evidence').insert({
          test_run_id: testRunId,
          project_id: project.id,
          type: 'performance_summary',
          title: `Performance QA Summary: ${perf.findings.length} finding(s) [${perf.coverage.criticalFindings} critical, ${perf.coverage.highFindings} high]`,
          url: targetUrl,
          message: `Executed ${perf.coverage.totalMeasurements} performance audits across ${perf.coverage.targetsDiscovered} targets. Found ${perf.coverage.criticalFindings} critical, ${perf.coverage.highFindings} high, ${perf.coverage.mediumFindings} medium performance/reliability issues.`,
          metadata: {
            coverage: perf.coverage,
            findingsCount: perf.findings.length,
            regressionsCount: perf.coverage.regressionsCount,
            navigationsCount: perf.navigations.length,
            webVitalsCount: perf.webVitals.length,
            resourcesCount: perf.resources.length,
            actionsCount: perf.actions.length,
            reliabilityCount: perf.reliability.length,
          },
        });

        // Persist individual performance findings
        for (const finding of perf.findings) {
          await this.supabase.from('test_evidence').insert({
            test_run_id: testRunId,
            project_id: project.id,
            type: 'performance_finding',
            title: `[${finding.severity.toUpperCase()}] Performance: ${finding.title}`,
            url: finding.targetUrl || targetUrl,
            message: `${finding.description} Remediation: ${finding.remediationRecommendation || 'N/A'}`,
            metadata: {
              finding,
              type: finding.type,
              severity: finding.severity,
              confidence: finding.confidence,
              remediation: finding.remediationRecommendation,
              baselineComparison: finding.baselineComparison,
              evidence: finding.evidence,
            },
          });
        }
      }

      // 5t. Persist Accessibility & Inclusive UX QA Evidence (Findings & Summary)
      if (result.accessibilityResult) {
        const a11y = result.accessibilityResult;
        await this.supabase.from('test_evidence').insert({
          test_run_id: testRunId,
          project_id: project.id,
          type: 'accessibility_summary',
          title: `Accessibility QA Summary: ${a11y.findings.length} finding(s) [${a11y.coverage.criticalFindings} critical, ${a11y.coverage.highFindings} high]`,
          url: targetUrl,
          message: `Executed ${a11y.coverage.totalChecks} accessibility audits across ${a11y.coverage.targetsDiscovered} targets. Found ${a11y.coverage.criticalFindings} critical, ${a11y.coverage.highFindings} high, ${a11y.coverage.mediumFindings} medium accessibility defects.`,
          metadata: {
            coverage: a11y.coverage,
            findingsCount: a11y.findings.length,
            keyboardNavSteps: a11y.coverage.keyboardNavigationSteps,
            keyboardTrapsCount: a11y.coverage.keyboardTrapsCount,
            contrastChecksCount: a11y.coverage.contrastChecksCount,
            touchTargetsChecked: a11y.coverage.touchTargetsChecked,
            formControlsChecked: a11y.coverage.formControlsChecked,
            headingsChecked: a11y.coverage.headingsChecked,
            landmarksChecked: a11y.coverage.landmarksChecked,
          },
        });

        // Persist individual accessibility findings
        for (const finding of a11y.findings) {
          await this.supabase.from('test_evidence').insert({
            test_run_id: testRunId,
            project_id: project.id,
            type: 'accessibility_finding',
            title: `[${finding.severity.toUpperCase()}] Accessibility: ${finding.title}`,
            url: finding.targetUrl || targetUrl,
            message: `${finding.description} Remediation: ${finding.remediationRecommendation || 'N/A'}`,
            metadata: {
              finding,
              type: finding.type,
              wcagCriterion: finding.wcagCriterion,
              wcagLevel: finding.wcagLevel,
              wcagPrinciple: finding.wcagPrinciple,
              severity: finding.severity,
              confidence: finding.confidence,
              selector: finding.selector,
              viewport: finding.viewport,
              remediation: finding.remediationRecommendation,
              evidence: finding.evidence,
            },
          });
        }
      }

    } catch (evidenceErr: any) {
      logger.warn('evidence_persistence_warning', { message: evidenceErr.message });
    }

    // 6. Compute Deterministic Release Readiness Assessment
    let assessment: ReleaseAssessment | undefined;
    try {
      // 6a. Fetch previous release score for this project for historical delta comparison
      let previousAssessment: { overallScore: number; testRunId?: string; createdAt?: string } | undefined;
      try {
        const { data: prevScore } = await this.supabase
          .from('release_scores')
          .select('overall_score, test_run_id, created_at')
          .eq('project_id', project.id)
          .order('created_at', { ascending: false })
          .limit(1)
          .maybeSingle();

        if (prevScore && typeof prevScore.overall_score === 'number') {
          previousAssessment = {
            overallScore: prevScore.overall_score,
            testRunId: prevScore.test_run_id,
            createdAt: prevScore.created_at,
          };
        }
      } catch {
        // Ignore previous score lookup failure
      }

      // 6b. Calculate Authoritative Deterministic Release Assessment
      assessment = DeterministicReleaseScorer.calculateAssessment({
        testRunId,
        projectId: project.id,
        organizationId: project.organization_id,
        testRunStatus: result.status,
        targetUrl,
        applicationMap: result.applicationMap,
        journeyResults: result.journeyResults,
        bugObservations: result.bugObservations,
        visualResult: result.visualResult,
        consoleErrors: result.consoleErrors,
        networkErrors: result.networkErrors,
        aiQaStateSummary: result.aiQaStateSummary,
        productModel: result.productModel,
        authorizationResults: result.authorizationResults,
        apiTestResults: result.apiTestResults,
        apiCoverage: result.apiCoverage,
        securityResult: result.securityResult,
        performanceResult: result.performanceResult,
        accessibilityResult: result.accessibilityResult,
        accessibilityFindings: result.accessibilityFindings,
        accessibilityCoverage: result.accessibilityCoverage,
        previousAssessment,
      });

      // 6c. Run AI Release Analysis (OpenAI or Mock Provider sharing run-wide budget)
      try {
        const provider = createAIQAProvider({ budgetTracker: runAiBudgetTracker });
        const analyzer = new ReleaseAnalyzer(provider, logger);
        const aiAnalysis = await analyzer.analyze(assessment, targetUrl, cancellationToken);
        if (aiAnalysis) {
          assessment.aiAnalysis = aiAnalysis;
        }
      } catch (aiErr: any) {
        logger.warn('ai_release_analysis_warning', { message: aiErr.message });
      }

      // 6d. Persist Release Score Record to public.release_scores
      await this.supabase.from('release_scores').insert({
        organization_id: project.organization_id || null,
        project_id: project.id,
        test_run_id: testRunId,
        overall_score: assessment.overallScore,
        functionality_score: assessment.scores.functional,
        ui_score: assessment.scores.visual,
        responsive_score: assessment.scores.responsive,
        performance_score: assessment.scores.performance !== undefined ? assessment.scores.performance : null,
        accessibility_score: assessment.scores.accessibility !== undefined ? assessment.scores.accessibility : null,
        security_score: assessment.scores.security !== undefined ? assessment.scores.security : null,
        recommendation: assessment.recommendation,
        risk_level: assessment.riskLevel,
        confidence_level: assessment.confidenceLevel,
        scoring_version: assessment.scoringVersion,
        blockers_count: assessment.blockers.length,
        reliability_score: assessment.scores.reliability,
        coverage_score: assessment.scores.coverage,
        breakdown: assessment.breakdown,
        blockers: assessment.blockers,
        ai_analysis: assessment.aiAnalysis || null,
        metadata: {
          evaluatedAt: assessment.evaluatedAt,
          targetUrl,
        },
      });

      // 6e. Persist Release Report Evidence
      const markdownReport = ReleaseReportGenerator.generateMarkdownReport(assessment, {
        targetUrl,
        projectName: project.name,
        durationMs: result.durationMs,
        testRunStatus: result.status,
      });

      await this.supabase.from('test_evidence').insert({
        test_run_id: testRunId,
        project_id: project.id,
        type: 'release_report',
        title: `Release Readiness Assessment: ${assessment.scores.overall}/100 (${assessment.recommendation})`,
        url: result.finalUrl || targetUrl,
        message: markdownReport,
        metadata: {
          assessment,
          scoringVersion: assessment.scoringVersion,
          overallScore: assessment.overallScore,
          recommendation: assessment.recommendation,
          riskLevel: assessment.riskLevel,
          confidenceLevel: assessment.confidenceLevel,
        },
      });

      // 6f. Compute & Persist Historical QA Memory & Cross-Run Intelligence
      try {
        const { data: pastRuns } = await this.supabase
          .from('test_runs')
          .select('id, project_id, organization_id, status, created_at, completed_at, duration_ms, overall_score, metadata')
          .eq('project_id', project.id)
          .neq('id', testRunId)
          .order('created_at', { ascending: false })
          .limit(30);

        const { data: pastIssues } = await this.supabase
          .from('issues')
          .select('*')
          .eq('project_id', project.id)
          .order('created_at', { ascending: false })
          .limit(100);

        const historicalRuns: HistoricalRun[] = [];
        if (pastRuns && pastRuns.length > 0) {
          for (const pr of pastRuns) {
            const runIssues = (pastIssues || []).filter(
              (iss: any) => iss.test_run_id === pr.id || iss.metadata?.firstSeenRunId === pr.id
            );
            const normFindings = runIssues.map((iss: any) => RunNormalizer.normalizeDbIssue(iss, pr.id));
            historicalRuns.push(
              RunNormalizer.normalizeRun({
                ...pr,
                findings: normFindings,
              })
            );
          }
        }

        const currentRun = RunNormalizer.fromExecutionResult({
          testRunId,
          projectId: project.id,
          organizationId: project.organization_id,
          targetUrl,
          result,
          assessment,
          environment: project.environment || 'staging',
        });

        const historicalComparison = await HistoricalAnalyzer.analyze({
          currentRun,
          historicalRuns,
          productModel: result.productModel,
          enableAI: true,
          budgetTracker: runAiBudgetTracker,
        });

        if (historicalComparison.generatedSignals.length > 0) {
          const signalRows = historicalComparison.generatedSignals.map((sig) => ({
            project_id: sig.projectId,
            organization_id: sig.organizationId || null,
            test_run_id: sig.testRunId,
            signal_type: sig.signalType,
            target_type: sig.targetType,
            target_identifier: sig.targetIdentifier,
            fingerprint: sig.fingerprint || null,
            severity: sig.severity,
            confidence: sig.confidence,
            occurrence_count: sig.occurrenceCount,
            consecutive_count: sig.consecutiveCount,
            environment: sig.environment,
            viewport: sig.viewport || null,
            role: sig.role || null,
            metadata: sig.metadata || {},
            first_seen_at: sig.firstSeenAt,
            last_seen_at: sig.lastSeenAt,
          }));

          const { error: sigErr } = await this.supabase.from('qa_history_signals').insert(signalRows);
          if (sigErr) {
            logger.warn('qa_history_signals_insert_warning', { message: sigErr.message });
          }
        }

        const histEvidences = HistoricalEvidenceFormatter.formatHistoricalEvidence(historicalComparison, targetUrl);
        for (const ev of histEvidences) {
          await this.supabase.from('test_evidence').insert({
            test_run_id: testRunId,
            project_id: project.id,
            type: ev.type,
            title: ev.title,
            url: targetUrl,
            message: ev.message,
            metadata: ev.metadata,
          });
        }
      } catch (histErr: any) {
        logger.warn('historical_memory_execution_warning', { message: histErr.message });
      }

    } catch (scoringErr: any) {
      logger.error('release_scoring_error', { message: scoringErr.message });
    }

    const measuredScore =
      assessment &&
      typeof assessment.overallScore === 'number' &&
      Number.isFinite(assessment.overallScore)
        ? Math.max(0, Math.min(100, Math.round(assessment.overallScore)))
        : undefined;

    const persistedEvidenceCount = Math.max(0, evidenceUploadSucceededCount - evidenceDbFailedCount);
    let evidenceStatus: 'COMPLETE' | 'DEGRADED' | 'FAILED' | 'NONE' = 'NONE';
    if (attemptedScreenshots > 0) {
      if (
        evidenceUploadFailedCount === 0 &&
        evidenceDbFailedCount === 0 &&
        !evidenceCancelled
      ) {
        evidenceStatus = 'COMPLETE';
      } else if (persistedEvidenceCount > 0) {
        evidenceStatus = 'DEGRADED';
      } else {
        evidenceStatus = 'FAILED';
      }
    }

    // 7. Update Test Run Final Status and Overall Score (guarded against overwriting terminal/cancelled runs)
    const runFinalFields: Record<string, any> = {
      completed_at: completedAt,
      duration_ms: result.durationMs,
    };
    if (measuredScore !== undefined) {
      runFinalFields.overall_score = measuredScore;
    } else if (result.status !== 'cancelled') {
      runFinalFields.overall_score = null;
    }

    await this.updateTestRunState(testRunId, result.status, runFinalFields);

    logger.log('job_execution_finished', {
      finalStatus: result.status,
      durationMs: result.durationMs,
      overallScore: measuredScore ?? null,
      recommendation: assessment ? assessment.recommendation : 'N/A',
      evidenceStatus,
      evidenceUploadFailedCount,
      evidenceDbFailedCount,
    });

    return {
      success: result.status === 'passed',
      status: result.status,
      error: result.failureReason,
      releaseScore: measuredScore,
      releaseVerdict: assessment?.recommendation,
      evidenceStatus,
      evidenceUploadFailedCount,
      evidenceDbFailedCount,
    };
  }

  async executeCampaign(
    campaignId: string,
    cancellationToken?: CancellationToken
  ): Promise<{ success: boolean; status: string; summary?: CampaignSummary; error?: string }> {
    const logger = new WorkerLogger(campaignId);
    logger.log('campaign_job_initiated');

    if (!this.supabase) {
      logger.error('supabase_client_missing', 'Supabase credentials are not configured.');
      return { success: false, status: 'FAILED', error: 'Database client not configured' };
    }

    // 1. Fetch Campaign & Project details
    const { data: campaign, error: campError } = await this.supabase
      .from('qa_campaigns')
      .select('*, projects(*)')
      .eq('id', campaignId)
      .single();

    if (campError || !campaign) {
      logger.error('campaign_fetch_failed', campError?.message || 'Campaign not found');
      return { success: false, status: 'FAILED', error: 'Campaign record not found' };
    }

    const project = campaign.projects;
    if (!project) {
      logger.error('project_not_found', 'Associated project record is missing.');
      return { success: false, status: 'FAILED', error: 'Project record not found' };
    }

    const targetUrl = project.source_url || project.url;
    if (!targetUrl) {
      logger.error('missing_target_url', 'Project target URL is missing.');
      return { success: false, status: 'FAILED', error: 'Target URL is missing.' };
    }

    // 2. Fetch past test runs for historical context
    let pastRuns: any[] = [];
    try {
      const { data: dbPastRuns } = await this.supabase
        .from('test_runs')
        .select('*, issues(*), release_scores(*)')
        .eq('project_id', project.id)
        .order('created_at', { ascending: false })
        .limit(15);
      pastRuns = dbPastRuns || [];
    } catch {
      // Non-fatal
    }

    // 3. Execute Autonomous Campaign
    const campaignExecutor = new CampaignExecutor({
      campaignId,
      projectId: project.id,
      organizationId: campaign.organization_id || undefined,
      testRunId: campaign.test_run_id || undefined,
      targetUrl,
      objective: campaign.objective,
      config: campaign.configuration,
      supabaseClient: this.supabase,
      pastRuns,
      cancellationToken,
    });

    const result = await campaignExecutor.execute();

    return {
      success: result.success,
      status: result.status,
      summary: result.summary,
      error: result.error,
    };
  }

  private async updateTestRunState(
    testRunId: string,
    status: string,
    additionalFields: Record<string, any> = {}
  ) {
    if (!this.supabase) return;
    try {
      let query: any = this.supabase
        .from('test_runs')
        .update({
          status,
          updated_at: new Date().toISOString(),
          ...additionalFields,
        })
        .eq('id', testRunId);

      // Guard against overwriting an already completed/failed/cancelled run
      if (query && typeof query.in === 'function') {
        query = query.in('status', ['queued', 'running']);
      }

      await query;
    } catch (err) {
      console.error(`[JobExecutor]: Failed updating test run state to ${status}`, err);
    }
  }
}
