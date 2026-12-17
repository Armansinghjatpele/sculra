// ==============================================================================
// Sculra AI QA Budget Tracker (worker/src/ai-qa/budget.ts)
// ==============================================================================
// Enforces strict bounded limits on AI iterations, provider calls, tokens,
// USD spend per run, actions, and elapsed execution time.

import { AIQABudget, AIQAConfig, AIQAStopReason, DEFAULT_AI_QA_CONFIG } from './types';

function readPositiveNumberEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export const DEFAULT_MAX_AI_TOKENS_PER_RUN = DEFAULT_AI_QA_CONFIG.maxTotalTokens;
export const DEFAULT_MAX_AI_SPEND_USD_PER_RUN = DEFAULT_AI_QA_CONFIG.maxSpendUsd;
export const DEFAULT_MAX_AI_COMPLETION_TOKENS = DEFAULT_AI_QA_CONFIG.maxCompletionTokensPerCall;

// Conservative pricing rates (USD per 1,000 tokens)
const MODEL_PRICING_PER_1K: Record<string, { promptUsd: number; completionUsd: number }> = {
  'gpt-4o-mini': { promptUsd: 0.00015, completionUsd: 0.0006 },
  'gpt-4.1-mini': { promptUsd: 0.0004, completionUsd: 0.0016 },
  'gpt-4o': { promptUsd: 0.0025, completionUsd: 0.01 },
  'gpt-4.1': { promptUsd: 0.002, completionUsd: 0.008 },
  'o3-mini': { promptUsd: 0.0011, completionUsd: 0.0044 },
};

const DEFAULT_FALLBACK_PRICING = { promptUsd: 0.0025, completionUsd: 0.01 };

export function estimateAICallCostUsd(
  model: string,
  promptTokens: number,
  completionTokens: number
): number {
  const safePrompt = Math.max(0, Number(promptTokens) || 0);
  const safeCompletion = Math.max(0, Number(completionTokens) || 0);
  const key = Object.keys(MODEL_PRICING_PER_1K).find((k) =>
    (model || '').toLowerCase().startsWith(k)
  );
  const rate = key ? MODEL_PRICING_PER_1K[key] : DEFAULT_FALLBACK_PRICING;
  const usd = (safePrompt / 1000) * rate.promptUsd + (safeCompletion / 1000) * rate.completionUsd;
  return Number(usd.toFixed(6));
}

export class AIQABudgetTracker {
  private maxIterations: number;
  private currentIteration = 0;
  private maxCalls: number;
  private callsMade = 0;
  private maxTotalActions: number;
  private actionsExecuted = 0;
  private maxAiTimeMs: number;
  private startTimeMs: number;
  private maxActionsPerJourney: number;
  private maxTotalTokens: number;
  private tokensUsed = 0;
  private maxSpendUsd: number;
  private spendUsd = 0;
  private maxCompletionTokensPerCall: number;

  constructor(config: Partial<AIQAConfig> = {}) {
    this.maxIterations = config.maxIterations || DEFAULT_AI_QA_CONFIG.maxIterations;
    this.maxCalls = config.maxCalls || DEFAULT_AI_QA_CONFIG.maxCalls;
    this.maxTotalActions = config.maxTotalActions || DEFAULT_AI_QA_CONFIG.maxTotalActions;
    this.maxAiTimeMs = config.maxAiTimeMs || DEFAULT_AI_QA_CONFIG.maxAiTimeMs;
    this.maxActionsPerJourney =
      config.maxActionsPerJourney || DEFAULT_AI_QA_CONFIG.maxActionsPerJourney;
    this.maxTotalTokens =
      config.maxTotalTokens ||
      readPositiveNumberEnv('SCULRA_MAX_AI_TOKENS_PER_RUN', DEFAULT_MAX_AI_TOKENS_PER_RUN);
    this.maxSpendUsd =
      config.maxSpendUsd ||
      readPositiveNumberEnv('SCULRA_MAX_AI_SPEND_USD_PER_RUN', DEFAULT_MAX_AI_SPEND_USD_PER_RUN);
    this.maxCompletionTokensPerCall =
      config.maxCompletionTokensPerCall ||
      readPositiveNumberEnv(
        'SCULRA_MAX_AI_COMPLETION_TOKENS',
        DEFAULT_MAX_AI_COMPLETION_TOKENS
      );
    this.startTimeMs = Date.now();
  }

