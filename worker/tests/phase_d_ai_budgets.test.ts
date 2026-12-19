import { describe, it, expect, vi } from 'vitest';
import {
  AIQABudgetTracker,
  assertSupportedAIModel,
  estimateAICallCostUsd,
  estimateTokensFromText,
} from '../src/ai-qa/budget';
import { OpenAIQAProvider } from '../src/ai-qa/openai-provider';
import { createAIQAProvider } from '../src/ai-qa/factory';
import { ReleaseAnalyzer } from '../src/release/analyzer';
import { DeterministicReleaseScorer } from '../src/release/scorer';
import { AIQAOrchestrator } from '../src/ai-qa/orchestrator';
import { CampaignStateManager } from '../src/campaign/state';
import { pushBoundedScreenshot } from '../src/runner';
import { AIRootCauseAnalyzer } from '../src/remediation/ai-analyzer';
import { HistoricalAIInterpreter } from '../src/history/ai-interpreter';
import { FixPatchGenerator } from '../src/fix-agent/patch-generator';
import { AIProviderError } from '../src/ai-qa/errors';

describe('Prompt 92 Phase D — Worker AI Token, Spend & Completion Caps', () => {
  it('tracks token usage and estimated USD spend and blocks further iterations on exhaustion', () => {
    const tracker = new AIQABudgetTracker({
      maxIterations: 5,
      maxCalls: 10,
      maxTotalTokens: 1000,
      maxSpendUsd: 0.01,
      maxCompletionTokensPerCall: 400,
    });

    expect(tracker.getCompletionTokenLimit()).toBe(400);
    expect(tracker.canStartNextIteration().allowed).toBe(true);

    tracker.recordTokenUsage({
      model: 'gpt-4o-mini',
      promptTokens: 600,
      completionTokens: 250,
      totalTokens: 850,
    });
    // Remaining headroom should tighten max_completion_tokens
    expect(tracker.getCompletionTokenLimit()).toBe(150);

    tracker.recordTokenUsage({
      model: 'gpt-4o-mini',
      promptTokens: 100,
      completionTokens: 100,
      totalTokens: 200,
    });

    const denied = tracker.canStartNextIteration();
    expect(denied.allowed).toBe(false);
    expect(denied.reason).toBe('BUDGET_EXHAUSTED');
    expect(denied.message).toMatch(/token limit/i);

    const usdTracker = new AIQABudgetTracker({
      maxTotalTokens: 1_000_000,
      maxSpendUsd: 0.005,
    });
    usdTracker.recordTokenUsage({
      model: 'gpt-4o',
      promptTokens: 1000,
      completionTokens: 1000,
    });
    expect(estimateAICallCostUsd('gpt-4o', 1000, 1000)).toBeGreaterThan(0.01);
    const usdDenied = usdTracker.canMakeCall();
    expect(usdDenied.allowed).toBe(false);
    expect(usdDenied.message).toMatch(/spend budget exhausted/i);
  });

  it('passes max_completion_tokens on OpenAIQAProvider calls and stops with AI_BUDGET_EXHAUSTED when cap hits', async () => {
    const tracker = new AIQABudgetTracker({
      maxCalls: 5,
      maxTotalTokens: 500,
      maxCompletionTokensPerCall: 300,
    });

    const createMock = vi.fn(async () => ({
      choices: [
        {
          message: {
            content: JSON.stringify({
              version: '1.0',
              planId: 'plan-1',
              iteration: 1,
              reasoningSummary: 'Verify home page navigation cleanly',
              priority: 'MEDIUM',
              hypotheses: [],
              actions: [
                {
                  id: 'act-1',
                  type: 'NAVIGATE',
                  targetDescription: 'Home page',
                  pageUrl: 'https://example.com/',
                },
              ],
              expectedOutcomes: [{ id: 'exp-1', description: 'Loads cleanly' }],
              stopConditions: [],
            }),
          },
        },
      ],
      usage: {
        prompt_tokens: 400,
        completion_tokens: 150,
        total_tokens: 550,
      },
    }));

    const provider = new OpenAIQAProvider({
      apiKey: 'fake-key',
      client: { chat: { completions: { create: createMock } } } as any,
      budgetTracker: tracker,
    });

    const ctx: any = {
      testRunId: 'run-1',
      projectId: 'proj-1',
      targetUrl: 'https://example.com',
      scopeOrigin: 'https://example.com',
      discoveredPages: [],
      existingIssues: [],
      previousJourneys: [],
      recentObservations: [],
      previousPlans: [],
      previousResults: [],
      iteration: 1,
      budget: tracker.getBudgetState(),
      untrustedPageDataNotice: 'untrusted',
    };

    const plan = await provider.generatePlan(ctx);
    expect(plan.planId).toBe('plan-1');
    expect(createMock).toHaveBeenCalledTimes(1);
    expect((createMock.mock.calls[0] as any[])[0].max_completion_tokens).toBe(300);

    // Second call must reject immediately without invoking OpenAI client again
    await expect(provider.generatePlan(ctx)).rejects.toMatchObject({
      code: 'AI_BUDGET_EXHAUSTED',
    });
    await expect(provider.generatePlan(ctx)).rejects.toBeInstanceOf(AIProviderError);
    expect(createMock).toHaveBeenCalledTimes(1);
  });

  it('degrades remediation, historical interpreter, and patch generator to deterministic fallbacks when budget is exhausted', async () => {
    const exhaustedTracker = new AIQABudgetTracker({
      maxTotalTokens: 100,
    });
    exhaustedTracker.recordTokenUsage({ promptTokens: 80, completionTokens: 40, totalTokens: 120 });

    const createMock = vi.fn();
    const mockOpenAI = { chat: { completions: { create: createMock } } } as any;

    const analyzer = new AIRootCauseAnalyzer({
      apiKey: 'fake',
      client: mockOpenAI,
      budgetTracker: exhaustedTracker,
    });
    const remediationRes = await analyzer.analyze(
      { id: 'obs-1', title: '500 Error', type: 'NETWORK_ERROR', severity: 'HIGH', pageUrl: 'https://example.com' } as any,
      [],
      { files: [], totalBytes: 0, truncated: false } as any,
      { hasRecentChanges: false, changedFiles: [], recentCommits: [] } as any,
      { priorOccurrences: 0, isRegression: false } as any,
      [],
      []
    );
    expect(remediationRes).toBeNull();

    const patchGen = new FixPatchGenerator({
      apiKey: 'fake',
      client: mockOpenAI,
      budgetTracker: exhaustedTracker,
    });
    const patch = await patchGen.generatePatch(
      {
        diagnosis: { category: 'NETWORK_ERROR', summary: 'Null check missing', directLocations: [] },
        confidence: 'medium',
        fixPlan: {
          summary: 'Add guard',
          steps: [
            {
              targetFile: 'src/app.ts',
              targetSymbol: 'handleReq',
              action: 'VALIDATE_INPUT',
              description: 'Validate request payload',
            },
          ],
        },
      } as any,
      [{ path: 'src/app.ts', content: 'export function handleReq() {\n  return true;\n}\n', language: 'ts', sizeBytes: 40 }]
    );
    expect(patch.isDeterministic).toBe(true);

    const hist = await HistoricalAIInterpreter.interpret({
      summary: {
        comparisonStatus: 'BASELINE_MISSING',
        scoreDelta: 0,
        releaseTrend: 'STABLE',
        totalTestedTargetsCount: 1,
      } as any,
      regressions: [],
      recoveries: [],
      recurrences: [],
      notRetested: [],
      stabilitySignals: [],
      coverageTrends: [],
      metricDeltas: [],
      client: mockOpenAI,
      budgetTracker: exhaustedTracker,
    });
    expect(hist.executiveSummary).toBeTruthy();
    expect(createMock).not.toHaveBeenCalled();
  });

  it('rejects unsupported AI models and providers while marking tracker spend as estimated', () => {
    expect(assertSupportedAIModel('gpt-4o-mini')).toBe('gpt-4o-mini');
    expect(assertSupportedAIModel('gpt-4o-2024-11-20')).toBe('gpt-4o-2024-11-20');
    expect(() => assertSupportedAIModel('gpt-4o-custom-unknown')).toThrowError(AIProviderError);
    expect(() => estimateAICallCostUsd('claude-3-opus', 100, 50)).toThrowError(AIProviderError);
    expect(() => createAIQAProvider({ provider: 'anthropic' as any })).toThrowError(AIProviderError);

    expect(
      () =>
        new OpenAIQAProvider({
          apiKey: 'fake-key',
          model: 'bogus-unlisted-model',
          client: { chat: { completions: { create: vi.fn() } } } as any,
        })
    ).toThrowError(/Unsupported OpenAI model/);

    const tracker = new AIQABudgetTracker();
    expect(tracker.getBudgetState().isEstimatedSpend).toBe(true);
  });

  it('accounts estimated tokens on HTTP 429 retries and missing usage, halting when retry burns remaining budget', async () => {
    // Tight budget enough for 1 failed prompt attempt estimation (~500 tokens), blocking excessive retries
    const tracker = new AIQABudgetTracker({
      maxCalls: 5,
      maxTotalTokens: 450,
    });

    const rateLimitedErr: any = new Error('Too Many Requests');
    rateLimitedErr.status = 429;
    const createMock = vi.fn().mockRejectedValueOnce(rateLimitedErr);

    const provider = new OpenAIQAProvider({
      apiKey: 'fake-key',
      maxRetries: 2,
      client: { chat: { completions: { create: createMock } } } as any,
      budgetTracker: tracker,
    });

    const ctx: any = {
      testRunId: 'run-retry-cap',
      projectId: 'proj-retry-cap',
      targetUrl: 'https://example.com',
      scopeOrigin: 'https://example.com',
      discoveredPages: [],
      existingIssues: [],
      previousJourneys: [],
      recentObservations: [],
      previousPlans: [],
      previousResults: [],
      iteration: 1,
      budget: tracker.getBudgetState(),
      untrustedPageDataNotice: 'untrusted',
    };

    await expect(provider.generatePlan(ctx)).rejects.toMatchObject({
      code: 'AI_BUDGET_EXHAUSTED',
    });
    expect(createMock).toHaveBeenCalledTimes(1);
    expect(tracker.getBudgetState().tokensUsed).toBeGreaterThan(450);

    // Missing `response.usage` still charges estimated tokens
    const noUsageTracker = new AIQABudgetTracker({ maxTotalTokens: 10000 });
    const noUsageCreate = vi.fn(async () => ({
      choices: [
        {
          message: {
            content: JSON.stringify({
              version: '1.0',
              planId: 'plan-nousage',
              iteration: 1,
              reasoningSummary: 'Verify home page navigation cleanly',
              priority: 'MEDIUM',
              hypotheses: [],
              actions: [{ id: 'a1', type: 'NAVIGATE', targetDescription: 'Home', pageUrl: 'https://example.com/' }],
              expectedOutcomes: [{ id: 'e1', description: 'Loads' }],
              stopConditions: [],
            }),
          },
        },
      ],
    }));
    const noUsageProvider = new OpenAIQAProvider({
      apiKey: 'fake-key',
      client: { chat: { completions: { create: noUsageCreate } } } as any,
      budgetTracker: noUsageTracker,
    });
    await noUsageProvider.generatePlan(ctx);
    expect(noUsageTracker.getBudgetState().tokensUsed).toBeGreaterThanOrEqual(
      estimateTokensFromText('Verify home page navigation cleanly')
    );
  });

  it('enforces a single shared AIQABudgetTracker across planning and release analysis', async () => {
    const sharedTracker = new AIQABudgetTracker({
      maxCalls: 2,
      maxTotalTokens: 50_000,
    });

    const createMock = vi
      .fn()
      .mockResolvedValueOnce({
        choices: [
          {
            message: {
              content: JSON.stringify({
                version: '1.0',
                planId: 'plan-shared-1',
                iteration: 1,
                reasoningSummary: 'Check primary flow',
                priority: 'MEDIUM',
                hypotheses: [],
                actions: [{ id: 'a1', type: 'NAVIGATE', targetDescription: 'Home', pageUrl: 'https://example.com/' }],
                expectedOutcomes: [{ id: 'e1', description: 'Loads' }],
                stopConditions: [],
              }),
            },
          },
        ],
        usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
      })
      .mockResolvedValueOnce({
        choices: [
          {
            message: {
              content: JSON.stringify({
                summary: 'Release ready based on deterministic score.',
                keyRisks: [],
                strengths: ['Primary route loads cleanly'],
                evidenceGaps: [],
                recommendedActions: [],
                releaseExplanation: 'Deterministic metrics satisfy readiness thresholds.',
                confidence: 'high',
              }),
            },
          },
        ],
        usage: { prompt_tokens: 120, completion_tokens: 60, total_tokens: 180 },
      });

    const sharedProvider = new OpenAIQAProvider({
      apiKey: 'fake-key',
      client: { chat: { completions: { create: createMock } } } as any,
      budgetTracker: sharedTracker,
    });

    const ctx: any = {
      testRunId: 'run-shared-1',
      projectId: 'proj-shared-1',
      targetUrl: 'https://example.com',
      scopeOrigin: 'https://example.com',
      discoveredPages: [],
      existingIssues: [],
      previousJourneys: [],
      recentObservations: [],
      previousPlans: [],
      previousResults: [],
      iteration: 1,
      budget: sharedTracker.getBudgetState(),
      untrustedPageDataNotice: 'untrusted',
    };

    await sharedProvider.generatePlan(ctx);
    const analyzer = new ReleaseAnalyzer(sharedProvider);
    const assessment = DeterministicReleaseScorer.calculateAssessment({
      testRunId: 'run-shared-1',
      projectId: 'proj-shared-1',
      testRunStatus: 'passed',
      targetUrl: 'https://example.com',
    });
    const aiAnalysis = await analyzer.analyze(assessment, 'https://example.com');
    expect(aiAnalysis?.summary).toBe('Release ready based on deterministic score.');

    expect(sharedTracker.getBudgetState().callsMade).toBe(2);
    expect(sharedTracker.getBudgetState().tokensUsed).toBe(330);

    // 3rd call on shared tracker must block across subsystems
    await expect(sharedProvider.generatePlan(ctx)).rejects.toMatchObject({
      code: 'AI_BUDGET_EXHAUSTED',
    });
    expect(createMock).toHaveBeenCalledTimes(2);

    // Orchestrator stops cleanly with BUDGET_EXHAUSTED & synced remainingBudget when shared tracker is spent
    const orchestrator = new AIQAOrchestrator(
      {} as any,
      'https://example.com',
      {
        provider: sharedProvider,
        budgetTracker: sharedTracker,
      }
    );
    const orchResult = await orchestrator.execute('run-shared-1', 'proj-shared-1');
    expect(orchResult.finalStopReason).toBe('BUDGET_EXHAUSTED');
    expect(orchResult.finalState?.remainingBudget.callsMade).toBe(2);
  });

  it('caps in-memory screenshots during execution and parallel campaign state merges', () => {
    const capState = { max: 2, warned: false };
    const buffer: any[] = [];
    const shot = (n: number) => ({
      title: `Shot ${n}`,
      buffer: Buffer.from([n]),
      mimeType: 'image/png',
      timestamp: new Date().toISOString(),
    });

    expect(pushBoundedScreenshot(buffer, shot(1), capState)).toBe(true);
    expect(pushBoundedScreenshot(buffer, shot(2), capState)).toBe(true);
    expect(pushBoundedScreenshot(buffer, shot(3), capState)).toBe(false);
    expect(buffer).toHaveLength(2);
    expect(capState.warned).toBe(true);

    const prevMax = process.env.SCULRA_MAX_SCREENSHOTS_PER_RUN;
    process.env.SCULRA_MAX_SCREENSHOTS_PER_RUN = '3';
    try {
      const stateMgr = new CampaignStateManager('camp-cap', 'proj-cap', {
        name: 'Cap Campaign',
        objective: 'RELEASE_GATE',
        domains: ['VISUAL'],
      });
      stateMgr.mergeScreenshots([shot(1), shot(2)]);
      stateMgr.mergeScreenshots([shot(3), shot(4), shot(5)]);
      expect(stateMgr.rawState.screenshots).toHaveLength(3);
    } finally {
      if (prevMax === undefined) {
        delete process.env.SCULRA_MAX_SCREENSHOTS_PER_RUN;
      } else {
        process.env.SCULRA_MAX_SCREENSHOTS_PER_RUN = prevMax;
      }
    }
  });
});
