import { UserEntry } from "@earendil-works/pi-durable";
import type { EntryRecord, ToolExecutionApi } from "@earendil-works/pi-durable";
import type { Context } from "@earendil-works/chord/context";
import type { TextContent, UserMessage } from "@earendil-works/pi-ai";
import { HYDRA_MARKER_PREFIX } from "./markers.js";

/** Tool-result text returned when a proactive tool is called without a real user request. */
export const NOT_REQUESTED_TEXT =
  "Not started: the user hasn't asked for this yet. Tell them what you'd set up and ask them to confirm first.";

/**
 * Who started the turn the transcript's newest input belongs to.
 *
 * `person` is a real message the user typed; `background` is every Hydra
 * hidden trigger — a routine run (scheduled or Run Now), a CI wake or the
 * intro, because they all start with HYDRA_MARKER_PREFIX — and also every
 * input placed as a custom entry kind, which no bot may pass off as a person's.
 * This is the one classification in the daemon: the consent guards and
 * bots.history all key off the same marker prefix, so a new trigger cannot
 * silently bypass one of them.
 */
export type TurnOrigin = "person" | "background";

function userText(msg: UserMessage): string {
  const c = msg.content;
  if (typeof c === "string") return c;
  return c
    .filter((b): b is TextContent => b.type === "text")
    .map((b) => b.text)
    .join("");
}

/**
 * The text of the last message in an entry's model messages, when that is a
 * user-role message; otherwise undefined.
 */
export function lastUserText(model: readonly unknown[] | undefined): string | undefined {
  if (!model || model.length === 0) return undefined;
  const last = model[model.length - 1] as { role?: string } | undefined;
  if (!last || last.role !== "user") return undefined;
  return userText(last as UserMessage);
}

/**
 * Pure decision on one UserEntry's model messages: `person` only when the LAST
 * message is a user-role message whose text is non-empty and lacks the marker
 * prefix. Empty model, non-user role, or no text all fail closed to `background`.
 */
export function turnOriginOfModelMessages(model: readonly unknown[] | undefined): TurnOrigin {
  const text = lastUserText(model);
  return text !== undefined && text.length > 0 && !text.startsWith(HYDRA_MARKER_PREFIX)
    ? "person"
    : "background";
}

/** Whether one UserEntry's model messages were started by a person. */
export function modelMessagesAreHuman(model: readonly unknown[] | undefined): boolean {
  return turnOriginOfModelMessages(model) === "person";
}

/** Prefix of every entry kind pi-durable itself writes. */
const PI_ENTRY_KIND_PREFIX = "pi.";

/**
 * The turn the conversation's newest input started: its origin, and the entry
 * that started it.
 *
 * The triggering input is appended before the model turn that calls a tool, so
 * the newest input is always the one driving the current turn.  Two shapes end
 * the scan:
 *
 *  - a `pi.user` entry is the ordinary input, classified by its last message;
 *  - an entry of any other application-defined kind that carries a user-role
 *    message is an input of some custom kind.  It starts this turn, and it can
 *    never be a person's: the scan stops there and answers `background`.  It
 *    must not be skipped, because skipping it would find an older `pi.user`
 *    entry from an earlier turn and hand a bot-started turn to the consent
 *    guards as if the person had started it.
 *
 * pi-durable's own non-input kinds — `pi.system`, `pi.assistant`,
 * `pi.tool-result`, `pi.compaction` and `pi.reset`, the last two of which carry
 * a user-role message of their own — are skipped, so a compaction written after
 * the person's input still leaves their turn a person's.  Fails closed: no
 * input at all means `background`.
 */
export async function latestTurn(
  api: ToolExecutionApi,
  ctx: Context,
): Promise<{ origin: TurnOrigin; entry?: EntryRecord }> {
  return api.commit(async (tx) => {
    let cursor: Parameters<typeof tx.scanEntries>[2];
    do {
      const page = await tx.scanEntries({ conversationId: api.conversationId }, 50, cursor);
      for (const entry of page.items) {
        if (UserEntry.is(entry)) {
          return { origin: turnOriginOfModelMessages(entry.model), entry };
        }
        const customInput =
          !entry.kind.startsWith(PI_ENTRY_KIND_PREFIX) && lastUserText(entry.model) !== undefined;
        if (customInput) return { origin: "background", entry };
      }
      cursor = page.next;
    } while (cursor);
    return { origin: "background" };
  }, ctx);
}

/**
 * True when the conversation's newest input is a real human message (not a
 * Hydra hidden trigger — intro, routine run or CI wake — and not an input
 * of a custom entry kind).
 *
 * Why a transcript scan: ToolExecutionApi exposes no entry reader, but the tool's
 * `commit` gives a Tx whose `scanEntries` walks the conversation's visible history
 * newest-first. The triggering input is appended before the model turn that calls
 * the tool, so the newest input is always the one driving the current turn (see
 * `latestTurn` for which kinds end the scan).
 * Fails closed: no input, a custom-kind input, or an unusable newest one means
 * not human.
 */
export async function latestUserInputIsHuman(
  api: ToolExecutionApi,
  ctx: Context,
): Promise<boolean> {
  return (await latestTurn(api, ctx)).origin === "person";
}

/**
 * The newest input entry, when a person started the turn it belongs to;
 * undefined otherwise.  The same decision as `latestUserInputIsHuman`, plus the
 * entry itself: bot-to-bot messaging records that entry's id as the root human
 * input every send in the turn is counted against.  Fails closed.
 */
export async function latestHumanTurn(
  api: ToolExecutionApi,
  ctx: Context,
): Promise<EntryRecord | undefined> {
  const turn = await latestTurn(api, ctx);
  return turn.origin === "person" ? turn.entry : undefined;
}

/**
 * True when ANY user-role entry in the conversation is a real human message,
 * not only the newest. Used by consent-first tools that may also run on a later
 * routine run or CI wake, which a human set up earlier. Fails closed:
 * no human entry found means false.
 */
export async function conversationHasHumanInput(
  api: ToolExecutionApi,
  ctx: Context,
): Promise<boolean> {
  return api.commit(async (tx) => {
    let cursor: Parameters<typeof tx.scanEntries>[2];
    do {
      const page = await tx.scanEntries({ conversationId: api.conversationId }, 50, cursor);
      for (const entry of page.items) {
        if (UserEntry.is(entry) && modelMessagesAreHuman(entry.model)) return true;
      }
      cursor = page.next;
    } while (cursor);
    return false;
  }, ctx);
}
