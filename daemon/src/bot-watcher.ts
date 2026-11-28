/**
 * bot-watcher.ts
 *
 * Attaches a pi-durable watchEvents stream to one bot conversation and
 * translates agent events into protocol events emitted via the emit callback.
 *
 * One BotWatcher per bot is created on startup (for existing bots) and on
 * bots.create. Watchers are long-lived and observe all future activity,
 * including proactive messages.
 */

import type { Context } from "@earendil-works/chord";
import { watchEvents } from "@earendil-works/pi-durable";
import type {
  AgentEvent,
  AgentEventStream,
  EntryRecord,
  Harness,
  JsonObject,
  SubmissionId,
  SubmissionRecord,
  WatchEnd,
} from "@earendil-works/pi-durable";
import type { ConversationId } from "@earendil-works/pi-durable";
import { describeError } from "./describe-error.js";
import type { AssistantMessage, TextContent } from "@earendil-works/pi-ai";
import { CONNECTORS } from "./connectors.js";
import { metaToBotInfo } from "./docs.js";
import { isBackgroundRequestId, runOriginOfRequestId } from "./markers.js";
import { NO_REPLY } from "./system-prompt.js";
import type { StoredBotMeta } from "./docs.js";
import type {
  BotActivityEvent,
  BotErrorEvent,
  BotUpdatedEvent,
  MessageCompletedEvent,
  MessageDeltaEvent,
  MessageOrigin,
  MessageStartedEvent,
  ProtocolEvent,
} from "./protocol.js";

export type EmitFn = (event: ProtocolEvent) => void;
export type GetBotFn = (convId: ConversationId) => StoredBotMeta | undefined;

/**
 * Durable state the protocol does not carry, reported by reference only.
 *
 * Both hooks run inside pi-durable's event delivery, which awaits this watcher
 * between batches: they must not throw (a throw ends the watch) and must not
 * wait on anything that waits for delivery.  They are therefore synchronous
 * hand-offs, and a listener's own work is the listener's to schedule.
 */
export interface BotEventHooks {
  /** A committed submission record of this bot's conversation, whatever its status. */
  submission?(record: SubmissionRecord): void;
  /**
   * A committed entry that is not an assistant message — an input placed in the
   * transcript, or a tool result.  The watcher renders none of them; this is how
   * a follower that does (bot-to-bot messages) hears about one, without the
   * watcher knowing what a bot message is.
   */
  entry?(entry: EntryRecord): void;
  /**
   * The stream's state was replaced — the attach snapshot, or an overflow that
   * collapsed undelivered batches into one snapshot — so an observer who follows
   * durable state may have missed events and should re-read it.
   */
  resync?(): void;
}

/**
 * Compute a human-readable activity label for a tool invocation.
 *
 * Rules:
 *  - web_search           → "Searching the web"
 *  - fetch_content (1 URL) → "Reading <hostname>"
 *  - fetch_content (N URLs) → "Reading N pages"
 *  - get_search_content   → "Reading saved results"
 *  - anything else         → the tool name (fallback)
 *
 * Full URLs with query strings are never placed in labels.
 */
export function computeToolLabel(toolName: string, args: JsonObject): string {
  switch (toolName) {
    case "web_search":
      return "Searching the web";
    case "fetch_content": {
      const urls: string[] = [];
      if (typeof args["url"] === "string") urls.push(args["url"]);
      if (Array.isArray(args["urls"])) {
        for (const u of args["urls"] as unknown[]) {
          if (typeof u === "string") urls.push(u);
        }
      }
      if (urls.length === 0) return "Fetching content";
      if (urls.length > 1) return `Reading ${urls.length} pages`;
      try {
        return `Reading ${new URL(urls[0]!).hostname}`;
      } catch {
        return "Reading page";
      }
    }
    case "get_search_content":
      return "Reading saved results";
    case "create_routine":
      return "Setting up a routine";
    case "update_routine":
      return "Updating a routine";
    case "list_routines":
      return "Checking routines";
    case "pause_routine":
      return "Pausing a routine";
    case "resume_routine":
      return "Resuming a routine";
    case "delete_routine":
      return "Deleting a routine";
    case "watch_ci":
      return "Watching CI";
    case "stop_watching_ci":
      return "Stopping CI watch";
    case "tool_search":
      return "Looking for tools";
    default: {
      // Connector tools: never show the raw tool name or its arguments.
      const connector = CONNECTORS.find((c) => toolName.startsWith(`mcp__${c.id}__`));
      if (connector) return `Using ${connector.name}`;
      return toolName;
    }
  }
}

