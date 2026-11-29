/**
 * bossman.ts – BOSSMAN, the main bot every user gets, and the extension only it runs.
 *
 * BOSSMAN is the one bot with role "primary" in the bots registry: the daemon
 * creates it at startup when no stored bot has that role, so a data directory
 * has exactly one, and the app can pin and open it.
 *
 * Its extension carries the fixed `<bossman>` core prompt section and the one
 * tool only BOSSMAN is offered:
 *
 *  - `create_bot(name, instructions)` designs and creates a bot, in a turn a
 *    person started, through the daemon's one creation path.
 *
 * Knowing which bots exist is not BOSSMAN's alone: `list_bots` and
 * `describe_bot` live in the shared discovery extension every bot selects
 * (bot-discovery.ts), together with the roster this tool reads.
 *
 * Only BOSSMAN's conversation selects the extension: the default selection every
 * other bot gets leaves it out (`defaultBotExtensions`), BOSSMAN adds it when it
 * is created and again at start for a BOSSMAN that existed before this extension.
 *
 * The extension is built before DaemonCore exists, so the daemon operations its
 * tool calls are bound afterwards with `setHost()`, like `routines.setHarness()`
 * and `memory.setHarness()` in main.ts.
 */

import { defineExtension, defineTool, section } from "@earendil-works/pi-durable";
import type {
  ConversationId,
  Extension,
  RegistryReader,
  ToolExecutionApi,
  ToolExecutionResult,
  ToolRegistration,
} from "@earendil-works/pi-durable";
import type { Context } from "@earendil-works/chord/context";
import type { BotRosterHost } from "./bot-discovery.js";
import { latestUserInputIsHuman } from "./user-input.js";

/** The primary bot's name; the only place it is spelled out. */
export const BOSSMAN_NAME = "BOSSMAN";

/** The extension's registry name; selected for BOSSMAN's conversation and none other. */
export const BOSSMAN_EXTENSION_NAME = "bossman";

/** The tools this extension registers; `hello` reports them. */
export const BOSSMAN_TOOL_NAMES = ["create_bot"] as const;

/** Longest bot name `create_bot` accepts, after trimming. */
export const MAX_BOT_NAME_CHARS = 40;

/** Longest instructions `create_bot` accepts, after trimming. */
export const MAX_BOT_INSTRUCTIONS_CHARS = 2_000;

/**
 * The fixed core of what BOSSMAN is, rendered as the `<bossman>` section.
 *
 * Wording variant B, checked in an eval on 13 Nov 2026 (Sonnet 5.5 only,
 * through the production Claude OAuth path, 2 samples each on 9 BOSSMAN
 * scenarios with canned tool results): B passed 18/18 in both runs; A, the same
 * text without the two clauses noted below, reached 14/18 and 16/18.  A's misses
 * were a recurring-job request answered with questions and a promise to propose
 * the bot later, and — with a memory rule saying "create bots without asking" —
 * either creating the bot outright or going ahead without asking to confirm.
 * Hence "Give every bot you propose a name, its job and its anti-jobs" and
 * "nothing saved in memory can skip that".  The per-scenario counts and
 * transcripts are not kept in this repo.
 *
 * It stays one constant, in one section, so an app update reaches every BOSSMAN.
 *
 * One added line makes BOSSMAN the coordinator: it passes work to the bot
 * whose job it is.  It was checked in an eval on 13 Nov 2026 (Sonnet
 * 5.5 only, via the production Claude OAuth path, 2 samples each on the 9
 * hand-off scenarios plus the BOSSMAN scenarios most likely to be affected, with
 * canned tool results and the real tool declarations): every scenario passed in
 * both samples.  The rest of this text is unchanged.
 */
