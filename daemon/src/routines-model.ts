/**
 * routines-model.ts – the routines document, task input types, limits and
 * result shapes shared by the lifecycle service in routines.ts.
 */

import { defineDoc } from "@earendil-works/pi-durable";
import type {
  ConversationDocToken,
  ConversationId,
  NextTaskState,
  RunningTask,
  SubmissionRecord,
  TaskRuntime,
} from "@earendil-works/pi-durable";
import { ROUTINE_REQUEST_PREFIX } from "./markers.js";
import type { RoutinePromptInput } from "./routines-prompt.js";
import { whenSummary } from "./routines-rules.js";
import type { RoutineRule } from "./routines-rules.js";

// ─── Limits ───────────────────────────────────────────────────────────────────

/** At most this many routines per bot, paused and done ones included. */
export const MAX_ROUTINES = 5;

/** Routine run history kept per routine. */
export const MAX_ROUTINE_RUNS = 20;

/** Registered task kind of the routine runner. */
export const ROUTINE_TASK_KIND = "hydra.routine";

/**
 * Request-id namespace of routine runs.  Defined in markers.ts with every other
 * daemon namespace, so the turn-origin classifier and the runner cannot drift.
 */
export { ROUTINE_REQUEST_PREFIX };

/**
 * Longest wait between queued-expiry sweeps.  A run queued behind a busy chat is
 * withdrawn within this of its deadline, whatever the routine's rule.
 */
export const QUEUED_SWEEP_INTERVAL_MS = 30_000;

// ─── Doc ──────────────────────────────────────────────────────────────────────

/**
 * Status of one recorded run.
 *
 *   queued   recorded, its input admitted or about to be, not seen running yet;
 *   running  pi-durable placed its input in the transcript;
 *   replied  it ended with a final answer a person can read;
 *   quiet    it posted nothing visible at the end (NO_REPLY, or no text at all);
 *   failed   it was placed and settled without an answer (aborted, model error);
 *   missed   it never reached the chat (late, busy, withdrawn, interrupted).
 *
 * `replied` only says the model answered; it never claims the work succeeded —
 * a run can report a broken source in perfectly good prose.
 */
export type RoutineRunStatus = "queued" | "running" | "replied" | "quiet" | "failed" | "missed";

/** Forward-only order of the run statuses: a run never moves back down it. */
export const RUN_STATUS_ORDER: Readonly<Record<RoutineRunStatus, number>> = {
  queued: 0,
  running: 1,
  replied: 2,
  quiet: 2,
  failed: 2,
  missed: 2,
};

/** Whether a status is one a run can never leave. */
export function isRunFinal(status: RoutineRunStatus): boolean {
  return RUN_STATUS_ORDER[status] >= RUN_STATUS_ORDER.replied;
}

export type RoutineRunTrigger = "scheduled" | "manual";

/**
 * What Run Now reports about the input it admitted: the chat took it now
 * ("running"), holds it queued behind the current turn, or the run did not
 * happen ("missed").  "done" only appears when a client run id is reported
 * again after its input settled.  It answers where the input is, not what the
 * run achieved: the run's own record carries that.
 */
export type RoutineRunNowStatus = "queued" | "running" | "done" | "missed";

/**
 * A cancellation a fence committed: exactly the request the mutation must
 * withdraw.  Persisted on the routine so a crash between the fence and the
 * withdrawal is completed by startup recovery instead of leaving an obsolete
 * input queued.
 */
export type PendingCancellation = {
  runId: string;
  requestId: string;
  /** Why it is cancelled: "paused", "updated" or "deleted". */
  reason: string;
};

/** One entry of a routine's bounded run history. */
export type RoutineRunRecord = {
  /** Stable run id: from the slot (scheduled) or the client key (manual). */
  id: string;
  trigger: RoutineRunTrigger;
  /** Due time of the occurrence; for a manual run, when it was requested. */
  scheduledAt: number;
  /** When the intent was recorded. */
  queuedAt: number;
  status: RoutineRunStatus;
  /**
   * Why it was missed (`late`, `next_slot`, `busy`, `queued_expired`, `paused`,
   * `updated`, `deleted`, `interrupted`) or failed (`aborted`, `model_error`,
   * `no_model`, `reset`, `faulted`, `stale`, `error`).  Empty for a replied or
   * quiet run.  Always one of those fixed codes, never upstream or provider
   * text: a reason is for a person to read, not a log.
   */
  reason: string;
  requestId: string;
  /** Durable submission id once admitted; 0 until then. */
  submissionId: number;
  /** When the run was first seen running; 0 when its start was never observed. */
  startedAt: number;
  /** When it settled (replied, quiet, failed, missed); 0 until then. */
  finishedAt: number;
};

