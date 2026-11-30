/**
 * routines.ts – Hydra routines: model, lifecycle and the durable runner.
 *
 * A routine is a named, bot-owned job ("check the deploy every 30 minutes")
 * living in a conversation-scoped RoutinesDoc.  It replaces schedules.ts.
 *
 * Identity: a routine's id is stable, allocated from a persisted counter (so a
 * deleted routine's id is never handed out again) and independent of its runner
 * task id.  A routine has a revision that every mutation bumps, and a current
 * runner task id.  Every durable write is fenced on both, so a late abort
 * handler or an old run can never revive or overwrite a newer revision.
 *
 * The runner (`hydra.routine`) is replay-safe, following ci-watch.ts rather
 * than the old schedules task:
 *   sleep    → commit sleepUntil the slot;  wake → decide run or missed;
 *   dispatch → admit the checkpointed payload, then record the submission.
 * The deciding step commits either a missed record or the immutable payload
 * (runId, requestId, the exact prompt text and scheduledAt) *before* anything is
 * submitted, so a replay never rebuilds the prompt or recomputes "now": a replay
 * resubmits the same requestId and content, and pi-durable's request-id
 * deduplication admits exactly one input.  The payload is replayed verbatim only
 * while the routine still authorises it: dispatch re-reads the routine before
 * admission, and a paused, done, deleted or superseded routine ends the task
 * without submitting.  Startup recovery aborts every runner that is no longer
 * some routine's current task, which covers a crash between a mutation's commit
 * and its abort.
 *
 * One outstanding run per routine, whichever trigger made it: a scheduled run
 * due while one is outstanding is recorded as missed (busy), and Run Now is
 * refused with `already_queued`.  The outstanding run lives in its own field, so
 * trimming the bounded history can never lose it, and it expires at
 * `scheduledAt + grace` (the due time, not the moment a late wake noticed it).
 * A run still queued at that deadline is withdrawn (`Submission.abort`) and
 * recorded; that sweep is driven by a non-durable timer, so an expiry is
 * detected within one sweep interval whatever the rule, whether the routine is
 * active or paused, and whether the run was manual.  Run Now is dispatched
 * straight from the service, with no task of its own.
 *
 * Locking: every lifecycle operation — pause, resume, update, delete and Run Now
 * — runs entirely inside its bot's `#serial` queue: fence commit, `abortTask()`
 * of the old runner, withdrawal, final commit (for Run Now: reserve, submit,
 * record).  That is safe only because nothing a task phase or an abort handler
 * *awaits* takes `#serial`: wake, dispatch and the abort handler commit through
 * `rt.commit` and never enter the queue, so a mutation can join the old runner
 * while holding it.  Whole operations on the queue are what keep a Run Now and
 * a pause from interleaving: no other mutation ever observes a half-cancelled
 * routine, and a fence can never withdraw work a newer operation created.
 *
 * Cancellation is scoped to what the fence saw.  The fence commit records the
 * one outstanding request it cancels (`cancelling`) and only that request is
 * withdrawn — never "whatever is outstanding now", which may be a newer Run Now.
 * The intent is durable, so a crash between the fence and the withdrawal is
 * completed by `recover()` before the scheduler resumes: withdraw the recorded
 * request if it is still queued, then clear the intent (or finish a delete,
 * which the fence marks `deleting` instead of removing the routine at once).
 *
 * A withdrawal and the bookkeeping that records the run missed are two commits,
 * so a crash (or a chat reset) can leave the input settled on disk and the run
 * still `queued`.  Every path that meets a settled input therefore decides by
 * placement evidence — `wasPlaced()` — rather than by settlement: an input that
 * never reached the transcript is a missed run, and one that was placed is
 * user-visible work, whose outcome is tracked below.
 *
 * Outcomes follow the same durable chain, never the transcript's message events:
 * run → requestId → SubmissionRecord → answer entry.  The bot watcher hands in
 * every committed submission record; `noteSubmission()` maps it onto the run
 * idempotently and forward only (queued → running → replied, quiet or failed),
 * clears the run's outstanding reservation once its input is no longer queued,
 * and reads the answer entry to tell a reply from the NO_REPLY sentinel.  Those
 * callbacks arrive inside pi-durable's event delivery, so they commit directly
 * and never take `#serial`.  Events are not a durable log, so `reconcile()` —
 * startup recovery, the queued-expiry sweep and a watcher snapshot or overflow —
 * re-derives every non-final run from its stored submission, and a run can never
 * stay queued or running forever.  A failed run is never retried automatically:
 * admission is idempotent, the external work a run may have done is not.
 *
 * Lifecycle: create, pause, resume, update, delete and runNow, all fenced and
 * serialized per conversation.  routine-tools.ts exposes them to the model as
 * create_routine, update_routine, list_routines, pause_routine, resume_routine
 * and delete_routine, and DaemonCore exposes the same service over the protocol.
 *
 * Change reporting: every commit that actually changes a bot's document bumps
 * its revision and then reports `routines.changed {botId, revision}` — including
 * a run being recorded by a runner phase, an outcome transition, and a change a
 * bot tool made.  Reporting happens after the commit and never inside it.
 */

import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Context } from "@earendil-works/chord/context";
import type { Draft } from "@earendil-works/chord/delta";
import type { JsonValue } from "@earendil-works/chord/json";
import { defineExtension } from "@earendil-works/pi-durable";
import type {
  ConversationId,
  Extension,
  Harness,
  Submission,
  SubmissionId,
  SubmissionRecord,
  TaskId,
  TaskRecord,
  Tx,
} from "@earendil-works/pi-durable";
import { describeError } from "./describe-error.js";
import { defineRoutineTask } from "./routines-task.js";
import {
  applyOutcome,
  dispatchStatus,
  entryText,
  findByRequestId,
  outcomeOf,
  wasPlaced,
} from "./routines-outcome.js";
import { routineTools } from "./routine-tools.js";
import { routinePrompt } from "./routines-prompt.js";
import type { RoutinePromptInput } from "./routines-prompt.js";
import {
  MISSED_GRACE_MS,
  MIN_INTERVAL_MINUTES,
  decideWake,
  fmtLocalTime,
  nextOccurrence,
  validateRule,
  whenSummary,
} from "./routines-rules.js";
import type { RuleLimits, RoutineRule } from "./routines-rules.js";
import {
  MAX_ROUTINES,
  MAX_ROUTINE_RUNS,
  ROUTINE_TASK_KIND,
  ROUTINE_REQUEST_PREFIX,
  QUEUED_SWEEP_INTERVAL_MS,
  isRunFinal,
  RoutinesDoc,
  failure,
} from "./routines-model.js";
import type {
  RoutineRunNowStatus,
  PendingCancellation,
  RoutineRunRecord,
  OutstandingRun,
  RoutineRecord,
  RoutinesDocValue,
  RoutineTaskInput,
  DispatchCheckpoint,
  RoutineRunningTask,
  RoutineTaskRuntime,
  PhaseNext,
  RoutineSeams,
  RoutinesOptions,
  RoutinesChangeListener,
  RoutineResult,
  RoutineChanges,
  AppliedChange,
} from "./routines-model.js";
export * from "./routines-model.js";

// ─── Small helpers ────────────────────────────────────────────────────────────

/** Deep copy of a document value (plain JSON; a draft is a proxy, not cloneable). */
/** Failed queued-run sweeps retried in a row before waiting for the next admission. */
const MAX_SWEEP_RETRIES = 5;

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function highestRoutineNumber(routines: Record<string, RoutineRecord>): number {
  let max = 0;
  for (const id of Object.keys(routines)) {
    const n = Number(/^r(\d+)$/.exec(id)?.[1]);
    if (Number.isInteger(n) && n > max) max = n;
  }
  return max;
}

/**
 * Allocate the next routine id from the persisted counter, so deleting a
 * routine never frees its id: a durable request id built from it (Run Now's
 * `clientRunId` in particular) can never deduplicate into another routine.
 */
function allocateRoutineId(doc: Draft<RoutinesDocValue>): string {
  const stored = Number.isFinite(doc.nextId) ? doc.nextId : 0;
  const n = Math.max(stored, highestRoutineNumber(doc.routines) + 1);
  doc.nextId = n + 1;
  return `r${n}`;
}

function isSameRule(a: RoutineRule, b: RoutineRule): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function outstandingOf(routine: RoutineRecord): OutstandingRun | null {
  return routine.outstanding ?? null;
}

/**
 * Record on the routine exactly which outstanding request a fence cancels.
 *
 * The withdrawal that follows only ever touches this request: a newer Run Now,
 * or a scheduled run a later revision admitted, is not the fence's to cancel.
 * The intent is durable so a crash before the withdrawal can be completed by
 * startup recovery.
 */
function fenceCancellation(routine: RoutineRecord, reason: string): PendingCancellation | null {
  const outstanding = outstandingOf(routine);
  if (!outstanding) {
    routine.cancelling = null;
    return null;
  }
  const cancellation: PendingCancellation = {
    runId: outstanding.runId,
    requestId: outstanding.requestId,
    reason,
  };
  routine.cancelling = cancellation;
  return cancellation;
}

