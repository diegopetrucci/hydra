/**
 * bot-messages-model.ts – the data side of bot-to-bot messaging: limits, marker
 * words, delivered texts, exchange states, the ledger document and the types the
 * service and the tool share.  bot-messages.ts holds the service and the tool and
 * re-exports everything here, like routines.ts and routines-model.ts.
 */

import { defineDoc } from "@earendil-works/pi-durable";
import type {
  ConversationId,
  EntryRecord,
  Extension,
  JsonObject,
  SessionDocToken,
  SubmissionRecord,
} from "@earendil-works/pi-durable";
import type { BotRosterHost } from "./bot-discovery.js";
import {
  BOT_MESSAGE_REQUEST_PREFIX,
  BOT_REPLY_REQUEST_PREFIX,
  HYDRA_MARKER_PREFIX,
} from "./markers.js";
import type { BotMessageInfo } from "./protocol.js";
import type { ExchangeService } from "./bot-messages.js";
import { NO_REPLY } from "./system-prompt.js";
import { lastUserText } from "./user-input.js";

// ─── Limits and names ─────────────────────────────────────────────────────────

/** The extension's registry name; selected for every bot, like the discovery one. */
export const BOT_MESSAGING_EXTENSION_NAME = "bot-messaging";

/**
 * The one tool this extension registers; `hello` reports it, and a chat's own
 * transcript is read for its calls to place each send at the entry that made it.
 */
export const MESSAGE_BOT_TOOL_NAME = "message_bot";

/** The tools this extension registers; `hello` reports them. */
export const BOT_MESSAGE_TOOL_NAMES = [MESSAGE_BOT_TOOL_NAME] as const;

/**
 * Request-id namespace of deliveries.  A delivery's id is derived from its
 * exchange id, so a reservation can be resubmitted — by recovery or by a
 * replayed tool call — without ever admitting a second input.  Defined in
 * markers.ts with every other daemon namespace, so the origin of a run and the
 * id of the input it answers cannot drift apart.
 */
export { BOT_MESSAGE_REQUEST_PREFIX };

/**
 * Start of every delivered message.  It begins with HYDRA_MARKER_PREFIX, so
 * bots.history hides the entry and user-input.ts counts B's turn as background;
 * the sender's name follows, then "]" closes the marker line.
 */
export const BOT_MESSAGE_MARKER_PREFIX = "[Hydra message from ";
if (!BOT_MESSAGE_MARKER_PREFIX.startsWith(HYDRA_MARKER_PREFIX)) {
  throw new Error("BOT_MESSAGE_MARKER_PREFIX must start with HYDRA_MARKER_PREFIX");
}

/**
 * Request-id namespace of reports: what A is told when an exchange ends.  The id
 * is derived from the exchange id, so a report persisted before a crash can be
 * submitted again without ever admitting a second input.  Defined in markers.ts
 * with every other daemon namespace.
 */
export { BOT_REPLY_REQUEST_PREFIX };

/**
 * Start of every forwarded answer: B's final answer, cut, submitted to A as an
 * ordinary input.  Under HYDRA_MARKER_PREFIX like every other daemon-minted
 * message, so A's relay turn is background for every consent guard.
 */
export const BOT_REPLY_MARKER_PREFIX = "[Hydra reply from ";
if (!BOT_REPLY_MARKER_PREFIX.startsWith(HYDRA_MARKER_PREFIX)) {
  throw new Error("BOT_REPLY_MARKER_PREFIX must start with HYDRA_MARKER_PREFIX");
}

/**
 * Start of every notice: the same marker family as a reply, saying in one line
 * that B sent no answer and why.  A separate prefix (not a different body of a
 * reply) so the two can be told apart without parsing text.
 */
export const BOT_NOTICE_MARKER_PREFIX = "[Hydra no reply from ";
if (!BOT_NOTICE_MARKER_PREFIX.startsWith(HYDRA_MARKER_PREFIX)) {
  throw new Error("BOT_NOTICE_MARKER_PREFIX must start with HYDRA_MARKER_PREFIX");
}

/** Longest message a bot may send, after trimming, in characters. */
export const MAX_BOT_MESSAGE_CHARS = 2_000;

/**
 * Longest part of B's answer that is forwarded to A, in characters.  A longer
 * answer is cut and marked: the report is one chat input, not a transcript.
 */
export const MAX_REPORT_CHARS = 4_000;

/** At most this many unanswered exchanges per sending bot. */
export const MAX_UNANSWERED_EXCHANGES = 3;

/** At most this many accepted sends per human input (the root user entry of the turn). */
export const MAX_EXCHANGES_PER_HUMAN_INPUT = 3;

/** How long a delivery may take to start before it expires (see `EXCHANGE_DEADLINE_MS`). */
export const EXCHANGE_DEADLINE_MS = 60 * 60 * 1000;