  getBudgetState(): AIQABudget {
    const elapsed = Date.now() - this.startTimeMs;
    return {
      maxIterations: this.maxIterations,
      currentIteration: this.currentIteration,
      remainingIterations: Math.max(0, this.maxIterations - this.currentIteration),
      maxCalls: this.maxCalls,
      callsMade: this.callsMade,
      maxTotalActions: this.maxTotalActions,
      actionsExecuted: this.actionsExecuted,
      maxAiTimeMs: this.maxAiTimeMs,
      elapsedTimeMs: elapsed,
      maxActionsPerJourney: this.maxActionsPerJourney,
      maxTotalTokens: this.maxTotalTokens,
      tokensUsed: this.tokensUsed,
      maxSpendUsd: this.maxSpendUsd,
      spendUsd: Number(this.spendUsd.toFixed(6)),
      maxCompletionTokensPerCall: this.maxCompletionTokensPerCall,
    };
  }

  getCompletionTokenLimit(): number {
    const remainingTokens = Math.max(0, this.maxTotalTokens - this.tokensUsed);
    if (remainingTokens <= 0) {
      return 1;
    }
    return Math.min(this.maxCompletionTokensPerCall, remainingTokens);
  }

  canMakeCall(): { allowed: boolean; reason?: AIQAStopReason; message?: string } {
    if (this.callsMade >= this.maxCalls) {
      return {
        allowed: false,
        reason: 'BUDGET_EXHAUSTED',
        message: `Max provider call limit reached (${this.callsMade}/${this.maxCalls}).`,
      };
    }

    if (this.tokensUsed >= this.maxTotalTokens) {
      return {
        allowed: false,
        reason: 'BUDGET_EXHAUSTED',
        message: `Max AI token limit reached (${this.tokensUsed}/${this.maxTotalTokens}).`,
      };
    }

    if (this.spendUsd >= this.maxSpendUsd) {
      return {
        allowed: false,
        reason: 'BUDGET_EXHAUSTED',
        message: `Max AI spend budget exhausted ($${this.spendUsd.toFixed(4)} >= $${this.maxSpendUsd.toFixed(4)}).`,
      };
    }

    const elapsed = Date.now() - this.startTimeMs;
    if (elapsed >= this.maxAiTimeMs) {
      return {
        allowed: false,
        reason: 'BUDGET_EXHAUSTED',
        message: `Max execution time exceeded (${elapsed}ms >= ${this.maxAiTimeMs}ms).`,
      };
    }

    return { allowed: true };
  }

  canStartNextIteration(): { allowed: boolean; reason?: AIQAStopReason; message?: string } {
    if (this.currentIteration >= this.maxIterations) {
      return {
        allowed: false,
        reason: 'BUDGET_EXHAUSTED',
        message: `Max iteration limit reached (${this.currentIteration}/${this.maxIterations}).`,
      };
    }

    const callCheck = this.canMakeCall();
    if (!callCheck.allowed) {
      return callCheck;
    }

    if (this.actionsExecuted >= this.maxTotalActions) {
      return {
        allowed: false,
        reason: 'BUDGET_EXHAUSTED',
        message: `Max action budget reached (${this.actionsExecuted}/${this.maxTotalActions}).`,
      };
    }

    return { allowed: true };
  }

  incrementIteration(): number {
    this.currentIteration++;
    return this.currentIteration;
  }

  recordCall(): void {
    this.callsMade++;
  }

  recordTokenUsage(usage: {
    model?: string;
    promptTokens?: number | null;
    completionTokens?: number | null;
    totalTokens?: number | null;
  }): void {
    const prompt = Math.max(0, Number(usage.promptTokens) || 0);
    const completion = Math.max(0, Number(usage.completionTokens) || 0);
    const total = Math.max(Number(usage.totalTokens) || 0, prompt + completion);

    this.tokensUsed += total;
    this.spendUsd = Number(
      (this.spendUsd + estimateAICallCostUsd(usage.model || 'gpt-4o-mini', prompt, completion)).toFixed(
        6
      )
    );
  }

  recordActions(count: number): void {
    this.actionsExecuted += count;
  }
}