/**
 * When `task_failed` carries structured detail (e.g. from TaskOutcomeError),
 * attempt to classify the failure from it.  Returns true/false when the detail
 * is conclusive, or null when it provides no auth signal.
 *
 * Anthropic API errors embed `{ error: { type: "authentication_error" | "permission_error" } }`.
 * Some providers surface an HTTP status under `status`, `statusCode`, or `httpStatus`.
 */
function classifyDetailAsAuth(detail: unknown): boolean | null {
  if (typeof detail !== "object" || detail === null) return null;
  const d = detail as Record<string, unknown>;
  // Anthropic-style error body: { error: { type: "authentication_error" | "permission_error" } }
  const errorField = d["error"];
  if (typeof errorField === "object" && errorField !== null) {
    const type = (errorField as Record<string, unknown>)["type"];
    if (type === "authentication_error" || type === "permission_error") return true;
  }
  // HTTP status code in structured data.
  const status = d["status"] ?? d["statusCode"] ?? d["httpStatus"];
  if (status === 401 || status === 403) return true;
  return null;
}

/**
 * Return true when a task_failed event indicates an authentication failure
 * (missing/invalid credential, expired OAuth token, HTTP 401/403).
 *
 * When the event carries a `detail` field (TaskOutcomeError.detail), it is
 * checked first for structured auth signals.  The message string is consulted
 * as a fallback and matched with tightly anchored patterns to avoid false
 * positives:
 *
 *  - "auth" is matched as a whole word (\bauth\b) to exclude "author", "authority".
 *  - "401" and "403" are matched as whole numbers (\b401\b) to exclude
 *    longer token counts like "4012" or "14030".
 *  - Anthropic's error type strings ("authentication_error", "permission_error")
 *    are matched explicitly because they contain non-word-boundary "auth".
 *
 * @param message  The task_failed event's `message` string.
 * @param detail   Optional structured detail from the event (may be absent).
 */
export function isTaskFailedAuthError(message: string, detail?: unknown): boolean {
  // Prefer structured data when available.
  if (detail !== undefined && detail !== null) {
    const structured = classifyDetailAsAuth(detail);
    if (structured !== null) return structured;
  }
  const lower = message.toLowerCase();
  return (
    lower.includes("oauth") ||
    lower.includes("credential") ||
    /\bauth\b/.test(lower) ||
    lower.includes("authentication_error") ||
    lower.includes("permission_error") ||
    /\b401\b/.test(lower) ||
    /\b403\b/.test(lower) ||
    lower.includes("unauthorized") ||
    lower.includes("unauthenticated")
  );
}

/**
 * Called when an assistant message completes; updates lastMessagePreview/lastMessageAt
 * in the BotsRegistryDoc and the in-memory cache.
 */
export type UpdateLastMessageFn = (
  convId: ConversationId,
  preview: string,
  at: string,
) => Promise<void>;

interface InFlight {
  /** Streaming id emitted in message.started and message.delta. */
  messageId: string;
  /** Accumulated text from text_delta events. */
  text: string;
  /**
   * True while accumulated text (trimmed) is still a prefix of NO_REPLY.
   * message.started and deltas are suppressed until divergence or message_end.
   */
  heldBack: boolean;
  /** Who started the run, once it is known: every message of the run carries it. */
  origin?: MessageOrigin;
}

