/**
 * routine-tools.ts – the six bot tools that manage this bot's routines.
 *
 * The tools are a thin, model-facing layer over RoutineService (routines.ts),
 * which owns the model, the durable runner and every lifecycle rule.  Nothing
 * here decides scheduling: it turns tool arguments into a rule, calls the
 * service and writes one or two short sentences back for the model.
 *
 * Consent: a routine may only be created, changed or resumed in a turn a person
 * started, so a routine run, a CI wake or the intro cannot start or revive work
 * on its own.  Stopping is always allowed — pause and delete need no human
 * message — because an unattended bot must be able to stop what it started.
 *
 * Locking: every call here runs inside the conversation's run, and the service
 * serialises mutations per bot.  That is safe because nothing a runner phase or
 * an abort handler awaits takes the same queue: a tool calling pause or delete
 * — including from the routine's own run — waits for the operation, and the
 * operation's `abortTask()` joins a runner phase that never waits for the tool.
 * See `RoutineService.#serial`.
 */

import { defineTool } from "@earendil-works/pi-durable";
import type {
  ToolExecutionApi,
  ToolExecutionResult,
  ToolRegistration,
} from "@earendil-works/pi-durable";
import type { Context } from "@earendil-works/chord/context";
import { latestUserInputIsHuman, NOT_REQUESTED_TEXT } from "./user-input.js";
import { fmtLocalTime, whenSummary } from "./routines-rules.js";
import type { RoutineRecord, RoutineService } from "./routines.js";

/** The tools this module registers; `hello` reports them. */
export const ROUTINE_TOOL_NAMES = [
  "create_routine",
  "update_routine",
  "list_routines",
  "pause_routine",
  "resume_routine",
  "delete_routine",
] as const;

function text(value: string): ToolExecutionResult {
  return { output: [{ type: "text", text: value }] };
}

function errorText(value: string): ToolExecutionResult {
  return { output: [{ type: "text", text: `Error: ${value}` }], isError: true };
}

/** One short line about a routine: name, rule in words, state and next run. */
function describeRoutine(routine: RoutineRecord): string {
  const parts = [whenSummary(routine.rule)];
  if (routine.done) parts.push("done");
  else if (!routine.active) parts.push("paused");
  else parts.push("active");
  if (routine.nextAt > 0) parts.push(`next run ${fmtLocalTime(routine.nextAt)}`);
  return `"${routine.name}" (id ${routine.id}; ${parts.join("; ")})`;
}

/** Arguments of a rule, as a model sends them: flat, not nested. */
interface RuleArgs {
  kind?: unknown;
  every_minutes?: unknown;
  days?: unknown;
  time?: unknown;
  day?: unknown;
  at?: unknown;
  in_minutes?: unknown;
}

/**
 * Turn flat tool arguments into a rule for the service to validate.
 *
 * Deliberately no validation of its own beyond "this rule kind needs its
 * fields": the service's rule validator is the one place that decides, so a
 * tool and the protocol cannot drift.
 */
function ruleFromArgs(args: RuleArgs, nowMs: number): { rule: unknown } | { error: string } {
  switch (args.kind) {
    case "every":
      if (typeof args.every_minutes !== "number") {
        return { error: 'kind "every" needs "every_minutes", a number of minutes.' };
      }
      return { rule: { kind: "every", minutes: args.every_minutes } };
    case "weekly":
      if (!Array.isArray(args.days) || args.days.length === 0) {
        return {
          error:
            'kind "weekly" needs "days", a non-empty array of weekdays (0 = Sunday … 6 = Saturday).',
        };
      }
      return { rule: { kind: "weekly", days: args.days, time: args.time } };
    case "monthly":
      if (typeof args.day !== "number") {
        return { error: 'kind "monthly" needs "day", a whole number from 1 to 28.' };
      }
      return { rule: { kind: "monthly", day: args.day, time: args.time } };
    case "once":
      if (typeof args.in_minutes === "number") {
        return { rule: { kind: "once", at: nowMs + args.in_minutes * 60_000 } };
      }
      if (typeof args.at === "string") return { rule: { kind: "once", at: args.at } };
      return {
        error:
          'kind "once" needs "at" ("HH:MM" or "YYYY-MM-DDTHH:MM", Mac local time) or "in_minutes".',
      };
    default:
      return {
        error: `Unknown kind "${String(args.kind)}". Use "every", "weekly", "monthly" or "once".`,
      };
  }
}

