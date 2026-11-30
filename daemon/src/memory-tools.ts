/**
 * memory-tools.ts – the three bot tools that write memory.
 *
 * remember     saves a new bot memory entry, or sets one shared about-you field
 *              (name, role or working_hours) — see memory.ts.
 * update_memory replaces the text of one bot memory entry, which is how a bot
 *              merges or tightens entries when memory is full.
 * forget       removes one bot memory entry, or clears one about-you field.
 *
 * Guard: all three refuse a turn nobody started — a routine run (scheduled or
 * Run Now), a CI wake or the intro — through the same `latestUserInputIsHuman`
 * check the routine tools use, and it fails closed.
 * Unattended runs read untrusted content (web pages, CI logs, PR titles,
 * connector data), and a planted memory would reach every future prompt of the
 * bot, or of every bot for an about-you field.  Stopping is refused too: unlike
 * a routine, a rule in memory must not be removable from a background turn.
 *
 * Results are short and name the entry id, so the model can refer to it later
 * in the reply and in update_memory / forget.
 *
 * The tool descriptions carry the limits and nothing else: the base prompt
 * (system-prompt.ts) is changed by its own ticket, with an eval.
 */

import { defineTool } from "@earendil-works/pi-durable";
import type {
  ToolExecutionApi,
  ToolExecutionResult,
  ToolRegistration,
} from "@earendil-works/pi-durable";
import type { Context } from "@earendil-works/chord/context";
import { latestUserInputIsHuman } from "./user-input.js";
import {
  ABOUT_YOU_FIELDS,
  MEMORY_ENTRY_KINDS,
  isAboutYouField,
  isMemoryEntryKind,
  noEntryText,
} from "./memory.js";
import type { MemoryService } from "./memory.js";

/** The tools this module registers; `hello` reports them. */
export const MEMORY_TOOL_NAMES = ["remember", "update_memory", "forget"] as const;

/**
 * Refusal of a write in a turn nobody started.  It tells the bot to mention it
 * to the user instead, so the save can still happen in the person's next turn.
 */
export const MEMORY_NOT_REQUESTED_TEXT =
  "Not saved: memory only changes in a turn the user started. " +
  "Mention it to the user instead, so they can ask you to save or forget it.";

function text(value: string): ToolExecutionResult {
  return { output: [{ type: "text", text: value }] };
}

function errorText(value: string): ToolExecutionResult {
  return { output: [{ type: "text", text: `Error: ${value}` }], isError: true };
}

const noHuman = (): ToolExecutionResult => ({
  output: [{ type: "text", text: MEMORY_NOT_REQUESTED_TEXT }],
  isError: true,
});

/** Fail closed: any doubt about who started the turn refuses the write. */
async function humanOnly(
  api: ToolExecutionApi,
  ctx: Context,
): Promise<ToolExecutionResult | undefined> {
  let human = false;
  try {
    human = await latestUserInputIsHuman(api, ctx);
  } catch {
    human = false;
  }
  return human ? undefined : noHuman();
}

/**
 * Build the three memory tools bound to one service.
 *
 * Descriptions state the limits a person would otherwise have to tell the bot:
 * the entry cap, the per-entry and per-field character limits, what each kind
 * means, and that an about-you field is shared by every bot.
 */
