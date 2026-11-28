/**
 * routines-prompt.ts – the hidden user message a routine run starts with.
 *
 * The wording was finalised from a small comparative eval (Sonnet 5.5; the
 * same exercise as for the intro, scaled down).  It keeps the
 * shape that eval covered: it starts with ROUTINE_MARKER, so bots.history hides
 * it and user-input.ts reads the turn as not started by a person, and it keeps
 * the NO_REPLY sentence of the old schedules-era check-in prompt verbatim.
 *
 * The rule is described in words (whenSummary) rather than as JSON, and both
 * times are local so the bot can tell a late run from an on-time one.
 */

import { HYDRA_MARKER_PREFIX } from "./markers.js";

/** Prefix on routine run messages; hidden from bots.history. */
export const ROUTINE_MARKER = "[Hydra routine]";
if (!ROUTINE_MARKER.startsWith(HYDRA_MARKER_PREFIX)) {
  throw new Error("ROUTINE_MARKER must start with HYDRA_MARKER_PREFIX");
}

export interface RoutinePromptInput {
  /** Routine name, unique per bot. */
  name: string;
  /** What the routine is for. */
  instruction: string;
  /** The rule in words, e.g. "every 30 minutes". */
  when: string;
  /** Local time the occurrence was due.  A manual (Run Now) run has no due time. */
  dueTime: string;
  /** Local time the model runs. */
  currentTime: string;
  /** 'scheduled' for a due occurrence, 'manual' for Run Now. */
  trigger: "scheduled" | "manual";
}

/** Build one routine run message. Pure: the same input always yields the same text. */
export function routinePrompt(input: RoutinePromptInput): string {
  const opening =
    input.trigger === "manual"
      ? `You were asked to run routine "${input.name}" (${input.when}) now`
      : `Routine "${input.name}" (${input.when}) is due at ${input.dueTime}`;
  return (
    `${ROUTINE_MARKER} ${opening}. It's now ${input.currentTime}. ` +
    `What it's for: ${input.instruction} ` +
    `Do it now. If there's nothing worth telling the user, reply with exactly NO_REPLY.`
  );
}