/**
 * Longest wait between two passes of this module's sweep.  The sweep settles a
 * delivery that expired, and re-reads a submission whose event never arrived (a
 * watcher overflow, or an inbox item pi-durable left waiting after a failed run),
 * so this bounds how late either is noticed.
 */
export const BOT_MESSAGE_SWEEP_INTERVAL_MS = 30_000;

/** Exchanges kept in the ledger; final ones are dropped, oldest first, beyond this. */
export const MAX_KEPT_EXCHANGES = 200;

/**
 * Items of pruned exchanges kept for history; the oldest go first beyond this.
 *
 * Pruning a record must not lose what a chat showed, so the little an item needs
 * is copied into the archive first (see `ArchivedBotItem`).  A thousand items is
 * about three hundred hand-offs' worth of sends, requests, replies and statuses —
 * enough that nobody scrolls that far — while keeping the document small: a body is
 * only copied when its transcript entry cannot supply it.
 */
export const MAX_ARCHIVED_ITEMS = 1_000;

/** pi-durable's default `followUpMode`, which bot messaging depends on. */
export const REQUIRED_FOLLOW_UP_MODE = "one-at-a-time" as const;

/**
 * What bot messaging needs of the harness's inbox, as a problem sentence or
 * undefined when the settings are fine.
 *
 * Every delivery is a follow-up, and only one-at-a-time placement keeps a
 * delivery from being placed into the same run as a person's message, where the
 * newest input — not the run's initiator — decides the turn's origin (see
 * pi-durable's README, "Busy Conversations").  A harness that placed all queued
 * items at once would make a bot-started turn look as if the person started it.
 * main.ts checks this before opening the Harness, so a change fails at startup
 * rather than at the first handoff.
 */
export function queuePlacementProblem(settings: {
  readonly followUpMode?: string;
}): string | undefined {
  const mode = settings.followUpMode ?? REQUIRED_FOLLOW_UP_MODE;
  if (mode === REQUIRED_FOLLOW_UP_MODE) return undefined;
  return (
    `followUpMode is "${mode}"; bot-to-bot messaging needs "${REQUIRED_FOLLOW_UP_MODE}". ` +
    "Placing several queued inputs at once would let a bot message share a person's run."
  );
}

// ─── The delivered text ───────────────────────────────────────────────────────

/** Every character that breaks a line in text a model or a document may write. */
export const LINE_BREAK = /\r\n|[\n\r\v\f\u0085\u2028\u2029]/;

/** Fold whitespace to single spaces and trim: U+0085 is spelled out because `\s` misses it. */
export function oneLine(value: string): string {
  return value.replace(/[\s\u0085]+/g, " ").trim();
}

/**
 * The sender's name as the marker shows it: one line, and without a "]" that
 * could close the marker early.  A bot's name is whatever the user chose, so it
 * is folded and stripped rather than trusted to be plain.
 */
export function markerName(name: string): string {
  return oneLine(name.replace(LINE_BREAK, " ")).replace(/]/g, "").trim();
}

/**
 * The exact text submitted to the recipient: the marker line, then the message
 * unchanged.  This is the immutable payload the ledger records, and the string a
 * connector turn is verified against — never a parse of the marker.
 */
export function botMessageText(senderName: string, message: string): string {
  return `${BOT_MESSAGE_MARKER_PREFIX}${markerName(senderName)}]\n${message}`;
}

/** The text of the newest user message in an entry's model messages, if any. */
export function userTextOf(entry: EntryRecord): string | undefined {
  return lastUserText(entry.model);
}

/**
 * The marker line of a report: what the sender's chat shows above the body.
 */
export function reportText(marker: string, recipientName: string, body: string): string {
  return `${marker}${markerName(recipientName)}]\n${body}`;
}

/**
 * The exact text submitted to the sender when the recipient answered: the reply
 * marker, then the answer.  Immutable once recorded — a later reconciliation
 * re-submits this same string, never a rebuild of it.
 */
export function botReplyText(recipientName: string, answer: string): string {
  return reportText(BOT_REPLY_MARKER_PREFIX, recipientName, answer);
}

/**
 * The notice the sender gets when the exchange ended without an answer.
 *
 * Every sentence is fixed text plus the recipient's name: a provider's error, a
 * connector's body and a URL are never forwarded, so nothing upstream can reach
 * the other bot's chat (or a record the app renders) this way.
 */
export function botNoticeText(recipientName: string, reason: ExchangeReason): string {
  const name = markerName(recipientName);
  const body = ((): string => {
    switch (reason) {
      case "quiet":
        return `${name} had nothing to add.`;
      case "expired":
        return `${name} didn't get to that message in time.`;
      case "stopped":
        return `${name} was stopped before it answered.`;
      case "unreachable":
        return `${name} isn't available in Hydra any more.`;
      default:
        return `${name} couldn't answer that.`;
    }
  })();
  return reportText(BOT_NOTICE_MARKER_PREFIX, recipientName, body);
}

