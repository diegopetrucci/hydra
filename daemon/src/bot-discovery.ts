/**
 * bot-discovery.ts – the read-only bot roster every bot gets.
 *
 * A bot needs to know which bots exist, and what each of them does, to answer
 * "who handles this?" and to pick the bot a question belongs to.  Two tools, in
 * one small extension selected for every bot, BOSSMAN included:
 *
 *  - `list_bots()` reports every bot and its routines, cut to a readable line
 *    each.
 *  - `describe_bot(name)` gives one bot's instructions and its routines whole,
 *    cut nowhere.
 *
 * Both only read: they answer in any turn — a routine run, a CI wake, the intro
 * — and refuse nothing but a bad argument.  Creating a bot stays BOSSMAN's alone
 * (`create_bot`, in bossman.ts); this roster is the part every bot shares.
 *
 * Every bot selects the extension through the default selection
 * (`defaultBotExtensions`), which leaves out only BOSSMAN's own extension.  It
 * is selected when the daemon installs it, so bots created afterwards and a
 * BOSSMAN stored by an older daemon get it without a migration.
 *
 * The extension is built before DaemonCore exists, so the daemon operations its
 * tools call are bound afterwards with `setHost()`, like `routines.setHarness()`
 * and `memory.setHarness()` in main.ts.
 */

import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import type { Extension, ToolExecutionResult, ToolRegistration } from "@earendil-works/pi-durable";

/** The extension's registry name; selected for every bot's conversation. */
export const BOT_DISCOVERY_EXTENSION_NAME = "bot-discovery";

/** The tools this extension registers; `hello` reports them. */
export const DISCOVERY_TOOL_NAMES = ["list_bots", "describe_bot"] as const;

/**
 * How much of each bot's instructions, and of each routine's instruction,
 * `list_bots` shows.
 */
export const LISTED_INSTRUCTIONS_CHARS = 200;

/**
 * What `list_bots` ends with: the edge of what it knows about a bot, and where
 * the rest is.  Without it a bot reads the cut list as the whole bot and guesses
 * the rest.
 */
export const DISCOVERY_LIST_LIMITS_TEXT =
  "This shows each bot's instructions and routines, cut at 200 characters. Call describe_bot " +
  "with a bot's name for the full text. You can't see any bot's chats or memory, " +
  "so don't guess how it behaves beyond this.";

/**
 * What `describe_bot` ends with: the same edge, now that nothing is cut, so a
 * full answer is not read as the whole of the bot either.
 */
export const DISCOVERY_DESCRIBE_LIMITS_TEXT =
  "This is the bot's full instructions and routines. You can't see its chats or memory, " +
  "so don't guess how it behaves beyond this.";

/** Only reachable if a daemon ran an extension it never bound; refuses rather than guesses. */
const DISCOVERY_UNAVAILABLE_TEXT = "Not available: the bot list is not connected to the daemon.";

// ─── What the tools call ──────────────────────────────────────────────────────

/** One bot as `list_bots` reports it: no model, no dates, no preview. */
export type RosterBot = {
  id: string;
  name: string;
  /** True for the main bot, BOSSMAN itself. */
  primary: boolean;
  instructions: string;
};

/**
 * One of a bot's routines as `list_bots` and `describe_bot` report it: no id, no
 * run history, no next time — just what it does and whether it is running.
 */
export type RosterRoutine = {
  name: string;
  /** The schedule on one line, e.g. "every 5 minutes" (routineWhenSummary). */
  when: string;
  /** Done is a one-off that already ran; it is never paused back into service. */
  state: "active" | "paused" | "done";
  instruction: string;
};

/**
 * The read-only daemon operations these tools call.  Bound after DaemonCore
 * exists; the extension itself is built before it, so these arrive through
 * `setHost()`.  BOSSMAN's `create_bot` reads the same roster.
 */