/**
 * The routine's one outstanding run: reserved in the commit that records the
 * dispatch, and cleared once its input is no longer queued.  It is kept out of
 * the bounded history so trimming can never lose the run we must withdraw.
 */
export type OutstandingRun = {
  runId: string;
  requestId: string;
  trigger: RoutineRunTrigger;
  /** Due time of a scheduled run; request time of a manual one. */
  scheduledAt: number;
  /** When a still-queued input is withdrawn: the due (or request) time + grace. */
  expiresAt: number;
  /** Routine revision that authorised the run. */
  revision: number;
};

/** One routine.  `whenSummary` is derived from `rule` and never stored. */
export type RoutineRecord = {
  id: string;
  name: string;
  instruction: string;
  rule: RoutineRule;
  active: boolean;
  /** A `once` routine that has fired stays listed as done. */
  done: boolean;
  /** Bumped by every mutation; fences old tasks and late abort handlers. */
  revision: number;
  /** Current runner task id; 0 when there is none. */
  taskId: number;
  /** Next due slot (epoch ms); 0 when there is none (paused, done). */
  nextAt: number;
  createdAt: number;
  updatedAt: number;
  /** Last MAX_ROUTINE_RUNS runs, oldest first. */
  runs: RoutineRunRecord[];
  /** The one run that may still be queued; null when there is none. */
  outstanding: OutstandingRun | null;
  /**
   * Why the routine is paused when Hydra, not the person, paused it: its runner
   * faulted (a restart limit or a throw).  Cleared by resume; absent otherwise.
   */
  pausedReason?: "faulted";
  /** Fenced but not yet withdrawn; cleared by the operation's final commit. */
  cancelling: PendingCancellation | null;
  /** Fenced for deletion: invisible to the API, removed by the final commit. */
  deleting: boolean;
};

/** Latest committed routines document of one bot. */
export type RoutinesDocValue = {
  routines: Record<string, RoutineRecord>;
  /** Last routine number handed out; ids are never reused after a delete. */
  nextId: number;
  /**
   * Bot-level revision, bumped by every committed change of this document.
   * `routines.changed {botId, revision}` reports it, so the app can refetch the
   * list and ignore a stale response.  Absent on a document written before
   * revisions existed; read it as 0 then.
   */
  revision: number;
};

/** Conversation-scoped: one RoutinesDoc per bot, latest state only. */
export const RoutinesDoc: ConversationDocToken<RoutinesDocValue> = defineDoc<RoutinesDocValue>({
  kind: "hydra.routines",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "current",
  checkpointWhen: () => false,
  initial: () => ({ routines: {}, nextId: 1, revision: 0 }),
});

/** The derived one-line rule summary of a routine. */
export function routineWhenSummary(routine: RoutineRecord): string {
  return whenSummary(routine.rule);
}

// ─── Task input and checkpoints ──────────────────────────────────────────────

/** The scheduled runner's input: the routine it runs and the revision that made it. */
export type RoutineTaskInput = {
  routineId: string;
  revision: number;
  /** First slot to sleep to. */
  firstAt: number;
};

/**
 * `sleep` holds only the slot and commits `sleepUntil` it; `wake` is the
 * post-wait checkpoint (the same slot) where the due-time decision is made.  `dispatch` holds the immutable payload: the
 * exact prompt, requestId, runId and scheduled time committed before admission.
 */
export type RoutineCheckpoint =
  | { phase: "sleep"; nextAt: number }
  | { phase: "wake"; nextAt: number }
  | {
      phase: "dispatch";
      runId: string;
      requestId: string;
      prompt: string;
      scheduledAt: number;
      /** Following slot persisted with the payload (0 for once). */
      nextAt: number;
      revision: number;
    };

export type DispatchCheckpoint = Extract<RoutineCheckpoint, { phase: "dispatch" }>;

