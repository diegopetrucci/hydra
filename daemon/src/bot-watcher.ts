/**
 * bot-watcher.ts
 *
 * Follows one bot conversation on pi-durable 1.7.0 and translates its committed
 * state into protocol events emitted via the emit callback.
 *
 * Two synchronous observers only record, into one ordered per-bot queue: the
 * conversation view (live run, partial text, tool slots, appended entries) and the
 * daemon's commit router (submissions and non-assistant entries).  One async drain
 * loop is the only thing that emits events or calls hooks.
 *
 * One BotWatcher per bot is created on startup (for existing bots) and on
 * bots.create. Watchers are long-lived and observe all future activity,
 * including proactive messages.
 */

import type { Context } from "@earendil-works/chord/context";
import type { Op } from "@earendil-works/chord/delta";
import type { WatchCall, WatchEnd } from "@earendil-works/chord/watch";
import type {
  ConversationId,
  ConversationView,
  Cursor,
  EntryId,
  EntryRecord,
  Harness,
  JsonObject,
  Observation,
  Page,
  SubmissionId,
  SubmissionRecord,
} from "@earendil-works/pi-durable";
import { describeError } from "./describe-error.js";
import type { AssistantMessage, TextContent } from "@earendil-works/pi-ai";
import { CommitRouter } from "./commit-router.js";
import type { CommitSink, ConversationCommit } from "./commit-router.js";
import { CONNECTORS } from "./connectors.js";
import { metaToBotInfo } from "./docs.js";
import { providerName } from "./models.js";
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
 * The hooks run from the watcher's drain loop, one bot at a time: they must not
 * throw (a throw is contained and logged) and must not wait on anything that
 * waits for this bot's drain.  They are therefore synchronous hand-offs, and a
 * listener's own work is the listener's to schedule.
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
   * The watcher's picture was replaced — the attach baseline, or frames dropped
   * from an overflowing queue — so an observer who follows durable state may have
   * missed events and should re-read it.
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
 * ChatGPT plan errors, matched by OpenAI's error code in the failure text (a 403
 * would otherwise read as an auth failure). Neutral messages only: no raw text,
 * no retry through sign-in, no reset time. A 503 (usage unavailable) is transient
 * and keeps the credentials.
 */
function classifyPlanError(detail: string): { code: string; message: string } | undefined {
  if (detail.includes("subscription_sharing_user_not_eligible")) {
    return { code: "not_eligible", message: "Your ChatGPT plan can't be used from other apps." };
  }
  if (detail.includes("subscription_sharing_usage_limit_exceeded")) {
    return { code: "usage_limit", message: "You've reached your ChatGPT usage limit." };
  }
  if (detail.includes("subscription_sharing_usage_unavailable")) {
    return {
      code: "generation_failed",
      message: "ChatGPT usage is temporarily unavailable. Try again.",
    };
  }
  return undefined;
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
  /** Text sent so far (the newest partial that extended it). */
  text: string;
  /**
   * True while the partial text (trimmed) is still a prefix of NO_REPLY.
   * message.started and deltas are suppressed until divergence or completion.
   */
  heldBack: boolean;
  /** A retry's partial stopped extending what was sent: no more deltas for this message. */
  diverged?: boolean;
  /** Who started the run, once it is known: every message of the run carries it. */
  origin?: MessageOrigin;
}

/** Whether the assistant message ends in tool calls: the run continues after it. */
function isToolRound(message: AssistantMessage | undefined): boolean {
  return message?.content.some((block) => block.type === "toolCall") === true;
}

// ─── Durable state this watcher reads ────────────────────────────────────────

/** The parts of `pi.live` the watcher reads (`LiveState` in pi-durable, narrowed). */
interface LiveView {
  run?: { inputs: number[] };
  generation?: { attempt?: number; message?: { content?: unknown } };
  tools?: Array<{ callId: string; name: string; status: string }>;
  runFailure?: { taskId: number; inputs: number[]; reason: string; detail?: string };
}

interface InboxView {
  items?: Array<{ id: number; mode: string }>;
}

function liveOf(value: ConversationView): LiveView {
  return (value.docs["pi.live"] ?? {}) as LiveView;
}

function inboxOf(value: ConversationView): InboxView {
  return (value.docs["pi.inbox"] ?? {}) as InboxView;
}

function newestEntryId(value: ConversationView): number {
  let newest = 0;
  for (const entry of value.entries) newest = Math.max(newest, Number(entry.id));
  return newest;
}

/** A run is new when none was known, or the latched first input is not among the run's inputs. */
function startsNewRun(key: number | undefined, run: LiveView["run"]): boolean {
  if (run === undefined || run.inputs.length === 0) return false;
  return key === undefined || !run.inputs.includes(key);
}

function isEntryRecord(value: unknown): value is EntryRecord {
  return (
    typeof value === "object" &&
    value !== null &&
    "id" in value &&
    "kind" in value &&
    typeof value.kind === "string"
  );
}

/**
 * The entries a view frame appended, from its insertion op.  The op carries the
 * whole commit in id order even when the window then trims it, so a commit larger
 * than the window loses nothing here.
 */
function insertedEntries(ops: readonly Op[]): EntryRecord[] {
  const inserted: EntryRecord[] = [];
  for (const op of ops) {
    if (op[0] !== "p") continue;
    const path = op[1];
    if (path.length !== 1 || path[0] !== "entries") continue;
    for (const value of op[4]) {
      if (isEntryRecord(value)) inserted.push(value);
    }
  }
  return inserted;
}