export function memoryTools(service: MemoryService): ToolRegistration[] {
  const maxEntries = service.maxEntries;
  const maxEntryChars = service.maxEntryChars;
  const maxFieldChars = service.maxFieldChars;

  const remember = defineTool({
    name: "remember",
    description:
      "Save something worth keeping. Kind preference, rule or fact saves it to this bot's memory: " +
      "how the user likes things, a standing rule, or a fact about their work. " +
      "Kind name, role or working_hours sets that shared about-you field instead, replacing it: " +
      "every one of the user's bots sees those. " +
      `At most ${maxEntries} entries of ${maxEntryChars} characters each; an about-you field is at most ${maxFieldChars} characters.`,
    parameters: {
      type: "object" as const,
      properties: {
        kind: {
          type: "string" as const,
          enum: [...MEMORY_ENTRY_KINDS, ...ABOUT_YOU_FIELDS],
          description:
            '"preference", "rule" or "fact" adds to this bot\'s memory; ' +
            '"name", "role" or "working_hours" sets one shared about-you field.',
        },
        text: {
          type: "string" as const,
          description: "One line, as short as it can be while staying clear.",
        },
      },
      required: ["kind", "text"],
    },

    execute: async (rawArgs, api, ctx: Context): Promise<ToolExecutionResult> => {
      const denied = await humanOnly(api, ctx);
      if (denied) return denied;

      const args = rawArgs as { kind?: unknown; text?: unknown };
      const kind = typeof args.kind === "string" ? args.kind.trim() : "";

      if (isMemoryEntryKind(kind)) {
        const saved = await service.remember(api.conversationId, kind, args.text);
        if (!saved.ok) return errorText(saved.message);
        const { id, text: savedText } = saved.value;
        return text(`Saved memory [${id}] (${kind}): ${savedText}`);
      }

      if (isAboutYouField(kind)) {
        const saved = await service.setAboutYouField(kind, args.text);
        if (!saved.ok) return errorText(saved.message);
        return text(`Saved about-you ${kind}: ${saved.value.text}`);
      }

      return errorText(
        `Unknown kind "${kind}". Use "preference", "rule" or "fact" for this bot's memory, ` +
          'or "name", "role" or "working_hours" for a shared about-you field.',
      );
    },
  });

  const update = defineTool({
    name: "update_memory",
    description:
      "Replace the text of one of this bot's memory entries, using the id shown in <memory>. " +
      "This is how you merge or tighten entries when memory is full. " +
      `The new text is at most ${maxEntryChars} characters.`,
    parameters: {
      type: "object" as const,
      properties: {
        id: {
          type: "string" as const,
          description: 'The entry id from <memory>, e.g. "3".',
        },
        text: { type: "string" as const, description: "The new text, one line." },
      },
      required: ["id", "text"],
    },

    execute: async (rawArgs, api, ctx: Context): Promise<ToolExecutionResult> => {
      const denied = await humanOnly(api, ctx);
      if (denied) return denied;

      const args = rawArgs as { id?: unknown; text?: unknown };
      const updated = await service.updateMemory(api.conversationId, args.id, args.text);
      if (!updated.ok) return errorText(updated.message);
      return text(`Updated memory [${updated.value.id}]: ${updated.value.text}`);
    },
  });

  const forget = defineTool({
    name: "forget",
    description:
      "Forget one thing: a bot memory entry, with its id, or a shared about-you field, with field. Pass exactly one of id and field. " +
      "The text stops being carried forward; the chat that said it stays in the conversation until it is compacted or reset.",
    parameters: {
      type: "object" as const,
      properties: {
        id: {
          type: "string" as const,
          description: 'The memory entry id from <memory>, e.g. "3".',
        },
        field: {
          type: "string" as const,
          enum: [...ABOUT_YOU_FIELDS],
          description: "An about-you field to clear; every bot stops seeing it.",
        },
      },
      required: [] as string[],
    },

    execute: async (rawArgs, api, ctx: Context): Promise<ToolExecutionResult> => {
      const denied = await humanOnly(api, ctx);
      if (denied) return denied;

      const args = rawArgs as { id?: unknown; field?: unknown };
      const hasId = args.id !== undefined;
      const hasField = args.field !== undefined;
      if (hasId === hasField) {
        return errorText(
          'Pass exactly one of "id" (a memory entry) or "field" (an about-you field).',
        );
      }

      if (hasId) {
        const forgotten = await service.forgetEntry(api.conversationId, args.id);
        if (!forgotten.ok) return errorText(forgotten.message);
        return text(
          forgotten.value.removed
            ? `Forgot memory [${forgotten.value.id}].`
            : noEntryText(forgotten.value.id),
        );
      }

      const field = typeof args.field === "string" ? args.field.trim() : "";
      const cleared = await service.clearAboutYouField(field);
      if (!cleared.ok) return errorText(cleared.message);
      return text(
        cleared.value.cleared
          ? `Cleared about-you ${cleared.value.field}.`
          : `The about-you field "${cleared.value.field}" is already empty.`,
      );
    },
  });

  return [remember, update, forget] as ToolRegistration[];
}
