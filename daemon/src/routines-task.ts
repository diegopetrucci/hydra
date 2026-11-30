/**
 * routines-task.ts – the durable runner definition of a routine (`hydra.routine`).
 *
 * Phases: `sleep` commits `sleepUntil` the checkpointed slot, `wake` decides
 * run-or-missed for that slot, `dispatch` admits the committed payload.  The
 * lifecycle logic lives in the service (routines.ts).
 */

import { defineTask } from "@earendil-works/pi-durable";
import { ROUTINE_TASK_KIND } from "./routines-model.js";
import type { RoutineCheckpoint, RoutineTaskInput } from "./routines-model.js";
import type { RoutineService } from "./routines.js";

/**
 * The runner.  Defined per service instance so each harness's phases close over
 * its own service (tests create several in one process).
 */
export function defineRoutineTask(service: RoutineService) {
  return defineTask<RoutineTaskInput, RoutineCheckpoint, void>({
    name: ROUTINE_TASK_KIND,
    version: 1,

    initial: (input): RoutineCheckpoint => ({ phase: "sleep", nextAt: input.firstAt }),

    phases: {
      sleep: async (task, rt, ctx) => {
        const checkpoint = task.state.checkpoint;
        if (checkpoint.phase !== "sleep") {
          throw new Error(
            `${ROUTINE_TASK_KIND}: sleep phase with a ${checkpoint.phase} checkpoint`,
          );
        }
        // Overdue slots (including a pre-1.7 sleeper) take the same path: the
        // wake phase decides run-or-missed from the checkpointed slot.
        await rt.sleepUntil(checkpoint.nextAt, { phase: "wake", nextAt: checkpoint.nextAt }, ctx);
      },
      wake: async (task, rt, ctx) => {
        await service.wake(task, rt, ctx);
      },
      dispatch: async (task, rt, ctx) => {
        await service.dispatch(task, rt, ctx);
      },
    },

    abort: async (task, rt, ctx) => {
      await service.handleAbort(task, rt, ctx);
    },
  });
}