/**
 * An answer as the report keeps it: at most `maxChars` code points, with a marker
 * saying so when it was longer.  Code points, not UTF-16 units, so a cut can
 * never split a surrogate pair into a broken character.
 */
export function cutAnswer(answer: string, maxChars: number): { body: string; cut: boolean } {
  const characters = [...answer];
  if (characters.length <= maxChars) return { body: answer, cut: false };
  return {
    body: `${characters.slice(0, maxChars).join("")}\n\n[reply cut at ${maxChars} characters]`,
    cut: true,
  };
}

// ─── Items the app renders ───────────────────────────────────────────────────

/**
 * Whether a user entry's text could be one of this module's messages.  Only a
 * cheap pre-check: the ledger decides which entry really is one, by its
 * submission, so a person who types the marker stays a person's message.
 */
export function looksLikeBotMessageText(text: string): boolean {
  return (
    text.startsWith(BOT_MESSAGE_MARKER_PREFIX) ||
    text.startsWith(BOT_REPLY_MARKER_PREFIX) ||
    text.startsWith(BOT_NOTICE_MARKER_PREFIX)
  );
}

/**
 * A bot's current name, by conversation id; undefined when that bot is gone.
 * Injected so this module stays independent of the bot registry.
 */
export type BotNameLookup = (botId: string) => string | undefined;

/**
 * The status line for an exchange whose reply reached this chat but whose relay
 * never ran.  Fixed text plus a folded name: never the relay's error, which is
 * the person's to read in their own chat.
 */
export function relayFailedText(recipientName: string): string {
  return `${oneLine(recipientName)} replied, but the reply couldn't be passed on.`;
}

/**
 * The body of one of this module's texts: everything after the marker line.  Only
 * ever applied to a payload this module built (the delivery text or the report
 * text), never to arbitrary entry text, so a body cannot smuggle a marker in.
 */
export function markerBody(text: string): string {
  const lineBreak = text.indexOf("\n");
  return lineBreak === -1 ? "" : text.slice(lineBreak + 1);
}

// ─── States ───────────────────────────────────────────────────────────────────

/**
 * Why an exchange ended: a fixed code, never upstream text.  `""` means an
 * answer was forwarded, or nothing has ended the exchange yet.  The middle group
 * is pi-durable's own vocabulary for a settled input (`genRun` in
 * `harness/generation.js`, `endRun` in `harness/live.js`), mapped — never copied
 * from a provider's error — exactly as routines.ts maps a failed run.
 *
 * `cancelled` is not written by any live path: it is what the ledger migration
 * calls a version-1 exchange whose removed `cancelled` state never had a
 * delivery admitted.
 */
export type ExchangeReason =
  | ""
  | "quiet"
  | "expired"
  | "stopped"
  | "unreachable"
  | "cancelled"
  | "no_model"
  | "model_error"
  | "reset"
  | "faulted"
  | "stale"
  | "aborted"
  | "sender_stopped"
  | "sender_gone";

/** pi-durable's unanswered reasons this module reports as they are; anything else is `model_error`. */
export const FAILED_REASONS: ReadonlySet<string> = new Set([
  "aborted",
  "model_error",
  "no_model",
  "reset",
  "faulted",
  "stale",
]);

export function failedReason(reason: string): ExchangeReason {
  return (FAILED_REASONS.has(reason) ? reason : "model_error") as ExchangeReason;
}

/**
 * Lifecycle of one exchange, forward only:
 *
 *   reserved      0  recorded, delivery not admitted yet (a crash here is recovered);
 *   submitted     1  pi-durable holds the delivery input for the recipient;
 *   answered      2  the recipient answered visibly; its report is persisted;
 *   quiet         2  the recipient said nothing visible; a notice is persisted;
 *   failed        2  the recipient's run failed; a notice is persisted;
 *   stopped       2  `bots.stop` on the recipient ended it; a notice is persisted;
 *   expired       2  the delivery did not start before its deadline; a notice is persisted;
 *   reported      3  the report or notice was admitted to the sender's chat;
 *   relayed       4  the sender's turn ran on it: the exchange is over;
 *   relay_failed  4  the sender could not run the turn (withdrawn, stopped,
 *                    gone, failed): the exchange is over without a relay.
 *
 * The four states at 2 are one rank on purpose: an exchange can never leave one
 * of them for another, so an expiry can never be followed by forwarding that
 * delivery's answer, whatever order two reconciliations commit in.
 */
export type ExchangeState =
  | "reserved"
  | "submitted"
  | "answered"
  | "quiet"
  | "failed"
  | "stopped"
  | "expired"
  | "reported"
  | "relayed"
  | "relay_failed";