export class BotWatcher {
  private stream?: AgentEventStream;
  private inFlight?: InFlight;
  private stopped = false;
  /**
   * Submission ids of the inputs the current run is processing, or undefined
   * when no run is known.  A run's inputs are its own admitted inputs plus any
   * queued submission pi-durable folds in at a tool boundary.
   */
  private runInputs?: Set<string>;
  /**
   * requestId of every submission record this watcher has seen, by submission id.
   * Pruned to the current run's inputs, so a long-lived watcher cannot grow it.
   */
  private readonly submissionRequestIds = new Map<string, string>();
  /**
   * Who started the current run, resolved from durable state.  Unset between runs;
   * a promise with `undefined` when the daemon cannot tell, so an event never waits
   * on a failed read and never guesses a person.
   */
  private runOrigin?: Promise<MessageOrigin | undefined>;

  constructor(
    private readonly harness: Harness,
    private readonly convId: ConversationId,
    private readonly emitFn: EmitFn,
    private readonly getBot: GetBotFn,
    private readonly updateLastMessage: UpdateLastMessageFn,
    private readonly ctx: Context,
    /**
     * Called once per reply (on run_start) before the thinking event.
     * Used to reset the web-tools per-reply request budget.
     */
    private readonly onRunStart?: () => void,
    /** Followers of durable state that the protocol does not carry. */
    private readonly hooks?: BotEventHooks,
  ) {}

