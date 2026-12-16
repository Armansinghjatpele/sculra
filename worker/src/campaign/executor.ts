// ==============================================================================
// Sculra Master Autonomous Campaign Executor (worker/src/campaign/executor.ts)
// ==============================================================================

import { randomUUID } from 'crypto';
import { chromium, Browser, BrowserContext, Page } from 'playwright';
import { SupabaseClient } from '@supabase/supabase-js';
import {
  CampaignConfig,
  CampaignSummary,
  CampaignTask,
  CampaignTaskResult,
  CampaignObjective,
  QACampaignStatus,
  CampaignDomain,
} from './types';
import { CampaignBudgetManager } from './budget';
import { normalizeCampaignDomains } from './policy';
import { attachPlaywrightSsrfGuard, resolveSafeAllowLocalhost } from '../security/playwright-guard';
import { CampaignStateManager } from './state';
import { CampaignDependencyGraph } from './dependency-graph';
import { AutonomousCampaignPlanner } from './planner';
import { CampaignScheduler } from './scheduler';
import { TargetSelector } from './target-selector';
import { CampaignEvidenceCorrelator } from './correlation';
import { CampaignTerminationEvaluator } from './termination';
import { CampaignAnalyzer } from './analyzer';
import { CampaignPersistenceManager } from './persistence';
import { CampaignEvidenceFormatter } from './evidence';
import {
  ChangeIntelligenceAnalyzer,
  ChangeAnalysisResult,
  RegressionComparator,
  buildEnvironmentSnapshot,
  inferEnvironmentType,
  EnvironmentComparator,
  BranchComparator,
  EnvironmentSnapshot,
  TargetEnvironmentObservation,
} from '../change-intelligence';
import { RemediationAnalyzer } from '../remediation';
import { BugObservation } from '../issues/types';
import {
  DiscoveryAdapter,
  ProductAdapter,
  AuthAdapter,
  JourneyAdapter,
  ApiAdapter,
  SecurityAdapter,
  AccessibilityAdapter,
  VisualAdapter,
  PerformanceAdapter,
  HistoricalAdapter,
  ReleaseAdapter,
} from './adapters';
import { CancellationToken, TestExecutionResult } from '../types';
import { WorkerLogger } from '../logger';

export interface CampaignExecutionOptions {
  campaignId: string;
  projectId: string;
  targetUrl: string;
  objective?: CampaignObjective;
  config?: Partial<CampaignConfig>;
  organizationId?: string;
  testRunId?: string;
  supabaseClient?: SupabaseClient | null;
  pastRuns?: any[];
  cancellationToken?: CancellationToken;
  browserInstance?: Browser;
  pageInstance?: Page;
  allowLocalhost?: boolean;
}

export class CampaignExecutor {
  private options: CampaignExecutionOptions;
  private logger: WorkerLogger;
  private stateManager: CampaignStateManager;
  private budgetManager: CampaignBudgetManager;
  private persistenceManager: CampaignPersistenceManager;
  private analyzer: CampaignAnalyzer;

  constructor(options: CampaignExecutionOptions) {
    this.options = options;
    this.logger = new WorkerLogger(options.campaignId, options.projectId);

    const objective = options.objective || options.config?.objective || 'release_readiness';
    const rawConfiguredDomains =
      options.config?.domains !== undefined
        ? options.config.domains
        : (options.config as any)?.enabledDomains;
    const normalizedDomains = normalizeCampaignDomains(rawConfiguredDomains, {
      allowUndefinedDefault: true,
    });

    const config: CampaignConfig = {
      ...options.config,
      objective,
      domains: normalizedDomains,
      environment: options.config?.environment,
      branch: options.config?.branch,
      viewports: options.config?.viewports || ['desktop', 'tablet', 'mobile'],
      roles: options.config?.roles || ['ANONYMOUS'],
      maxDurationSeconds: options.config?.maxDurationSeconds || 600,
      maxTasks: options.config?.maxTasks || 100,
      maxConcurrentTasks: options.config?.maxConcurrentTasks || 4,
      targetUrl: options.targetUrl,
    };

    this.budgetManager = new CampaignBudgetManager(config);
    this.stateManager = new CampaignStateManager(
      options.campaignId,
      options.projectId,
      objective,
      config,
      this.budgetManager.getSnapshot(),
      options.organizationId
    );
    this.persistenceManager = new CampaignPersistenceManager(options.supabaseClient);
    this.analyzer = new CampaignAnalyzer();
  }