/** The rule fields, as one description shared by the create and update tools. */
function ruleFieldDescriptions(minMinutes: number): {
  kind: { type: "string"; enum: string[]; description: string };
  every_minutes: { type: "number"; description: string };
  days: { type: "array"; items: { type: "number" }; description: string };
  time: { type: "string"; description: string };
  day: { type: "number"; description: string };
  at: { type: "string"; description: string };
  in_minutes: { type: "number"; description: string };
} {
  return {
    kind: {
      type: "string",
      enum: ["every", "weekly", "monthly", "once"],
      description:
        '"every" repeats at a fixed interval; "weekly" runs on chosen weekdays; ' +
        '"monthly" runs one day a month; "once" runs a single time.',
    },
    every_minutes: {
      type: "number",
      description: `For kind "every": minutes between runs, at least ${minMinutes}.`,
    },
    days: {
      type: "array",
      items: { type: "number" },
      description: 'For kind "weekly": weekdays, 0 = Sunday … 6 = Saturday, e.g. [1, 3, 5].',
    },
    time: {
      type: "string",
      description:
        'For kind "weekly" or "monthly": the time of day, "HH:MM" (24-hour, local time).',
    },
    day: {
      type: "number",
      description: 'For kind "monthly": the day of the month, 1 to 28.',
    },
    at: {
      type: "string",
      description:
        'For kind "once": when to run, "HH:MM" (the next occurrence) or "YYYY-MM-DDTHH:MM", Mac local time. ' +
        "A time that a clock change skips is refused.",
    },
    in_minutes: {
      type: "number",
      description: 'For kind "once": run this many minutes from now (instead of "at").',
    },
  };
}

/**
 * Build the six routine tools bound to one service.
 *
 * Descriptions carry the limits a person would have to tell the bot anyway:
 * the minimum interval, the cap, local time, and that a routine only runs while
 * the Mac is awake with the app open.
 */