/**
 * Order of the states.  A transition may only move forward, so a late
 * reconciliation can never revive a settled exchange or overwrite its outcome.
 */
export const EXCHANGE_STATE_ORDER: Readonly<Record<ExchangeState, number>> = {
  reserved: 0,
  submitted: 1,
  answered: 2,
  quiet: 2,
  failed: 2,
  stopped: 2,
  expired: 2,
  reported: 3,
  relayed: 4,
  relay_failed: 4,
};

/**
 * The rank of a state, treating one this version does not know as terminal.
 *
 * Only a migration or a corrupt ledger can produce an unknown state, and guessing
 * about it is what makes a ledger unrecoverable: an unknown rank would count as
 * unanswered forever, could never be trimmed, and would keep the sweep armed
 * without ever settling.  Terminal is the safe reading — it holds no slot and it
 * is over.
 */
export function stateRank(state: ExchangeState): number {
  // Own keys only: a stored state named like an inherited property ("toString")
  // is as unknown as any other.
  return Object.hasOwn(EXCHANGE_STATE_ORDER, state)
    ? EXCHANGE_STATE_ORDER[state]
    : EXCHANGE_STATE_ORDER.relay_failed;
}

/** The ranks a settled exchange can hold: B's side ended and its report exists. */
export const SETTLED_ORDER = EXCHANGE_STATE_ORDER.answered;

/**
 * Whether the recipient's side of the exchange has ended — an answer came back,
 * or the exchange ended some other way, and its report is recorded.  Such an
 * exchange no longer holds one of the sender's unanswered slots; it may still
 * have a report to deliver.
 */
export function isExchangeSettled(state: ExchangeState): boolean {
  return stateRank(state) >= SETTLED_ORDER;
}

/** Whether an exchange still counts as unanswered (it keeps one of the sender's slots). */
export function isExchangeUnanswered(state: ExchangeState): boolean {
  return !isExchangeSettled(state);
}

/**
 * Whether an exchange has nothing left to do, so its record may be trimmed.
 *
 * Only then: an unanswered exchange is still a slot and still to be settled, one
 * with a report that is not relayed yet still needs a submission or a status,
 * and the record itself is what recognises a delivery turn and counts a turn's
 * sends.  A delivery that was never admitted is the one exception — its send was
 * refused in the same turn, so there is nothing to forward and the tool's own
 * refusal already told the sender.
 */
export function isExchangeComplete(state: ExchangeState, report: ExchangeReport | null): boolean {
  if (stateRank(state) >= EXCHANGE_STATE_ORDER.relayed) return true;
  return state === "failed" && report === null;
}

/**
 * Whether an exchange still has a report to admit: the payload exists, no stop of
 * its sender is recorded, and the exchange has not been relayed or settled
 * without one.
 */
export function isReportOpen(exchange: ExchangeRecord): boolean {
  if (exchange.report === null) return false;
  if (exchange.stop?.side === "sender") return false;
  return stateRank(exchange.state) < EXCHANGE_STATE_ORDER.relayed;
}

/** Whether `to` may follow `from`: forward only, and never back into `reserved`. */
export function canTransition(from: ExchangeState, to: ExchangeState): boolean {
  return EXCHANGE_STATE_ORDER[to] > stateRank(from);
}

// ─── Doc ──────────────────────────────────────────────────────────────────────

/**
 * What the sender is told when B's side of the exchange ends: B's answer, cut, or
 * a short notice saying why there is none.
 *
 * Written once, in the same commit that settles the delivery, and immutable
 * afterwards; the same fields track the report's own admission separately from
 * B's completion, which is what makes a crash at any boundary re-readable
 * instead of guessable.
 */
export type ExchangeReport = {
  /** What this is: B's answer, or a notice that there is none. */
  kind: "answer" | "notice";
  /** The exact text submitted to the sender: the marker line, then the body. */
  text: string;
  /** True when B's answer was longer than the report limit and was cut. */
  cut: boolean;
  /** `BOT_REPLY_REQUEST_PREFIX` + the exchange id: the report input's dedup key. */
  requestId: string;
  /** When the payload was persisted. */
  createdAt: number;
  /** The admitted report input; 0 until pi-durable holds it. */
  submissionId: number;
  /** When the report was admitted; 0 until then. */
  submittedAt: number;
};