export type RoutineRunningTask = RunningTask<RoutineTaskInput, RoutineCheckpoint, void>;
export type RoutineTaskRuntime = TaskRuntime<RoutineTaskInput, RoutineCheckpoint, void, object>;

/** What a task phase commits as its next state; `undefined` keeps the checkpoint. */
export type PhaseNext = NextTaskState<RoutineCheckpoint, void> | undefined;

// ─── Options and results ─────────────────────────────────────────────────────

/** What a test seam knows about the step it is holding. */
export interface RoutineSeamInfo {
  routineId: string;
  /** The runner task id, or 0 for a Run Now submitted straight from the service. */
  taskId: number;
}

/**
 * Test-only hold points.  Each is awaited at the named step, so a test can act on
 * the exact boundary a crash or a concurrent mutation would hit.  Production
 * passes no seams.
 */
export interface RoutineSeams {
  /** At the top of `wake`, before its commit. */
  beforeWake?(info: RoutineSeamInfo): void | Promise<void>;
  /** In `dispatch`, after the durable payload and before the input is admitted. */
  beforeDispatchSubmit?(
    info: RoutineSeamInfo & { runId: string; requestId: string },
  ): void | Promise<void>;
  /** In `dispatch`, after the input is admitted and before the submission is recorded. */
  afterDispatchSubmit?(
    info: RoutineSeamInfo & { runId: string; requestId: string },
  ): void | Promise<void>;
  /** In `runNow`, after the run is recorded and before the input is admitted. */
  beforeManualSubmit?(
    info: RoutineSeamInfo & { runId: string; requestId: string },
  ): void | Promise<void>;
  /** In `runNow`, after the input is admitted and before its status is read and linked. */
  afterManualSubmit?(
    info: RoutineSeamInfo & { runId: string; requestId: string },
  ): void | Promise<void>;
  /**
   * In a lifecycle operation: after the fence commit and the old runner's abort,
   * before the recorded cancellation is withdrawn.
   */
  beforeWithdrawal?(
    info: RoutineSeamInfo & { runId: string; requestId: string },
  ): void | Promise<void>;
  /** At the top of the abort handler, before its commit. */
  beforeAbortCommit?(info: RoutineSeamInfo): void | Promise<void>;
  /**
   * In `#recordSubmission`: after a submission record is read and before the run
   * record is committed, so a test can stop the daemon exactly in that window.
   */
  beforeOutcomeCommit?(info: {
    requestId: string;
    status: SubmissionRecord["status"];
    /** The unanswered reason, when there is one. */
    reason: string | undefined;
  }): void | Promise<void>;
}

export interface RoutinesOptions {
  /** Clock for lifecycle decisions and grace windows. Default `Date.now`. */
  now?: () => number;
  /** Minimum `every` interval in minutes. Default 5; tests inject less. */
  minIntervalMinutes?: number;
  /** Routines per bot, paused and done included. Default 5. */
  maxRoutines?: number;
  /** Runs kept per routine. Default 20. */
  maxRuns?: number;
  /** Late-run window. Default 60 minutes. */
  graceMs?: number;
  /**
   * Longest wait between queued-expiry sweeps.  Default 30 s, which bounds how
   * late a withdrawal is; tests inject a few milliseconds so a jumped clock is
   * observed immediately.
   */
  reconcileIntervalMs?: number;
  /** Builds the run message. */
  prompt?: (input: RoutinePromptInput) => string;
  /** Test-only hold points; production passes none. */
  seams?: RoutineSeams;
}

export type RoutineFailureCode = "not_found" | "invalid" | "limit" | "done" | "already_queued";

/** A committed change of one bot's routines document. */
export type RoutinesChange = {
  convId: ConversationId;
  /** The document's revision after the change; strictly increasing per bot. */
  revision: number;
};

/** Follows committed routine changes; must not throw and must not await the bot's queue. */
export type RoutinesChangeListener = (change: RoutinesChange) => void;

export type RoutineResult<T> =
  | { ok: true; value: T }
  | { ok: false; code: RoutineFailureCode; message: string };

export type RoutineChanges = {
  name?: string;
  instruction?: string;
  rule?: unknown;
};

export function failure(code: RoutineFailureCode, message: string): RoutineResult<never> {
  return { ok: false, code, message };
}

/** What one applied change reports: its value and the new revision (0 = unchanged). */
export type AppliedChange<T> = { value: T; revision: number };