/**
 * Clear a run's outstanding reservation, recording it missed when `reason` says
 * so.  A no-op once another operation already cleared (or replaced) it.
 */
function settleOutstanding(
  routine: RoutineRecord,
  expected: { runId: string; requestId: string },
  reason: string | undefined,
  now: number,
): void {
  const current = outstandingOf(routine);
  if (!current) return;
  if (current.runId !== expected.runId || current.requestId !== expected.requestId) return;
  routine.outstanding = null;
  if (reason === undefined) return;
  const run = routine.runs.find((candidate) => candidate.id === expected.runId);
  if (!run || isRunFinal(run.status)) return;
  run.status = "missed";
  run.reason = reason;
  run.finishedAt = now;
}

/**
 * After a missed slot: finish a one-off, or sleep to the next occurrence after
 * `now`.  The next phase of the runner.
 */
function advancePastMissedSlot(routine: RoutineRecord, now: number): PhaseNext {
  const next = routine.rule.kind === "once" ? null : nextOccurrence(routine.rule, now);
  if (next === null) {
    routine.done = true;
    routine.active = false;
    routine.nextAt = 0;
    routine.taskId = 0;
    return { status: "terminal", outcome: { status: "completed", result: undefined } };
  }
  routine.nextAt = next;
  return { status: "running", checkpoint: { phase: "sleep", nextAt: next } };
}

/**
 * Why a checkpointed dispatch may no longer be admitted, or undefined when it
 * still is.  Both the runner phases and the startup recovery use it.
 */
function staleReason(
  routine: RoutineRecord | undefined,
  taskId: number,
  revision: number,
): string | undefined {
  if (!routine || routine.deleting) return "deleted";
  if (routine.taskId !== taskId) return "superseded";
  if (routine.revision !== revision) return "stale_revision";
  if (routine.done) return "done";
  if (!routine.active) return "paused";
  return undefined;
}

/**
 * Trim the history to `maxRuns` runs, dropping settled ones oldest first.
 *
 * Only settled runs are ever dropped: a run that has not finished yet is what
 * outcome tracking still has to find, so trimming must never drop it out of the
 * history underneath its own submission event, and the outstanding run must
 * survive so the sweep can still withdraw it.  The cap can therefore be exceeded
 * while more runs than that are unsettled — a late delivery, or several manual
 * runs whose outcome events never arrived — which is why every outcome
 * transition trims again once those runs settle.
 */
function trimRuns(routine: RoutineRecord, maxRuns: number): void {
  let excess = routine.runs.length - maxRuns;
  if (excess <= 0) return;
  const outstanding = outstandingOf(routine);
  for (let index = 0; index < routine.runs.length && excess > 0;) {
    const candidate = routine.runs[index]!;
    if (!isRunFinal(candidate.status) || candidate.id === outstanding?.runId) {
      index += 1;
      continue;
    }
    routine.runs.splice(index, 1);
    excess -= 1;
  }
}

/** Append a run, keeping the history bounded. */
function pushRun(routine: RoutineRecord, run: RoutineRunRecord, maxRuns: number): void {
  routine.runs.push(run);
  trimRuns(routine, maxRuns);
}

/** What a pause, update or delete fence found and committed. */
type LifecycleFence =
  | { kind: "missing" }
  | { kind: "denied"; result: RoutineResult<never> }
  | { kind: "unchanged"; record: RoutineRecord }
  | {
      kind: "changed";
      taskId: number;
      cancellation: PendingCancellation | null;
    };

/** A fence that can only be missing, unchanged or changed: pause and delete. */
type CancellingFence = Exclude<LifecycleFence, { kind: "denied" }>;

/** What Run Now's reservation commit settled on. */
type RunNowReservation =
  | { kind: "denied"; result: RoutineResult<never> }
  | { kind: "replay"; record: RoutineRunRecord }
  | { kind: "reserved"; run: OutstandingRun; prompt: string };

/** Task input of a scheduled runner. */
function runnerInput(routineId: string, revision: number, firstAt: number): RoutineTaskInput {
  return { routineId, revision, firstAt };
}

// ─── The lifecycle service ───────────────────────────────────────────────────

/**
 * Owns routines mutations and the reconciliation the runner needs.
 *
 * Every mutation is fenced on the routine's revision and task id, and serialized
 * per conversation while it commits.  Call `setHarness()` once after
 * `Harness.open()`, then `recover()` for every bot before `Harness.resume()`, and
 * `stop()` before `Harness.close()`.
 */
export class RoutineService {
  readonly #now: () => number;
  readonly #limits: RuleLimits;
  readonly #maxRoutines: number;
  readonly #maxRuns: number;
  readonly #graceMs: number;
  readonly #reconcileIntervalMs: number;
  readonly #prompt: (input: RoutinePromptInput) => string;
  readonly #seams: RoutineSeams | undefined;
  readonly #listeners = new Set<RoutinesChangeListener>();
  readonly #queues = new Map<string, Promise<unknown>>();
  /** Non-durable queued-expiry timers, one per bot. */
  readonly #timers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Consecutive failed sweeps per bot, for the bounded retry. */
  readonly #sweepFailures = new Map<string, number>();
  /** Set by `stop()`: the service must never arm another sweep. */
  #stopped = false;
  /**
   * The runner definition.  Internal: `createRoutinesExtension` registers it.
   * One per service, so the phases always reach their own service and harness.
   */
  readonly runner: ReturnType<typeof defineRoutineTask>;
  #harness: Harness | undefined;

  constructor(options: RoutinesOptions = {}) {
    this.#now = options.now ?? Date.now;
    this.#limits = { minIntervalMinutes: options.minIntervalMinutes ?? MIN_INTERVAL_MINUTES };
    this.#maxRoutines = options.maxRoutines ?? MAX_ROUTINES;
    this.#maxRuns = options.maxRuns ?? MAX_ROUTINE_RUNS;
    this.#graceMs = options.graceMs ?? MISSED_GRACE_MS;
    this.#reconcileIntervalMs = options.reconcileIntervalMs ?? QUEUED_SWEEP_INTERVAL_MS;
    this.#prompt = options.prompt ?? routinePrompt;
    this.#seams = options.seams;
    this.runner = defineRoutineTask(this);
  }

  setHarness(harness: Harness): void {
    this.#harness = harness;
  }

  /** The service's clock: what lifecycle decisions, grace windows and tools use. */
  now(): number {
    return this.#now();
  }

  /** `every` intervals shorter than this are refused; the bot tools state it. */
  get minimumIntervalMinutes(): number {
    return this.#limits.minIntervalMinutes;
  }

  /** Routines one bot may have, paused and done ones included. */
  get maxRoutines(): number {
    return this.#maxRoutines;
  }