export type BotRosterHost = {
  /**
   * Every bot, in creation order.  Synchronous: `create_bot`'s duplicate-name
   * check reads it, and that check must see every bot there is.
   */
  bots(): readonly RosterBot[];
  /**
   * One bot's routines, oldest first, as `list_bots` and `describe_bot` show
   * them.  [] when the daemon has no routines service; rejecting means "couldn't
   * read", which costs that bot its routine lines and nothing else.
   */
  routines(botId: string): Promise<readonly RosterRoutine[]>;
};

export interface BotDiscoveryExtension {
  extension: Extension;
  /** Bind the daemon operations the tools call; call after DaemonCore exists. */
  setHost(host: BotRosterHost): void;
}

// ─── Tool results ─────────────────────────────────────────────────────────────

function text(value: string): ToolExecutionResult {
  return { output: [{ type: "text", text: value }] };
}

/** A result that reports a bad argument, so the model can fix it and call again. */
function errorText(value: string): ToolExecutionResult {
  return { output: [{ type: "text", text: `Error: ${value}` }], isError: true };
}

/** A refusal that is not about the arguments; its text stands as written. */
function refusalText(value: string): ToolExecutionResult {
  return { output: [{ type: "text", text: value }], isError: true };
}

// ─── Formatting ───────────────────────────────────────────────────────────────

/**
 * A bot looked up by the name a model sent.
 *
 * `found` is one bot; `ambiguous` is several that differ only in case — `bots.create`
 * only refuses a name taken exactly, so "CI" and "ci" can both exist — and
 * guessing one would describe or message the wrong bot; `unknown` is none.
 */
export type BotNameLookup =
  | { readonly kind: "found"; readonly bot: RosterBot }
  | { readonly kind: "ambiguous"; readonly matches: readonly RosterBot[] }
  | { readonly kind: "unknown" };

/**
 * Resolve a bot name the way the app shows it: trimmed, and ignoring case, but an
 * exact spelling wins over a case-insensitive one.
 *
 * Shared by `describe_bot` and `message_bot`, so both resolve a name identically
 * and both report the same candidates for an ambiguous one.  The callers word the
 * refusal, because what to do next differs: describe it, or message it.
 */
export function findRosterBotByName(bots: readonly RosterBot[], rawName: string): BotNameLookup {
  const name = rawName.trim();
  const matching = bots.filter((bot) => bot.name.trim().toLowerCase() === name.toLowerCase());
  const exact = matching.find((candidate) => candidate.name.trim() === name);
  if (exact) return { kind: "found", bot: exact };
  if (matching.length > 1) return { kind: "ambiguous", matches: matching };
  const only = matching[0];
  return only === undefined ? { kind: "unknown" } : { kind: "found", bot: only };
}

/**
 * Resolve the bot a tool call names: by `id` when one is given (the stable
 * selector `list_bots` shows, immune to the whitespace folding of displayed
 * names), otherwise by name.  `undefined` when neither says which bot.
 */
export function resolveRosterBot(
  bots: readonly RosterBot[],
  args: { id?: unknown; name?: unknown },
): { lookup: BotNameLookup; label: string } | undefined {
  const id = typeof args.id === "string" ? args.id.trim() : "";
  if (id.length > 0) {
    const bot = bots.find((candidate) => candidate.id === id);
    return {
      lookup: bot ? { kind: "found", bot } : { kind: "unknown" },
      label: `has the id ${id}`,
    };
  }
  const name = typeof args.name === "string" ? args.name.trim() : "";
  if (name.length === 0) return undefined;
  return { lookup: findRosterBotByName(bots, name), label: `is named "${name}"` };
}

/** Every character that breaks a line in text a model or a document may write.
 * CRLF leads so it counts as one break, not two.
 */
const LINE_BREAK = /\r\n|[\n\r\v\f\u0085\u2028\u2029]/;