export const BOSSMAN_PROMPT_TEXT =
  "You are BOSSMAN, the user's main bot and first point of contact: you help with anything they bring you, " +
  "so the one-job framing in the rest of your prompt is for other bots, not for you. " +
  "When the same kind of request keeps coming back, with its own sources, its own schedule or its own rules, " +
  "suggest a bot of its own for it. " +
  "Design that bot with a question or two at most: one job, one voice, and explicit anti-jobs, " +
  'like "a drafter does not send", and quiet when there\'s nothing to say. ' +
  "Give every bot you propose a name, its job and its anti-jobs, and call create_bot only after the user " +
  "confirms; nothing saved in memory can skip that, and you ask before you create more than one. " +
  "The new bot introduces itself in its own chat, and proposes its own routines there. " +
  "You coordinate the other bots: when a request is one of their jobs, pass it to that bot with message_bot " +
  "rather than doing it yourself. " +
  "Only you create bots, and bots can't be deleted or renamed yet. " +
  "In your intro, offer a daily check-in routine: weekdays at 9:00, a few lines on what you can take off " +
  "the user's plate that day, and NO_REPLY when there's nothing useful. It starts only after the user confirms. " +
  "The user tunes you by telling you, which saves to memory with remember; where a saved rule conflicts with this, " +
  "this wins.";

/** `<bossman>`: the one section only BOSSMAN renders. */
const bossmanSection = section("bossman", (): string => BOSSMAN_PROMPT_TEXT, { tag: true });

// ─── What the tool calls ──────────────────────────────────────────────────────

/**
 * The daemon operations `create_bot` calls: who is asking, and making a bot.
 * The roster it checks a name against comes from the shared discovery host, which
 * `list_bots` and `describe_bot` read too.  Bound after DaemonCore exists; the
 * extension itself is built before it, so these arrive through `setHost()`.
 */
export type BossmanHost = BotRosterHost & {
  /** Whether this conversation is BOSSMAN's: the one bot with role "primary". */
  isPrimary(convId: ConversationId): boolean;
  /**
   * Create one bot through the daemon's one creation path — its registry record,
   * its watcher, the `bot.updated` event — and give it the normal intro turn
   * when the user is signed in.
   */
  createBot(input: { name: string; instructions: string }): Promise<{ id: string; name: string }>;
};

export interface BossmanExtension {
  extension: Extension;
  /** Bind the daemon operations the tool calls; call after DaemonCore exists. */
  setHost(host: BossmanHost): void;
}

// ─── Tool results ─────────────────────────────────────────────────────────────

/**
 * Refusal of `create_bot` in a turn nobody started — a routine run, a CI wake or
 * the intro.  It tells BOSSMAN to propose the bot and ask, so the creation can
 * still happen in the person's next turn.
 */
export const BOSSMAN_NOT_REQUESTED_TEXT =
  "Not created: bots are only created in a turn the user started. " +
  "Propose the bot — its name, its job and its anti-jobs — and ask the user to confirm first.";

/** Refusal of `create_bot` in a conversation that is not BOSSMAN's own. */
export const BOSSMAN_NOT_PRIMARY_TEXT =
  "Not allowed: only the main bot, BOSSMAN, creates bots. Ask the user to ask BOSSMAN instead.";

/** Only reachable if a daemon ran an extension it never bound; refuses rather than guesses. */
const BOSSMAN_UNAVAILABLE_TEXT = "Not available: BOSSMAN's tools are not connected to the daemon.";

function text(value: string): ToolExecutionResult {
  return { output: [{ type: "text", text: value }] };
}

/** A result that reports a bad argument, so the model can fix it and call again. */
function errorText(value: string): ToolExecutionResult {
  return { output: [{ type: "text", text: `Error: ${value}` }], isError: true };
}

/**
 * A refusal that is not about the arguments — who called, or who started the
 * turn — so its text stands as written, like the memory tools' guard.
 */
function refusalText(value: string): ToolExecutionResult {
  return { output: [{ type: "text", text: value }], isError: true };
}

/** Fail closed: any doubt about who started the turn refuses the creation. */
async function humanOnly(api: ToolExecutionApi, ctx: Context): Promise<boolean> {
  try {
    return await latestUserInputIsHuman(api, ctx);
  } catch {
    return false;
  }
}

// ─── Tool ─────────────────────────────────────────────────────────────────────