/** One recorded exchange.  Everything but the lifecycle fields is immutable. */
export type ExchangeRecord = {
  /** Exchange id, from the ledger's counter; ids are never reused. */
  id: string;
  /** Sending bot's conversation id, as a string. */
  senderId: string;
  /** Sending bot's name when it sent: what the delivered marker says. */
  senderName: string;
  /** Receiving bot's conversation id, as a string. */
  recipientId: string;
  /** Receiving bot's name when it was messaged. */
  recipientName: string;
  /**
   * The user entry that started the sender's turn, as an id.  It is the root
   * human input every send in that turn is counted against.
   */
  rootInputId: string;
  /**
   * The sending tool task's id (`ToolExecutionApi.taskId`): pi-durable's own
   * identity for this tool call, unique per call and stable across a recovery
   * of the same one.  The reservation is keyed on it, so a rerun finds this
   * exchange instead of making a second one.
   */
  taskId: string;
  /**
   * The provider's call id for the same call (`ToolExecutionApi.callId`), kept
   * for diagnostics only.  It is not unique: the provider supplies it and
   * pi-durable does not enforce uniqueness, so it must never key anything.
   */
  callId: string;
  /**
   * The `pi.assistant` entry in the sender's chat whose tool call made this send:
   * the `sent` item is anchored to it, so it sits after the text the bot wrote
   * before the call and before anything that came after it.
   *
   * Recorded once, in the commit that reserves the exchange, from the sending tool
   * task's own input (`tx.task(taskId)`: `{ kind: "model", assistant, callId }`).
   * A send's item is rendered on every history read and every event, so the anchor
   * is recorded rather than searched for: placing it from the transcript would walk
   * the whole chat on the Session's mutation line each time.
   *
   * Absent on a record written before this field existed, and on one whose tool task
   * could not be read; such a record is still placed, by `legacyAnchorOf`.
   */
  callEntryId?: string;
  /** The message exactly as the sender wrote it (trimmed). */
  message: string;
  /** The exact text submitted to the recipient: marker line, then the message. */
  deliveryText: string;
  /** `BOT_MESSAGE_REQUEST_PREFIX` + the exchange id: the delivery's dedup key. */
  requestId: string;
  /** When the exchange was reserved. */
  createdAt: number;
  /** `createdAt + EXCHANGE_DEADLINE_MS`: the deadline expiry works from. */
  deadline: number;
  state: ExchangeState;
  /** The admitted delivery input; 0 until pi-durable holds it. */
  submissionId: number;
  /** When the delivery was admitted; 0 until then. */
  submittedAt: number;
  /** When B's side ended; 0 until then. */
  settledAt: number;
  /** When the exchange ended for good — relayed or relay-failed; 0 until then. */
  finishedAt: number;
  /** Why B's side ended that way, or why its report never reached the sender. */
  reason: ExchangeReason;
  /**
   * What the sender is told.  Null while the recipient's side is still open, and
   * for a delivery that was never admitted at all (nothing to forward: the send
   * itself was refused in the sender's turn).
   */
  report: ExchangeReport | null;
  /**
   * The `bots.stop` that happened while this exchange was still open, if any.
   * Written durably *before* the stop aborts anything, so every path that meets a
   * withdrawn input can tell a stop from a deadline or a chat reset — and so a
   * report admission can refuse to run for a sender the person just stopped.
   */
  stop: ExchangeStop | null;
};

/** A `bots.stop`, recorded before it took effect. */
export type ExchangeStop = {
  /** Which end of the exchange the stopped bot was. */
  side: "sender" | "recipient";
  /** When the stop was requested: before its abort withdrew anything. */
  at: number;
};

/**
 * One item a pruned exchange still shows.
 *
 * `trimExchanges` drops the record of an exchange that is over, and the record is
 * what `itemsFor` renders from — so without this, an old request, reply, send or
 * status would vanish from history the moment its exchange left the ledger, while the
 * marked entry it renders stayed hidden in the transcript.  What is kept is only
 * what a transcript entry cannot say: whose chat shows the item, which exchange and
 * kind it is, the other bot's id and the name it had, and where in that chat it
 * sits.  A request's or a reply's body is read back from that entry with the marker
 * line stripped, exactly as a live item's is, and a send's from its own tool call in
 * the entry that made it.  A status is never read from an entry: the entry it may
 * share with a reply holds only the answer, so a failed relay keeps its ending and its
 * line is generated from that and the recorded name, and a notice keeps the fixed text
 * of the ending it explains.
 *
 * The other bot's id is the ledger's, so an archived item is identified exactly as
 * a live one is — never by reading a name out of stored text.
 */
export type ArchivedBotItem = {
  /** The bot whose chat shows it. */
  chatId: string;
  exchangeId: string;
  kind: BotMessageInfo["botMessage"]["kind"];
  /** The other bot's conversation id, and the name recorded when the exchange ran. */
  botId: string;
  botName: string;
  /** The transcript entry it sits at, when it has one.  Its body is read from there. */
  entryId?: string;
  /**
   * The provider's call id of the send this item renders, when it is one: the entry
   * it sits at may carry two calls, and this is which of them is this send's.  Only
   * ever used to read that call's message out of that one entry, never as an identity.
   */
  callId?: string;
  /**
   * The ending a status line is generated from, when the entry (if any) cannot supply
   * it: a failed relay's.  The line is rebuilt from this and `botName`.
   */
  ending?: ArchivedEnding;
  /** Its finished text, kept only where no entry holds it and no ending generates it. */
  text?: string;
  /** When it happened, in ms: orders it among the chat's other messages. */
  createdAt: number;
};