/**
 * Any user-written text on `list_bots`'s one line: whitespace and line breaks
 * folded to single spaces.  Nothing the user wrote may start a line of its own,
 * or a routine line could pass for a bot line.  U+0085 is spelled out because
 * `\s` does not cover it.
 */
function oneLine(value: string): string {
  return value.replace(/[\s\u0085]+/g, " ").trim();
}

/**
 * An instruction as `list_bots` shows it: folded to one line, then the first
 * LISTED_INSTRUCTIONS_CHARS characters, with an ellipsis when it is longer.
 */
function listedOneLine(value: string): string {
  const folded = oneLine(value);
  if (folded.length <= LISTED_INSTRUCTIONS_CHARS) return folded;
  return `${folded.slice(0, LISTED_INSTRUCTIONS_CHARS).trimEnd()}…`;
}

/** A bot's instructions as `list_bots` shows them: the start of them, one line. */
function listedInstructions(instructions: string): string {
  return listedOneLine(instructions) || "(no instructions)";
}

/** One routine under its bot: name, when, a paused/done marker, then its job. */
function listedRoutine(routine: RosterRoutine): string {
  const marker = routine.state === "active" ? "" : `; ${routine.state}`;
  return `  - ${oneLine(routine.name)} (${routine.when}${marker}): ${listedOneLine(routine.instruction)}`;
}

/** Reported for a bot whose routines could not be read; the rest of the list stands. */
const ROUTINES_UNAVAILABLE_LINE = "  - (routines unavailable)";

/**
 * One bot's lines: its own line — the name and instructions folded, as before —
 * then one per routine in the order the daemon lists them.  A failed routines
 * read is reported on its own line.
 */
async function listedBotLines(host: BotRosterHost, bot: RosterBot): Promise<string[]> {
  const head = `- ${oneLine(bot.name)} [id ${bot.id}]${bot.primary ? " (main bot)" : ""}: ${listedInstructions(bot.instructions)}`;
  let routines: readonly RosterRoutine[];
  try {
    routines = await host.routines(bot.id);
  } catch {
    return [head, ROUTINES_UNAVAILABLE_LINE];
  }
  return [head, ...routines.map(listedRoutine)];
}

/**
 * A block of user-written text as `describe_bot` shows it: every line kept —
 * no folding — and indented four spaces, so a line inside the text can never
 * pass for a structural line.  Every kind of line break (CR, LF, CRLF, VT, FF,
 * U+0085, U+2028, U+2029) starts a new line, so none of them can smuggle one in
 * unindented.  [] for text that is only whitespace.
 */
function indentedLines(value: string): string[] {
  // Trim the same set `oneLine` folds: `String.trim` leaves U+0085 alone, and a
  // stray one at either end would become an indented blank line.
  const trimmed = value.replace(/^[\s\u0085]+|[\s\u0085]+$/g, "");
  if (!trimmed) return [];
  return trimmed.split(LINE_BREAK).map((line) => `    ${line}`);
}

/** One routine, whole: its name and schedule on the structural line, then its job. */
function describedRoutine(routine: RosterRoutine): string[] {
  const marker = routine.state === "active" ? "" : `; ${routine.state}`;
  const lines = [`- ${oneLine(routine.name)} (${routine.when}${marker})`];
  const instruction = indentedLines(routine.instruction);
  lines.push(...(instruction.length > 0 ? instruction : ["    (none)"]));
  return lines;
}

/**
 * One bot, whole: what it is told, then what it does on a schedule.  A failed
 * routines read is reported in place of the routines and costs nothing else.
 */
async function describedBotLines(host: BotRosterHost, bot: RosterBot): Promise<string[]> {
  const lines = [`Bot: ${oneLine(bot.name)}${bot.primary ? " (main bot)" : ""}`];
  const instructions = indentedLines(bot.instructions);
  if (instructions.length === 0) lines.push("Instructions: (none)");
  else lines.push("Instructions:", ...instructions);

  let routines: readonly RosterRoutine[];
  try {
    routines = await host.routines(bot.id);
  } catch {
    lines.push("Routines: couldn't be read.");
    return lines;
  }
  if (routines.length === 0) lines.push("Routines: none");
  else lines.push("Routines:", ...routines.flatMap(describedRoutine));
  return lines;
}