/** Concatenated text blocks of a partial assistant message. */
function partialText(message: { content?: unknown } | undefined): string {
  if (!message || !Array.isArray(message.content)) return "";
  let text = "";
  for (const block of message.content as Array<{ type?: string; text?: unknown }>) {
    if (block?.type === "text" && typeof block.text === "string") text += block.text;
  }
  return text;
}

/**
 * What a frame changes besides streamed text.  Two consecutive queued frames with
 * the same signature differ only in their partial (or in tool output), so the
 * newer replaces the older and a slow consumer holds one partial, not hundreds.
 */
function frameSignature(value: ConversationView): string {
  const live = liveOf(value);
  const inbox = inboxOf(value);
  return JSON.stringify([
    newestEntryId(value),
    live.run?.inputs ?? null,
    live.runFailure === undefined ? null : [live.runFailure.taskId, live.runFailure.reason],
    (live.tools ?? []).map((slot) => `${slot.callId}:${slot.status}`),
    live.generation?.attempt ?? null,
    (inbox.items ?? []).map((item) => item.id),
  ]);
}

/** Queue bound per bot, in frames. */
const MAX_QUEUE = 512;
/** Request ids and tool arguments remembered beyond the current run, oldest dropped. */
const MAX_REMEMBERED = 256;

/** Test seam: shrink the queue bound and the recovery page size; production uses the defaults. */
export interface WatcherLimits {
  maxQueue?: number;
  pageSize?: number;
}

const MAX_RECOVERY_ATTEMPTS = 3;

type QueueItem =
  /** `inserted`: every entry the commit appended, from the view's insertion op (the window may trim them). */
  | { kind: "view"; value: ConversationView; inserted: EntryRecord[] }
  | { kind: "commit"; commit: ConversationCommit }
  /** Frames were dropped: re-read from the newest view and durable entries. */
  | { kind: "lost"; value: ConversationView | undefined };

interface RunState {
  /** The run's first input when it started; later inputs are folded steers. */
  key: number | undefined;
  /** Who started it, resolved from durable state; `undefined` when it cannot be told. */
  origin: Promise<MessageOrigin | undefined>;
}

export class BotWatcher {
  private observation?: Observation<ConversationView>;
  private router?: CommitRouter;
  private ownRouter?: CommitRouter;
  private sink?: CommitSink;
  private stopped = false;
  protected seeded = false;
  private readonly queue: QueueItem[] = [];
  /** Storage reads in flight, joined by `stop()`. */
  private readonly pending = new Set<Promise<unknown>>();
  private latestView?: ConversationView;
  private draining?: Promise<void>;
  private readonly closedSettled: { settle(end: WatchEnd): void; promise: Promise<WatchEnd> };

  // Synchronous side (touched inside the view observer's `advance`).
  private syncKey?: number;

  // Reducer state (touched only from the drain loop).
  private run?: RunState;
  private inflight?: InFlight;
  /** Newest entry the view has delivered; entries are found by id, never by position. */
  private viewCursor = 0;
  private failedRecovery: { kind: "lost"; value: ConversationView | undefined } | undefined;
  private recoveryAttempts = 0;
  /** Completions count at the start of the recovery pass in progress, kept across its retries. */
  private recoveryBaseline: number | undefined;
  /** Newest entry at attach: older ones are history, reported by resync. */
  private baseline = 0;
  private seenFailure?: string;
  /** The provider of a failed request appended in the frame being handled; cleared every frame. */
  private lastErrorProvider?: string;
  private lastActivity = "idle";
  private readonly toolArgs = new Map<string, JsonObject>();
  /**
   * requestId of the submissions this watcher has seen or read, by submission id.
   * Bounded; an id that falls out is read from storage again.
   */
  private readonly submissionRequestIds = new Map<number, string>();
  /** Input submissions seen queued or placed, whose settlement is not yet known. */
  private readonly openSubmissions = new Set<number>();
  /** Answer entry → the first input (lowest submission id) it settled. */
  /** Completions emitted so far: a recovery pass compares it to know whether one came first. */
  private completions = 0;
  private readonly answers = new Map<
    number,
    { id: number; requestId: string | undefined; inputEntry: number }
  >();
  /** Transcript entry of the inputs seen placed or settled, by submission id. Bounded. */
  private readonly inputEntries = new Map<number, number>();
  /**
   * Transcript entries that passive writes appended.  pi-durable applies a queued write
   * at a post-tool boundary, inside a run's id range, so such an entry is never proof of
   * that run's ownership.  Bounded.
   */
  private readonly passiveEntries = new Set<number>();

  constructor(
    private readonly harness: Harness,
    private readonly convId: ConversationId,
    private readonly emitFn: EmitFn,
    private readonly getBot: GetBotFn,
    private readonly updateLastMessage: UpdateLastMessageFn,
    private readonly ctx: Context,
    /**
     * Called once per run, synchronously from the view observer when a new run is
     * first seen.  Resets the web-tools per-reply request budget: it must stay a
     * no-I/O, nonthrowing, in-memory hand-off.
     */
    private readonly onRunStart?: () => void,
    /** Followers of durable state that the protocol does not carry. */
    private readonly hooks?: BotEventHooks,
    /** The daemon's commit router; the watcher makes a private one without it. */
    router?: CommitRouter,
    private readonly limits: WatcherLimits = {},
  ) {
    this.router = router;
    let settle!: (end: WatchEnd) => void;
    const promise = new Promise<WatchEnd>((resolve) => {
      settle = resolve;
    });
    this.closedSettled = { settle, promise };
  }

