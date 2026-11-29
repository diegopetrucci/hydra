/**
 * legacy-checkins.ts – retire the `hydra.checkin` tasks of the schedules era.
 *
 * Schedules were replaced by routines, so the `hydra.checkin` task
 * definition is no longer registered.  pi-durable leaves a task whose definition
 * is missing blocked as `missing_task`, and `Harness.abortTask()` settles such a
 * childless task as `orphaned`; no compatibility shim is needed.  Their queued
 * inputs would otherwise be placed (and run) by a later boundary, so they are
 * withdrawn too.
 *
 * This runs before DaemonCore resumes the scheduler: nothing of the old data can
 * execute in between.  A generation that was already placed before the upgrade
 * may still finish; that is disclosed behaviour, not a bug.
 */

import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Context } from "@earendil-works/chord/context";
import type { Harness } from "@earendil-works/pi-durable";
import { describeError } from "./describe-error.js";

/** Task kind of the retired schedules runner. */
export const LEGACY_CHECKIN_TASK_KIND = "hydra.checkin";

/** Request-id namespace the retired schedules submitted under. */
export const LEGACY_CHECKIN_REQUEST_PREFIX = "hydra-checkin-";

export interface LegacyCleanupResult {
  /** Non-terminal check-in tasks that were aborted (settled `orphaned`). */
  tasksAborted: number;
  /** Queued check-in inputs that were withdrawn. */
  submissionsWithdrawn: number;
  /**
   * Whether the cleanup could not finish: inspection failed, or an input or task
   * could not be withdrawn, on every attempt.  The daemon still starts; the next
   * start retries.
   */
  incomplete: boolean;
}

/** Passes over the old data before the cleanup gives up and reports `incomplete`. */
const CLEANUP_ATTEMPTS = 3;

/**
 * Withdraw queued legacy check-in inputs and abort every non-terminal legacy
 * task.  Idempotent, and bounded: a failed pass is retried up to
 * CLEANUP_ATTEMPTS times, then logged and reported as `incomplete` — never fatal,
 * because the daemon must still start on old data.
 */
export async function retireLegacyCheckins(
  harness: Harness,
  ctx: Context = BACKGROUND_CONTEXT,
  /** Pause between attempts in ms; tests pass 0. */
  retryDelayMs = 250,
): Promise<LegacyCleanupResult> {
  const result: LegacyCleanupResult = {
    tasksAborted: 0,
    submissionsWithdrawn: 0,
    incomplete: true,
  };

  for (let attempt = 1; attempt <= CLEANUP_ATTEMPTS && result.incomplete; attempt += 1) {
    if (attempt > 1 && retryDelayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
    }
    result.incomplete = !(await cleanupPass(harness, ctx, result));
  }
  if (result.incomplete) {
    process.stderr.write(
      "[hydra-daemon] legacy check-in cleanup incomplete; it will be retried at the next start\n",
    );
  }
  return result;
}

/** One pass; true when nothing failed. */
async function cleanupPass(
  harness: Harness,
  ctx: Context,
  result: LegacyCleanupResult,
): Promise<boolean> {
  let clean = true;

  let inspection;
  try {
    inspection = await harness.inspect(ctx);
  } catch (error) {
    process.stderr.write(
      `[hydra-daemon] legacy check-in cleanup could not inspect (${describeError(error)})\n`,
    );
    return false;
  }

  for (const submission of inspection.submissions) {
    const requestId = submission.requestId;
    if (submission.type !== "input" || submission.status !== "queued") continue;
    if (requestId === undefined || !requestId.startsWith(LEGACY_CHECKIN_REQUEST_PREFIX)) continue;
    try {
      const withdrawn = await harness.abortSubmission(
        submission.id,
        ctx,
        submission.conversationId,
      );
      if (withdrawn === "aborted") result.submissionsWithdrawn += 1;
    } catch (error) {
      clean = false;
      process.stderr.write(
        `[hydra-daemon] legacy check-in input ${String(submission.id)} not withdrawn (${describeError(error)})\n`,
      );
    }
  }

  for (const task of inspection.tasks) {
    if (task.record.kind !== LEGACY_CHECKIN_TASK_KIND) continue;
    try {
      await harness.abortTask(task.record.id, ctx);
      result.tasksAborted += 1;
    } catch (error) {
      clean = false;
      process.stderr.write(
        `[hydra-daemon] legacy check-in task ${String(task.record.id)} not aborted (${describeError(error)})\n`,
      );
    }
  }

  return clean;
}
