// ==============================================================================
// Sculra Guarded Job State Finalizer (worker/src/execution/job-finalizer.ts)
// ==============================================================================

import { SupabaseClient } from '@supabase/supabase-js';
import { ExecutionJob, ExecutionResult, ExecutionJobStatus } from './types';
import { WorkerLogger } from '../logger';

export interface FinalizationOutcome {
  success: boolean;
  conflict: boolean;
  idempotent?: boolean;
  finalStatus: string;
  error?: string;
}

const TERMINAL_CAMPAIGN_STATUSES = new Set(['COMPLETED', 'FAILED', 'CANCELLED']);
const ACTIVE_CAMPAIGN_STATUSES = ['QUEUED', 'PLANNING', 'READY', 'RUNNING', 'PAUSED', 'CANCELLING'];
const TERMINAL_TEST_RUN_STATUSES = new Set(['passed', 'failed', 'cancelled']);
const ACTIVE_TEST_RUN_STATUSES = ['queued', 'running'];

export class JobFinalizer {
  private supabase: SupabaseClient | null;
  private logger: WorkerLogger;

  constructor(supabaseClient?: SupabaseClient | null) {
    this.supabase = supabaseClient || null;
    this.logger = new WorkerLogger('finalizer');
  }

  /**
   * Guarded idempotent finalizer that transitions an active job to terminal state and clears its lease.
   * Rejects transitions when the row is already terminal in a conflicting state or owned by another worker,
   * while treating identical repeat finalization by the same worker as idempotent success.
   */
  async finalizeJob(
    job: ExecutionJob,
    result: ExecutionResult
  ): Promise<FinalizationOutcome> {
    if (!this.supabase) {
      return { success: true, conflict: false, finalStatus: result.status };
    }

    const nowIso = new Date().toISOString();
    const isCampaign = job.jobType === 'CAMPAIGN';
    const table = isCampaign ? 'qa_campaigns' : 'test_runs';
    const activeStatuses = isCampaign ? ACTIVE_CAMPAIGN_STATUSES : ACTIVE_TEST_RUN_STATUSES;
    const terminalStatuses = isCampaign ? TERMINAL_CAMPAIGN_STATUSES : TERMINAL_TEST_RUN_STATUSES;

    // Map canonical status to table-specific status enum / string cleanly.
    // A failed or cancelled outcome must never be reported as successful.
    const statusUpper = String(result.status || '').toUpperCase();
    const isExplicitCancelled = statusUpper === 'CANCELLED';
    const isExplicitFailedOrTimeout = statusUpper === 'FAILED' || statusUpper === 'TIMEOUT';
    const isSuccessfulCompletion =
      Boolean(result.success) &&
      !isExplicitCancelled &&
      !isExplicitFailedOrTimeout &&
      (statusUpper === 'COMPLETED' || statusUpper === 'PASSED');

    let dbStatus: string;
    if (isCampaign) {
      dbStatus = isSuccessfulCompletion ? 'COMPLETED' : isExplicitCancelled ? 'CANCELLED' : 'FAILED';
    } else {
      dbStatus = isSuccessfulCompletion ? 'passed' : isExplicitCancelled ? 'cancelled' : 'failed';
    }

    // Best-effort inspect current state beforehand when client supports .select(), so we:
    // 1) avoid overwriting an already-persisted score when a retry/timeout yields undefined score, and
    // 2) preserve idempotency if an identical repeat call arrives on a terminal row.
    let preExistingRow: { id?: string; worker_id?: string | null; status?: string; overall_score?: number | null } | null = null;
    try {
      const tableRef: any = this.supabase.from(table);
      if (tableRef && typeof tableRef.select === 'function') {
        const selectCols = isCampaign ? 'id, worker_id, status' : 'id, worker_id, status, overall_score';
        const q = tableRef.select(selectCols);
        if (q && typeof q.eq === 'function') {
          const eqQ = q.eq('id', job.jobId);
          const fetched =
            typeof eqQ?.maybeSingle === 'function'
              ? await eqQ.maybeSingle()
              : typeof eqQ?.single === 'function'
              ? await eqQ.single()
              : null;
          if (fetched?.data) {
            preExistingRow = fetched.data;
          }
        }
      }
    } catch {
      // Optional pre-check; atomic conditional update below enforces DB state.
    }

    if (preExistingRow && preExistingRow.status && terminalStatuses.has(preExistingRow.status)) {
      const sameOwner =
        !job.workerId ||
        preExistingRow.worker_id === job.workerId ||
        preExistingRow.worker_id === null;
      if (preExistingRow.status === dbStatus && sameOwner) {
        return {
          success: true,
          conflict: false,
          idempotent: true,
          finalStatus: preExistingRow.status,
        };
      }
      this.logger.warn('finalization_rejected_terminal_state', {
        jobId: job.jobId,
        workerId: job.workerId,
        existingStatus: preExistingRow.status,
        attemptedStatus: dbStatus,
      });
      return {
        success: false,
        conflict: true,
        finalStatus: preExistingRow.status,
        error: `Job is already in terminal state "${preExistingRow.status}" and cannot be overwritten.`,
      };
    }

    const updatePayload: Record<string, any> = {
      status: dbStatus,
      completed_at: nowIso,
      updated_at: nowIso,
      lease_expires_at: null, // Always release lease on terminal completion
      error_code: isSuccessfulCompletion ? null : result.errorCode || 'EXECUTION_FAILED',
      error_message: isSuccessfulCompletion ? null : result.error || null,
    };

    if (isCampaign) {
      if (result.summary) {
        updatePayload.summary = result.summary;
      }
    } else {
      const hasValidMeasuredScore =
        typeof result.releaseScore === 'number' && Number.isFinite(result.releaseScore);
      if (hasValidMeasuredScore) {
        updatePayload.overall_score = Math.max(0, Math.min(100, Math.round(result.releaseScore!)));
      } else if (
        preExistingRow?.overall_score === undefined ||
        preExistingRow?.overall_score === null
      ) {
        // Preserve already-persisted score if timeout/cancellation happens after scoring; otherwise keep explicit NULL (never synthetic 50/100)
        if (!isExplicitCancelled && statusUpper !== 'TIMEOUT') {
          updatePayload.overall_score = null;
        }
      }
    }

    // Atomic conditional update: must match id, active worker lease (if provided), and non-terminal status
    let query: any = this.supabase
      .from(table)
      .update(updatePayload)
      .eq('id', job.jobId);

    if (job.workerId) {
      query = query.eq('worker_id', job.workerId);
    }
    if (query && typeof query.in === 'function') {
      query = query.in('status', activeStatuses);
    }

    const { data, error } = await query.select('id, worker_id, status').maybeSingle();

    if (error) {
      this.logger.error('finalization_db_error', {
        jobId: job.jobId,
        jobType: job.jobType,
        error: error.message,
      });
      return {
        success: false,
        conflict: false,
        finalStatus: dbStatus,
        error: error.message,
      };
    }

    if (!data) {
      // Re-inspect post-conflict state if possible to distinguish idempotent race vs lease conflict / terminal state
      try {
        const tableRef: any = this.supabase.from(table);
        if (tableRef && typeof tableRef.select === 'function') {
          const post = await tableRef
            .select('id, worker_id, status')
            .eq('id', job.jobId)
            .maybeSingle?.();
          if (post?.data) {
            const sameOwner =
              !job.workerId ||
              post.data.worker_id === job.workerId ||
              post.data.worker_id === null;
            if (post.data.status === dbStatus && sameOwner) {
              return {
                success: true,
                conflict: false,
                idempotent: true,
                finalStatus: post.data.status,
              };
            }
          }
        }
      } catch {
        // Fall through to standard conflict return
      }

      this.logger.warn('finalization_conflict_lease_lost', {
        jobId: job.jobId,
        workerId: job.workerId,
        jobType: job.jobType,
        attemptedStatus: dbStatus,
      });
      return {
        success: false,
        conflict: true,
        finalStatus: dbStatus,
        error: 'Job lease was reclaimed or modified by another worker during execution',
      };
    }

    this.logger.log('job_finalized_successfully', {
      jobId: job.jobId,
      workerId: job.workerId,
      finalStatus: dbStatus,
    });

    return {
      success: true,
      conflict: false,
      finalStatus: dbStatus,
    };
  }
}
