/**
 * routines-outcome.ts – pure mapping from pi-durable submissions to routine run
 * outcomes, shared by the lifecycle service in routines.ts.
 */

import type { EntryRecord, SubmissionRecord } from "@earendil-works/pi-durable";
import { NO_REPLY } from "./system-prompt.js";
import { RUN_STATUS_ORDER } from "./routines-model.js";
import type {
  RoutineRecord,
  RoutineRunNowStatus,
  RoutineRunRecord,
  RoutineRunStatus,
} from "./routines-model.js";

/**
 * Whether pi-durable placed this input in the transcript.
 *
 * Placement is durable evidence: a `placed` or `done` record carries its entry,
 * and an `unanswered` input keeps the entry it was placed at.  An input
 * withdrawn while still queued (`Submission.abort`) settles `unanswered` with no
 * entry, so a settled record without one never reached the transcript and its
 * run can never happen.
 */
export function wasPlaced(record: SubmissionRecord): boolean {
  // A continue places no entry: only an input is ever placed in the transcript.
  if (record.type !== "input") return false;
  return record.status === "placed" || record.status === "done" || record.entry !== undefined;
}

/**
 * The unanswered reasons copied into a run record, verbatim.
 *
 * pi-durable's own vocabulary (`genRun` in `harness/generation.js`, `endRun` in
 * `harness/live.js`); anything else becomes `error`.  The record's `detail` —
 * the provider's error text — is deliberately dropped: a run record must never
 * carry upstream text, URLs or tokens.
 */
const FAILED_REASONS: ReadonlySet<string> = new Set([
  "aborted",
  "model_error",
  "no_model",
  "reset",
  "faulted",
  "stale",
]);

export function failedReason(reason: string): string {
  return FAILED_REASONS.has(reason) ? reason : "error";
}

/** The visible text of the entry that answered a run. */
export function entryText(entry: EntryRecord | undefined): string {
  const message = entry?.model?.[0];
  if (message === undefined || message.role !== "assistant") return "";
  const blocks: string[] = [];
  for (const block of message.content) {
    if (block.type === "text") blocks.push(block.text);
  }
  return blocks.join("");
}

/** What one durable submission says about a run, before it is applied. */
export type RunOutcome = {
  status: RoutineRunStatus;
  reason: string;
  /** Set when this submission is the first evidence the run started. */
  startedAt?: number;
  /** Set when this submission settles the run. */
  finishedAt?: number;
};

/**
 * Read one submission record as a run outcome, or undefined to leave the run
 * alone.
 *
 * The run's answer is the entry pi-durable settled the input with — never the
 * last message event, and never `turn_end` timing, which cannot tell a routine's
 * turn from a person's.  A run is `quiet` when the bot posted nothing visible at
 * the end of it: the final answer is exactly NO_REPLY, or it has no visible text
 * at all (e.g. a terminating tool round, which pi-durable settles with its
 * tool-call assistant entry as the answer).  That is what the user is left with
 * in the chat, so `replied` would mislead.  It is deliberately about the *final*
 * answer only: a run that narrates its tool use and then answers NO_REPLY is
 * quiet, because the sentinel is what leaves the user nothing to read — the app
 * suppresses it.
 *
 * An `unanswered` input that was never placed never reached the chat, so it is
 * not this function's to judge: the missed-run paths record those runs missed, with
 * the reason that withdrawal knows (`paused`, `queued_expired`, ...).
 */
export function outcomeOf(
  record: SubmissionRecord,
  answer: string,
  now: number,
): RunOutcome | undefined {
  if (record.type !== "input") return undefined;
  switch (record.status) {
    case "queued":
      return { status: "queued", reason: "" };
    case "placed":
      return { status: "running", reason: "", startedAt: now };
    case "done": {
      const text = answer.trim();
      return {
        status: text === "" || text === NO_REPLY ? "quiet" : "replied",
        reason: "",
        finishedAt: now,
      };
    }
    case "unanswered":
      if (!wasPlaced(record)) return undefined;
      return { status: "failed", reason: failedReason(record.reason), finishedAt: now };
  }
}

/**
 * Move a run forward to `outcome`, returning whether it changed.
 *
 * Forward only: a repeated event, a late sweep and a restart's reconciliation
 * can all reach the same run, and none of them may reopen a run another path
 * already finalised or move it back to queued.
 */
export function applyOutcome(run: RoutineRunRecord, outcome: RunOutcome): boolean {
  if (RUN_STATUS_ORDER[outcome.status] <= RUN_STATUS_ORDER[run.status]) return false;
  run.status = outcome.status;
  run.reason = outcome.reason;
  if (outcome.startedAt !== undefined && run.startedAt === 0) run.startedAt = outcome.startedAt;
  if (outcome.finishedAt !== undefined) run.finishedAt = outcome.finishedAt;
  return true;
}

/** The routine and run a durable request id belongs to, if either still exists. */
export function findByRequestId(
  routines: Record<string, RoutineRecord>,
  requestId: string,
): { routine: RoutineRecord; run: RoutineRunRecord } | undefined {
  for (const routine of Object.values(routines)) {
    const run = routine.runs.find((candidate) => candidate.requestId === requestId);
    if (run !== undefined) return { routine, run };
  }
  return undefined;
}

/** Report a pi-durable submission status in the vocabulary Run Now speaks. */
export function dispatchStatus(record: SubmissionRecord): RoutineRunNowStatus {
  if (record.status === "queued") return "queued";
  if (record.status === "placed") return "running";
  // A settled input that reached the transcript ran, even if the model failed.
  if (record.status === "done" || wasPlaced(record)) return "done";
  return "missed";
}