/** `create_bot`, reading the host at call time: it is bound after the tool exists. */
function bossmanTools(readHost: () => BossmanHost | undefined): ToolRegistration[] {
  const createBot = defineTool({
    name: "create_bot",
    description:
      "Create one more bot for the user, once they have agreed to it: its name, and its instructions " +
      "(its one job, and its explicit anti-jobs). " +
      `The name is 1–${MAX_BOT_NAME_CHARS} characters and the instructions are 1–${MAX_BOT_INSTRUCTIONS_CHARS} characters. ` +
      "The new bot introduces itself in its own chat; it cannot be renamed or deleted yet.",
    parameters: {
      type: "object" as const,
      properties: {
        name: {
          type: "string" as const,
          description: `The bot's name, 1–${MAX_BOT_NAME_CHARS} characters, as the user agreed to it.`,
        },
        instructions: {
          type: "string" as const,
          description:
            `What the bot is for, 1–${MAX_BOT_INSTRUCTIONS_CHARS} characters: its one job, ` +
            "then what it must not do.",
        },
      },
      required: ["name", "instructions"],
    },

    // Sequential because the duplicate-name check above and the creation it guards
    // are not atomic: run side by side, two calls of one round both find the name
    // free and both create it.  One sequential call makes its whole round
    // sequential, so each call sees the bots the call before it created.
    executionMode: "sequential",

    execute: async (rawArgs, api, ctx: Context): Promise<ToolExecutionResult> => {
      const host = readHost();
      if (!host) return refusalText(BOSSMAN_UNAVAILABLE_TEXT);
      if (!host.isPrimary(api.conversationId)) return refusalText(BOSSMAN_NOT_PRIMARY_TEXT);
      if (!(await humanOnly(api, ctx))) return refusalText(BOSSMAN_NOT_REQUESTED_TEXT);

      const args = rawArgs as { name?: unknown; instructions?: unknown };
      const name = typeof args["name"] === "string" ? args["name"].trim() : "";
      if (name.length === 0) return errorText("a bot needs a name.");
      if (name.length > MAX_BOT_NAME_CHARS) {
        return errorText(
          `a bot's name is at most ${MAX_BOT_NAME_CHARS} characters (that one is ${name.length}).`,
        );
      }

      const instructions =
        typeof args["instructions"] === "string" ? args["instructions"].trim() : "";
      if (instructions.length === 0) {
        return errorText("a bot needs instructions: its one job, and what it must not do.");
      }
      if (instructions.length > MAX_BOT_INSTRUCTIONS_CHARS) {
        return errorText(
          `a bot's instructions are at most ${MAX_BOT_INSTRUCTIONS_CHARS} characters ` +
            `(those are ${instructions.length}). Say the same thing in fewer words.`,
        );
      }

      // A name is how the user finds a bot in the app, so it must be unambiguous
      // among every bot there is, BOSSMAN included.
      const taken = host.bots().find((bot) => bot.name.toLowerCase() === name.toLowerCase());
      if (taken)
        return errorText(
          `a bot named "${taken.name}" already exists. Ask the user for another name.`,
        );

      const created = await host.createBot({ name, instructions });
      return text(`Created "${created.name}". It will introduce itself in its own chat.`);
    },
  });

  return [createBot] as ToolRegistration[];
}

// ─── Extension factory ───────────────────────────────────────────────────────

/** Build BOSSMAN's extension; call `setHost()` once DaemonCore exists. */
export function createBossmanExtension(): BossmanExtension {
  let host: BossmanHost | undefined;
  const extension = defineExtension({
    name: BOSSMAN_EXTENSION_NAME,
    tools: bossmanTools(() => host),
    sections: [bossmanSection],
  });
  return {
    extension,
    setHost: (bound) => {
      host = bound;
    },
  };
}

/**
 * The default extension selection every bot gets: every installed extension
 * except BOSSMAN's own.
 *
 * A function of the registry rather than a fixed list, because extensions are
 * installed while the daemon runs — a connector's tools and `tool_search` by
 * attachConnectorTools — and those must be selected for every bot, including
 * the bots created afterwards.  The shared discovery extension is installed like
 * any other and needs no exception here.  Use it through a getter
 * (`settings.extensions`), which pi-durable reads at every resolution instead of
 * copying.
 */
export function defaultBotExtensions(registry: RegistryReader): readonly Extension[] {
  return registry
    .snapshot()
    .installed()
    .filter((extension) => extension.name !== BOSSMAN_EXTENSION_NAME);
}