  async start(): Promise<void> {
    // The commit sink and the view buffer exist before the attach is awaited:
    // frames that arrive meanwhile are queued and applied on top of the baseline.
    if (!this.router) {
      this.router = this.ownRouter = new CommitRouter(this.harness);
    }
    this.router.install();
    this.sink = (commit) => {
      // The only production source of ownership evidence, recorded in publication
      // order before queueing: an overflow discards the queued commits, and recovery
      // cannot re-derive a settlement it never saw.  In-memory only; no logging here.
      this.recordEvidence(commit);
      this.enqueue({ kind: "commit", commit });
    };
    this.router.register(this.convId, this.sink);

    let observation: Observation<ConversationView>;
    try {
      // The attach is storage work too: `stop()` joins it.
      const attaching = this.harness.observeConversation(
        this.convId,
        {
          advance: (call) => this.onViewCall(call),
          end: (end) => this.onViewEnd(end),
        },
        this.ctx,
        { min: 16, max: 32 },
      );
      this.pending.add(attaching);
      const done = (): void => void this.pending.delete(attaching);
      attaching.then(done, done);
      observation = await attaching;
    } catch (error) {
      this.unregister();
      throw error;
    }
    if (this.stopped) {
      observation.detach();
      return;
    }
    this.observation = observation;
    await this.seed(observation.value);
    if (this.stopped) {
      observation.detach();
      return;
    }
    // Frames that arrived while attaching were not run-checked: do it now, in order.
    this.seeded = true;
    for (const item of this.queue) if (item.kind === "view") this.syncFrame(item.value);
    this.kick();
    // The attach baseline is state, not an event: durable state that changed before
    // this watcher existed is reported the way a lost frame is.
    this.reportResync();
  }

  async stop(): Promise<void> {
    const first = !this.stopped;
    this.stopped = true;
    this.queue.length = 0;
    this.observation?.detach();
    this.observation = undefined;
    this.unregister();
    // Join, never abandon: the item being processed and every storage read the
    // watcher started finish before the Harness may close.  Nothing new starts, as
    // each read checks `stopped` first.
    while (this.draining || this.pending.size > 0) {
      await Promise.allSettled([this.draining, ...this.pending]);
    }
    // Detaching never calls `end`, so the stop settles `closed` itself.
    if (first) this.closedSettled.settle({ kind: "stopped" });
  }

  /** Settles with how the watch ended: `stopped`, or the observer's own end. */
  get closed(): Promise<WatchEnd> {
    return this.closedSettled.promise;
  }

  private unregister(): void {
    if (this.router && this.sink) this.router.unregister(this.convId, this.sink);
    this.ownRouter?.detach();
    this.ownRouter = undefined;
  }

  private emit(event: ProtocolEvent): void {
    if (this.stopped) return;
    this.emitFn(event);
  }

  // ── Observers: record only ─────────────────────────────────────────────────

  protected onViewCall(call: WatchCall<ConversationView>): void {
    try {
      if (this.stopped) return;
      if (call.kind !== "value") {
        // The next value arrives in full: what was missed is re-read from it.
        this.enqueue({ kind: "lost", value: this.latestView });
        return;
      }
      this.latestView = call.value;
      if (this.seeded) this.syncFrame(call.value);
      this.enqueue({ kind: "view", value: call.value, inserted: insertedEntries(call.ops) });
    } catch (error) {
      this.logFailure("recording a view frame", error);
    }
  }

  private onViewEnd(end: WatchEnd): void {
    // The Session closed or failed: nothing more will come.
    if (this.stopped) return;
    this.stopped = true;
    this.queue.length = 0;
    this.unregister();
    this.closedSettled.settle(end);
  }

  /** Detect a new run in a frame and reset the per-reply budget, once per run. */
  private syncFrame(value: ConversationView): void {
    const run = liveOf(value).run;
    if (run === undefined) {
      this.syncKey = undefined;
      return;
    }
    if (!startsNewRun(this.syncKey, run)) return;
    this.syncKey = run.inputs[0];
    try {
      this.onRunStart?.();
    } catch (error) {
      this.logFailure("resetting the request budget", error);
    }
  }

  private enqueue(item: QueueItem): void {
    if (this.stopped) return;
    if (item.kind === "view") {
      const last = this.queue[this.queue.length - 1];
      if (last?.kind === "view" && frameSignature(last.value) === frameSignature(item.value)) {
        // The newer frame replaces the older one's partial, never its appended entries.
        this.queue[this.queue.length - 1] = {
          ...item,
          inserted: [...last.inserted, ...item.inserted],
        };
        this.kick();
        return;
      }
    }
    if (this.queue.length >= (this.limits.maxQueue ?? MAX_QUEUE)) {
      // Drop what is queued; durable state is the truth the recovery re-reads.
      this.queue.splice(0, this.queue.length, { kind: "lost", value: this.latestView });
      this.kick();
      return;
    }
    this.queue.push(item);
    this.kick();
  }

  /** Drain outside the observer's call: nothing async runs inside `advance`. */
  private kick(): void {
    if (this.draining || !this.seeded || this.stopped || this.queue.length === 0) return;
    this.draining = (async () => {
      await Promise.resolve();
      try {
        while (this.queue.length > 0 && !this.stopped) {
          // A recovery that failed is redone before any later frame is applied.
          const item: QueueItem = this.failedRecovery ?? this.queue.shift()!;
          if (item.kind === "lost") this.failedRecovery = undefined;
          try {
            await this.process(item);
          } catch (error) {
            this.logFailure("handling a frame", error);
            if (item.kind === "lost") this.noteFailedRecovery(item);
          }
        }
      } finally {
        this.draining = undefined;
        // An item queued as the loop ended.
        if (this.queue.length > 0) this.kick();
      }
    })();
  }