  /**
   * Executes the full autonomous QA campaign lifecycle.
   */
  async execute(): Promise<{
    success: boolean;
    status: QACampaignStatus;
    summary: CampaignSummary;
    error?: string;
  }> {
    const { campaignId, projectId, targetUrl, cancellationToken, pastRuns = [] } = this.options;
    this.logger.log('campaign_execution_initiated', { campaignId, targetUrl });

    // 1. Mark Campaign as RUNNING
    this.stateManager.setStatus('RUNNING');
    await this.persistenceManager.updateCampaign(campaignId, 'RUNNING', {
      startedAt: new Date().toISOString(),
    });

    let browser: Browser | null = this.options.browserInstance || null;
    let context: BrowserContext | null = null;
    let page: Page | null = this.options.pageInstance || null;
    let ownsBrowser = false;

    try {
      // 2. Launch Browser if not injected
      if (!browser) {
        browser = await chromium.launch({
          headless: true,
          args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'],
        });
        ownsBrowser = true;
      }

      if (!page) {
        context = await browser.newContext({
          viewport: { width: 1280, height: 720 },
        });
        await attachPlaywrightSsrfGuard(context, {
          allowLocalhost: resolveSafeAllowLocalhost(
            (this.options.config as any)?.allowLocalhost,
            targetUrl
          ),
        });
        page = await context.newPage();
      } else {
        context = page.context();
        await attachPlaywrightSsrfGuard(context, {
          allowLocalhost: resolveSafeAllowLocalhost(
            (this.options.config as any)?.allowLocalhost,
            targetUrl
          ),
        });
      }

      // 2.5 Change Intelligence & Multi-Environment Analysis (Prompt 61 / 61A)
      const configEnvId = this.options.config?.environmentId || null;
      const configEnvName =
        (this.options.config?.environment as any) ||
        (typeof this.options.config?.environmentType === 'string' ? this.options.config.environmentType : null) ||
        null;
      const configEnvType =
        (this.options.config?.environmentType as any) ||
        (configEnvName ? inferEnvironmentType(configEnvName) : null);

      const currentEnvSnapshot = buildEnvironmentSnapshot({
        environmentId: configEnvId,
        environmentName: configEnvName,
        environmentType: configEnvType,
        projectId,
        organizationId: this.options.organizationId || null,
        targetUrl,
        branch: this.options.config?.headBranch || this.options.config?.branch || null,
        commitSha: this.options.config?.headCommit || this.options.config?.commitSha || null,
        deploymentId: this.options.config?.deploymentId || null,
        metadata: (this.options.config as any)?.configuration || {},
      });
      this.stateManager.setEnvironmentSnapshot(currentEnvSnapshot);
      this.logger.log('environment_snapshot_created', {
        environmentId: currentEnvSnapshot.environmentId,
        environmentName: currentEnvSnapshot.environmentName,
        environmentType: currentEnvSnapshot.environmentType,
        commitSha: currentEnvSnapshot.commitSha,
        branch: currentEnvSnapshot.branch,
      });

      let changeAnalysis: ChangeAnalysisResult | undefined =
        this.stateManager.rawState.changeIntelligence || (this.stateManager.rawState.config as any)?.changeIntelligence;

      if (!changeAnalysis && (this.options.config?.commitSha || this.options.config?.headCommit || this.options.config?.gitChanges)) {
        try {
          const analyzer = new ChangeIntelligenceAnalyzer({
            supabaseClient: this.options.supabaseClient || undefined,
            logger: this.logger,
          });

          changeAnalysis = await analyzer.analyze({
            projectId,
            organizationId: this.options.organizationId,
            campaignId,
            commitSha: this.options.config?.headCommit || this.options.config?.commitSha || '',
            baseSha: this.options.config?.baseCommit || this.options.config?.baseSha,
            branch: this.options.config?.headBranch || this.options.config?.branch,
            baseBranch: this.options.config?.baseBranch,
            headBranch: this.options.config?.headBranch || this.options.config?.branch,
            baseCommit: this.options.config?.baseCommit || this.options.config?.baseSha,
            headCommit: this.options.config?.headCommit || this.options.config?.commitSha,
            environment: currentEnvSnapshot,
            pullRequestNumber: this.options.config?.pullRequestNumber,
            webhookPayloadFiles: this.options.config?.gitChanges?.files || (Array.isArray(this.options.config?.gitChanges) ? this.options.config?.gitChanges : undefined),
            unifiedDiffText: this.options.config?.gitChanges?.diffText || (typeof this.options.config?.gitChanges === 'string' ? this.options.config?.gitChanges : undefined),
            productModel: this.stateManager.rawState.productModel,
            historicalSignals: this.stateManager.rawState.historicalSignals,
            previousRun: pastRuns && pastRuns.length > 0 ? pastRuns[0] : undefined,
          });

          this.stateManager.setChangeIntelligence(changeAnalysis);
          if (changeAnalysis.decisions) {
            this.stateManager.setChangeDecisions(changeAnalysis.decisions);
          }
          (this.stateManager.rawState.config as any).changeIntelligence = changeAnalysis;

          // Persist to public.change_analyses & public.autonomous_decisions if supabaseClient is available
          if (this.options.supabaseClient) {
            try {
              const { error: insertErr } = await this.options.supabaseClient
                .from('change_analyses')
                .insert({
                  organization_id: this.options.organizationId || null,
                  project_id: projectId,
                  campaign_id: campaignId,
                  commit_sha: changeAnalysis.changeSet.commitSha || null,
                  base_sha: changeAnalysis.changeSet.baseSha || null,
                  branch: changeAnalysis.changeSet.branch || null,
                  pull_request_number: changeAnalysis.changeSet.pullRequestNumber || null,
                  change_count: changeAnalysis.changeSet.files.length,
                  additions_count: changeAnalysis.changeSet.totalAdditions,
                  deletions_count: changeAnalysis.changeSet.totalDeletions,
                  risk_score: changeAnalysis.risk.score,
                  risk_level: changeAnalysis.risk.level,
                  analysis_status: changeAnalysis.status,
                  classifications: changeAnalysis.classifications,
                  summary: changeAnalysis.summary,
                  impact_graph: changeAnalysis.impactGraph,
                  metadata: {
                    recommendedDomains: changeAnalysis.recommendedDomains,
                    isPartial: changeAnalysis.isPartial,
                    strategyBoostsCount: changeAnalysis.strategyBoosts.length,
                    changeSnapshot: changeAnalysis.snapshot,
                  },
                });
              if (insertErr) {
                this.logger.warn('change_analyses_persistence_warning', { error: insertErr.message });
              }

              // Persist decisions to public.autonomous_decisions
              if (changeAnalysis.decisions && changeAnalysis.decisions.length > 0) {
                const decisionRows = changeAnalysis.decisions.map((d) => {
                  let validSkipReason: string | null = null;
                  if (d.skipReason) {
                    if (d.skipReason === 'DOCS_ONLY' || d.skipReason === 'UNTOUCHED' || d.skipReason === 'LOWER_PRIORITY') {
                      validSkipReason = 'LOW_PRIORITY';
                    } else if (d.skipReason === 'ALREADY_COVERED') {
                      validSkipReason = 'ALREADY_COVERED';
                    } else if (d.skipReason === 'DEFERRED_CAPACITY') {
                      validSkipReason = 'BUDGET_EXHAUSTED';
                    } else if (d.skipReason === 'UNSUPPORTED_SURFACE') {
                      validSkipReason = 'UNSUPPORTED_SURFACE';
                    } else if (d.skipReason === 'AUTH_REQUIRED') {
                      validSkipReason = 'AUTH_REQUIRED';
                    } else {
                      validSkipReason = 'LOW_PRIORITY';
                    }
                  }
                  return {
                    project_id: projectId,
                    organization_id: this.options.organizationId || null,
                    campaign_id: campaignId,
                    test_run_id: this.options.testRunId || null,
                    entity_type: 'QA_TARGET',
                    entity_id: d.targetIdentifier,
                    decision_type: d.decision === 'SKIP' ? 'TARGET_SKIP' : 'TARGET_SELECTION',
                    actor_type: 'SYSTEM',
                    actor_id: 'change-decision-engine',
                    decision: d.decision,
                    reason: d.reason,
                    skip_reason: validSkipReason,
                    evidence_ids: d.evidence || [],
                    policy_checks: d.criticalOverride ? [{ check: 'CRITICAL_WORKFLOW_OVERRIDE', passed: true }] : [],
                    confidence: d.confidence === 'HIGH' ? 'HIGH' : d.confidence === 'MEDIUM' ? 'MEDIUM' : 'LOW',
                    source: 'DETERMINISTIC',
                    metadata: {
                      ...d.metadata,
                      rawSkipReason: d.skipReason,
                      criticalOverride: d.criticalOverride,
                      targetType: d.targetType,
                      domain: d.domain,
                      priority: d.priority,
                    },
                  };
                });
                const { error: decErr } = await this.options.supabaseClient
                  .from('autonomous_decisions')
                  .insert(decisionRows);
                if (decErr) {
                  this.logger.warn('autonomous_decisions_persistence_warning', { error: decErr.message });
                }
              }
            } catch (err: any) {
              this.logger.warn('change_analyses_persistence_warning', { error: err.message });
            }
          }
        } catch (ciErr: any) {
          this.logger.warn('change_intelligence_analysis_skipped', { error: ciErr.message });
        }
      }

      // 3. Target Selection & Task Planning
      const initialTargets = TargetSelector.selectInitialTargets({
        targetUrl,
        config: this.stateManager.rawState.config,
        historicalSignals: this.stateManager.rawState.historicalSignals,
        changeIntelligence: changeAnalysis,
      });

      const plannedTasks = AutonomousCampaignPlanner.planCampaign(
        campaignId,
        targetUrl,
        this.stateManager.rawState.config,
        initialTargets
      );

      if (plannedTasks.length === 0) {
        throw new Error('Campaign planning produced zero executable tasks.');
      }

      // Apply change intelligence decisions to planned tasks
      if (changeAnalysis?.decisions && changeAnalysis.decisions.length > 0) {
        for (const t of plannedTasks) {
          const matchingDec = changeAnalysis.decisions.find(
            (d) =>
              d.targetIdentifier === t.target?.identifier ||
              t.target?.identifier?.includes(d.targetIdentifier)
          );
          if (matchingDec) {
            if (matchingDec.decision === 'SKIP') {
              t.status = 'SKIPPED';
              t.skipReason = 'LOW_PRIORITY';
              t.reason = matchingDec.reason;
            } else if (matchingDec.criticalOverride) {
              t.status = 'QUEUED';
              t.reason = `${t.reason} [CRITICAL_WORKFLOW_OVERRIDE]`;
            }
          }
        }
      }

      for (const t of plannedTasks) {
        this.stateManager.addTask(t);
      }

      await this.persistenceManager.insertTasks(
        campaignId,
        projectId,
        plannedTasks,
        this.options.organizationId
      );

      this.logger.log('campaign_planning_completed', {
        targetsCount: initialTargets.length,
        tasksCount: plannedTasks.length,
      });

      // 4. Master Autonomous Adaptive Loop
      let loopIteration = 0;
      const MAX_LOOP_ITERATIONS = 200;

      while (loopIteration++ < MAX_LOOP_ITERATIONS) {
        // Check Termination Conditions
        const termination = CampaignTerminationEvaluator.evaluate(
          this.stateManager.rawState,
          this.budgetManager,
          cancellationToken
        );

        if (termination.shouldTerminate) {
          this.stateManager.setStatus(termination.status || 'COMPLETED');
          this.stateManager.rawState.terminationReason = termination.reason;
          this.stateManager.rawState.terminationDetails = termination.details;
          break;
        }

        // Get Ready Tasks from Scheduler
        const readyTasks = CampaignScheduler.getReadyTasks(
          this.stateManager.rawState,
          this.stateManager.rawState.config.maxConcurrentTasks || 4
        );

        if (readyTasks.length === 0) {
          // If no tasks ready and none running, evaluate if all remaining tasks are blocked
          const remainingTasks = Array.from(this.stateManager.rawState.tasks.values()).filter(
            (t) => t.status === 'QUEUED' || t.status === 'PENDING_DEPENDENCIES' || t.status === 'RUNNING'
          );
          if (remainingTasks.length === 0) {
            break; // Finished
          }

          // Mark unresolvable pending tasks as BLOCKED
          for (const rt of remainingTasks) {
            if (rt.status === 'PENDING_DEPENDENCIES') {
              this.stateManager.updateTaskStatus(rt.id, 'BLOCKED');
              await this.persistenceManager.updateTask(rt.id, 'BLOCKED');
            }
          }
          break;
        }

        // Execute Ready Tasks
        for (const task of readyTasks) {
          if (cancellationToken?.isCancelled) break;

          const budgetCheck = this.budgetManager.canExecuteTask();
          if (!budgetCheck.allowed) {
            this.stateManager.updateTaskStatus(task.id, 'SKIPPED');
            continue;
          }

          this.stateManager.updateTaskStatus(task.id, 'RUNNING');
          await this.persistenceManager.updateTask(task.id, 'RUNNING', undefined, new Date().toISOString());

          const taskResult = await this.executeDomainTask(task, browser, page, context!, targetUrl, pastRuns);
          this.budgetManager.recordTaskExecuted();

          // Update task in state and DB
          this.stateManager.updateTaskStatus(task.id, taskResult.status, taskResult);
          await this.persistenceManager.updateTask(
            task.id,
            taskResult.status,
            taskResult,
            undefined,
            new Date().toISOString()
          );

          // Mark domain executed
          if (taskResult.status === 'PASSED' || taskResult.status === 'FAILED') {
            this.stateManager.markDomainExecuted(task.domain);
          } else if (taskResult.status === 'NOT_AVAILABLE') {
            this.stateManager.markDomainUnavailable(task.domain);
          }

          // Correlate Evidence & Observations
          const correlation = CampaignEvidenceCorrelator.correlate(this.stateManager.rawState, taskResult);
          for (const obs of correlation.observations) {
            this.stateManager.recordObservation(obs);
          }
          for (const evLink of correlation.evidenceLinks) {
            this.stateManager.recordEvidenceLink(evLink);
          }

          // Persist task evidence records
          const taskEvidenceRecords = taskResult.evidence.length > 0
            ? taskResult.evidence.map((e) =>
                CampaignEvidenceFormatter.formatTaskEvidence(
                  projectId,
                  { ...taskResult, evidence: [e] },
                  this.options.testRunId,
                  campaignId
                )
              )
            : [
                CampaignEvidenceFormatter.formatTaskEvidence(
                  projectId,
                  taskResult,
                  this.options.testRunId,
                  campaignId
                ),
              ];
          await this.persistenceManager.persistEvidence(taskEvidenceRecords);

          // Adaptive Reactive Loop: If failure or regression detected, inject high-priority adaptive task
          if (
            taskResult.status === 'FAILED' &&
            taskResult.observations.length > 0 &&
            this.budgetManager.canInsertAdaptiveTask()
          ) {
            for (const obs of taskResult.observations) {
              const adaptiveTarget = TargetSelector.createAdaptiveTargetFromObservation(
                obs,
                targetUrl,
                Array.from(this.stateManager.rawState.tasks.values()).map((t) => t.target)
              );

              if (adaptiveTarget) {
                const adaptiveTask: CampaignTask = {
                  id: randomUUID(),
                  campaignId,
                  taskType: 'ADAPTIVE_REGRESSION_VERIFICATION',
                  domain: task.domain,
                  target: adaptiveTarget,
                  priority: 95,
                  reason: `Adaptive priority check triggered by failure observation: ${obs.title}`,
                  dependencies: [],
                  status: 'QUEUED',
                  retryCount: 0,
                };

                this.stateManager.addTask(adaptiveTask);
                this.budgetManager.recordAdaptiveInsertion();
                await this.persistenceManager.insertTasks(
                  campaignId,
                  projectId,
                  [adaptiveTask],
                  this.options.organizationId
                );

                this.logger.log('adaptive_task_inserted', {
                  taskId: adaptiveTask.id,
                  target: adaptiveTarget.identifier,
                  reason: adaptiveTask.reason,
                });
              }
            }
          }
        }
      }

      // 6.5 Code-Aware Bug Diagnosis & Remediation Planning (Prompt 33)
      try {
        const executedResults = Array.from(this.stateManager.rawState.executedTaskResults.values());
        const rawBugs: BugObservation[] = [];
        const seenFingerprints = new Set<string>();

        for (const res of executedResults) {
          if (res.observations && res.observations.length > 0) {
            for (const obs of res.observations) {
              if (obs.fingerprint && !seenFingerprints.has(obs.fingerprint)) {
                seenFingerprints.add(obs.fingerprint);
                rawBugs.push(obs);
              }
            }
          }
        }

        if (rawBugs.length > 0) {
          const severityRank: Record<string, number> = { critical: 4, high: 3, medium: 2, low: 1, info: 0 };
          rawBugs.sort((a, b) => (severityRank[b.severity] || 0) - (severityRank[a.severity] || 0));
          const bugsToAnalyze = rawBugs.slice(0, 20);

          const remediationAnalyzer = new RemediationAnalyzer(this.logger);
          const remediationSummaries: any[] = [];

          for (const bug of bugsToAnalyze) {
            const analysis = await remediationAnalyzer.analyze(
              {
                observation: bug as any,
                projectId,
                organizationId: this.options.organizationId,
                campaignId,
                testRunId: this.options.testRunId,
                changeAnalysis: this.stateManager.rawState.changeIntelligence,
                historicalRuns: pastRuns,
              },
              this.options.supabaseClient
            );

            remediationSummaries.push({
              issueId: analysis.issueId,
              fingerprint: analysis.fingerprint,
              status: analysis.status,
              confidence: analysis.confidence,
              category: analysis.diagnosis.category,
              summary: analysis.diagnosis.summary,
              fixSummary: analysis.fixPlan.summary,
              affectedFiles: analysis.fixPlan.affectedFiles,
            });
          }

          (this.stateManager.rawState as any).remediationAnalyses = remediationSummaries;
        }
      } catch (remErr: any) {
        this.logger.warn('campaign_remediation_analysis_error', {
          message: remErr?.message || String(remErr),
        });
      }

      // 6.7 Post-Execution Change-Aware Regression & Multi-Environment Comparison (Prompt 61)
      try {
        const executedResults = Array.from(this.stateManager.rawState.executedTaskResults.values());
        const regressionComparison = RegressionComparator.compare({
          currentRunId: this.options.testRunId || campaignId,
          baselineRun: pastRuns && pastRuns.length > 0 ? pastRuns[0] : undefined,
          taskResults: executedResults,
          snapshot: changeAnalysis?.snapshot,
          decisions: changeAnalysis?.decisions,
          environmentId: currentEnvSnapshot.environmentId,
          environmentName: currentEnvSnapshot.environmentName,
          baseBranch: this.options.config?.baseBranch,
          headBranch: this.options.config?.headBranch || this.options.config?.branch,
          baseCommit: this.options.config?.baseCommit || this.options.config?.baseSha,
          headCommit: this.options.config?.headCommit || this.options.config?.commitSha,
        });
        this.stateManager.setRegressionComparison(regressionComparison);
        this.logger.log('regression_comparison_completed', {
          regressionsCount: regressionComparison.regressionsCount,
          recoveriesCount: regressionComparison.recoveriesCount,
          newFailuresCount: regressionComparison.newFailuresCount,
          persistingFailuresCount: regressionComparison.persistingFailuresCount,
          unchangedPassCount: regressionComparison.unchangedPassCount,
        });

        // Cross-Branch Comparison (Prompt 61 / 61A)
        if (this.options.config?.baseBranch || this.options.config?.headBranch || this.options.config?.branch) {
          const baseBranch = this.options.config?.baseBranch || null;
          const headBranch = this.options.config?.headBranch || this.options.config?.branch || null;
          const branchComp = BranchComparator.compare({
            baseBranch,
            headBranch,
            baseCommit: this.options.config?.baseCommit || this.options.config?.baseSha || null,
            headCommit: this.options.config?.headCommit || this.options.config?.commitSha || null,
            snapshot: changeAnalysis?.snapshot,
            regressionComparison,
          });
          this.stateManager.setBranchComparison(branchComp);
          this.logger.log('branch_comparison_completed', {
            baseBranch,
            headBranch,
            regressionsCount: branchComp.regressionsCount,
            recoveriesCount: branchComp.recoveriesCount,
          });
        }

        // Multi-Environment Comparison (Prompt 61 / 61A)
        const baselineRun = pastRuns && pastRuns.length > 0 ? pastRuns.find(r => 
          (this.options.config?.baselineEnvironmentId && (r.environmentId === this.options.config.baselineEnvironmentId || r.environment === this.options.config.baselineEnvironmentId)) ||
          (this.options.config?.baselineEnvironmentName && r.environment === this.options.config.baselineEnvironmentName) ||
          (r.environment && currentEnvSnapshot.environmentName && r.environment !== currentEnvSnapshot.environmentName)
        ) || pastRuns[0] : undefined;

        if (baselineRun) {
          const baseEnvId = baselineRun.environmentId || null;
          const baseEnvName = baselineRun.environment || (baselineRun.environmentType as any) || null;
          const baseEnvType =
            baselineRun.environmentType ||
            (baseEnvName ? inferEnvironmentType(baseEnvName) : null);

          const baseEnvSnapshot: EnvironmentSnapshot = baselineRun.environmentSnapshot || buildEnvironmentSnapshot({
            environmentId: baseEnvId,
            environmentName: baseEnvName,
            environmentType: baseEnvType,
            projectId,
            organizationId: this.options.organizationId || null,
            targetUrl: baselineRun.targetUrl || targetUrl,
            branch: baselineRun.branch || null,
            commitSha: baselineRun.commitSha || null,
            deploymentId: baselineRun.deploymentId || null,
            metadata: baselineRun.configuration || baselineRun.metadata || {},
          });

          const currentObservations: TargetEnvironmentObservation[] = executedResults.map(r => ({
            targetIdentifier: r.target.identifier,
            targetType: r.target.type,
            domain: r.domain,
            environmentId: currentEnvSnapshot.environmentId,
            environmentName: currentEnvSnapshot.environmentName,
            environmentType: currentEnvSnapshot.environmentType,
            branch: currentEnvSnapshot.branch,
            commitSha: currentEnvSnapshot.commitSha,
            status: r.status === 'PASSED' ? 'PASSED' : r.status === 'FAILED' ? 'FAILED' : 'SKIPPED',
            findingsCount: r.findings?.length || 0,
            observationsCount: r.observations?.length || 0,
            durationMs: r.durationMs,
            error: r.error,
          }));

          const baseObservations: TargetEnvironmentObservation[] = (baselineRun.taskResults || baselineRun.executedTaskResults || []).map((r: any) => ({
            targetIdentifier: r.targetIdentifier || r.target?.identifier || r.id,
            targetType: r.targetType || r.target?.type || 'ROUTE',
            domain: r.domain,
            environmentId: baseEnvSnapshot.environmentId,
            environmentName: baseEnvSnapshot.environmentName,
            environmentType: baseEnvSnapshot.environmentType,
            branch: baseEnvSnapshot.branch,
            commitSha: baseEnvSnapshot.commitSha,
            status: r.status === 'PASSED' ? 'PASSED' : r.status === 'FAILED' ? 'FAILED' : 'SKIPPED',
            findingsCount: r.findings?.length || r.findingsCount || 0,
            observationsCount: r.observations?.length || r.observationsCount || 0,
            durationMs: r.durationMs,
            error: r.error,
          }));

          const envComp = EnvironmentComparator.compare({
            baseEnvironment: baseEnvSnapshot,
            targetEnvironment: currentEnvSnapshot,
            baseObservations,
            targetObservations: currentObservations,
          });

          this.stateManager.setEnvironmentComparison(envComp);
          this.logger.log('environment_comparison_completed', {
            baseEnvironment: baseEnvSnapshot.environmentName,
            targetEnvironment: currentEnvSnapshot.environmentName,
            versionDriftCount: envComp.versionDriftCount,
            deploymentDriftCount: envComp.deploymentDriftCount,
            configurationDriftCount: envComp.configurationDriftCount,
            regressionsCount: envComp.crossEnvironmentRegressionsCount,
            recoveriesCount: envComp.crossEnvironmentRecoveriesCount,
          });

          if (envComp.driftDetected) {
            this.logger.log('environment_drift_detected', {
              driftTypes: envComp.driftTypes,
              configurationDriftCount: envComp.configurationDriftCount,
              deploymentDriftCount: envComp.deploymentDriftCount,
              versionDriftCount: envComp.versionDriftCount,
            });
          }
        }
      } catch (rcErr: any) {
        this.logger.warn('regression_comparison_error', { message: rcErr?.message || String(rcErr) });
      }

      // Final Termination & Summary
      const isCancelled = !!cancellationToken?.isCancelled;
      const finalTermination = isCancelled
        ? { status: 'CANCELLED', reason: 'CANCELLED_BY_USER' as const }
        : CampaignTerminationEvaluator.evaluate(
            this.stateManager.rawState,
            this.budgetManager
          );

      const finalStatus: QACampaignStatus = isCancelled
        ? 'CANCELLED'
        : (finalTermination.status === 'COMPLETED' ? 'COMPLETED' : 'FAILED');
      this.stateManager.setStatus(finalStatus);

      const summary = await this.analyzer.generateSummary(
        this.stateManager.rawState,
        finalTermination.reason
      );

      // Persist Campaign Summary Evidence
      const summaryEvidence = CampaignEvidenceFormatter.formatSummaryEvidence(
        projectId,
        summary,
        this.options.testRunId,
        campaignId
      );
      await this.persistenceManager.persistEvidence([summaryEvidence]);

      // Update Campaign DB Record
      await this.persistenceManager.updateCampaign(campaignId, finalStatus, {
        stateSnapshot: this.stateManager.getSerializableSnapshot(),
        summarySnapshot: summary,
        completedAt: new Date().toISOString(),
      });

      this.logger.log('campaign_completed', {
        status: finalStatus,
        tasksExecuted: summary.tasksExecuted,
        regressionsCount: summary.regressionsCount,
        recoveriesCount: summary.recoveriesCount,
        releaseRecommendation: summary.releaseAssessment?.recommendation,
      });

      return {
        success: finalStatus === 'COMPLETED',
        status: finalStatus,
        summary,
      };
    } catch (err: any) {
      const isCancelled = !!cancellationToken?.isCancelled;
      const finalStatus: QACampaignStatus = isCancelled ? 'CANCELLED' : 'FAILED';
      this.logger.error('campaign_fatal_error', err.message);
      this.stateManager.setStatus(finalStatus);

      const fallbackSummary = await this.analyzer.generateSummary(
        this.stateManager.rawState,
        isCancelled ? 'CANCELLED_BY_USER' : 'EXECUTION_FAILED'
      );

      await this.persistenceManager.updateCampaign(campaignId, finalStatus, {
        stateSnapshot: this.stateManager.getSerializableSnapshot(),
        summarySnapshot: fallbackSummary,
        completedAt: new Date().toISOString(),
      });

      return {
        success: false,
        status: finalStatus,
        summary: fallbackSummary,
        error: err.message || 'Campaign execution encountered fatal error',
      };
    } finally {
      if (ownsBrowser && browser) {
        await browser.close().catch(() => {});
      }
    }
  }

