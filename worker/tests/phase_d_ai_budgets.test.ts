import { describe, it, expect, vi } from 'vitest';
import { AIQABudgetTracker, estimateAICallCostUsd } from '../src/ai-qa/budget';
import { OpenAIQAProvider } from '../src/ai-qa/openai-provider';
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
});