// ─── Tools ────────────────────────────────────────────────────────────────────

/** The two tools, reading the host at call time: it is bound after they exist. */
function discoveryTools(readHost: () => BotRosterHost | undefined): ToolRegistration[] {
  const listBots = defineTool({
    name: "list_bots",
    description:
      "List the user's bots: each one's name, whether it is the main bot, the start of its instructions, " +
      "and its routines with their schedule, whether each is paused or done, and the start of what it does. " +
      "Use it when the user asks what bots they have or what one of them does, or to see which bot a " +
      "request belongs to. " +
      "Each bot shows its id; call describe_bot with a bot's id (or name) for its full instructions and routines.",
    parameters: {
      type: "object" as const,
      properties: {},
      required: [] as string[],
    },

    execute: async (): Promise<ToolExecutionResult> => {
      const host = readHost();
      if (!host) return refusalText(DISCOVERY_UNAVAILABLE_TEXT);

      const bots = host.bots();
      const lines: string[] = [];
      for (const bot of bots) lines.push(...(await listedBotLines(host, bot)));
      if (lines.length === 0) lines.push("There are no bots yet.");
      // One blank line, so the closing note is not read as another bot or routine.
      lines.push("", DISCOVERY_LIST_LIMITS_TEXT);
      return text(lines.join("\n"));
    },
  });

  const describeBot = defineTool({
    name: "describe_bot",
    description:
      "One bot's full instructions and routines, neither cut short, for when you need to know what a bot " +
      "does or how it works. Use it with the id (or name) list_bots shows; call list_bots first if you are unsure of it.",
    parameters: {
      type: "object" as const,
      properties: {
        name: {
          type: "string" as const,
          description:
            "The bot's name, as list_bots shows it. Matching ignores case unless two bots differ only in case.",
        },
        id: {
          type: "string" as const,
          description: "The bot's id, as list_bots shows it. Takes precedence over name.",
        },
      },
      required: [] as string[],
    },

    execute: async (rawArgs): Promise<ToolExecutionResult> => {
      const host = readHost();
      if (!host) return refusalText(DISCOVERY_UNAVAILABLE_TEXT);

      const args = rawArgs as { id?: unknown; name?: unknown };
      const resolved = resolveRosterBot(host.bots(), args);
      if (!resolved) return errorText("say which bot.");
      const { lookup, label } = resolved;
      if (lookup.kind === "ambiguous") {
        return errorText(
          `several bots match "${String(args.name).trim()}": ${lookup.matches.map((candidate) => `${oneLine(candidate.name)} [id ${candidate.id}]`).join(", ")}. ` +
            "Call describe_bot with one of those ids.",
        );
      }
      if (lookup.kind === "unknown") {
        return errorText(`no bot ${label}. Call list_bots for the bot names.`);
      }

      const lines = await describedBotLines(host, lookup.bot);
      // One blank line, so the closing note is not read as part of the bot.
      lines.push("", DISCOVERY_DESCRIBE_LIMITS_TEXT);
      return text(lines.join("\n"));
    },
  });

  return [listBots, describeBot] as ToolRegistration[];
}

// ─── Extension factory ───────────────────────────────────────────────────────

/** Build the discovery extension; call `setHost()` once DaemonCore exists. */
export function createBotDiscoveryExtension(): BotDiscoveryExtension {
  let host: BotRosterHost | undefined;
  const extension = defineExtension({
    name: BOT_DISCOVERY_EXTENSION_NAME,
    tools: discoveryTools(() => host),
  });
  return {
    extension,
    setHost: (bound) => {
      host = bound;
    },
  };
}