export function routineTools(service: RoutineService): ToolRegistration[] {
  const minMinutes = service.minimumIntervalMinutes;
  const maxRoutines = service.maxRoutines;
  const ruleFields = ruleFieldDescriptions(minMinutes);

  const noHuman = (): ToolExecutionResult => ({
    output: [{ type: "text", text: NOT_REQUESTED_TEXT }],
    isError: true,
  });

  const humanOnly = async (
    api: ToolExecutionApi,
    ctx: Context,
  ): Promise<ToolExecutionResult | undefined> => {
    let human = false;
    try {
      human = await latestUserInputIsHuman(api, ctx);
    } catch {
      human = false;
    }
    return human ? undefined : noHuman();
  };

  const create = defineTool({
    name: "create_routine",
    description:
      "Set up a routine: a named thing to do at set times (a reminder, a regular report, a check). " +
      "Only create one the user has asked for or confirmed: say what you'd set up and when, then wait for their yes. " +
      `A bot can have at most ${maxRoutines} routines, paused and finished ones included. ` +
      `Recurring intervals are at least ${minMinutes} minutes. All times are this Mac's local time, ` +
      "and a routine only runs while this Mac is awake and Hydra is open. " +
      "A routine that runs once at a time a clock change skips (in the spring-forward gap) is refused: pick another time.",
    parameters: {
      type: "object" as const,
      properties: {
        name: {
          type: "string" as const,
          description: 'A short name, unique for this bot, e.g. "Morning standup".',
        },
        instruction: {
          type: "string" as const,
          description:
            "What to do each time it runs, written to your future self: what to check, what to say, " +
            "and which sources to use.",
        },
        ...ruleFields,
      },
      required: ["name", "instruction", "kind"],
    },

    execute: async (rawArgs, api, ctx: Context): Promise<ToolExecutionResult> => {
      const denied = await humanOnly(api, ctx);
      if (denied) return denied;

      const args = rawArgs as RuleArgs & { name?: unknown; instruction?: unknown };
      const name = typeof args.name === "string" ? args.name.trim() : "";
      if (!name) return errorText('"name" is required.');
      const instruction = typeof args.instruction === "string" ? args.instruction.trim() : "";
      if (!instruction) return errorText('"instruction" is required: what to do when it runs.');

      const built = ruleFromArgs(args, service.now());
      if ("error" in built) return errorText(built.error);

      const result = await service.create(api.conversationId, {
        name,
        instruction,
        rule: built.rule,
      });
      if (!result.ok) return errorText(result.message);
      return text(`Created routine ${describeRoutine(result.value)}.`);
    },
  });

  const update = defineTool({
    name: "update_routine",
    description:
      "Change one of this bot's routines: its name, with routineId and name, what it does, with instruction, " +
      "or when it runs, with kind and that kind's fields (the whole rule is replaced). Only change one the " +
      "user has asked for or confirmed. The next run is replanned from now when the timing changes; " +
      `a rename alone keeps it. Times are this Mac's local time, intervals are at least ${minMinutes} minutes.`,
    parameters: {
      type: "object" as const,
      properties: {
        routineId: {
          type: "string" as const,
          description: "The routine's id, from create_routine or list_routines.",
        },
        name: { type: "string" as const, description: "New short name, unique for this bot." },
        instruction: {
          type: "string" as const,
          description: "New instructions for when it runs.",
        },
        ...ruleFields,
      },
      required: ["routineId"],
    },

    execute: async (rawArgs, api, ctx: Context): Promise<ToolExecutionResult> => {
      const denied = await humanOnly(api, ctx);
      if (denied) return denied;

      const args = rawArgs as RuleArgs & {
        routineId?: unknown;
        name?: unknown;
        instruction?: unknown;
      };
      const routineId = typeof args.routineId === "string" ? args.routineId.trim() : "";
      if (!routineId) return errorText('"routineId" is required.');

      const changes: { name?: string; instruction?: string; rule?: unknown } = {};
      let asked = false;
      if (args.name !== undefined) {
        const name = typeof args.name === "string" ? args.name.trim() : "";
        if (!name) return errorText('"name" must be a non-empty string.');
        changes.name = name;
        asked = true;
      }
      if (args.instruction !== undefined) {
        const instruction = typeof args.instruction === "string" ? args.instruction.trim() : "";
        if (!instruction) return errorText('"instruction" must be a non-empty string.');
        changes.instruction = instruction;
        asked = true;
      }
      if (args.kind !== undefined) {
        const built = ruleFromArgs(args, service.now());
        if ("error" in built) return errorText(built.error);
        changes.rule = built.rule;
        asked = true;
      }
      if (!asked) {
        return errorText("Nothing to change: pass name, instruction, or kind with its fields.");
      }

      const result = await service.update(api.conversationId, routineId, changes);
      if (!result.ok) return errorText(result.message);
      return text(`Updated routine ${describeRoutine(result.value)}.`);
    },
  });

  const list = defineTool({
    name: "list_routines",
    description:
      "List this bot's routines with their ids, when they run, whether they are active, paused or done, " +
      "and their next run in Mac local time.",
    parameters: { type: "object" as const, properties: {}, required: [] as string[] },

    execute: async (_rawArgs, api): Promise<ToolExecutionResult> => {
      const routines = await service.list(api.conversationId);
      if (routines.length === 0) return text("This bot has no routines.");
      const lines = routines.map(
        (routine) => `- ${describeRoutine(routine)}: ${routine.instruction}`,
      );
      return text(`This bot's routines:\n${lines.join("\n")}`);
    },
  });

  const pause = defineTool({
    name: "pause_routine",
    description:
      "Pause a routine so it stops running. A run that already started finishes. " +
      "Use it as soon as the user asks to stop or hold something, or when a routine has become noise; " +
      "resume_routine starts it again.",
    parameters: {
      type: "object" as const,
      properties: {
        routineId: {
          type: "string" as const,
          description: "The routine's id, from create_routine or list_routines.",
        },
      },
      required: ["routineId"],
    },

    execute: async (rawArgs, api): Promise<ToolExecutionResult> => {
      const args = rawArgs as { routineId?: unknown };
      const routineId = typeof args.routineId === "string" ? args.routineId.trim() : "";
      if (!routineId) return errorText('"routineId" is required.');

      const result = await service.pause(api.conversationId, routineId);
      if (!result.ok) return errorText(result.message);
      return text(`Paused routine ${describeRoutine(result.value)}.`);
    },
  });

  const resume = defineTool({
    name: "resume_routine",
    description:
      "Start a paused routine again, with its next run computed from now. Only do it when the user has asked " +
      "for it. A routine that has already run and is done cannot be resumed; create a new one if they want it again.",
    parameters: {
      type: "object" as const,
      properties: {
        routineId: {
          type: "string" as const,
          description: "The routine's id, from create_routine or list_routines.",
        },
      },
      required: ["routineId"],
    },

    execute: async (rawArgs, api, ctx: Context): Promise<ToolExecutionResult> => {
      const denied = await humanOnly(api, ctx);
      if (denied) return denied;

      const args = rawArgs as { routineId?: unknown };
      const routineId = typeof args.routineId === "string" ? args.routineId.trim() : "";
      if (!routineId) return errorText('"routineId" is required.');

      const result = await service.resume(api.conversationId, routineId);
      if (!result.ok) return errorText(result.message);
      return text(`Resumed routine ${describeRoutine(result.value)}.`);
    },
  });

  const remove = defineTool({
    name: "delete_routine",
    description:
      "Delete one of this bot's routines for good, including its run history. Use it when the user asks to " +
      "remove it; pause_routine is enough to stop it for now.",
    parameters: {
      type: "object" as const,
      properties: {
        routineId: {
          type: "string" as const,
          description: "The routine's id, from create_routine or list_routines.",
        },
      },
      required: ["routineId"],
    },

    execute: async (rawArgs, api): Promise<ToolExecutionResult> => {
      const args = rawArgs as { routineId?: unknown };
      const routineId = typeof args.routineId === "string" ? args.routineId.trim() : "";
      if (!routineId) return errorText('"routineId" is required.');

      const result = await service.remove(api.conversationId, routineId);
      if (!result.ok) return errorText(result.message);
      return text(
        result.value.removed ? `Deleted routine ${routineId}.` : `No routine with id ${routineId}.`,
      );
    },
  });

  return [create, update, list, pause, resume, remove] as ToolRegistration[];
}