  async start(): Promise<void> {
    this.stream = await watchEvents(this.harness, this.convId, this.ctx);
    const botId = String(this.convId);

    this.stream.start(async (events: readonly AgentEvent[], _ctx: Context) => {
      for (const ev of events) {
        if (this.stopped) break;
        await this.handleEvent(ev, botId);
      }
    });
    // The attach snapshot is state, not an event: durable state that changed
    // before this watcher existed (a run that finished while the daemon was
    // down) is reported the same way an overflow is.
    this.reportResync();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.stream) await this.stream.stop();
  }

  get closed(): Promise<WatchEnd> | undefined {
    return this.stream?.closed;
  }

  private emit(event: ProtocolEvent): void {
    this.emitFn(event);
  }

  /**
   * Whether every input of the failed run came from the daemon itself, so no
   * person typed the turn that failed and there is nothing for the app to
   * retry.  `undefined` when the answer is unknown — no run, an input whose
   * request id was never seen (a snapshot after an overflow), or an input with
   * no request id at all — and the app keeps its old behaviour.
   */
  private failureWasBackground(): boolean | undefined {
    const inputs = this.runInputs;
    if (inputs === undefined || inputs.size === 0) return undefined;
    let background = true;
    for (const submissionId of inputs) {
      const requestId = this.submissionRequestIds.get(submissionId);
      if (requestId === undefined) return undefined;
      if (!isBackgroundRequestId(requestId)) background = false;
    }
    return background;
  }

  /** Keep the request-id map to the current run's inputs; nothing else is read again. */
  private pruneSubmissionRequestIds(): void {
    for (const submissionId of this.submissionRequestIds.keys()) {
      if (!this.runInputs?.has(submissionId)) this.submissionRequestIds.delete(submissionId);
    }
  }

  /**
   * Start following a run: its inputs, and who started it.
   *
   * The origin is resolved from durable state, never from text: each input's
   * request id names its trigger, read from the submission records already seen or —
   * after an attach or an overflow, which replay no records — from storage.  It is
   * a promise so an event never blocks on the read, and it carries `undefined`
   * rather than a guess when the read fails.
   */
  private followRun(inputs: readonly SubmissionId[]): void {
    this.runInputs = new Set(inputs.map(String));
    this.pruneSubmissionRequestIds();
    this.runOrigin = this.originOfRun(inputs).catch(() => undefined);
  }

  /**
   * Who started the run made of these inputs, or undefined when it cannot be told.
   *
   * The run's trigger is its first input; a follow-up pi-durable folds in at a
   * tool boundary comes later and never changes who started the turn.  An input
   * whose request id was never seen is read from storage, which is what restores
   * the origin after a watcher attaches or overflows mid-run.
   */
  private async originOfRun(inputs: readonly SubmissionId[]): Promise<MessageOrigin | undefined> {
    for (const id of inputs) {
      let requestId = this.submissionRequestIds.get(String(id));
      if (requestId === undefined) {
        const submission = await this.harness.submission(id, this.ctx);
        const record = submission === undefined ? undefined : await submission.status(this.ctx);
        requestId = record?.requestId;
      }
      if (requestId === undefined) continue;
      return runOriginOfRequestId(requestId);
    }
    return undefined;
  }

  /** The current run's origin, once resolved; undefined when there is no run or no answer. */
  private async currentOrigin(): Promise<MessageOrigin | undefined> {
    const pending = this.runOrigin;
    if (pending === undefined) return undefined;
    try {
      return await pending;
    } catch {
      return undefined;
    }
  }

  /** Hand one submission record on, contained: a hook's throw would end the watch. */
  private reportSubmission(record: SubmissionRecord): void {
    try {
      this.hooks?.submission?.(record);
    } catch (error) {
      process.stderr.write(
        `[hydra-daemon] submission hook failed (bot ${String(this.convId)}, ` +
          `submission ${String(record.id)}): ${describeError(error)}\n`,
      );
    }
  }

  /** Hand one committed non-assistant entry on, contained as above. */
  private reportEntry(entry: EntryRecord): void {
    try {
      this.hooks?.entry?.(entry);
    } catch (error) {
      process.stderr.write(
        `[hydra-daemon] entry hook failed (bot ${String(this.convId)}, ` +
          `entry ${String(entry.id)}): ${describeError(error)}\n`,
      );
    }
  }

  /** Ask the hooks to re-read durable state, contained as above. */
  private reportResync(): void {
    try {
      this.hooks?.resync?.();
    } catch (error) {
      process.stderr.write(
        `[hydra-daemon] resync hook failed (bot ${String(this.convId)}): ${describeError(error)}\n`,
      );
    }
  }

  protected async handleEvent(ev: AgentEvent, botId: string): Promise<void> {
    switch (ev.type) {
      case "snapshot": {
        // An overflow replaced the batches we never delivered with this state.
        // A run carried over from before that overflow has no submission records
        // here either, so its inputs are read back from durable state — the origin
        // the app needs for it is restored the same way.
        if (ev.run) this.followRun(ev.run.inputs);
        else {
          this.runInputs = undefined;
          this.runOrigin = undefined;
          this.pruneSubmissionRequestIds();
        }
        this.reportResync();
        break;
      }

      case "submission": {
        // The authoritative record of one admitted input: queued, placed, or
        // settled with its answer (done) or its unanswered reason.
        const submissionId = String(ev.record.id);
        const requestId = ev.record.requestId;
        if (requestId !== undefined) this.submissionRequestIds.set(submissionId, requestId);
        // A "placed" input is owned by the active run, either as one of its own
        // inputs or one pi-durable folded in at a tool boundary, so the failure
        // of that run covers it.
        if (ev.record.type === "input" && ev.record.status === "placed" && this.runInputs) {
          this.runInputs.add(submissionId);
        }
        this.reportSubmission(ev.record);
        break;
      }

      case "run_start": {
        // Reset the web-tools per-reply request budget before the run starts.
        this.onRunStart?.();
        this.followRun(ev.inputs);
        this.emit({
          type: "event",
          event: "bot.activity",
          botId,
          activity: "thinking",
        } satisfies BotActivityEvent);
        break;
      }

      case "turn_start": {
        this.emit({
          type: "event",
          event: "bot.activity",
          botId,
          activity: "thinking",
        } satisfies BotActivityEvent);
        break;
      }

      case "run_end": {
        this.runInputs = undefined;
        this.runOrigin = undefined;
        this.pruneSubmissionRequestIds();
        this.emit({
          type: "event",
          event: "bot.activity",
          botId,
          activity: "idle",
        } satisfies BotActivityEvent);
        break;
      }

      case "message_start": {
        // Only track assistant messages; system/user messages don't produce deltas.
        if (ev.message.role !== "assistant") break;
        const messageId = `msg-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        // Start held-back: suppress message.started and deltas until we know
        // the reply diverges from NO_REPLY (or the message completes).
        this.inFlight = { messageId, text: "", heldBack: true };
        break;
      }

      case "message_update": {
        if (!this.inFlight) break;
        for (const change of ev.changes) {
          if (change.type === "text_delta") {
            this.inFlight.text += change.delta;
            if (this.inFlight.heldBack) {
              // Check if accumulated text (trimmed) is still a prefix of NO_REPLY.
              const trimmed = this.inFlight.text.trim();
              if (NO_REPLY.startsWith(trimmed)) {
                // Still possibly NO_REPLY – keep holding back.
              } else {
                // Diverged: release the hold-back, emit started + one catch-up delta.
                this.inFlight.heldBack = false;
                const origin = await this.currentOrigin();
                this.inFlight.origin = origin;
                this.emit({
                  type: "event",
                  event: "message.started",
                  botId,
                  messageId: this.inFlight.messageId,
                  ...(origin === undefined ? {} : { origin }),
                } satisfies MessageStartedEvent);
                this.emit({
                  type: "event",
                  event: "message.delta",
                  botId,
                  messageId: this.inFlight.messageId,
                  text: this.inFlight.text,
                  ...(origin === undefined ? {} : { origin }),
                } satisfies MessageDeltaEvent);
              }
            } else {
              // Already released: stream deltas as normal.
              this.emit({
                type: "event",
                event: "message.delta",
                botId,
                messageId: this.inFlight.messageId,
                text: change.delta,
                ...(this.inFlight.origin === undefined ? {} : { origin: this.inFlight.origin }),
              } satisfies MessageDeltaEvent);
            }
          }
        }
        break;
      }

      case "message_end": {
        const inFlight = this.inFlight;
        // Anything but an assistant message is an input (a person's message, a
        // routine's trigger, another bot's delivery) or a tool result: this
        // watcher renders none of them, so a follower that does is told here.
        if (!inFlight || ev.entry?.kind !== "pi.assistant") {
          if (ev.entry !== undefined) this.reportEntry(ev.entry);
          break;
        }
        this.inFlight = undefined;

        // Who started this run: resolved once, from the run's input, and carried
        // by every message of the run — narration included — so a client can keep
        // a bot-to-bot answer from notifying anyone.
        const origin = inFlight.origin ?? (await this.currentOrigin());

        // Durable entry id – matches what bots.history returns.
        const entryId = String(ev.entry.id);

        // The committed AssistantMessage carries the authoritative full text and
        // a timestamp set by pi-ai at generation time.
        const assistantMsg = ev.entry.model?.[0] as AssistantMessage | undefined;
        const fullText = extractAssistantText(assistantMsg);
        const createdAt =
          assistantMsg?.timestamp != null
            ? new Date(assistantMsg.timestamp).toISOString()
            : new Date().toISOString();

        // NO_REPLY sentinel: if the final committed text (trimmed) is exactly
        // NO_REPLY, suppress all message.* events and preview update.
        // bot.activity still goes back to idle via the run_end event.
        // Text-less turns (tool-call only) are suppressed the same way; the
        // hold-back guarantees nothing was released while streaming.
        if (fullText.trim() === NO_REPLY || fullText.trim() === "") {
          break;
        }

        if (inFlight.heldBack) {
          // Reply never diverged during streaming (e.g. a short reply like "NO").
          // Release now: emit started, one delta with the full committed text, then
          // completed below.  Skip the empty-delta case (tool-call-only messages).
          this.emit({
            type: "event",
            event: "message.started",
            botId,
            messageId: inFlight.messageId,
            ...(origin === undefined ? {} : { origin }),
          } satisfies MessageStartedEvent);
          if (fullText) {
            this.emit({
              type: "event",
              event: "message.delta",
              botId,
              messageId: inFlight.messageId,
              text: fullText,
              ...(origin === undefined ? {} : { origin }),
            } satisfies MessageDeltaEvent);
          }
        } else {
          // Already released during streaming: emit any tail text not yet streamed.
          if (fullText.length > inFlight.text.length) {
            const remaining = fullText.slice(inFlight.text.length);
            this.emit({
              type: "event",
              event: "message.delta",
              botId,
              messageId: inFlight.messageId,
              text: remaining,
              ...(origin === undefined ? {} : { origin }),
            } satisfies MessageDeltaEvent);
          }
        }

        const preview = fullText.slice(0, 120);

        // Persist lastMessagePreview / lastMessageAt (fire-and-forget).
        this.updateLastMessage(this.convId, preview, createdAt).catch(() => {});

        // message.completed:
        //   messageId = streaming id (correlates with message.started / message.delta)
        //   message.id = durable entry id (same value bots.history returns)
        this.emit({
          type: "event",
          event: "message.completed",
          botId,
          messageId: inFlight.messageId,
          message: {
            id: entryId,
            role: "assistant" as const,
            text: fullText,
            createdAt,
          },
          ...(origin === undefined ? {} : { origin }),
        } satisfies MessageCompletedEvent);

        const meta = this.getBot(this.convId);
        if (meta) {
          const updated: StoredBotMeta = {
            ...meta,
            lastMessagePreview: preview,
            lastMessageAt: createdAt,
          };
          this.emit({
            type: "event",
            event: "bot.updated",
            bot: metaToBotInfo(botId, updated),
          } satisfies BotUpdatedEvent);
        }
        break;
      }

      case "tool_execution_start": {
        const toolLabel = computeToolLabel(ev.toolName, ev.args);
        this.emit({
          type: "event",
          event: "bot.activity",
          botId,
          activity: "tool",
          tool: ev.toolName,
          label: toolLabel,
        } satisfies BotActivityEvent);
        break;
      }

      case "tool_execution_end": {
        // Return to thinking state; generation is still running.
        this.emit({
          type: "event",
          event: "bot.activity",
          botId,
          activity: "thinking",
        } satisfies BotActivityEvent);
        break;
      }

      case "task_failed": {
        // Classify the failure: an auth error gets code "auth_required"; everything
        // else gets "generation_failed".  Never emit the raw upstream message
        // (it may contain HTTP response bodies, URLs, or refresh tokens).
        // Classification is based on pi-ai ModelsError message patterns ("auth",
        // "oauth", "credential") and HTTP 401/403 indicators in the message text.
        // The event type doesn't expose `detail` but the runtime may include it
        // when TaskOutcomeError serialises structured data; pass it when present.
        const detail = "detail" in ev ? ev.detail : undefined;
        const isAuthError = isTaskFailedAuthError(ev.message, detail);
        const code = isAuthError ? "auth_required" : "generation_failed";
        const message = isAuthError
          ? "Anthropic API key is missing or invalid."
          : "Generation failed.";
        // Log the raw upstream message to stderr only (not to stdout/events).
        process.stderr.write(
          `[hydra-daemon] task_failed (bot ${botId}, code=${code}): ${ev.kind}\n`,
        );
        // Mark a failure no person could retry: a routine run, a CI wake or the
        // intro that failed has no human message to send again.
        const background = this.failureWasBackground();
        this.emit({
          type: "event",
          event: "bot.error",
          botId,
          code,
          message,
          ...(background === true ? { background: true } : {}),
        } satisfies BotErrorEvent);
        // Always transition to idle after a failure.
        this.emit({
          type: "event",
          event: "bot.activity",
          botId,
          activity: "idle",
        } satisfies BotActivityEvent);
        break;
      }
    }
  }
}

// ─── Text extraction helpers ──────────────────────────────────────────────────

function extractAssistantText(msg: AssistantMessage | undefined): string {
  if (!msg) return "";
  return msg.content
    .filter((b): b is TextContent => b.type === "text")
    .map((b) => b.text)
    .join("");
}