  private async process(item: QueueItem): Promise<void> {
    switch (item.kind) {
      case "view":
        return this.applyView(item.value, item.inserted);
      case "commit":
        return this.applyCommit(item.commit);
      case "lost":
        return this.recover(item.value);
    }
  }

  /** Keep a failed recovery for a bounded redo; past the bound, followers re-read durable state. */
  private noteFailedRecovery(item: { kind: "lost"; value: ConversationView | undefined }): void {
    const attempts = (this.recoveryAttempts += 1);
    if (attempts >= MAX_RECOVERY_ATTEMPTS) {
      this.recoveryAttempts = 0;
      this.recoveryBaseline = undefined;
      this.reportResync();
      return;
    }
    this.failedRecovery = item;
  }

  private logFailure(what: string, error: unknown): void {
    process.stderr.write(
      `[hydra-daemon] watcher: ${what} failed (bot ${String(this.convId)}): ${describeError(error)}\n`,
    );
  }

  // ── Seeding and recovery ───────────────────────────────────────────────────

  /**
   * Take the state at attach as the baseline: no historical `message.completed`,
   * no `bot.error`, no run start.  Reads the origin of a run in progress.
   */
  protected async seed(value: ConversationView): Promise<void> {
    const live = liveOf(value);
    this.viewCursor = this.baseline = newestEntryId(value);
    for (const entry of value.entries) this.captureToolArgs(entry);
    this.syncKey = live.run?.inputs[0];
    this.run = live.run ? this.newRun(live.run.inputs) : undefined;
    this.seenFailure = failureKey(live.runFailure);
    this.lastActivity = activityKey(this.desiredActivity(live));
  }

  /**
   * Frames were lost.  The prior run and stream stay until the durable entries are
   * correlated: the reply already streaming completes under its own streaming id,
   * every other reply after the cursor is announced from durable evidence, and only
   * then is the run re-derived from the newest view and its current partial applied
   * without resending text.
   */
  protected async recover(value: ConversationView | undefined): Promise<void> {
    if (value !== undefined) {
      for (const entry of value.entries) this.captureToolArgs(entry);
    }
    await this.announceMissedEntries(value);
    if (this.stopped) return;
    if (value !== undefined) {
      const live = liveOf(value);
      // A failure nobody saw is skipped, as the old snapshot did.
      this.seenFailure = failureKey(live.runFailure);
      const run = live.run;
      if (run === undefined) {
        if (this.inflight !== undefined && !this.inflight.heldBack) this.closeBubble();
        this.run = undefined;
        this.inflight = undefined;
      } else if (this.run?.key === undefined || !run.inputs.includes(this.run.key)) {
        if (this.inflight !== undefined && !this.inflight.heldBack) this.closeBubble();
        this.run = this.newRun(run.inputs);
        this.inflight = undefined;
      }
      await this.streamPartial(partialText(live.generation?.message));
      if (this.stopped) return;
      this.setActivity(this.desiredActivity(live));
    }
    this.recoveryAttempts = 0;
    this.recoveryBaseline = undefined;
    this.reportResync();
  }

  /** Record a commit's submission evidence; called by the sink only, in publication order. */
  protected recordEvidence(commit: ConversationCommit): void {
    for (const record of commit.submissions) this.noteEvidence(record);
  }

  /** Learn what a submission record says about who answered what: answer → first input and its request id. */
  private noteEvidence(record: SubmissionRecord): void {
    if (record.type === "write") {
      const writeId = Number(record.id);
      if (record.status === "queued") {
        this.openSubmissions.add(writeId);
        return;
      }
      this.openSubmissions.delete(writeId);
      if (record.status === "done") {
        this.passiveEntries.add(Number(record.entry));
        if (this.passiveEntries.size > MAX_REMEMBERED) {
          this.passiveEntries.delete(this.passiveEntries.values().next().value as number);
        }
      }
      return;
    }
    if (record.type !== "input") return;
    const id = Number(record.id);
    if (record.requestId !== undefined) this.rememberRequestId(id, record.requestId);
    if (record.status === "placed" || record.status === "done") {
      this.inputEntries.delete(id);
      this.inputEntries.set(id, Number(record.entry));
      if (this.inputEntries.size > MAX_REMEMBERED) {
        this.inputEntries.delete(this.inputEntries.keys().next().value as number);
      }
    }
    if (record.status === "queued" || record.status === "placed") {
      this.openSubmissions.add(id);
      if (this.openSubmissions.size > MAX_REMEMBERED) {
        this.openSubmissions.delete(this.openSubmissions.values().next().value as number);
      }
      return;
    }
    this.openSubmissions.delete(id);
    if (record.status === "done") {
      const known = this.answers.get(Number(record.answer));
      // The first input of a run is the lowest submission id that settled with its
      // answer, whether or not it has a request id: a record without one owns the
      // answer with an undefined origin, and a later folded input never supplies it.
      if (known === undefined || id < known.id) {
        this.answers.set(Number(record.answer), {
          id,
          requestId: record.requestId,
          inputEntry: Number(record.entry),
        });
      }
      if (this.answers.size > MAX_REMEMBERED) {
        this.answers.delete(this.answers.keys().next().value as number);
      }
    }
  }

  /**
   * After dropped frames, re-read the submissions this watcher saw unsettled: their
   * settlement frames may be the ones dropped.  Nothing else is guessed; an entry no
   * record claims has no origin.
   */
  private async learnSubmissions(): Promise<void> {
    for (const id of this.openSubmissions) {
      if (this.stopped || !(await this.learnSubmission(id))) return;
    }
  }