  private async executeDomainTask(
    task: CampaignTask,
    browser: Browser,
    page: Page,
    context: BrowserContext,
    targetUrl: string,
    pastRuns: any[]
  ): Promise<CampaignTaskResult> {
    const rawState = this.stateManager.rawState;

    switch (task.domain) {
      case 'DISCOVERY': {
        const res = await DiscoveryAdapter.execute(task, browser, targetUrl, { allowLocalhost: this.options.allowLocalhost });
        if (res.status === 'PASSED' && res.metadata?.applicationMap) {
          this.stateManager.setApplicationMap(res.metadata.applicationMap);
        }
        return res;
      }

      case 'PRODUCT': {
        const res = await ProductAdapter.execute(task, targetUrl, rawState.applicationMap);
        if (res.status === 'PASSED' && res.metadata?.productModel) {
          this.stateManager.setProductModel(res.metadata.productModel);
        }
        return res;
      }

      case 'AUTHORIZATION': {
        const res = await AuthAdapter.execute(task, context, targetUrl, {
          testIdentities: (rawState.config as any).testIdentities,
          authorizationChecks: (rawState.config as any).authorizationChecks,
          appMap: rawState.applicationMap,
        });
        if (res.metadata?.sessions) {
          rawState.authenticatedSessions.push(...res.metadata.sessions);
        }
        if (res.metadata?.roleContexts) {
          rawState.roleContexts.push(...res.metadata.roleContexts);
        }
        if (res.metadata?.authChecks) {
          rawState.authorizationChecks.push(...res.metadata.authChecks);
        }
        return res;
      }

      case 'JOURNEY':
      case 'FUNCTIONAL': {
        const res = await JourneyAdapter.execute(
          task,
          browser,
          targetUrl,
          rawState.applicationMap,
          rawState.productModel,
          {
            screenshots: rawState.screenshots,
            consoleErrors: rawState.consoleErrors,
            networkErrors: rawState.networkErrors,
            allowLocalhost: this.options.allowLocalhost,
          }
        );
        if (res.metadata?.journeyResults) {
          this.stateManager.mergeJourneyResults(res.metadata.journeyResults);
        }
        if (res.observations) {
          this.stateManager.mergeObservations(res.observations);
        }
        return res;
      }

      case 'API': {
        const res = await ApiAdapter.execute(
          task,
          targetUrl,
          rawState.apiEndpoints,
          {
            applicationMap: rawState.applicationMap,
            config: rawState.config,
            allowLocalhost: this.options.allowLocalhost,
          }
        );
        if (res.metadata?.apiResults) {
          this.stateManager.mergeApiResults(
            rawState.apiEndpoints,
            res.metadata.apiResults,
            res.metadata.apiCoverage
          );
        }
        if (res.observations) {
          this.stateManager.mergeObservations(res.observations);
        }
        return res;
      }

      case 'SECURITY': {
        const res = await SecurityAdapter.execute(task, targetUrl, {
          appMap: rawState.applicationMap,
          apiEndpoints: rawState.apiEndpoints,
          roleContexts: rawState.roleContexts,
          sessions: rawState.authenticatedSessions,
          policy: rawState.config.securityPolicy,
          allowLocalhost: this.options.allowLocalhost,
        });
        if (res.findings) {
          this.stateManager.mergeSecurityFindings(res.findings, res.metadata?.scanResult?.coverage);
        }
        if (res.observations) {
          this.stateManager.mergeObservations(res.observations);
        }
        return res;
      }

      case 'ACCESSIBILITY': {
        const res = await AccessibilityAdapter.execute(
          task,
          page,
          context,
          targetUrl,
          rawState.applicationMap,
          rawState.productModel,
          rawState.config.accessibilityPolicy,
          browser,
          this.options.allowLocalhost
        );
        if (res.findings) {
          this.stateManager.mergeAccessibilityFindings(res.findings, res.metadata?.scanResult?.coverage);
        }
        if (res.observations) {
          this.stateManager.mergeObservations(res.observations);
        }
        return res;
      }

      case 'VISUAL':
      case 'RESPONSIVE': {
        const res = await VisualAdapter.execute(task, browser, targetUrl, rawState.applicationMap);
        if (res.observations) {
          this.stateManager.mergeObservations(res.observations);
        }
        return res;
      }

      case 'PERFORMANCE':
      case 'RELIABILITY': {
        const res = await PerformanceAdapter.execute(task, page, context, targetUrl, {
          projectId: this.options.projectId,
          appMap: rawState.applicationMap,
          productModel: rawState.productModel,
          apiEndpoints: rawState.apiEndpoints,
          policy: rawState.config.performancePolicy,
          allowLocalhost: this.options.allowLocalhost,
        });
        if (res.findings) {
          this.stateManager.mergePerformanceFindings(res.findings, res.metadata?.scanResult?.coverage);
        }
        if (res.observations) {
          this.stateManager.mergeObservations(res.observations);
        }
        return res;
      }

      case 'HISTORICAL': {
        const executionResult: Partial<TestExecutionResult> = {
          bugObservations: rawState.bugObservations,
          journeyResults: rawState.journeyResults,
          apiTestResults: rawState.apiResponses,
          securityFindings: rawState.securityFindings,
          performanceFindings: rawState.performanceFindings,
          accessibilityFindings: rawState.accessibilityFindings,
        };
        const res = await HistoricalAdapter.execute(
          task,
          targetUrl,
          executionResult,
          pastRuns,
          rawState.config.historicalPolicy
        );
        if (res.metadata?.historicalComparison) {
          this.stateManager.setHistoricalComparison(res.metadata.historicalComparison);
        }
        return res;
      }

      case 'RELEASE': {
        const executionResult: Partial<TestExecutionResult> = {
          bugObservations: rawState.bugObservations,
          journeyResults: rawState.journeyResults,
          apiTestResults: rawState.apiResponses,
          securityFindings: rawState.securityFindings,
          performanceFindings: rawState.performanceFindings,
          accessibilityFindings: rawState.accessibilityFindings,
          historicalComparison: rawState.historicalComparison,
        };
        const res = await ReleaseAdapter.execute(task, targetUrl, executionResult, {
          projectId: this.options.projectId,
          productModel: rawState.productModel,
        });
        if (res.metadata?.releaseAssessment) {
          this.stateManager.setReleaseAssessment(res.metadata.releaseAssessment);
        }
        return res;
      }

      default:
        return {
          taskId: task.id,
          status: 'NOT_AVAILABLE',
          target: task.target,
          domain: task.domain,
          findings: [],
          evidence: [],
          observations: [],
          durationMs: 0,
          error: `Unsupported domain adapter: ${task.domain}`,
        };
    }
  }
}