  /**
   * Follow commits that change any bot's routines.
   *
   * The listener runs after the commit that changed the document, never inside
   * it, and must stay synchronous: it is also called from the bot watcher's
   * event delivery, which nothing may hold up.  Returns an unsubscribe function.
   */
  onChanged(listener: RoutinesChangeListener): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  /**
   * Stop the non-durable work this service owns, before the harness closes.
   *
   * Every armed queued-expiry timer is cleared and later sweeps are no-ops: a
   * closed Session can no longer be read, so a timer that outlived it would only
   * fail.  Expiry is not durable anyway — a restart's `recover()` re-arms it.
   * Idempotent, and the service is not used again after it.
   */
  stop(): void {
    this.#stopped = true;
    for (const timer of this.#timers.values()) clearTimeout(timer);
    this.#timers.clear();
    this.#listeners.clear();
  }

  // ── Reads ──────────────────────────────────────────────────────────────────

  /** Committed routines of one bot, oldest first.  A fenced delete is already gone. */
  async list(convId: ConversationId): Promise<RoutineRecord[]> {
    const doc = await this.#harness!.snapshot(RoutinesDoc, convId, BACKGROUND_CONTEXT);
    if (!doc) return [];
    return Object.values(doc.routines)
      .filter((routine) => !routine.deleting)
      .slice()
      .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
      .map(clone);
  }

  // ── Creation ───────────────────────────────────────────────────────────────

  async create(
    convId: ConversationId,
    input: { name: string; instruction: string; rule: unknown },
  ): Promise<RoutineResult<RoutineRecord>> {
    const now = this.#now();
    const name = typeof input.name === "string" ? input.name.trim() : "";
    if (!name) return failure("invalid", "A routine needs a name.");
    const instruction = typeof input.instruction === "string" ? input.instruction.trim() : "";
    if (!instruction) return failure("invalid", "A routine needs an instruction.");

    const validated = validateRule(input.rule, now, this.#limits);
    if ("error" in validated) return failure("invalid", validated.error);
    const rule = validated.rule;
    const firstAt = nextOccurrence(rule, now);
    if (firstAt === null) return failure("invalid", "That rule has no future occurrence.");

    return this.#serial(convId, async () => {
      let created: RoutineRecord | undefined;
      let denied: RoutineResult<never> | undefined;

      await this.#commit(convId, async (tx, doc) => {
        const routines = doc.routines;
        if (Object.keys(routines).length >= this.#maxRoutines) {
          denied = failure(
            "limit",
            `This bot already has ${this.#maxRoutines} routines, which is the maximum. Delete one first.`,
          );
          return;
        }
        if (Object.values(routines).some((r) => r.name.toLowerCase() === name.toLowerCase())) {
          denied = failure("invalid", `This bot already has a routine named "${name}".`);
          return;
        }

        const id = allocateRoutineId(doc);
        const taskId = await tx.createTask(this.runner, runnerInput(id, 1, firstAt), {
          ownership: { kind: "conversation" },
          background: true,
          conversationId: convId,
        });
        created = {
          id,
          name,
          instruction,
          rule,
          active: true,
          done: false,
          revision: 1,
          taskId: Number(taskId),
          nextAt: firstAt,
          createdAt: now,
          updatedAt: now,
          runs: [],
          outstanding: null,
          cancelling: null,
          deleting: false,
        };
        routines[id] = created;
      });

      if (denied) return denied;
      return { ok: true, value: clone(created!) };
    });
  }

  // ── Pause / resume ────────────────────────────────────────────────────────

  /**
   * Stop future and queued runs; a run already placed finishes.  Pausing a
   * paused or done routine is a no-op.  The whole operation runs on the bot's
   * queue: fence, stop the old runner, withdraw what the fence recorded, clear
   * the intent.
   */
  async pause(
    convId: ConversationId,
    routineId: string,
    faulted?: number,
  ): Promise<RoutineResult<RoutineRecord>> {
    return this.#serial(convId, () => this.#pauseLocked(convId, routineId, faulted));
  }

  /** `pause` on the bot's queue already; callers must hold the lifecycle slot. */
  async #pauseLocked(
    convId: ConversationId,
    routineId: string,
    faulted?: number,
  ): Promise<RoutineResult<RoutineRecord>> {
    const now = this.#now();
    {
      const fence = await this.#commit(convId, (_tx, doc): CancellingFence => {
        const routine = doc.routines[routineId];
        if (!routine || routine.deleting) return { kind: "missing" };
        if (routine.done || !routine.active) {
          // A retry after a withdrawal failed finishes the recorded cancellation
          // (and only it); with none pending, pausing again is a no-op.
          if (routine.cancelling) {
            return { kind: "changed", taskId: 0, cancellation: clone(routine.cancelling) };
          }
          return { kind: "unchanged", record: clone(routine) };
        }

        // A fault pause applies only to the runner that faulted.
        if (faulted !== undefined && routine.taskId !== faulted) {
          return { kind: "unchanged", record: clone(routine) };
        }

        const taskId = routine.taskId;
        routine.active = false;
        routine.nextAt = 0;
        routine.taskId = 0;
        routine.revision += 1;
        routine.updatedAt = now;
        if (faulted !== undefined) routine.pausedReason = "faulted";
        else delete routine.pausedReason;
        return { kind: "changed", taskId, cancellation: fenceCancellation(routine, "paused") };
      });

      if (fence.kind === "missing") {
        return failure("not_found", `Routine '${routineId}' not found.`);
      }
      if (fence.kind !== "changed") return { ok: true, value: fence.record };
      return this.#finishCancellation(convId, routineId, fence.taskId, fence.cancellation);
    }
  }

  /** Whether a runner's task ended `faulted` (a throw or the restart limit). */
  async #runnerFaulted(taskId: number): Promise<boolean> {
    const task = await this.#harness!.getTask(taskId as TaskId<unknown>, BACKGROUND_CONTEXT);
    return task?.state.status === "terminal" && task.state.outcome.status === "faulted";
  }

  /** Whether the routine's current runner ended `faulted`, read inside the transaction. */
  async #txRunnerFaulted(
    tx: { task(id: TaskId): Promise<TaskRecord<JsonValue, JsonValue, JsonValue> | undefined> },
    routine: RoutineRecord,
  ): Promise<boolean> {
    if (!routine.active || routine.taskId === 0) return false;
    const task = await tx.task(routine.taskId as TaskId);
    return task?.state.status === "terminal" && task.state.outcome.status === "faulted";
  }

  /** Start a new runner at the next future slot.  A done one-off cannot resume. */
  async resume(convId: ConversationId, routineId: string): Promise<RoutineResult<RoutineRecord>> {
    const now = this.#now();
    return this.#serial(convId, async () => {
      // A faulted-but-unpaused runner is paused first (cancelling whatever it
      // left outstanding, as any pause does); then Resume starts the replacement.
      for (let attempt = 0; ; attempt += 1) {
        const outcome = await this.#resumeLocked(convId, routineId, now);
        if (outcome.kind === "result") return outcome.result;
        const paused = await this.#pauseLocked(convId, routineId, outcome.faultedTaskId);
        if (!paused.ok) return paused;
        if (attempt > 0) return failure("invalid", `Routine '${routineId}' could not be resumed.`);
      }
    });
  }

  /** One Resume attempt, on the bot's queue; reports a faulted runner it must pause first. */
  async #resumeLocked(
    convId: ConversationId,
    routineId: string,
    now: number,
  ): Promise<
    | { kind: "result"; result: RoutineResult<RoutineRecord> }
    | { kind: "pause"; faultedTaskId: number }
  > {
    {
      let record: RoutineRecord | undefined;
      let faultedTaskId: number | undefined;
      let missing = false;
      let finished = false;
      let expired = false;
      await this.#commit(convId, async (tx, doc) => {
        const routine = doc.routines[routineId];
        if (!routine || routine.deleting) {
          missing = true;
          return;
        }
        if (routine.done) {
          finished = true;
          return;
        }
        // A pause whose withdrawal failed left its cancellation recorded: finish it
        // (the pause path does) before any replacement runner is created.
        if (!routine.active && routine.cancelling) {
          faultedTaskId = 0;
          return;
        }
        // A faulted runner that is not yet paused does not count as running:
        // Resume replaces it.
        if (routine.active && routine.taskId !== 0) {
          if (await this.#txRunnerFaulted(tx, routine)) faultedTaskId = routine.taskId;
          else record = clone(routine);
          return;
        }

        const firstAt = nextOccurrence(routine.rule, now);
        routine.revision += 1;
        routine.updatedAt = now;
        if (firstAt === null) {
          // A one-off whose time has passed never revives: it is done.
          routine.done = true;
          routine.active = false;
          routine.nextAt = 0;
          routine.taskId = 0;
          delete routine.pausedReason;
          record = clone(routine);
          expired = true;
          return;
        }
        routine.active = true;
        delete routine.pausedReason;
        routine.nextAt = firstAt;
        const taskId = await tx.createTask(
          this.runner,
          runnerInput(routineId, routine.revision, firstAt),
          { ownership: { kind: "conversation" }, background: true, conversationId: convId },
        );
        routine.taskId = Number(taskId);
        record = clone(routine);
      });

      if (faultedTaskId !== undefined) return { kind: "pause", faultedTaskId };
      const done = (result: RoutineResult<RoutineRecord>) => ({ kind: "result" as const, result });
      if (missing) return done(failure("not_found", `Routine '${routineId}' not found.`));
      if (expired) {
        return done(
          failure(
            "done",
            `Routine '${routineId}' passed its time while paused, so it will not run and stays done.`,
          ),
        );
      }
      if (finished)
        return done(failure("done", `Routine '${routineId}' is done and cannot resume.`));
      return done({ ok: true, value: record! });
    }
  }

  // ── Update ────────────────────────────────────────────────────────────────

  /**
   * New revision and runner, history kept.  A rename alone keeps the next slot;
   * a new rule replans from now.  The whole proposed update is validated first,
   * so a rejected update changes nothing.
   */
  async update(
    convId: ConversationId,
    routineId: string,
    changes: RoutineChanges,
  ): Promise<RoutineResult<RoutineRecord>> {
    const now = this.#now();

    const name =
      changes.name === undefined
        ? undefined
        : typeof changes.name === "string"
          ? changes.name.trim()
          : "";
    if (name !== undefined && !name) return failure("invalid", "A routine needs a name.");
    const instruction =
      changes.instruction === undefined
        ? undefined
        : typeof changes.instruction === "string"
          ? changes.instruction.trim()
          : "";
    if (instruction !== undefined && !instruction) {
      return failure("invalid", "A routine needs an instruction.");
    }
    let rule: RoutineRule | undefined;
    if (changes.rule !== undefined) {
      const validated = validateRule(changes.rule, now, this.#limits);
      if ("error" in validated) return failure("invalid", validated.error);
      rule = validated.rule;
    }

    return this.#serial(convId, async () => {
      const fence = await this.#commit(convId, async (tx, doc): Promise<LifecycleFence> => {
        const routine = doc.routines[routineId];
        if (!routine || routine.deleting) {
          return {
            kind: "denied",
            result: failure("not_found", `Routine '${routineId}' not found.`),
          };
        }
        if (routine.done) {
          return {
            kind: "denied",
            result: failure("done", `Routine '${routineId}' has already run and stays done.`),
          };
        }
        if (name !== undefined && name !== routine.name) {
          const clash = Object.values(doc.routines).some(
            (other) => other.id !== routineId && other.name.toLowerCase() === name.toLowerCase(),
          );
          if (clash) {
            return {
              kind: "denied",
              result: failure("invalid", `This bot already has a routine named "${name}".`),
            };
          }
        }

        const renamed = name !== undefined && name !== routine.name;
        const reinstruired = instruction !== undefined && instruction !== routine.instruction;
        const reruled = rule !== undefined && !isSameRule(rule, routine.rule);

        if (!renamed && !reinstruired && !reruled) {
          return { kind: "unchanged", record: clone(routine) };
        }

        if (renamed) routine.name = name;
        if (reinstruired) routine.instruction = instruction;
        if (reruled && rule !== undefined) routine.rule = rule;

        const taskId = routine.taskId;
        const faulted = await this.#txRunnerFaulted(tx, routine);
        routine.revision += 1;
        routine.updatedAt = now;
        routine.taskId = 0;

        if (faulted) {
          // The old runner faulted: the edit lands, but only an explicit Resume
          // restarts the routine.
          routine.active = false;
          routine.nextAt = 0;
          routine.pausedReason = "faulted";
        } else if (routine.active) {
          // A rename keeps the next slot, even an overdue one the old runner never
          // decided (the new runner's wake judges it); a slot the old runner
          // already recorded a run for, or a new rule, replans from now.
          const keepSlot =
            !reruled &&
            routine.nextAt > 0 &&
            (routine.nextAt > now || !routine.runs.some((r) => r.id === `s-${routine.nextAt}`));
          const firstAt = keepSlot ? routine.nextAt : nextOccurrence(routine.rule, now);
          if (firstAt === null) {
            routine.done = true;
            routine.active = false;
            routine.nextAt = 0;
          } else {
            routine.nextAt = firstAt;
            const taskIdNext = await tx.createTask(
              this.runner,
              runnerInput(routineId, routine.revision, firstAt),
              { ownership: { kind: "conversation" }, background: true, conversationId: convId },
            );
            routine.taskId = Number(taskIdNext);
          }
        } else {
          routine.nextAt = 0;
        }
        return { kind: "changed", taskId, cancellation: fenceCancellation(routine, "updated") };
      });

      if (fence.kind === "missing") {
        return failure("not_found", `Routine '${routineId}' not found.`);
      }
      if (fence.kind === "denied") return fence.result;
      if (fence.kind === "unchanged") return { ok: true, value: fence.record };
      return this.#finishCancellation(convId, routineId, fence.taskId, fence.cancellation);
    });
  }

  // ── Delete ────────────────────────────────────────────────────────────────

  /**
   * Fence (marking the routine `deleting`), abort, withdraw what the fence
   * recorded, then remove.  A fenced routine is already invisible to the API, so
   * nothing can run or queue against it while the delete finishes.  Idempotent.
   */
  async remove(
    convId: ConversationId,
    routineId: string,
  ): Promise<RoutineResult<{ removed: boolean }>> {
    const now = this.#now();
    return this.#serial(convId, async () => {
      const fence = await this.#commit(convId, (_tx, doc): CancellingFence => {
        const routine = doc.routines[routineId];
        if (!routine) return { kind: "missing" };
        if (routine.deleting) {
          // A retry after a withdrawal failed: resume the fenced delete.
          const pending = routine.cancelling ? clone(routine.cancelling) : null;
          return { kind: "changed", taskId: 0, cancellation: pending };
        }

        const taskId = routine.taskId;
        routine.active = false;
        routine.nextAt = 0;
        routine.taskId = 0;
        routine.revision += 1;
        routine.updatedAt = now;
        routine.deleting = true;
        return { kind: "changed", taskId, cancellation: fenceCancellation(routine, "deleted") };
      });

      if (fence.kind !== "changed") return { ok: true, value: { removed: false } };

      await this.#abortTask(fence.taskId);
      if (fence.cancellation) {
        await this.#seams?.beforeWithdrawal?.({
          routineId,
          taskId: fence.taskId,
          ...fence.cancellation,
        });
        await this.#withdrawFenced(convId, routineId, fence.cancellation);
      }
      await this.#commit(convId, (_tx, doc) => {
        delete doc.routines[routineId];
      });
      return { ok: true, value: { removed: true } };
    });
  }

  // ── Run Now ───────────────────────────────────────────────────────────────

  /**
   * Run a routine immediately.  Idempotent per clientRunId, allowed while
   * paused, never changes the schedule, `active` or `done`, and refused with
   * `already_queued` while the routine still has an outstanding run.  The whole
   * dispatch — reserve, admit, record — runs on the bot's queue, so a pause or
   * delete either happens before this run exists or waits until it is admitted,
   * and the status it reports is the input's real one.
   */
  async runNow(
    convId: ConversationId,
    routineId: string,
    clientRunId: string,
  ): Promise<RoutineResult<{ runId: string; status: RoutineRunNowStatus }>> {
    const key = typeof clientRunId === "string" ? clientRunId.trim() : "";
    if (!key) return failure("invalid", "Run Now needs a client run id.");
    const now = this.#now();
    const runId = `m-${key}`;
    const requestId = `${ROUTINE_REQUEST_PREFIX}${routineId}-${runId}`;

    return this.#serial(convId, async () => {
      const reserved = await this.#reserveRunNow(convId, routineId, runId, requestId, now);

      if (reserved.kind === "denied") return reserved.result;
      if (reserved.kind === "replay") {
        // A retry of the same client run id: nothing new is admitted.
        const status = await this.#reportedStatus(convId, requestId, reserved.record);
        await this.#armAfterAdmission(convId);
        return { ok: true, value: { runId, status } };
      }

      const run = reserved.run;
      await this.#seams?.beforeManualSubmit?.({ routineId, taskId: 0, runId, requestId });

      let submission: Submission;
      try {
        const conv = await this.#harness!.conversation(convId, BACKGROUND_CONTEXT);
        if (!conv) throw new Error(`${ROUTINE_TASK_KIND}: conversation not found`);
        submission = await conv.submit(
          { type: "input", content: reserved.prompt, requestId, whenBusy: "followUp" },
          BACKGROUND_CONTEXT,
        );
      } catch (error) {
        // Nothing was admitted, so the run cannot happen; record it and report.
        // A failed settle is covered by the next startup recovery.
        await this.#clearOutstanding(convId, routineId, run, "interrupted").catch(() => undefined);
        throw error;
      }

      // The input is admitted: whatever the bookkeeping below does, the expiry
      // sweep must be armed (a retry finds the input by its request id and
      // never submits it again).
      let admitted: SubmissionRecord;
      try {
        await this.#seams?.afterManualSubmit?.({ routineId, taskId: 0, runId, requestId });
        admitted = await submission.status(BACKGROUND_CONTEXT);
        await this.#commit(convId, (_tx, doc) => {
          const record = doc.routines[routineId]?.runs.find((candidate) => candidate.id === runId);
          if (!record || record.submissionId !== 0) return;
          record.submissionId = Number(submission.id);
        });
      } finally {
        await this.#armAfterAdmission(convId);
      }
      return { ok: true, value: { runId, status: dispatchStatus(admitted) } };
    });
  }

  /**
   * Reserve the manual run in one commit.
   *
   * Refuses an unknown, deleting, done or busy routine, reuses the run already
   * recorded for this client run id, and otherwise records the run and its
   * outstanding reservation together with the exact prompt it will submit.
   */
  async #reserveRunNow(
    convId: ConversationId,
    routineId: string,
    runId: string,
    requestId: string,
    now: number,
  ): Promise<RunNowReservation> {
    return this.#commit(convId, async (tx, doc): Promise<RunNowReservation> => {
      const routine = doc.routines[routineId];
      if (!routine || routine.deleting) {
        return {
          kind: "denied",
          result: failure("not_found", `Routine '${routineId}' not found.`),
        };
      }
      // A known client run id replays even after the routine is done.
      const existing = routine.runs.find((run) => run.id === runId);
      if (existing) return { kind: "replay", record: clone(existing) };
      if (routine.done) {
        return {
          kind: "denied",
          result: failure("done", `Routine '${routineId}' has already run and stays done.`),
        };
      }
      // One outstanding run per routine, across both triggers.
      if (await this.#occupied(tx, convId, routine)) {
        return {
          kind: "denied",
          result: failure(
            "already_queued",
            `Routine '${routineId}' already has a run waiting for the chat. Wait for it to start.`,
          ),
        };
      }

      pushRun(
        routine,
        {
          id: runId,
          trigger: "manual",
          scheduledAt: now,
          queuedAt: now,
          status: "queued",
          reason: "",
          requestId,
          submissionId: 0,
          startedAt: 0,
          finishedAt: 0,
        },
        this.#maxRuns,
      );
      const run: OutstandingRun = {
        runId,
        requestId,
        trigger: "manual",
        scheduledAt: now,
        // A manual run expires from when it was asked for.
        expiresAt: now + this.#graceMs,
        revision: routine.revision,
      };
      routine.outstanding = run;
      return {
        kind: "reserved",
        run,
        prompt: this.#prompt({
          name: routine.name,
          instruction: routine.instruction,
          when: whenSummary(routine.rule),
          dueTime: fmtLocalTime(now),
          currentTime: fmtLocalTime(now),
          trigger: "manual",
        }),
      };
    });
  }

  // ── Reconciliation ────────────────────────────────────────────────────────

  /**
   * Startup recovery, run for every bot before `Harness.resume()`.
   *
   * A crash can leave three things behind: a runner that is no longer any
   * routine's current task (the mutation fenced and committed but the process
   * died before aborting it), a fence whose withdrawal never happened (the
   * `cancelling` intent, or a routine marked `deleting`), and a run recorded
   * without an input (a Run Now between its commit and its submit, or a
   * dispatch that will never be replayed).  All three are settled here, before
   * anything can run.
   */
  async recover(convId: ConversationId): Promise<void> {
    await this.#pauseFaultedRunners(convId);
    await this.#abortStaleRunners(convId);
    await this.#completeCancellations(convId);
    await this.#settleAbandonedRuns(convId);
    await this.reconcile(convId);
  }

  /**
   * Finish the cancellations a crash interrupted.
   *
   * A mutation fences — recording exactly the request it cancels — and then
   * withdraws it; a crash in between leaves the intent on the routine.  So this
   * withdraws the recorded request (never "whatever is outstanding now": a Run
   * Now on a paused routine is legitimate work, not obsolete), marks the run
   * missed when the input never reached the transcript — withdrawn now, or
   * already settled by the attempt the crash interrupted — leaves a placed run
   * alone, and then clears the intent, or else finishes a fenced delete.
   */
  async #completeCancellations(convId: ConversationId): Promise<void> {
    return this.#serial(convId, async () => {
      const doc = await this.#harness!.snapshot(RoutinesDoc, convId, BACKGROUND_CONTEXT);
      if (!doc) return;
      for (const routine of Object.values(doc.routines)) {
        if (!routine.deleting && !routine.cancelling) continue;
        if (routine.cancelling) {
          await this.#withdrawFenced(convId, routine.id, routine.cancelling);
        }
        await this.#commit(convId, (_tx, draft) => {
          const stored = draft.routines[routine.id];
          if (!stored) return;
          if (stored.deleting) {
            delete draft.routines[routine.id];
            return;
          }
          stored.cancelling = null;
        });
      }
    });
  }

  /**
   * Bring every run's record up to date with pi-durable, and expire what is
   * still queued too long.
   *
   * Events are not a durable replay log: a restart, a watcher overflow and a
   * delivery that never happened all leave runs whose submission moved on
   * without their record.  So this re-derives every non-final run from its
   * stored submission first — the same forward-only mapping the watcher uses —
   * and only then handles inputs that are literally still queued, which no event
   * can ever settle on its own.
   *
   * A run's expiry must not depend on its routine's interval, its active state
   * or whether it was manual: a weekly routine stuck behind one long busy turn
   * would otherwise be placed days later, and a Run Now on a paused routine has
   * no runner to re-decide at all.  So the sweep is driven by a non-durable
   * timer, armed after every admission (and by the sweep itself): it wakes at
   * the earliest deadline, or after one sweep interval when that comes first,
   * so an expiry is detected within one interval of its deadline.  Restarts fall
   * back to `recover()`, which also re-arms the timer.
   *
   * Reconciling never re-decides a slot, rebuilds a prompt or submits anything,
   * so a late sweep cannot resurrect a run.
   */
  async reconcile(convId: ConversationId): Promise<void> {
    return this.#serial(convId, async () => {
      const now = this.#now();

      // 1. Outcomes, from the durable input of every run that is not settled yet.
      const doc = await this.#harness!.snapshot(RoutinesDoc, convId, BACKGROUND_CONTEXT);
      for (const routine of Object.values(doc?.routines ?? {})) {
        for (const run of routine.runs) {
          if (isRunFinal(run.status) || run.requestId === "") continue;
          const submission = await this.#submissionByRequest(convId, run.requestId);
          if (submission === undefined) continue;
          if (run.submissionId !== Number(submission.id)) {
            await this.#linkRunById(convId, routine.id, run.id, submission.id);
          }
          await this.#recordSubmission(convId, submission);
        }
      }

      // 2. Expiry, for an input that is still waiting for the chat.
      const current = await this.#harness!.snapshot(RoutinesDoc, convId, BACKGROUND_CONTEXT);

      for (const routine of Object.values(current?.routines ?? {})) {
        const outstanding = outstandingOf(routine);
        if (!outstanding) continue;
        const submission = await this.#submissionByRequest(convId, outstanding.requestId);
        // Not admitted yet: the dispatch or the Run Now that owns it settles it.
        if (submission === undefined) continue;
        await this.#linkRunById(convId, routine.id, outstanding.runId, submission.id);
        if (submission.status !== "queued") {
          // Settled without ever being placed (a withdrawal whose own bookkeeping
          // never ran, a reset chat): the run can never happen, so it is missed
          // instead of staying `queued` forever.  A placed input was resolved in
          // step 1, and only its reservation is cleared here.
          await this.#clearOutstanding(
            convId,
            routine.id,
            outstanding,
            wasPlaced(submission) ? undefined : "queued_expired",
          );
          continue;
        }
        if (outstanding.expiresAt > now) continue;
        const withdrawn = await this.#harness!.abortSubmission(
          submission.id,
          BACKGROUND_CONTEXT,
          convId,
        );
        // "aborted" is this sweep's own durable withdrawal.  Anything else means
        // the input was placed or settled while we looked, so judge that by its
        // placement evidence, exactly as above.
        const missed =
          withdrawn === "aborted" ||
          (await this.#missedWithoutPlacement(convId, outstanding.requestId));
        await this.#clearOutstanding(
          convId,
          routine.id,
          outstanding,
          missed ? "queued_expired" : undefined,
        );
      }

      // Re-derive from the document as it is now, not from what this sweep read:
      // an admission that landed meanwhile armed its own deadline, and a stale
      // list would cancel it.  A failure here must surface: the firing timer is
      // already gone, so the sweep's bounded retry is the only thing left to
      // re-arm the deadlines.
      await this.#armFromDocument(convId);
    });
  }

  /**
   * Record what a committed submission says about a run, forward only.
   *
   * Called by the bot watcher for every submission record of the bot, so it must
   * stay cheap (most records are a person's own turns, filtered out by their
   * request id) and must never take the bot's `#serial` queue: this runs inside
   * pi-durable's event delivery, which a queued mutation may already be waiting
   * on.  One commit moves the run as far as the record allows, and repeated
   * events are no-ops.
   */
  async noteSubmission(convId: ConversationId, record: SubmissionRecord): Promise<void> {
    const requestId = record.requestId;
    // A placed or done continue is never the placement or settlement of a run's input.
    if (record.type !== "input") return;
    if (requestId === undefined || !requestId.startsWith(ROUTINE_REQUEST_PREFIX)) return;
    await this.#recordSubmission(convId, record);
  }

  // ── Runner (internal: called by the task definition) ──────────────────────

  /**
   * The deciding step: commit either the immutable dispatch payload or a missed
   * record.  It never reconciles — expiry belongs to the sweep and the startup
   * pass — so a runner phase never waits on the mutation queue.
   */
  async wake(task: RoutineRunningTask, rt: RoutineTaskRuntime, ctx: Context): Promise<void> {
    const convId = rt.conversationId;
    const input = task.input;

    await this.#seams?.beforeWake?.({ routineId: input.routineId, taskId: Number(rt.taskId) });

    await this.#phaseCommit(convId, rt, ctx, async (tx, doc) => {
      const routine = doc.routines[input.routineId];
      const now = rt.now();

      const stale = staleReason(routine, Number(rt.taskId), input.revision);
      if (stale !== undefined || !routine) {
        return { status: "terminal", outcome: { status: "aborted", reason: stale } };
      }

      const checkpoint = task.state.checkpoint;
      const scheduledAt =
        checkpoint.phase === "sleep" || checkpoint.phase === "wake"
          ? checkpoint.nextAt
          : routine.nextAt;
      const decision = decideWake(routine.rule, scheduledAt, now, this.#graceMs);
      const occupied = await this.#occupied(tx, convId, routine);

      if (occupied || decision.kind === "missed") {
        pushRun(
          routine,
          {
            id: `s-${scheduledAt}`,
            trigger: "scheduled",
            scheduledAt,
            queuedAt: now,
            status: "missed",
            reason: occupied ? "busy" : decision.kind === "missed" ? decision.reason : "busy",
            requestId: "",
            submissionId: 0,
            startedAt: 0,
            finishedAt: now,
          },
          this.#maxRuns,
        );
        routine.updatedAt = now;
        return advancePastMissedSlot(routine, now);
      }

      const runId = `s-${scheduledAt}`;
      const requestId = `${ROUTINE_REQUEST_PREFIX}${routine.id}-${runId}`;
      pushRun(
        routine,
        {
          id: runId,
          trigger: "scheduled",
          scheduledAt,
          queuedAt: now,
          status: "queued",
          reason: "",
          requestId,
          submissionId: 0,
          startedAt: 0,
          finishedAt: 0,
        },
        this.#maxRuns,
      );
      routine.outstanding = {
        runId,
        requestId,
        trigger: "scheduled",
        scheduledAt,
        // A scheduled run expires from its due time, not from a late wake: the
        // 60-minute window belongs to the occurrence, and it ends at the next
        // slot if that comes first.
        expiresAt: Math.min(
          scheduledAt + this.#graceMs,
          nextOccurrence(routine.rule, scheduledAt) ?? Infinity,
        ),
        revision: routine.revision,
      };
      routine.updatedAt = now;

      const payload: DispatchCheckpoint = {
        phase: "dispatch",
        runId,
        requestId,
        prompt: this.#prompt({
          name: routine.name,
          instruction: routine.instruction,
          when: whenSummary(routine.rule),
          dueTime: fmtLocalTime(scheduledAt),
          currentTime: fmtLocalTime(now),
          trigger: "scheduled",
        }),
        scheduledAt,
        nextAt: nextOccurrence(routine.rule, scheduledAt) ?? 0,
        revision: routine.revision,
      };
      return { status: "running", checkpoint: payload };
    });
  }

  /** Admit the checkpointed payload if the routine still authorises it, then record it. */
  async dispatch(task: RoutineRunningTask, rt: RoutineTaskRuntime, ctx: Context): Promise<void> {
    const convId = rt.conversationId;
    const input = task.input;
    const checkpoint = task.state.checkpoint;
    if (checkpoint.phase !== "dispatch") {
      throw new Error(`${ROUTINE_TASK_KIND}: dispatch phase without a dispatch checkpoint`);
    }
    const payload = checkpoint;

    await this.#seams?.beforeDispatchSubmit?.({
      routineId: input.routineId,
      taskId: Number(rt.taskId),
      runId: payload.runId,
      requestId: payload.requestId,
    });

    // Fence before admission: the payload is replayed verbatim only while the
    // routine still authorises it.  A mutation that committed after the payload
    // was written must not see its run submitted by a replay; the mutation's own
    // fence recorded this run's request, so its withdrawal settles the run.
    const doc = await this.#harness!.snapshot(RoutinesDoc, convId, BACKGROUND_CONTEXT);
    const reason = staleReason(doc?.routines[input.routineId], Number(rt.taskId), payload.revision);
    if (reason !== undefined) {
      await this.#phaseCommit(convId, rt, ctx, async () => ({
        status: "terminal",
        outcome: { status: "aborted", reason },
      }));
      return;
    }

    // A replayed payload that was never admitted is only good inside its window:
    // an expired slot is recorded missed, never run late as backlog.  A request
    // that already exists keeps its outcome, so it falls through to the replay.
    const live = doc?.routines[input.routineId];
    if (live && (await this.#submissionByRequest(convId, payload.requestId)) === undefined) {
      const decision = decideWake(live.rule, payload.scheduledAt, rt.now(), this.#graceMs);
      if (decision.kind === "missed") {
        await this.#phaseCommit(convId, rt, ctx, async (_tx, committed) => {
          const routine = committed.routines[input.routineId];
          const stale = staleReason(routine, Number(rt.taskId), payload.revision);
          if (stale !== undefined || !routine) {
            return { status: "terminal", outcome: { status: "aborted", reason: stale } };
          }
          const now = rt.now();
          settleOutstanding(routine, payload, decision.reason, now);
          routine.updatedAt = now;
          return advancePastMissedSlot(routine, now);
        });
        return;
      }
    }

    const conv = await rt.conversation(convId, ctx);
    if (!conv) throw new Error(`${ROUTINE_TASK_KIND}: conversation not found`);

    const submission = await conv.submit(
      {
        type: "input",
        content: payload.prompt,
        requestId: payload.requestId,
        whenBusy: "followUp",
      },
      ctx,
    );

    await this.#seams?.afterDispatchSubmit?.({
      routineId: input.routineId,
      taskId: Number(rt.taskId),
      runId: payload.runId,
      requestId: payload.requestId,
    });

    await this.#phaseCommit(convId, rt, ctx, async (_tx, committed) => {
      const routine = committed.routines[input.routineId];

      // Record what was admitted, even if the routine changed under us: the
      // input is durable and its run record must point at it.
      if (routine) {
        const run = routine.runs.find((candidate) => candidate.id === payload.runId);
        if (run && run.submissionId === 0) run.submissionId = Number(submission.id);
      }

      const stale = staleReason(routine, Number(rt.taskId), payload.revision);
      if (stale !== undefined || !routine) {
        return { status: "terminal", outcome: { status: "aborted", reason: stale } };
      }
      routine.updatedAt = rt.now();

      if (routine.rule.kind === "once") {
        routine.done = true;
        routine.active = false;
        routine.nextAt = 0;
        routine.taskId = 0;
        return { status: "terminal", outcome: { status: "completed", result: undefined } };
      }
      routine.nextAt = payload.nextAt;
      return { status: "running", checkpoint: { phase: "sleep", nextAt: payload.nextAt } };
    });

    await this.#armAfterAdmission(convId);
  }

  /**
   * Abort handler.  `abortTask()` does not wait for abort handlers, so this can
   * run long after the task was replaced: it writes only while the task is
   * still the routine's current runner at the same revision.
   */
  async handleAbort(task: RoutineRunningTask, rt: RoutineTaskRuntime, ctx: Context): Promise<void> {
    const input = task.input;
    await this.#seams?.beforeAbortCommit?.({
      routineId: input.routineId,
      taskId: Number(rt.taskId),
    });
    await this.#phaseCommit(rt.conversationId, rt, ctx, async (_tx, doc) => {
      const routine = doc.routines[input.routineId];
      if (routine && routine.taskId === Number(rt.taskId) && routine.revision === input.revision) {
        routine.taskId = 0;
        routine.nextAt = 0;
        routine.active = false;
        routine.updatedAt = rt.now();
      }
      return { status: "terminal", outcome: { status: "aborted", reason: "aborted" } };
    });
  }

  // ── Internals ─────────────────────────────────────────────────────────────

  /**
   * Serialize whole lifecycle operations per conversation.
   *
   * A pause, update, delete, resume or Run Now runs from its fence commit to its
   * final commit here, so two of them never interleave.  That is only safe
   * because **nothing a task phase or an abort handler awaits may take this
   * queue**: `abortTask()` joins the run invocation while the operation holds it,
   * so a phase that entered `#serial` (directly or through a mutation helper)
   * would deadlock the operation that is waiting for it.  Wake, dispatch and the
   * abort handler therefore commit through `rt.commit` only.
   */
  #serial<T>(key: ConversationId | string, run: () => Promise<T>): Promise<T> {
    const name = String(key);
    const previous = this.#queues.get(name) ?? Promise.resolve();
    const next = previous.then(run, run);
    this.#queues.set(
      name,
      next.then(
        () => undefined,
        () => undefined,
      ),
    );
    return next;
  }

  /**
   * One commit on the bot's routines document.
   *
   * A commit that actually changed the document bumps its revision and reports
   * the change afterwards — outside the commit, so a listener can emit a
   * protocol event without holding storage or the bot's queue.  That is why every
   * mutation path goes through here or `#phaseCommit`: no change can go
   * unreported.
   */
  async #commit<T>(
    convId: ConversationId,
    change: (tx: Tx, doc: Draft<RoutinesDocValue>) => T | Promise<T>,
  ): Promise<T> {
    const outcome = await this.#harness!.commit(
      async (tx) => this.#change(tx, convId, change),
      BACKGROUND_CONTEXT,
    );
    if (outcome.revision !== 0) this.#reportChanged(convId, outcome.revision);
    return outcome.value;
  }

  /**
   * The same change report inside a task phase's commit.
   *
   * Wake, dispatch and the abort handler commit through `rt.commit` because they
   * must never take the bot's `#serial` queue (see `#serial`); their document
   * changes are reported here, so `routines.changed` also covers a run being
   * recorded, a schedule advancing and a one-off becoming done.
   */
  async #phaseCommit(
    convId: ConversationId,
    rt: RoutineTaskRuntime,
    ctx: Context,
    change: (tx: Tx, doc: Draft<RoutinesDocValue>) => PhaseNext | Promise<PhaseNext>,
  ): Promise<void> {
    let revision = 0;
    await rt.commit(async (tx) => {
      const doc = await tx.doc(RoutinesDoc, convId);
      const before = JSON.stringify(doc);
      const next = await change(tx, doc);
      revision = this.#bumpIfChanged(doc, before);
      return next;
    }, ctx);
    if (revision !== 0) this.#reportChanged(convId, revision);
  }

  /**
   * Apply `change` to a draft, then bump the bot's revision when the draft
   * actually differs.  `revision: 0` means "nothing changed".
   */
  async #change<T>(
    tx: Tx,
    convId: ConversationId,
    change: (tx: Tx, doc: Draft<RoutinesDocValue>) => T | Promise<T>,
  ): Promise<AppliedChange<T>> {
    const doc = await tx.doc(RoutinesDoc, convId);
    const before = JSON.stringify(doc);
    const value = await change(tx, doc);
    return { value, revision: this.#bumpIfChanged(doc, before) };
  }

  /** Bump the document's revision if it changed since `before`; returns it, or 0. */
  #bumpIfChanged(doc: Draft<RoutinesDocValue>, before: string): number {
    if (JSON.stringify(doc) === before) return 0;
    const stored = typeof doc.revision === "number" ? doc.revision : 0;
    doc.revision = stored + 1;
    return doc.revision;
  }

  /** Hand one committed change to every listener, contained. */
  #reportChanged(convId: ConversationId, revision: number): void {
    for (const listener of this.#listeners) {
      try {
        listener({ convId, revision });
      } catch (error) {
        process.stderr.write(
          `[hydra-daemon] routines: change listener failed for bot ${String(convId)} ` +
            `(${describeError(error)})\n`,
        );
      }
    }
  }

  /**
   * The committed submission record of one request id, or undefined when nothing
   * was admitted.  Read through a commit because the session exposes submissions
   * to transactions; a commit that reads only is still the cheapest safe path.
   */
  async #submissionByRequest(
    convId: ConversationId,
    requestId: string,
  ): Promise<SubmissionRecord | undefined> {
    return this.#harness!.commit(async (tx) => {
      const record = await tx.submissionByRequest(convId, requestId);
      return record?.type === "input" ? record : undefined;
    }, BACKGROUND_CONTEXT);
  }

  /**
   * Resolve a routine's outstanding run against pi-durable, in a task's commit.
   *
   * It is occupied while its input is queued, and while no input exists yet (a
   * dispatch or a Run Now is about to admit it).  An outstanding run whose input
   * was placed or settled no longer occupies the routine, so it is cleared here
   * rather than waiting for the next sweep — missed when the input was never
   * placed, and left to the outcome follower when it was.
   */
  async #occupied(tx: Tx, convId: ConversationId, routine: RoutineRecord): Promise<boolean> {
    const outstanding = outstandingOf(routine);
    if (!outstanding) return false;
    const found = await tx.submissionByRequest(convId, outstanding.requestId);
    const submission = found?.type === "input" ? found : undefined;
    if (submission === undefined) return true;
    if (submission.status === "queued") return true;
    settleOutstanding(
      routine,
      outstanding,
      wasPlaced(submission) ? undefined : "queued_expired",
      this.#now(),
    );
    trimRuns(routine, this.#maxRuns);
    return false;
  }

  /**
   * Point a run record at its input.
   *
   * A crash between admission and the record leaves the run's `submissionId` at
   * 0; this links it by request id, so nothing has to resubmit to learn it.  A
   * run that already moved on (the watcher saw it placed) is linked all the
   * same: only the id is written, never the status.
   */
  async #linkRunById(
    convId: ConversationId,
    routineId: string,
    runId: string,
    submissionId: SubmissionId,
  ): Promise<void> {
    await this.#commit(convId, (_tx, doc) => {
      const record = doc.routines[routineId]?.runs.find((candidate) => candidate.id === runId);
      if (!record || record.submissionId !== 0) return;
      record.submissionId = Number(submissionId);
    });
  }

  /**
   * Apply one submission record to the run it belongs to, in one commit.
   *
   * The answer entry is read in the same commit that writes the outcome, so the
   * text a run is judged by is the one pi-durable settled it with.  Nothing here
   * takes `#serial`: it is called from the watcher's delivery path, and from
   * `reconcile()` which already holds the queue for its own commits.
   */
  async #recordSubmission(convId: ConversationId, submission: SubmissionRecord): Promise<void> {
    const requestId = submission.requestId;
    if (requestId === undefined) return;
    const reason = submission.status === "unanswered" ? submission.reason : undefined;
    await this.#seams?.beforeOutcomeCommit?.({ requestId, status: submission.status, reason });
    const now = this.#now();
    // Captured here: a closure loses the union narrowing of `submission`.
    const answerId = submission.status === "done" ? submission.answer : undefined;
    await this.#commit(convId, async (tx, doc) => {
      const found = findByRequestId(doc.routines, requestId);
      if (found === undefined) return;
      const answer = answerId === undefined ? "" : entryText(await tx.entry(answerId));
      const outcome = outcomeOf(submission, answer, now);
      // A settled input that was never placed is a missed run, not an
      // outcome; an input still queued keeps its reservation.
      if (outcome === undefined) return;
      applyOutcome(found.run, outcome);
      if (found.run.submissionId === 0) found.run.submissionId = Number(submission.id);
      if (submission.status !== "queued") {
        // The chat let this run in, or it can never run: either way it no longer
        // occupies the routine.  Never records it missed — that is the expiry
        // sweep's and the fences' decision, made on placement evidence.
        settleOutstanding(found.routine, { runId: found.run.id, requestId }, undefined, now);
      }
      // Trim after the transition, not only on admission: a late delivery or a
      // reconciliation settles runs that were kept above the cap because they had
      // not finished yet.
      trimRuns(found.routine, this.#maxRuns);
    });
  }

  /** Clear the routine's outstanding run, and record it missed when asked. */
  async #clearOutstanding(
    convId: ConversationId,
    routineId: string,
    expected: { runId: string; requestId: string },
    reason?: string,
  ): Promise<void> {
    const now = this.#now();
    await this.#commit(convId, (_tx, doc) => {
      const routine = doc.routines[routineId];
      if (routine) {
        settleOutstanding(routine, expected, reason, now);
        // A settled run may have been kept above the cap while it was unfinished.
        trimRuns(routine, this.#maxRuns);
      }
    });
  }

  /**
   * Finish a fenced pause or update from inside the bot's queue: stop the old
   * runner, withdraw exactly the request the fence recorded, then clear the
   * intent and return the committed routine.
   */
  async #finishCancellation(
    convId: ConversationId,
    routineId: string,
    taskId: number,
    cancellation: PendingCancellation | null,
  ): Promise<RoutineResult<RoutineRecord>> {
    await this.#abortTask(taskId);
    if (cancellation) {
      await this.#seams?.beforeWithdrawal?.({ routineId, taskId, ...cancellation });
      await this.#withdrawFenced(convId, routineId, cancellation);
    }
    const record = await this.#commit(convId, (_tx, doc) => {
      const routine = doc.routines[routineId];
      if (!routine) return undefined;
      routine.cancelling = null;
      return clone(routine);
    });
    if (!record) return failure("not_found", `Routine '${routineId}' not found.`);
    return { ok: true, value: record };
  }

  /**
   * Withdraw exactly the request a fence recorded, never "whatever is
   * outstanding now": a newer Run Now, or a scheduled run a later revision
   * admitted, is not this fence's to cancel.  Idempotent, and safe to repeat
   * from startup recovery.  An input that was already placed is left alone — the
   * run is the user-visible work now, not a timer — while an input that settled
   * without ever being placed is recorded missed, whoever withdrew it.
   */
  async #withdrawFenced(
    convId: ConversationId,
    routineId: string,
    cancellation: PendingCancellation,
  ): Promise<void> {
    const submission = await this.#submissionByRequest(convId, cancellation.requestId);
    if (submission === undefined) {
      // Never admitted, and the fence keeps it that way: the run is missed.
      await this.#clearOutstanding(convId, routineId, cancellation, cancellation.reason);
      return;
    }
    if (submission.status !== "queued") {
      // Settled, but a crash can separate this withdrawal from the bookkeeping
      // that records the run missed: the input was either placed — a run with a
      // real outcome, which the follower records — or never placed at all, which
      // is this fence's missed run.
      await this.#clearOutstanding(
        convId,
        routineId,
        cancellation,
        wasPlaced(submission) ? undefined : cancellation.reason,
      );
      return;
    }
    const withdrawn = await this.#harness!.abortSubmission(
      submission.id,
      BACKGROUND_CONTEXT,
      convId,
    );
    // "aborted" is this fence's own durable withdrawal.  Anything else means the
    // input was placed or settled while we looked, so judge that by its
    // placement evidence rather than assuming the run happened.
    const missed =
      withdrawn === "aborted" ||
      (await this.#missedWithoutPlacement(convId, cancellation.requestId));
    await this.#clearOutstanding(
      convId,
      routineId,
      cancellation,
      missed ? cancellation.reason : undefined,
    );
  }

  /**
   * Whether a request pi-durable already settled was never placed.
   *
   * "Settled" alone is not evidence the run happened: a durable withdrawal (the
   * sweep's own, a fence's, a chat reset's) settles an input `unanswered`, and a
   * crash can leave that withdrawal on disk without the bookkeeping that records
   * the run.  Only a placed input is work the user can see, so only placement
   * evidence — `wasPlaced()` — keeps a run open for its outcome.
   */
  async #missedWithoutPlacement(convId: ConversationId, requestId: string): Promise<boolean> {
    const settled = await this.#submissionByRequest(convId, requestId);
    return settled !== undefined && !wasPlaced(settled);
  }

  /** What to report for a run id that was already reserved: never a new dispatch. */
  async #reportedStatus(
    convId: ConversationId,
    requestId: string,
    recorded: RoutineRunRecord,
  ): Promise<RoutineRunNowStatus> {
    const submission = await this.#submissionByRequest(convId, requestId);
    if (submission) return dispatchStatus(submission);
    // Reserved but never admitted: only recovery can leave that behind, and it
    // settles the run as missed.
    return recorded.status === "missed" ? "missed" : "queued";
  }

  /** Arm the sweep after an admission: a busy chat leaves its input queued. */
  async #armAfterAdmission(convId: ConversationId): Promise<void> {
    try {
      await this.#armFromDocument(convId);
    } catch (error) {
      // The run is already recorded and admitted; the next sweep or the
      // startup pass picks the expiry up, so never fail the task here.
      process.stderr.write(
        `[hydra-daemon] routines: arming the queued-run sweep failed for bot ` +
          `${String(convId)} (${describeError(error)})\n`,
      );
      // With no timer left nothing would ever retry: a fallback sweep re-reads
      // and re-arms through the bounded retry.  A valid timer is left alone.
      if (!this.#timers.has(String(convId))) this.#armQueuedExpiry(convId, 0);
    }
  }

  /** Arm the sweep for the earliest deadline in the document; throws if it cannot be read. */
  async #armFromDocument(convId: ConversationId): Promise<void> {
    const doc = await this.#harness!.snapshot(RoutinesDoc, convId, BACKGROUND_CONTEXT);
    const deadlines: number[] = [];
    for (const routine of Object.values(doc?.routines ?? {})) {
      const outstanding = outstandingOf(routine);
      if (outstanding) deadlines.push(outstanding.expiresAt);
    }
    this.#armQueuedExpiry(convId, deadlines.length > 0 ? Math.min(...deadlines) : null);
  }

  /**
   * Arm the non-durable queued-expiry sweep for one bot.
   *
   * It wakes at `deadline`, or after one sweep interval when that comes first:
   * the extra wakes let a jumped clock, a suspended machine or a withdrawal that
   * did not take effect be re-checked within the interval.  The timer is not
   * durable on purpose; a restart's `recover()` covers it.
   */
  #armQueuedExpiry(convId: ConversationId, deadline: number | null): void {
    if (this.#stopped) return;
    this.#cancelQueuedExpiry(convId);
    if (deadline === null) return;
    const name = String(convId);
    const remaining = deadline - this.#now();
    const delay =
      remaining <= 0 ? this.#reconcileIntervalMs : Math.min(remaining, this.#reconcileIntervalMs);
    const timer = setTimeout(() => {
      this.#timers.delete(name);
      // A sweep that was already due when `stop()` ran must not read a closed
      // Session: nothing is left to expire once the daemon is shutting down.
      if (this.#stopped) return;
      this.reconcile(convId).then(
        () => this.#sweepFailures.delete(name),
        (error: unknown) => {
          process.stderr.write(
            `[hydra-daemon] routines: queued-run sweep failed for bot ${name} ` +
              `(${describeError(error)})\n`,
          );
          // The timer is gone and nothing else would re-arm it: retry, bounded.
          const failures = (this.#sweepFailures.get(name) ?? 0) + 1;
          this.#sweepFailures.set(name, failures);
          if (failures > MAX_SWEEP_RETRIES) {
            this.#sweepFailures.delete(name);
            return;
          }
          if (!this.#stopped && !this.#timers.has(name)) this.#armQueuedExpiry(convId, 0);
        },
      );
    }, delay);
    // Never hold the process open for a queued-run sweep.
    timer.unref();
    this.#timers.set(name, timer);
  }

  #cancelQueuedExpiry(convId: ConversationId): void {
    const name = String(convId);
    const timer = this.#timers.get(name);
    if (timer === undefined) return;
    clearTimeout(timer);
    this.#timers.delete(name);
  }

  /**
   * Pause routines whose runner ended `faulted` (a throw or the restart limit),
   * with a visible reason.  Nothing restarts them.  Run at startup and from
   * `onTaskFaulted`.
   */
  async #pauseFaultedRunners(convId: ConversationId): Promise<void> {
    // On the lifecycle queue, so a concurrent Resume or Edit is ordered with it.
    await this.#serial(convId, async () => {
      const doc = await this.#harness!.snapshot(RoutinesDoc, convId, BACKGROUND_CONTEXT);
      for (const routine of Object.values(doc?.routines ?? {})) {
        if (!routine.active || routine.taskId === 0) continue;
        if (!(await this.#runnerFaulted(routine.taskId))) continue;
        process.stderr.write(`[hydra-daemon] routine ${routine.id} runner faulted; pausing it\n`);
        await this.#pauseLocked(convId, routine.id, routine.taskId);
      }
    });
  }

  /** From the harness's report callback: fire-and-forget, failures are logged. */
  onTaskFaulted(task: { kind: string; conversationId: unknown }): void {
    if (task.kind !== ROUTINE_TASK_KIND || !this.#harness) return;
    this.#pauseFaultedRunners(task.conversationId as ConversationId).catch((error: unknown) => {
      process.stderr.write(
        `[hydra-daemon] routine fault handling failed (${describeError(error)})\n`,
      );
    });
  }

  /**
   * Abort every non-terminal runner that is not some routine's current task.
   *
   * Startup only, before `Harness.resume()`: a mutation fences the routine and
   * then aborts the old task, so a crash in between leaves a runner that would
   * otherwise replay its dispatch.  `abortTask()` settles a task no definition
   * can take as orphaned, so this is also how a stale checkpoint is retired.
   */
  async #abortStaleRunners(convId: ConversationId): Promise<void> {
    const doc = await this.#harness!.snapshot(RoutinesDoc, convId, BACKGROUND_CONTEXT);
    const current = new Set<number>();
    for (const routine of Object.values(doc?.routines ?? {})) {
      if (routine.taskId !== 0) current.add(routine.taskId);
    }

    const inspection = await this.#harness!.inspect(BACKGROUND_CONTEXT);
    for (const task of inspection.tasks) {
      if (task.record.kind !== ROUTINE_TASK_KIND) continue;
      if (task.record.conversationId !== convId) continue;
      if (current.has(Number(task.record.id))) continue;
      await this.#abortTask(Number(task.record.id));
    }
  }

  /**
   * Settle the runs a crash recorded without an input.
   *
   * A manual run has no task to admit it, so it is missed "interrupted".  A
   * scheduled run is only still reachable when the routine's current runner is
   * live at the revision that wrote its payload; otherwise its dispatch will
   * never replay and it is missed too.  Runs whose input was admitted are left
   * for the sweep, which links them by their request id.
   */
  async #settleAbandonedRuns(convId: ConversationId): Promise<void> {
    const doc = await this.#harness!.snapshot(RoutinesDoc, convId, BACKGROUND_CONTEXT);
    for (const routine of Object.values(doc?.routines ?? {})) {
      const outstanding = outstandingOf(routine);
      if (!outstanding) continue;
      const submission = await this.#submissionByRequest(convId, outstanding.requestId);
      if (submission !== undefined) continue;
      const willReplay = await this.#willReplayDispatch(convId, routine, outstanding);
      if (willReplay) continue;
      await this.#clearOutstanding(convId, routine.id, outstanding, "interrupted");
    }
  }

  /** Whether the routine's live runner will replay the outstanding run's dispatch. */
  async #willReplayDispatch(
    convId: ConversationId,
    routine: RoutineRecord,
    outstanding: OutstandingRun,
  ): Promise<boolean> {
    if (outstanding.trigger !== "scheduled") return false;
    if (!routine.active || routine.taskId === 0) return false;
    if (routine.revision !== outstanding.revision) return false;
    const task = await this.#harness!.getTask(
      routine.taskId as TaskId<unknown>,
      BACKGROUND_CONTEXT,
    );
    return task !== undefined && task.state.status !== "terminal";
  }

  /**
   * Abort one runner and resolve.  Never called while holding `#serial`: this
   * joins the run invocation, and the run must be able to finish its phase.
   * Idempotent, and a task id of 0 is a no-op.
   */
  async #abortTask(taskId: number): Promise<void> {
    if (taskId === 0) return;
    try {
      await this.#harness!.abortTask(taskId as TaskId<unknown>, BACKGROUND_CONTEXT);
    } catch (error) {
      process.stderr.write(
        `[hydra-daemon] routines: aborting task ${taskId} failed (${describeError(error)})\n`,
      );
    }
  }
}

// ─── Extension factory ───────────────────────────────────────────────────────

export interface RoutinesExtension {
  extension: Extension;
  /** The lifecycle service; call `setHarness()` after `Harness.open()`. */
  service: RoutineService;
}

/**
 * Build the routines extension, its lifecycle service and the bot tools that
 * drive it.  The tools live in the same extension so a bot always gets both,
 * and `hello` reports their names from `ROUTINE_TOOL_NAMES`.
 */
export function createRoutinesExtension(options: RoutinesOptions = {}): RoutinesExtension {
  const service = new RoutineService(options);
  const extension: Extension = defineExtension({
    name: "hydra-routines",
    tasks: [service.runner],
    tools: routineTools(service),
  });
  return { extension, service };
}