  /** Re-read one submission's record; false when storage failed or the watcher stopped. */
  private async learnSubmission(id: number): Promise<boolean> {
    try {
      const submission = await this.harness.submission(id as SubmissionId, this.ctx);
      if (this.stopped) return false;
      if (submission === undefined) {
        this.openSubmissions.delete(id);
        return true;
      }
      const record = await submission.status(this.ctx);
      if (record.conversationId === this.convId) this.noteEvidence(record);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Page durable entries after the cursor, in order, and announce the assistant ones.
   * The stream still open finishes with the entry a settled submission record says
   * answered the run that streamed it; with no such entry its bubble is closed once
   * and the entries are announced as new, so nothing is duplicated or taken over.
   */
  private async announceMissedEntries(value: ConversationView | undefined): Promise<void> {
    if (this.stopped) return;
    const conversation = await this.harness.conversation(this.convId, this.ctx);
    if (conversation === undefined || this.stopped) return;
    const high = value === undefined ? undefined : newestEntryId(value);
    await this.learnSubmissions();
    const completionsBefore = (this.recoveryBaseline ??= this.completions);
    const liveRun = value === undefined ? undefined : liveOf(value).run;
    const sameRun =
      this.run?.key !== undefined && liveRun !== undefined && liveRun.inputs.includes(this.run.key);
    let sawAssistant = false;
    let cursor: Cursor | undefined;
    do {
      if (this.stopped) return;
      const page: Page<EntryRecord, Cursor> = await conversation.entries(
        {
          order: "ascending",
          minEntryId: (this.viewCursor + 1) as EntryId,
          ...(high === undefined ? {} : { maxEntryId: high as EntryId }),
        },
        this.limits.pageSize ?? 100,
        cursor,
        this.ctx,
      );
      for (const entry of page.items) {
        if (this.stopped) return;
        const id = Number(entry.id);
        if (entry.kind === "pi.assistant") {
          // A persisted failed attempt does not end the stream: its retry carries on.
          const stopReason = (entry.model?.[0] as AssistantMessage | undefined)?.stopReason;
          if (stopReason !== "aborted" && stopReason !== "error") sawAssistant = true;
          const owner = this.answers.get(id);
          let useInflight =
            this.inflight !== undefined && owner !== undefined && owner.id === this.run?.key;
          // The app replaces a streaming bubble in place, so it may take over only the
          // first completion of the pass: after an earlier one it would show out of
          // durable order.  Close it once and announce this entry fresh.
          if (useInflight && this.completions > completionsBefore) {
            if (this.inflight !== undefined && !this.inflight.heldBack) this.closeBubble();
            this.inflight = undefined;
            useInflight = false;
          }
          const origin = await this.recoveredOrigin(id, owner, sameRun);
          await this.completeEntry(entry, true, { origin, useInflight });
        }
        // Progress moves only past an entry once it is processed.
        this.viewCursor = Math.max(this.viewCursor, id);
      }
      cursor = page.next;
    } while (cursor !== undefined);
    // The same run is still in progress and no assistant entry could have ended the
    // response: the stream carries on (recover applies its partial) under its own id.
    if (sameRun && !sawAssistant && this.inflight !== undefined && !this.inflight.heldBack) return;
    // Not finished by a definite entry: the bubble would never complete.
    if (this.inflight !== undefined && !this.inflight.heldBack) this.closeBubble();
    this.inflight = undefined;
  }

  /**
   * The origin of a recovered assistant entry, only when its run is provable: the
   * entry that answered a run, any entry between that run's first input and its
   * answer (one generation runs at a time) that no passive write appended, or, for the run still in progress, an
   * entry after its first input.  Anything else has no origin.
   */
  private async recoveredOrigin(
    id: number,
    owner: { id: number; requestId: string | undefined } | undefined,
    sameRun: boolean,
  ): Promise<MessageOrigin | undefined> {
    if (owner !== undefined) return runOriginOfRequestId(owner.requestId);
    // A passive write can land inside any run's range: it proves nothing about a run.
    if (this.passiveEntries.has(id)) return undefined;
    for (const [answerId, run] of this.answers) {
      if (run.inputEntry < id && id < answerId) return runOriginOfRequestId(run.requestId);
    }
    const key = this.run?.key;
    if (!sameRun || key === undefined) return undefined;
    let inputEntry = this.inputEntries.get(key);
    if (inputEntry === undefined) {
      await this.learnSubmission(key);
      inputEntry = this.inputEntries.get(key);
    }
    return inputEntry !== undefined && inputEntry < id ? this.currentOrigin() : undefined;
  }

  // ── Origin ─────────────────────────────────────────────────────────────────

  private rememberRequestId(id: number, requestId: string): void {
    this.submissionRequestIds.delete(id);
    this.submissionRequestIds.set(id, requestId);
    if (this.submissionRequestIds.size > MAX_REMEMBERED) {
      const oldest = this.submissionRequestIds.keys().next().value;
      if (oldest !== undefined) this.submissionRequestIds.delete(oldest);
    }
  }

  /** The request id a submission was admitted under: seen on a record, else read from storage. */
  private async requestIdOf(id: number): Promise<string | undefined> {
    const seen = this.submissionRequestIds.get(id);
    if (seen !== undefined) return seen;
    // No storage access once stopped, and none between the two reads.
    if (this.stopped) return undefined;
    const read = (async () => {
      try {
        const submission = await this.harness.submission(id as SubmissionId, this.ctx);
        if (this.stopped || submission === undefined) return undefined;
        const record = await submission.status(this.ctx);
        if (record?.requestId !== undefined) this.rememberRequestId(id, record.requestId);
        return record?.requestId;
      } catch {
        return undefined;
      }
    })();
    this.pending.add(read);
    const done = (): void => void this.pending.delete(read);
    read.then(done, done);
    return read;
  }

  private newRun(inputs: readonly number[]): RunState {
    const first = inputs[0];
    return {
      key: first,
      // The first input's request id names the trigger; a failed read is `undefined`, never a guess.
      origin:
        first === undefined
          ? Promise.resolve(undefined)
          : this.requestIdOf(first).then((requestId) =>
              requestId === undefined ? undefined : runOriginOfRequestId(requestId),
            ),
    };
  }

  private async currentOrigin(): Promise<MessageOrigin | undefined> {
    try {
      return await this.run?.origin;
    } catch {
      return undefined;
    }
  }

  // ── Hooks, contained ───────────────────────────────────────────────────────

  private reportSubmission(record: SubmissionRecord): void {
    if (this.stopped) return;
    try {
      this.hooks?.submission?.(record);
    } catch (error) {
      process.stderr.write(
        `[hydra-daemon] submission hook failed (bot ${String(this.convId)}, ` +
          `submission ${String(record.id)}): ${describeError(error)}\n`,
      );
    }
  }

  private reportEntry(entry: EntryRecord): void {
    if (this.stopped) return;
    try {
      this.hooks?.entry?.(entry);
    } catch (error) {
      process.stderr.write(
        `[hydra-daemon] entry hook failed (bot ${String(this.convId)}, ` +
          `entry ${String(entry.id)}): ${describeError(error)}\n`,
      );
    }
  }

  private reportResync(): void {
    if (this.stopped) return;
    try {
      this.hooks?.resync?.();
    } catch (error) {
      process.stderr.write(
        `[hydra-daemon] resync hook failed (bot ${String(this.convId)}): ${describeError(error)}\n`,
      );
    }
  }

  // ── Stored commits: submissions, inputs, task diagnostics ─────────────────

  protected async applyCommit(commit: ConversationCommit): Promise<void> {
    for (const record of commit.submissions) {
      // Evidence was recorded on arrival (see the sink); queued records may be older
      // than what it has seen settle, so they are not replayed into it.
      if (record.requestId !== undefined)
        this.rememberRequestId(Number(record.id), record.requestId);
      this.reportSubmission(record);
    }
    for (const entry of commit.entries) {
      if (this.stopped) return;
      const id = Number(entry.id);
      if (id <= this.baseline) continue;
      // Assistant entries are the view's to announce; the router only feeds hooks, and
      // its progress is the attach baseline alone, separate from the view's.
      if (entry.kind !== "pi.assistant") this.reportEntry(entry);
    }
    for (const task of commit.tasks) {
      // A faulted generation reports itself through `runFailure`; any other task
      // (a tool, a compaction, a routine or CI runner) is a diagnostic only.
      if (task.state.status !== "terminal" || task.kind === "pi.generation") continue;
      const status = task.state.outcome.status;
      if (status === "completed" || status === "aborted") continue;
      process.stderr.write(
        `[hydra-daemon] task ${status} (bot ${String(this.convId)}, kind=${task.kind})\n`,
      );
    }
  }

  // ── The conversation view: the protocol events ────────────────────────────

  /**
   * One view frame, in the order the app needs: the predecessor's entries, its
   * failure, the switch to a successor run, streamed text, then tool activity,
   * with idle last.
   */
  protected async applyView(
    value: ConversationView,
    inserted: readonly EntryRecord[] = value.entries.filter(
      (entry) => Number(entry.id) > this.viewCursor,
    ),
  ): Promise<void> {
    const live = liveOf(value);

    // 1. Entries the commit appended, in id order, against the run that wrote them.
    //    They come from the insertion op, not the trimmed window.  Progress moves
    //    only past an entry once it is fully processed.
    const fresh = [...inserted].sort((a, b) => Number(a.id) - Number(b.id));
    // Provider evidence of a failed request belongs to this frame only: an error
    // entry an earlier frame saw (a retry that later succeeded) must not name the
    // provider of a different failure.
    this.lastErrorProvider = undefined;
    for (const entry of fresh) {
      const id = Number(entry.id);
      // A replayed entry (at or before the cursor) was already processed.
      if (id > this.baseline && id > this.viewCursor && entry.kind === "pi.assistant") {
        await this.completeEntry(entry, false);
        if (this.stopped) return;
      }
      this.viewCursor = Math.max(this.viewCursor, id);
    }

    // 2. A run that ended without an answer, with its own inputs.
    const failure = live.runFailure;
    if (failure !== undefined && failureKey(failure) !== this.seenFailure) {
      this.seenFailure = failureKey(failure);
      await this.reportFailure(failure, value);
      if (this.stopped) return;
    }
    this.lastErrorProvider = undefined;

    // 3. The successor run, or the end of the run.
    const run = live.run;
    if (run === undefined) {
      this.run = undefined;
      this.inflight = undefined;
    } else if (run.inputs.length === 0) {
      // An answered run draining its afterRun tasks: the same run.
      this.run ??= { key: undefined, origin: Promise.resolve(undefined) };
    } else if (startsNewRun(this.run?.key, run)) {
      // A silent handoff (no idle between the runs) must not leave the predecessor's
      // streaming bubble for the successor's error handler to take as its own.
      if (this.inflight !== undefined && !this.inflight.heldBack) this.closeBubble();
      this.run = this.newRun(run.inputs);
      this.inflight = undefined;
    }

    // 4. Streamed text of the current response.
    await this.streamPartial(partialText(live.generation?.message));
    if (this.stopped) return;

    // 5. Tool activity, then thinking or idle.
    this.setActivity(this.desiredActivity(live));
  }

  private desiredActivity(live: LiveView): {
    activity: "idle" | "thinking" | "tool";
    tool?: string;
    label?: string;
  } {
    if (live.run === undefined) return { activity: "idle" };
    const active = (live.tools ?? []).find(
      (slot) =>
        slot.status === "running" || slot.status === "sleeping" || slot.status === "waiting",
    );
    if (active === undefined) return { activity: "thinking" };
    return {
      activity: "tool",
      tool: active.name,
      label: computeToolLabel(active.name, this.toolArgs.get(active.callId) ?? {}),
    };
  }

  /**
   * Close a bubble that will never complete.  The app removes a streaming bubble
   * when the bot goes idle, so this is an idle (forced, once) and the run's next
   * activity announces itself again.
   */
  private closeBubble(): void {
    this.setActivity({ activity: "idle" }, true);
  }

  /** Emit `bot.activity` when (activity, tool, label) changes. */
  private setActivity(
    next: { activity: "idle" | "thinking" | "tool"; tool?: string; label?: string },
    force = false,
  ): void {
    const key = activityKey(next);
    if (key === this.lastActivity && !force) return;
    this.lastActivity = key;
    this.emit({
      type: "event",
      event: "bot.activity",
      botId: String(this.convId),
      activity: next.activity,
      ...(next.tool === undefined ? {} : { tool: next.tool }),
      ...(next.label === undefined ? {} : { label: next.label }),
    } satisfies BotActivityEvent);
  }

  /** Remember the arguments of a tool call: a slot carries none for a model-issued call. */
  private captureToolArgs(entry: EntryRecord): void {
    if (entry.kind !== "pi.assistant") return;
    const message = entry.model?.[0] as AssistantMessage | undefined;
    for (const block of message?.content ?? []) {
      if (block.type !== "toolCall") continue;
      this.toolArgs.delete(block.id);
      this.toolArgs.set(block.id, block.arguments as JsonObject);
      if (this.toolArgs.size > MAX_REMEMBERED) {
        const oldest = this.toolArgs.keys().next().value;
        if (oldest !== undefined) this.toolArgs.delete(oldest);
      }
    }
  }

  /**
   * Stream the visible text of the in-flight response.  `NO_REPLY` is held back
   * until the text diverges from it; a partial that no longer extends what was
   * sent (a retry) sends nothing more, and the committed entry carries the full text.
   */
  private async streamPartial(text: string): Promise<void> {
    if (text === "") return;
    const botId = String(this.convId);
    if (!this.inflight) {
      this.inflight = {
        messageId: `msg-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        text: "",
        heldBack: true,
      };
    }
    const inflight = this.inflight;
    if (inflight.heldBack) {
      if (NO_REPLY.startsWith(text.trim())) return;
      inflight.heldBack = false;
      const origin = await this.currentOrigin();
      if (this.stopped || this.inflight !== inflight) return;
      inflight.origin = origin;
      inflight.text = text;
      this.emit({
        type: "event",
        event: "message.started",
        botId,
        messageId: inflight.messageId,
        ...(origin === undefined ? {} : { origin }),
      } satisfies MessageStartedEvent);
      this.emit({
        type: "event",
        event: "message.delta",
        botId,
        messageId: inflight.messageId,
        text,
        ...(origin === undefined ? {} : { origin }),
      } satisfies MessageDeltaEvent);
      return;
    }
    if (inflight.text.startsWith(text)) return;
    if (!text.startsWith(inflight.text) || inflight.diverged) {
      inflight.diverged = true;
      return;
    }
    const suffix = text.slice(inflight.text.length);
    inflight.text = text;
    this.emit({
      type: "event",
      event: "message.delta",
      botId,
      messageId: inflight.messageId,
      text: suffix,
      ...(inflight.origin === undefined ? {} : { origin: inflight.origin }),
    } satisfies MessageDeltaEvent);
  }

  /**
   * Present one committed assistant entry: `message.completed` (under the
   * history id), the preview and `bot.updated`.  Once per entry id.  An aborted
   * or errored entry, an empty one and `NO_REPLY` present nothing.  A `recovered`
   * entry was not watched streaming, so it carries only the origin recovery could prove.
   */
  private async completeEntry(
    entry: EntryRecord,
    recovered: boolean,
    evidence?: { origin: MessageOrigin | undefined; useInflight: boolean },
  ): Promise<void> {
    this.captureToolArgs(entry);

    const message = entry.model?.[0] as AssistantMessage | undefined;
    // A retry persists its failed attempt: the visible bubble (and its id) lives on
    // through that entry and is completed by the attempt that succeeds.
    if (message?.stopReason === "aborted" || message?.stopReason === "error") {
      // Remember which provider the failed request ran on: an auth failure names it.
      if (message.stopReason === "error") this.lastErrorProvider = message.provider;
      return;
    }
    const useInflight = !recovered || evidence?.useInflight === true;
    const inflight = useInflight ? this.inflight : undefined;
    if (useInflight) this.inflight = undefined;
    const fullText = extractAssistantText(message);
    const trimmed = fullText.trim();
    if (trimmed === "" && inflight !== undefined && !inflight.heldBack && isToolRound(message)) {
      // A textless tool round: the run goes on, so the visible bubble stays open
      // (no idle).  Its streamed text is no longer a prefix of anything to come, so
      // no more deltas go out; the run's next valid text completes it under this id,
      // and the run's end or successor closes it.
      inflight.diverged = true;
      this.inflight = inflight;
      return;
    }
    if (trimmed === NO_REPLY || trimmed === "") {
      // A reply that ended up nothing to show: its already-streamed bubble has no completion.
      if (inflight !== undefined && !inflight.heldBack) this.closeBubble();
      return;
    }

    const botId = String(this.convId);
    const origin = recovered
      ? (inflight?.origin ?? evidence?.origin)
      : (inflight?.origin ?? (await this.currentOrigin()));
    if (this.stopped) return;
    const messageId =
      inflight?.messageId ?? `msg-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const createdAt =
      message?.timestamp != null
        ? new Date(message.timestamp).toISOString()
        : new Date().toISOString();

    if (inflight === undefined || inflight.heldBack) {
      // Nothing was streamed (a fast reply, or one held back): started, the whole
      // text, then completed.
      this.emit({
        type: "event",
        event: "message.started",
        botId,
        messageId,
        ...(origin === undefined ? {} : { origin }),
      } satisfies MessageStartedEvent);
      this.emit({
        type: "event",
        event: "message.delta",
        botId,
        messageId,
        text: fullText,
        ...(origin === undefined ? {} : { origin }),
      } satisfies MessageDeltaEvent);
    } else if (
      !inflight.diverged &&
      fullText.length > inflight.text.length &&
      fullText.startsWith(inflight.text)
    ) {
      this.emit({
        type: "event",
        event: "message.delta",
        botId,
        messageId,
        text: fullText.slice(inflight.text.length),
        ...(origin === undefined ? {} : { origin }),
      } satisfies MessageDeltaEvent);
    }

    const preview = fullText.slice(0, 120);
    // Persist lastMessagePreview / lastMessageAt (fire-and-forget).
    if (!this.stopped) this.updateLastMessage(this.convId, preview, createdAt).catch(() => {});

    // messageId = streaming id (correlates with started / delta);
    // message.id = durable entry id (what bots.history returns).
    this.completions += 1;
    this.emit({
      type: "event",
      event: "message.completed",
      botId,
      messageId,
      message: { id: String(entry.id), role: "assistant" as const, text: fullText, createdAt },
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
  }

  /**
   * Whether the failed run was the daemon's alone, so a person has nothing to
   * retry: every input of the run, and every input still waiting at the failure
   * boundary, is a known background request.  `undefined` when unknown.
   */
  private async failureWasBackground(
    failure: NonNullable<LiveView["runFailure"]>,
    value: ConversationView,
  ): Promise<boolean | undefined> {
    if (failure.inputs.length === 0) return undefined;
    const waiting = (inboxOf(value).items ?? [])
      .filter((item) => item.mode !== "write")
      .map((item) => item.id);
    for (const id of [...failure.inputs, ...waiting]) {
      const requestId = await this.requestIdOf(id);
      if (requestId === undefined || !isBackgroundRequestId(requestId)) return undefined;
    }
    return true;
  }

  private async reportFailure(
    failure: NonNullable<LiveView["runFailure"]>,
    value: ConversationView,
  ): Promise<void> {
    // Aborted and reset runs, and a context with nothing to answer, are not errors.
    if (
      failure.reason === "aborted" ||
      failure.reason === "reset" ||
      failure.reason === "nothing_to_answer"
    ) {
      return;
    }
    // `detail` (secrets, URLs) is classified and never emitted.
    const isAuthError =
      (failure.reason === "model_error" || failure.reason === "faulted") &&
      classifyPlanError(failure.detail ?? "") === undefined &&
      isTaskFailedAuthError(failure.detail ?? "");
    const planError = classifyPlanError(failure.detail ?? "");
    const code = planError?.code ?? (isAuthError ? "auth_required" : "generation_failed");
    const failedProvider = failure.reason === "model_error" ? this.lastErrorProvider : undefined;
    this.lastErrorProvider = undefined;
    const message =
      planError?.message ??
      (isAuthError
        ? failedProvider
          ? `${providerName(failedProvider)} sign-in has expired or is missing.`
          : "Sign-in has expired or is missing."
        : "Generation failed.");
    process.stderr.write(
      `[hydra-daemon] run failed (bot ${String(this.convId)}, code=${code}): ${failure.reason}\n`,
    );
    const background = await this.failureWasBackground(failure, value);
    if (this.stopped) return;
    this.emit({
      type: "event",
      event: "bot.error",
      botId: String(this.convId),
      code,
      message,
      ...(code === "auth_required" && failedProvider ? { providerId: failedProvider } : {}),
      ...(background === true ? { background: true } : {}),
    } satisfies BotErrorEvent);
    // The app idles on an error: one idle, through the ordinary transition (so a
    // frame that finds the bot idle emits nothing more), and the successor run's
    // thinking is announced again because the key now reads idle.
    this.closeBubble();
    // The bubble is closed: a successor installed in this frame must not close it again.
    this.inflight = undefined;
  }
}

function failureKey(failure: LiveView["runFailure"]): string | undefined {
  return failure === undefined ? undefined : `${failure.taskId}:${failure.reason}`;
}

function activityKey(next: { activity: string; tool?: string; label?: string }): string {
  return `${next.activity}|${next.tool ?? ""}|${next.label ?? ""}`;
}

// ─── Text extraction helpers ──────────────────────────────────────────────────

function extractAssistantText(msg: AssistantMessage | undefined): string {
  if (!msg) return "";
  return msg.content
    .filter((b): b is TextContent => b.type === "text")
    .map((b) => b.text)
    .join("");
}