/**
 * An ending a status item's line is generated from.
 *
 * Only a relay that failed after its answer had been placed needs one: that answer's
 * entry is shared by the reply item and this status, and it holds the answer only, so
 * the failure line must be rebuilt from the ending and the name the ledger recorded
 * rather than read from the entry (which would show the answer twice).
 */
export type ArchivedEnding = "relay_failed";

/** Latest committed exchange ledger: every exchange, plus the id counter. */
export type ExchangesDocValue = {
  exchanges: Record<string, ExchangeRecord>;
  /** What the exchanges already pruned still show, oldest first (see `ArchivedBotItem`). */
  archived: ArchivedBotItem[];
  /** Next exchange id; ids are never reused, so a record's id stays meaningful. */
  nextId: number;
};

/** Whether a stored document has the parts every ledger version wrote: the exchanges and the id counter. */
function isLedgerDoc(value: JsonObject): value is JsonObject & ExchangesDocValue {
  const exchanges = value["exchanges"];
  return (
    typeof value["nextId"] === "number" &&
    (exchanges === undefined ||
      (typeof exchanges === "object" && exchanges !== null && !Array.isArray(exchanges)))
  );
}

/**
 * Bring an earlier development ledger up to this version's shape.
 *
 * Version 1 recorded only a delivery, and allowed a `cancelled` state this module
 * no longer has; version 2 added the report fields.  A migration is the one place
 * a record can arrive in a shape no live path writes, so it has to leave every
 * record in a state this version can act on: a state it does not know would never
 * be ranked, so it would hold one of the sender's slots for ever, never be
 * trimmed, and keep the sweep armed without ever settling.
 */
export function migrateExchanges(value: JsonObject, fromVersion: number): ExchangesDocValue {
  if (!isLedgerDoc(value)) throw new Error("the bot exchange ledger has an unexpected shape");
  const doc: ExchangesDocValue = value;
  // Every version reads the exchanges as a dictionary, so a ledger that omitted it
  // (a counter and nothing else) starts with none.
  doc.exchanges ??= {};
  if (fromVersion >= 4) return doc;
  // Version 4 keeps the items of pruned exchanges; an older ledger pruned nothing
  // it kept, so its archive starts empty and its history is what it always was.
  doc.archived ??= [];
  if (fromVersion >= 3) return doc;
  for (const exchange of Object.values(doc.exchanges)) {
    exchange.stop ??= null;
    if (fromVersion < 2) {
      exchange.settledAt ??= 0;
      exchange.finishedAt ??= 0;
      exchange.reason ??= "";
      exchange.report ??= null;
      // Version 1's `cancelled`: the reservation was abandoned.  Whether its
      // delivery ever reached the recipient is the only thing that decides what
      // can still happen — never admitted is over (nothing to forward, and the
      // sender's own turn was refused), admitted is left to reconciliation, which
      // reads the submission the way it reads any other.
      if ((exchange.state as string) === "cancelled") {
        const admitted = exchange.submissionId !== 0 || exchange.submittedAt !== 0;
        exchange.state = admitted ? "submitted" : "failed";
        if (!admitted) {
          exchange.reason = "cancelled";
          exchange.settledAt = exchange.createdAt;
        }
      }
    }
    // Anything still unranked: terminal, out of the unanswered slots, and over.
    if (!Object.hasOwn(EXCHANGE_STATE_ORDER, exchange.state as string)) {
      exchange.state = "failed";
      if (!exchange.reason) exchange.reason = "model_error";
      exchange.settledAt ??= exchange.createdAt;
    }
  }
  return doc;
}

/**
 * Session-scoped: one ledger for every bot of this person.  An exchange belongs
 * to two bots, so it cannot live in either one's conversation document, and a
 * chat reset must not drop a reservation that still needs recovering.  The
 * archive of pruned exchanges rides along in the same document, so the items a
 * chat shows are always read from one place and one commit.
 */
export const ExchangesDoc: SessionDocToken<ExchangesDocValue> = defineDoc<ExchangesDocValue>({
  kind: "hydra.bot-exchanges",
  version: 4,
  scope: "session",
  checkpointWhen: () => false,
  initial: () => ({ exchanges: {}, archived: [], nextId: 1 }),
  migrate: migrateExchanges,
});

// ─── What the tool calls ──────────────────────────────────────────────────────

/**
 * The daemon operations `message_bot` calls.  The roster is the one the
 * discovery tools read, so a name resolves exactly as `describe_bot` resolves
 * it; the exchange service owns the ledger and the delivery.  Bound after
 * DaemonCore exists, so both arrive through `setHost()`, like the discovery
 * extension's host.
 */
export type BotMessageHost = Pick<BotRosterHost, "bots"> & {
  /**
   * Told once a send is durable, so the sending bot's chat can be shown its new
   * `sent` item straight away: the assistant entry that carries the call is
   * already in that chat's transcript (pi-durable appends it in the commit that
   * creates the tool task), so the item is emitted already anchored and a client
   * never has to move it.  Optional like any notification: without it the item
   * still appears in the next `bots.history` or resync, only later.
   */
  sent?(info: { botId: string; exchangeId: string }): void;
};

export interface BotMessagingExtension {
  extension: Extension;
  /** The exchange ledger and delivery; call `setHarness()` after `Harness.open()`. */
  service: ExchangeService;
  /** Bind the roster the tool resolves names against; call after DaemonCore exists. */
  setHost(host: BotMessageHost): void;
}

/** What one send needs from the tool: everything is already validated and trimmed. */
export type SendExchangeInput = {
  senderId: ConversationId;
  senderName: string;
  recipient: { id: ConversationId; name: string };
  /** The message, already trimmed and within MAX_BOT_MESSAGE_CHARS. */
  message: string;
  /** The user entry that started the sender's turn. */
  rootInputId: string;
  /** `ToolExecutionApi.taskId`: the replay-stable identity of this tool call. */
  taskId: string;
  /** `ToolExecutionApi.callId`, recorded for diagnostics only. */
  callId: string;
};

export type SendExchangeResult =
  | {
      ok: true;
      exchange: ExchangeRecord;
      /** True when this call found the exchange an earlier attempt already made. */
      replay: boolean;
    }
  /** `message` is the model-facing refusal, already worded. */
  | { ok: false; message: string };

export interface ExchangeServiceOptions {
  /** Clock for the recorded timestamps.  Default `Date.now`. */
  now?: () => number;
  /** Unanswered exchanges per sending bot.  Default 3; tests inject less. */
  maxUnanswered?: number;
  /** Accepted sends per human input.  Default 3; tests inject less. */
  maxPerInput?: number;
  /** Longest message, after trimming.  Default 2,000; tests inject less. */
  maxMessageChars?: number;
  /** Longest forwarded answer.  Default 4,000; tests inject less. */
  maxReportChars?: number;
  /** Delivery deadline from `createdAt`.  Default 60 minutes. */
  deadlineMs?: number;
  /** Longest wait between sweeps.  Default 30 s; tests inject less. */
  sweepIntervalMs?: number;
  /** Exchanges kept; finished ones are dropped, oldest first.  Default 200. */
  maxKept?: number;
  /** Test-only hold points, so a test can stop at the exact crash boundary. */
  seams?: ExchangeSeams;
}

/**
 * Test-only hold points, awaited at each boundary a crash can fall between —
 * delivery, answer, report payload and report admission.  Production passes
 * none.
 */
export interface ExchangeSeams {
  /** After the reservation is committed and before the delivery input is admitted. */
  beforeSubmit?(info: { exchangeId: string; requestId: string }): void | Promise<void>;
  /** After the delivery input is admitted and before its submission id is recorded. */
  afterSubmit?(info: { exchangeId: string; requestId: string }): void | Promise<void>;
  /**
   * In the commit that records B's outcome: after its submission (and answer
   * entry) is read and before the outcome and report payload are written.
   */
  beforeOutcome?(info: {
    exchangeId: string;
    status: SubmissionRecord["status"];
  }): void | Promise<void>;
  /** After the report payload is committed and before the report input is admitted. */
  beforeReportSubmit?(info: { exchangeId: string; requestId: string }): void | Promise<void>;
  /** After the report input is admitted and before its admission is recorded. */
  afterReportSubmit?(info: { exchangeId: string; requestId: string }): void | Promise<void>;
}

/** Deep copy of a record: a draft's nodes stop being readable once the commit settles. */
export function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/** A model-supplied message, as the ledger keeps it: trimmed, inner lines kept. */
export function cleanMessage(
  raw: unknown,
  maxChars: number,
): { message: string } | { error: string } {
  const message = typeof raw === "string" ? raw.trim() : "";
  if (message === "") return { error: '"message" is empty: write what to say.' };
  const length = [...message].length;
  if (length > maxChars) {
    return {
      error: `that message is ${length} characters; a message can be at most ${maxChars}. Shorten it.`,
    };
  }
  return { message };
}

// ─── Reading a delivery's submission ─────────────────────────────────────────

/**
 * Whether pi-durable placed this input in the transcript.
 *
 * Placement is durable evidence that the recipient's turn really ran: an input
 * withdrawn while still queued (`Submission.abort`, a chat reset) settles
 * `unanswered` with no entry, so it can never have been answered.  The stop and
 * expiry paths decide what that means; the submission alone does not say why.
 */
export function wasPlaced(record: SubmissionRecord): boolean {
  // A continue places no entry: only an input is ever placed in the transcript.
  if (record.type !== "input") return false;
  return record.status === "placed" || record.status === "done" || record.entry !== undefined;
}

/** The record when it is an input, else undefined: a write or a continue is no exchange's delivery. */
export function inputRecord(record: SubmissionRecord | undefined): SubmissionRecord | undefined {
  return record?.type === "input" ? record : undefined;
}

/** The visible text of the entry that answered an input. */
export function answerText(entry: EntryRecord | undefined): string {
  const message = entry?.model?.[0];
  if (message === undefined || message.role !== "assistant") return "";
  const blocks: string[] = [];
  for (const block of message.content) {
    if (block.type === "text") blocks.push(block.text);
  }
  return blocks.join("");
}

/** What one delivery submission says about its exchange, before it is recorded. */
export type DeliveryOutcome = { state: ExchangeState; reason: ExchangeReason };

/**
 * Read one delivery submission as an outcome, or undefined to leave the exchange
 * open.
 *
 * The answer is the entry pi-durable settled the input with.  A result is quiet
 * when the bot posted nothing visible at the end of it: the final answer is
 * exactly NO_REPLY, or it has no visible text at all (a terminating tool round,
 * which pi-durable settles with its tool-call assistant entry as the answer).
 * That is what the sender would get to relay — nothing — so an empty reply would
 * mislead.  It is deliberately about the *final* answer only: a turn that
 * narrates its tool use and then answers NO_REPLY is quiet.
 *
 * An input that settled without ever being placed is not an outcome: it was
 * withdrawn, not answered, and only the expiry sweep or a stop know why.
 */
export function deliveryOutcomeOf(
  record: SubmissionRecord,
  answer: string,
): DeliveryOutcome | undefined {
  if (record.type !== "input") return undefined;
  switch (record.status) {
    case "queued":
    case "placed":
      return undefined;
    case "done": {
      const visible = answer.trim();
      return visible === "" || visible === NO_REPLY
        ? { state: "quiet", reason: "quiet" }
        : { state: "answered", reason: "" };
    }
    case "unanswered":
      if (!wasPlaced(record)) return undefined;
      return { state: "failed", reason: failedReason(record.reason) };
  }
}

/**
 * Attribute a delivery that ended in failure to the stop that caused it.
 *
 * The intent is durable before the stop's abort runs, so a withdrawal the abort
 * caused would otherwise be recorded as `failed`/`aborted` by whichever watcher
 * event arrived first.  A run that failed for its own reason — one that had been
 * placed and settled without the abort, or was withdrawn by a chat reset instead —
 * keeps that reason: only an abort or an input that never ran can be the stop's.
 */
export function withStopIntent(
  exchange: ExchangeRecord,
  submission: SubmissionRecord,
  outcome: DeliveryOutcome,
): DeliveryOutcome {
  if (outcome.state !== "failed") return outcome;
  if (exchange.stop?.side !== "recipient") return outcome;
  const byStop = submission.reason === "aborted" || !wasPlaced(submission);
  return byStop ? { state: "stopped", reason: "stopped" } : outcome;
}

/**
 * The report an outcome produces: the answer, cut, or a notice saying why there
 * is none.  Built once, in the commit that settles the delivery, and immutable
 * from then on: a later reconciliation resubmits this text, never a new one.
 */
export function buildReport(
  exchange: ExchangeRecord,
  outcome: DeliveryOutcome,
  answer: string,
  now: number,
  maxChars: number,
): ExchangeReport {
  if (outcome.state === "answered") {
    const { body, cut } = cutAnswer(answer.trim(), maxChars);
    return {
      kind: "answer",
      text: botReplyText(exchange.recipientName, body),
      cut,
      requestId: `${BOT_REPLY_REQUEST_PREFIX}${exchange.id}`,
      createdAt: now,
      submissionId: 0,
      submittedAt: 0,
    };
  }
  return buildNotice(exchange, outcome.reason, now);
}

/**
 * The notice report for an exchange that ended without an answer.  Same shape as
 * an answer's report, so every ending is delivered by the same one mechanism.
 */
export function buildNotice(
  exchange: ExchangeRecord,
  reason: ExchangeReason,
  now: number,
): ExchangeReport {
  return {
    kind: "notice",
    text: botNoticeText(exchange.recipientName, reason),
    cut: false,
    requestId: `${BOT_REPLY_REQUEST_PREFIX}${exchange.id}`,
    createdAt: now,
    submissionId: 0,
    submittedAt: 0,
  };
}

/** What a refused send tells the sender: the recipient has no chat to deliver to. */
export function undeliverableText(recipientName: string): string {
  return `Couldn't deliver that: "${recipientName}" has no chat in this daemon.`;
}
