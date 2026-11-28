/**
 * bot-messages.ts – bot-to-bot messaging: the exchange ledger, the `message_bot`
 * tool and delivery to the receiving bot.
 *
 * A bot asks another bot something it does not know itself: which page to read,
 * what a routine should watch, what a specialist would leave out.  The sending
 * bot calls `message_bot(name, message)`; the message is delivered as an
 * ordinary input in the receiving bot's own chat, where that bot answers it, and
 * the answer comes back to the sender later as one more ordinary input there.
 *
 * Provenance is the whole safety story (gnosis qubpun and the oracle's review):
 *
 *  - Only a turn a person started may send (`latestHumanTurn`, failing closed),
 *    so a turn started by another bot's message, a routine run, a CI wake or the
 *    intro can never send one.  Every exchange is therefore A -> B, and B's turn
 *    can only answer: no chains, no loops.
 *  - A delivery is an ordinary `pi.user` input whose text starts with
 *    BOT_MESSAGE_MARKER_PREFIX, which is under HYDRA_MARKER_PREFIX.  Every
 *    existing guard (memory, routines, create_bot, and message_bot itself) classifies B's turn as background from that marker
 *    alone, so a delivery can never save memory, create work or send onwards.
 *    A custom entry kind is never used: it would not be a `UserEntry` at all, so
 *    user-input.ts would skip it and classify the turn by the person's older
 *    message, which is exactly the bypass the marker prevents.
 *  - It is submitted with `whenBusy: "followUp"`, and pi-durable's default
 *    `followUpMode: "one-at-a-time"` places queued follow-ups one per turn, so a
 *    delivery can never join a run the user started and inherit its origin.
 *    `queuePlacementProblem()` is the startup check main.ts runs for that.
 *  - Connectors are the one thing a delivery turn may do that other background
 *    turns may not (Diego's decision in qubpun: every bot message is rooted in a
 *    human turn).  connector-tools.ts asks `isBotMessageDeliveryTurn()`, which
 *    verifies the turn against this ledger instead of trusting the marker text,
 *    and that decision never reclassifies the turn as a person's for any other
 *    guard.
 *
 * The ledger is one session-scoped document (`ExchangesDoc`), not one per bot: an
 * exchange spans two bots, and a chat reset on either side must not erase a
 * reservation that is still being reconciled.  It holds one immutable record per
 * exchange — sender and recipient, the root human input, the payload, the
 * deterministic request id and a forward-only state — so a delivery is admitted
 * exactly once even across a crash, and the recipient's connector turn can be
 * verified from durable state.
 *
 * Durability follows routines.ts's patterns, not its scheduler: reserve in one
 * commit before anything is submitted, keyed by the tool invocation, so a
 * replayed call after a crash finds the same exchange and request id; submit
 * with that request id, which pi-durable deduplicates; and recover a reservation
 * that has no input at startup by resubmitting the same payload.  Nothing here
 * is a task: the sender's turn is the only context a send needs.
 *
 * The ledger is bounded, the history it renders is not lost with it: an exchange
 * that is over is pruned once the ledger outgrows `MAX_KEPT_EXCHANGES`, but the few
 * things its items need first — whose chat shows them, which exchange and kind they
 * are, the other bot, where in the transcript they sit — are copied into the
 * document's archive, so an old request, reply, send or status keeps rendering
 * exactly as it did.  Bodies are read back from those transcript entries; only an
 * item with no entry carries its own text.  The archive is bounded too, so nothing
 * grows for ever, and identity stays ledger-backed: a bot is named by its recorded
 * id, never by parsing what an entry says.
 *
 * A send is the one item placed by the sender's own transcript rather than by an
 * input pi-durable placed: its anchor is the assistant entry whose tool call made it
 * (`ExchangeRecord.callEntryId`), which pi-durable appends in the commit that creates
 * the tool task — so it is durable before the tool runs, and the item can be emitted
 * already anchored and keep its place for life.  That entry is named on the
 * exchange when it is reserved, read from the sending tool task's own input: a chat's
 * items are re-read on every history call and every event, so looking the call up in
 * the transcript instead would walk a whole long chat on the Session's mutation line
 * each time.  A record written before that field existed is the one exception, and its
 * sender's chat is the one chat that ever scans for it (see `legacyAnchorOf`).
 *
 * Forwarding is a second half of the same record, never an event
 * callback: `message.completed` is not a durable log of final answers (tool-use
 * narration also produces assistant messages), so B's turn is read from its
 * delivery submission's answer entry — the one pi-durable settled the input
 * with — exactly as routines.ts judges a run.  A visible answer becomes an
 * immutable report payload persisted in the exchange record in the same commit
 * that settles the delivery, and only then is it submitted to A under its own
 * deterministic request id (`BOT_REPLY_REQUEST_PREFIX`).  Admission and
 * settlement of that report are tracked separately from B's completion, so a
 * crash between any two steps re-reads what is already durable instead of
 * admitting anything twice: one delivery admission and one report admission per
 * exchange.
 *
 * A stop is the one ending nobody can infer from pi-durable: its abort settles an
 * input with the same `aborted` reason a chat reset does, and a watcher event can
 * record that before `bots.stop` gets to.  So `bots.stop` writes its intent into
 * the exchange record *before* it aborts anything, and the paths that meet a
 * withdrawn input — the outcome, the deadline, an admission — read it: a
 * withdrawal the stop caused ends as `stopped`, and the deadline only ever
 * claims a delivery this sweep withdrew itself.
 *
 * Every other ending tells A what happened instead of forwarding an answer:
 * `quiet` (B's final answer was NO_REPLY or had no visible text), `failed` (B's
 * run failed), `stopped` (`bots.stop` on B aborted its work and its queued
 * inputs) and `expired` (a delivery still queued at its deadline, withdrawn with
 * `Submission.abort`).  Each writes a short notice built only from fixed text
 * and B's name — never a provider or connector error — and submits it exactly
 * like an answer, so A is told once whichever way the exchange ends.
 *
 * Reconciliation is what settles exchanges, and it is idempotent by
 * construction: states move forward only, a submission is always found by its
 * request id before anything is submitted again, and the report payload is
 * written at most once.  It runs at startup (`recover()`), on every watcher
 * event (`noteSubmission()` for one record, `reconcile()` on a resync or
 * overflow), on `bots.stop` (`noteStop()`), and on this module's own sweep timer
 * — its own timer, because pi-durable leaves an inbox item waiting after a failed
 * run and nothing else would notice the deadline.  Two things are deliberately
 * *not* cascades: stopping A never cancels B, so B's delivery is untouched; and
 * stopping A settles a relay that was already waiting on it rather than letting
 * a later reconciliation submit it again.
 */

import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Context, Draft } from "@earendil-works/chord";
import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import type {
  ConversationId,
  EntryId,
  EntryRecord,
  Harness,
  SubmissionId,
  SubmissionRecord,
  TaskId,
  ToolExecutionApi,
  ToolExecutionResult,
  ToolRegistration,
  Tx,
} from "@earendil-works/pi-durable";
import { findRosterBotByName } from "./bot-discovery.js";
import { describeError } from "./describe-error.js";
import {
  BOT_MESSAGE_REQUEST_PREFIX,
  BOT_REPLY_REQUEST_PREFIX,
  HYDRA_MARKER_PREFIX,
} from "./markers.js";
import type { BotMessageInfo } from "./protocol.js";
import { NO_REPLY } from "./system-prompt.js";
import { latestHumanTurn, latestTurn } from "./user-input.js";
export * from "./bot-messages-model.js";
import {
  BOT_MESSAGING_EXTENSION_NAME,
  MESSAGE_BOT_TOOL_NAME,
  MAX_BOT_MESSAGE_CHARS,
  MAX_REPORT_CHARS,
  MAX_UNANSWERED_EXCHANGES,
  MAX_EXCHANGES_PER_HUMAN_INPUT,
  EXCHANGE_DEADLINE_MS,
  BOT_MESSAGE_SWEEP_INTERVAL_MS,
  MAX_KEPT_EXCHANGES,
  MAX_ARCHIVED_ITEMS,
  oneLine,
  botMessageText,
  userTextOf,
  botReplyText,
  botNoticeText,
  cutAnswer,
  type BotNameLookup,
  relayFailedText,
  markerBody,
  type ExchangeReason,
  failedReason,
  type ExchangeState,
  EXCHANGE_STATE_ORDER,
  stateRank,
  isExchangeSettled,
  isExchangeUnanswered,
  isExchangeComplete,
  isReportOpen,
  canTransition,
  type ExchangeReport,
  type ExchangeRecord,
  type ArchivedBotItem,
  type ArchivedEnding,
  type ExchangesDocValue,
  ExchangesDoc,
  type BotMessageHost,
  type BotMessagingExtension,
  type SendExchangeInput,
  type SendExchangeResult,
  type ExchangeServiceOptions,
  type ExchangeSeams,
  clone,
  cleanMessage,
} from "./bot-messages-model.js";

// ─── Service ──────────────────────────────────────────────────────────────────

/**
 * Owns the exchange ledger, the delivery and the forwarding.
 *
 * Every reservation is one commit that rereads the ledger inside the
 * transaction: the two caps, the id allocation and the new record therefore see
 * the same state, so parallel `message_bot` calls in one tool round cannot both
 * squeeze past a cap.  Delivery happens after that commit and records itself in
 * a second one; the request id is fixed by the reservation, so a repeat never
 * admits a second input.
 *
 * The other half of an exchange — B's outcome, the immutable report payload, the
 * report's admission and its settlement — is only ever derived from durable
 * state (`#reconcileDelivery`, `#expireDelivery`, `#reconcileReport`), so every
 * trigger can run it again: startup recovery, a watcher event, `bots.stop` and
 * this service's own sweep.  Running any of them twice changes nothing, which is
 * what makes a crash at any boundary recoverable instead of guessable.
 */
export class ExchangeService {
  readonly #now: () => number;
  readonly #maxUnanswered: number;
  readonly #maxPerInput: number;
  readonly #maxMessageChars: number;
  readonly #maxReportChars: number;
  readonly #deadlineMs: number;
  readonly #sweepIntervalMs: number;
  readonly #maxKept: number;
  readonly #seams: ExchangeSeams | undefined;
  #harness: Harness | undefined;
  /** Set by `recover()`: before it, nothing may submit (the daemon has not resumed yet). */
  #started = false;
  /** Set by `stop()`: no more sweeps, ever. */
  #stopped = false;
  /** The one sweep timer: one ledger, so one deadline to wait for. */
  #timer: ReturnType<typeof setTimeout> | undefined;
  /** Serializes reconciliations so two passes never do the same work at once. */
  #queue: Promise<unknown> = Promise.resolve();

  constructor(options: ExchangeServiceOptions = {}) {
    this.#now = options.now ?? Date.now;
    this.#maxUnanswered = options.maxUnanswered ?? MAX_UNANSWERED_EXCHANGES;
    this.#maxPerInput = options.maxPerInput ?? MAX_EXCHANGES_PER_HUMAN_INPUT;
    this.#maxMessageChars = options.maxMessageChars ?? MAX_BOT_MESSAGE_CHARS;
    this.#maxReportChars = options.maxReportChars ?? MAX_REPORT_CHARS;
    this.#deadlineMs = options.deadlineMs ?? EXCHANGE_DEADLINE_MS;
    this.#sweepIntervalMs = options.sweepIntervalMs ?? BOT_MESSAGE_SWEEP_INTERVAL_MS;
    this.#maxKept = options.maxKept ?? MAX_KEPT_EXCHANGES;
    this.#seams = options.seams;
  }

  setHarness(harness: Harness): void {
    this.#harness = harness;
  }

  /**
   * Stop sweeping.  `DaemonCore.close()` calls this before the harness closes:
   * a sweep that was already due must not read a closed Session.
   */
  stop(): void {
    this.#stopped = true;
    this.#cancelSweep();
  }

  /** Unanswered exchanges one bot may have; the tool states it. */
  get maxUnanswered(): number {
    return this.#maxUnanswered;
  }

  /** Sends one human input allows; the tool states it. */
  get maxPerInput(): number {
    return this.#maxPerInput;
  }

  /** Longest message a bot may send; the tool states it and enforces it. */
  get maxMessageChars(): number {
    return this.#maxMessageChars;
  }

  /**
   * Reserve the exchange and deliver it, in that order.
   *
   * Refusals are returns, never throws: the caps and a recipient that is gone are
   * ordinary answers to the model.  A replayed call — same sender, same tool
   * task — finds the exchange the first attempt recorded and submits nothing
   * new, so a crash anywhere leaves exactly one exchange and one input.
   */
  async send(input: SendExchangeInput): Promise<SendExchangeResult> {
    const reserved = await this.#reserve(input);
    if (!reserved.ok) return reserved;

    const exchange = reserved.exchange;
    // Already delivered by an earlier attempt: report it, admit nothing.
    if (exchange.state !== "reserved") {
      return { ok: true, exchange, replay: true };
    }

    await this.#seams?.beforeSubmit?.({ exchangeId: exchange.id, requestId: exchange.requestId });

    const conv = await this.#harness!.conversation(input.recipient.id, BACKGROUND_CONTEXT);
    if (!conv) {
      // Nothing can be forwarded either: the send was refused in the sender's
      // own turn, so the tool's error is all the sender is told.
      await this.#move(exchange.id, "failed", { reason: "unreachable" });
      return {
        ok: false,
        message: `Couldn't deliver that: "${input.recipient.name}" has no chat in this daemon.`,
      };
    }

    let submissionId: number;
    try {
      const submission = await conv.submit(
        {
          type: "input",
          content: exchange.deliveryText,
          requestId: exchange.requestId,
          // A delivery waits its turn: it never joins a run the user started.
          whenBusy: "followUp",
        },
        BACKGROUND_CONTEXT,
      );
      submissionId = Number(submission.id);
    } catch (error) {
      // Nothing was admitted (a Storage failure closes the daemon anyway), so the
      // exchange can never be delivered: settle it rather than let it hold a slot.
      await this.#move(exchange.id, "failed", { reason: "unreachable" }).catch(() => undefined);
      throw error;
    }

    await this.#seams?.afterSubmit?.({ exchangeId: exchange.id, requestId: exchange.requestId });
    await this.#move(exchange.id, "submitted", { submissionId });
    // The delivery has a deadline now: the sweep is what withdraws it if the
    // recipient's chat never reaches it.
    await this.#armSweep();
    return {
      ok: true,
      exchange: { ...exchange, state: "submitted", submissionId, submittedAt: this.#now() },
      replay: reserved.replay,
    };
  }

  /**
   * Startup recovery, before anything else may run: settle everything a crash
   * left behind, then admit what was never admitted.
   *
   * Reconciliation first, because a crash can leave any step of an exchange
   * unrecorded even though its input is durable: a delivery answered, a report
   * persisted, a report admitted.  All of those are found by their request id and
   * recorded, and only then is a reservation that has no input at all submitted
   * again with the same request id — or expired, if its deadline has passed while
   * the daemon was not running.  A failure here leaves the exchange as it was for
   * the next start: nothing was admitted, and guessing would cost the sender its
   * slot for good.
   */
  async recover(): Promise<void> {
    if (this.#harness === undefined) return;
    this.#started = true;
    await this.reconcile();
    await this.#admitReservations();
    await this.reconcile();
  }

  /**
   * Bring every exchange up to date with pi-durable, then arm the sweep.
   *
   * Events are not a durable replay log: a restart, a watcher overflow and an
   * input pi-durable left waiting after a failed run all leave exchanges whose
   * submission moved on without their record.  So every pass re-derives each
   * unresolved exchange from its stored submissions — delivery first, then the
   * queued-only deadline, then the report — and submits nothing that is already
   * admitted.  Idempotent by construction, so it can be called from anywhere.
   */
  async reconcile(): Promise<void> {
    if (!this.#started || this.#stopped || this.#harness === undefined) return;
    await this.#enqueue(async () => {
      const doc = await this.#harness!.snapshot(ExchangesDoc, BACKGROUND_CONTEXT);
      const ids = Object.keys(doc?.exchanges ?? {}).sort((a, b) => Number(a) - Number(b));
      for (const id of ids) {
        await this.#reconcileDelivery(id);
        await this.#expireDelivery(id);
        await this.#reconcileReport(id);
      }
      await this.#armSweep();
    });
  }

  /**
   * Follow one committed submission record, forward only.
   *
   * A delivery's record settles the recipient's side of its exchange; a report's
   * record settles the sender's.  Called by the bot watcher inside pi-durable's
   * event delivery, so it commits directly and never takes the reconciliation
   * queue: most records are a person's own turns and are rejected by their
   * request id alone.
   *
   * Answers the id of the exchange whose sender-side items may have changed — a
   * report that settled, so the caller can re-emit them — or undefined
   * when nothing a chat renders has moved.
   */
  async noteSubmission(
    convId: ConversationId,
    record: SubmissionRecord,
  ): Promise<string | undefined> {
    if (!this.#started || this.#stopped || this.#harness === undefined) return undefined;
    const requestId = record.requestId;
    if (requestId === undefined) return undefined;

    if (requestId.startsWith(BOT_MESSAGE_REQUEST_PREFIX)) {
      const exchange = await this.#findByRequestId(requestId);
      if (!exchange || exchange.recipientId !== String(convId)) return undefined;
      if (isExchangeSettled(exchange.state)) return undefined;
      await this.#recordDelivery(exchange.id, record);
      await this.#reconcileReport(exchange.id);
      await this.#armSweep();
      return undefined;
    }

    if (requestId.startsWith(BOT_REPLY_REQUEST_PREFIX)) {
      const exchange = await this.#findByRequestId(requestId);
      if (!exchange || exchange.senderId !== String(convId)) return undefined;
      if (exchange.state === "relayed" || exchange.state === "relay_failed") return undefined;
      if (record.status === "queued" || record.status === "placed") {
        if (exchange.state !== "reported" && canTransition(exchange.state, "reported")) {
          await this.#move(exchange.id, "reported", { submissionId: Number(record.id) });
        }
        await this.#armSweep();
        return undefined;
      }
      await this.#settleReport(exchange.id, record);
      await this.#armSweep();
      // The relay is over: a reply that could not be passed on now has its status
      // item too, so the sender's chat is re-read rather than left stale.
      return exchange.id;
    }

    return undefined;
  }

  /**
   * Record a `bots.stop` in the ledger, before it aborts anything.
   *
   * The abort is what ends a bot's run and withdraws its queued inputs, and every
   * watcher event that settlement produces arrives as an ordinary submission
   * change — pi-durable's `aborted` reason cannot tell a stop from a chat reset,
   * and a reconcile that runs first cannot tell a withdrawal from the deadline.
   * So the intent is durable before anything happens: the paths that meet a
   * withdrawn delivery attribute it here, and a report admission for a sender that
   * was just stopped refuses instead of admitting an input nobody will run.
   *
   * Written for the exchanges this stop can affect and no others: the stopped bot
   * as recipient with its side still open, and as sender with a report it has not
   * relayed yet.
   */
  async noteStopIntent(convId: ConversationId): Promise<void> {
    if (this.#harness === undefined) return;
    const id = String(convId);
    const now = this.#now();
    await this.#commit((_tx, doc) => {
      for (const exchange of Object.values(doc.exchanges)) {
        if (exchange.stop !== null) continue;
        if (exchange.recipientId === id && !isExchangeSettled(exchange.state)) {
          exchange.stop = { side: "recipient", at: now };
          continue;
        }
        const open = stateRank(exchange.state) < EXCHANGE_STATE_ORDER.relayed;
        if (exchange.senderId === id && exchange.report !== null && open) {
          exchange.stop = { side: "sender", at: now };
        }
      }
    });
  }

  /**
   * Settle every exchange a `bots.stop` was holding, after its abort returned.
   *
   * The stopped bot as recipient: its delivery submission is read like any other
   * — an answer that arrived just before the stop is still forwarded, one the
   * stop withdrew becomes a notice.  The recorded intent decides that ending, not
   * the abort's reason, so an active run and a queued input both end as stopped.
   *
   * The stopped bot as sender: a report that was already persisted or admitted
   * can never be relayed now — the abort withdrew it, or it never left this
   * process — so it is settled here, and the forward-only states make sure no
   * later reconciliation submits it again.  A report the abort could not have seen,
   * because an admission raced it, is withdrawn while it is still queued: the
   * sender's chat must never run a relay this stop already settled.
   *
   * Nothing else is touched: stopping the sender never cancels the recipient's
   * work (gnosis qubpun: no stop-cascade), so an exchange still waiting on the
   * recipient stays exactly as it was.
   */
  async noteStop(convId: ConversationId): Promise<void> {
    if (this.#harness === undefined) return;
    const id = String(convId);
    const doc = await this.#harness.snapshot(ExchangesDoc, BACKGROUND_CONTEXT);
    const exchanges = Object.values(doc?.exchanges ?? {});

    for (const exchange of exchanges) {
      if (exchange.recipientId !== id || isExchangeSettled(exchange.state)) continue;
      let submission = await this.#submissionByRequest(convId, exchange.requestId);
      if (submission === undefined) continue;
      if (submission.status === "queued") {
        // Defensive: `Conversation.abort()` withdraws queued inputs, so this is
        // only reachable if one survived it.  Withdraw it, then judge the record.
        await this.#harness
          .abortSubmission(submission.id, BACKGROUND_CONTEXT, convId)
          .catch(() => undefined);
        submission = await this.#submissionByRequest(convId, exchange.requestId);
        if (submission === undefined || submission.status === "queued") continue;
      }
      if (submission.status === "done") {
        await this.#recordDelivery(exchange.id, submission);
        await this.#reconcileReport(exchange.id);
        continue;
      }
      // Placed and not settled yet: the abort's own settlement is still arriving,
      // and `reconcile()` below reads it once it has.
      if (submission.status === "placed") continue;
      // The intent was durable before the abort, so this ending is the stop's —
      // whether the run was active when it landed or its input was still queued.
      const stopped = exchange.stop?.side === "recipient" || submission.reason === "aborted";
      await this.#settleNotice(
        exchange.id,
        stopped ? "stopped" : "failed",
        stopped ? "stopped" : failedReason(submission.reason),
      );
      await this.#reconcileReport(exchange.id);
    }

    for (const exchange of exchanges) {
      if (exchange.senderId !== id || exchange.report === null) continue;
      if (stateRank(exchange.state) >= EXCHANGE_STATE_ORDER.relayed) {
        await this.#attributeStop(exchange.id);
        continue;
      }
      const submission = await this.#submissionByRequest(convId, exchange.report.requestId);
      if (submission !== undefined && submission.status === "done") {
        // The relay had already run: record that, never report a failure for it.
        await this.#settleReport(exchange.id, submission);
        continue;
      }
      // Admitted after the abort, by an admission this stop raced: withdraw it
      // while it is still queued, so the stopped sender never runs the turn.
      if (submission !== undefined && !wasPlaced(submission)) {
        await this.#harness!
          .abortSubmission(submission.id, BACKGROUND_CONTEXT, convId)
          .catch(() => undefined);
      }
      await this.#move(exchange.id, "relay_failed", {
        reason: "sender_stopped",
        ...(submission === undefined ? {} : { submissionId: Number(submission.id) }),
      });
      await this.#attributeStop(exchange.id);
    }

    await this.reconcile();
  }

  /**
   * Every exchange the ledger still keeps, oldest first.  The tests assert against
   * it directly; the protocol's items are built from it and from the archive of
   * pruned exchanges (`itemsFor`).  `report` is the immutable payload the sender
   * was (or will be) told.
   */
  async list(): Promise<ExchangeRecord[]> {
    const doc = await this.#harness!.snapshot(ExchangesDoc, BACKGROUND_CONTEXT);
    return Object.values(doc?.exchanges ?? {})
      .slice()
      .sort((a, b) => Number(a.id) - Number(b.id))
      .map(clone);
  }

  /**
   * The bot-to-bot items one bot's chat shows, oldest first.
   *
   * Built from the ledger alone, and matched to the transcript by submission: an
   * item exists once the input it renders has a durable entry, so history and live
   * events show the same thing and a refetch can never invent or lose one.  A
   * person's message is never an item, whatever its text says — the entry that
   * carries this chat's delivery or report is the only thing that matches.
   *
   * Exchanges the ledger has already pruned are read from its archive first: they
   * are older than every record still kept, and their items must keep rendering
   * exactly as they did before the record went.
   *
   * `nameOf` supplies the other bot's current name; the name recorded in the
   * ledger is the fallback, for a bot that no longer exists.
   */
  async itemsFor(convId: ConversationId, nameOf: BotNameLookup): Promise<BotMessageInfo[]> {
    if (this.#harness === undefined) return [];
    const botId = String(convId);
    const doc = await this.#harness.snapshot(ExchangesDoc, BACKGROUND_CONTEXT);
    const exchanges = Object.values(doc?.exchanges ?? {}).sort(
      (a, b) => Number(a.id) - Number(b.id),
    );
    const archived = doc?.archived ?? [];
    if (exchanges.length === 0 && archived.length === 0) return [];

    return this.#harness.commit(async (tx) => {
      const items: BotMessageInfo[] = [];
      // Only a record written before the anchor existed needs this, and only for its
      // own chat: a send is placed by the entry it recorded, with no scan at all.
      const anchors = new CallAnchors(tx);
      for (const item of archived) {
        if (item.chatId !== botId) continue;
        const text = await archivedText(tx, item);
        if (text === undefined) continue;
        items.push(
          renderedItem({
            exchangeId: item.exchangeId,
            kind: item.kind,
            text,
            entryId: item.entryId,
            at: item.createdAt,
            other: { id: item.botId, name: item.botName },
            nameOf,
          }),
        );
      }
      for (const exchange of exchanges) {
        for (const spec of await itemSpecsOf(tx, exchange, anchors, botId)) {
          if (spec.chatId !== botId) continue;
          items.push(
            renderedItem({
              exchangeId: exchange.id,
              kind: spec.kind,
              text: spec.text,
              entryId: spec.entry?.id,
              at: spec.entry?.at ?? spec.at,
              other: spec.other,
              nameOf,
            }),
          );
        }
      }
      return items;
    }, BACKGROUND_CONTEXT);
  }

  // ── Reconciliation steps ───────────────────────────────────────────────────

  /** Record what the delivery submission says, if it has settled. */
  async #reconcileDelivery(id: string): Promise<void> {
    const exchange = await this.#read(id);
    if (!exchange || isExchangeSettled(exchange.state)) return;
    const submission = await this.#submissionByRequest(
      Number(exchange.recipientId) as ConversationId,
      exchange.requestId,
    );
    if (submission === undefined) return;
    await this.#move(id, "submitted", { submissionId: Number(submission.id) });
    await this.#recordDelivery(id, submission);
  }

  /**
   * Withdraw a delivery that is still queued at its deadline.
   *
   * Queued only: an input the recipient's chat already placed is work in
   * progress, and expiring it would report a failure for an answer that is still
   * coming.  `Submission.abort` is the atomic decision — "aborted" is this
   * sweep's own withdrawal, anything else means placement or settlement won the
   * race — and the state an expiry writes can never be followed by forwarding
   * that delivery's answer.
   *
   * Only *this* sweep's withdrawal is an expiry.  An input that settled without
   * being placed is one something else withdrew — a stop, a chat reset — and that
   * is never a deadline: the recorded stop intent decides whether it was a stop,
   * and anything else falls back to failed with the submission's own reason.
   */
  async #expireDelivery(id: string): Promise<void> {
    const exchange = await this.#read(id);
    if (!exchange || isExchangeSettled(exchange.state)) return;
    const recipientId = Number(exchange.recipientId) as ConversationId;
    const submission = await this.#submissionByRequest(recipientId, exchange.requestId);
    // Never admitted: the startup pass decides, because it is the only one that
    // can resubmit the payload.
    if (submission === undefined) return;
    // Placed or settled: the outcome path judges it.
    if (wasPlaced(submission)) return;
    if (submission.status !== "queued") {
      // Withdrawn by something other than this sweep, whatever the clock says.
      await this.#settleWithdrawn(id, submission);
      return;
    }
    if (this.#now() < exchange.deadline) return;
    const withdrawn = await this.#harness!.abortSubmission(
      submission.id,
      BACKGROUND_CONTEXT,
      recipientId,
    );
    const settledWithoutPlacement =
      withdrawn === "aborted" ||
      (await this.#settledWithoutPlacement(recipientId, exchange.requestId));
    if (!settledWithoutPlacement) return;
    // A stop recorded while this pass was deciding owns the ending, not the clock.
    const stopped = (await this.#read(id))?.stop?.side === "recipient";
    await this.#settleNotice(id, stopped ? "stopped" : "expired", stopped ? "stopped" : "expired");
    await this.#reconcileReport(id);
  }

  /**
   * Settle a delivery that ended without ever being placed, attributing it to the
   * recorded stop when there is one and to the submission's own reason otherwise.
   */
  async #settleWithdrawn(id: string, submission: SubmissionRecord): Promise<void> {
    const exchange = await this.#read(id);
    if (!exchange || isExchangeSettled(exchange.state)) return;
    const stopped = exchange.stop?.side === "recipient";
    await this.#settleNotice(
      id,
      stopped ? "stopped" : "failed",
      stopped ? "stopped" : failedReason(submission.reason ?? ""),
    );
    await this.#reconcileReport(id);
  }

  /**
   * Admit the report once its payload is durable, and settle it once its input is.
   *
   * The order is fixed by the record: the payload is written in the commit that
   * settles the delivery, so an exchange at rank 2 always has something to send
   * and one at rank 3 always has an input.  A submission found by the report's
   * request id is never submitted again — that is what makes a crash between
   * admission and its bookkeeping recoverable without a second reply.
   */
  async #reconcileReport(id: string): Promise<void> {
    const exchange = await this.#read(id);
    if (!exchange || exchange.report === null) return;
    if (exchange.state === "relayed" || exchange.state === "relay_failed") return;
    const senderId = Number(exchange.senderId) as ConversationId;
    const submission = await this.#submissionByRequest(senderId, exchange.report.requestId);

    if (submission === undefined) {
      if (exchange.state !== "reported") await this.#admitReport(id);
      return;
    }
    if (exchange.state !== "reported") {
      if (!canTransition(exchange.state, "reported")) return;
      await this.#move(id, "reported", { submissionId: Number(submission.id) });
    }
    if (submission.status === "queued" || submission.status === "placed") return;
    await this.#settleReport(id, submission);
  }

  /**
   * Admit the recorded payload to the sender's chat, then record its admission.
   *
   * Admission is the one step that leaves this process before it is recorded, so
   * it is the one step a stop can race — and a relay admitted after the sender was
   * stopped is a turn the person cancelled coming back to life.  The fence is the
   * exchange's own record, read fresh at each end of the operation: the intent is
   * durable before the stop's abort runs, and the state is the stop's own verdict,
   * so the input is admitted only while no stop is recorded and the exchange is
   * still open.  A stop that lands in the window after that last check cannot be
   * prevented, only undone: the queued input is withdrawn here, and `noteStop`
   * withdraws it too, so the sender's chat never runs it.
   */
  async #admitReport(id: string): Promise<void> {
    const opening = await this.#read(id);
    if (!opening || opening.report === null || !isReportOpen(opening)) return;
    const report = opening.report;
    const conv = await this.#harness!.conversation(
      Number(opening.senderId) as ConversationId,
      BACKGROUND_CONTEXT,
    );
    if (!conv) {
      // The sender has no chat any more, so nothing can ever relay this: the
      // exchange still ends in a status the sender's chat can show.
      await this.#move(id, "relay_failed", { reason: "sender_gone" });
      return;
    }
    await this.#seams?.beforeReportSubmit?.({ exchangeId: id, requestId: report.requestId });
    // Whatever the wait above was, the ledger is what decides: a stop may have
    // settled this exchange while the sender's chat was being looked up.
    const current = await this.#read(id);
    if (!current || !isReportOpen(current)) return;
    let admitted: SubmissionId;
    try {
      const submission = await conv.submit(
        {
          type: "input",
          content: report.text,
          requestId: report.requestId,
          // The sender may be mid-reply; the report waits for its chat, and the
          // sender's turn on it is background for every consent guard.
          whenBusy: "followUp",
        },
        BACKGROUND_CONTEXT,
      );
      admitted = submission.id;
    } catch (error) {
      // Nothing was admitted, and the payload is already durable: the next sweep
      // retries with the same request id, so this can never become two replies.
      process.stderr.write(
        `[hydra-bot-messages] forwarding exchange ${id} failed (${describeError(error)})\n`,
      );
      return;
    }
    await this.#seams?.afterReportSubmit?.({ exchangeId: id, requestId: report.requestId });
    // A stop that landed in the last window already settled this exchange: the
    // input is still queued, so withdraw it rather than let the sender run it.
    const after = await this.#read(id);
    if (!after || !isReportOpen(after)) {
      await this.#harness!
        .abortSubmission(admitted, BACKGROUND_CONTEXT, Number(opening.senderId) as ConversationId)
        .catch(() => undefined);
      return;
    }
    await this.#move(id, "reported", { submissionId: Number(admitted) });
  }

  /**
   * Settle a report whose input is no longer queued: answered → relayed; anything
   * else (`unanswered`, for whatever reason) → relay_failed.  The reason is a
   * fixed code, never the upstream text a failed run's detail may hold.
   */
  async #settleReport(id: string, submission: SubmissionRecord): Promise<void> {
    const relayed = submission.status === "done";
    // `relayed` is exactly the `done` branch; the other settlement is `unanswered`,
    // which always carries its reason.
    const reason = submission.status === "unanswered" ? failedReason(submission.reason) : "";
    await this.#move(id, relayed ? "relayed" : "relay_failed", {
      submissionId: Number(submission.id),
      reason,
    });
  }

  // ── Internals ──────────────────────────────────────────────────────────────

  /** One commit on the ledger.  A session document is read and written through the Harness's own transaction, so a decision and its record cannot be split. */
  async #commit<T>(change: (tx: Tx, doc: Draft<ExchangesDocValue>) => T | Promise<T>): Promise<T> {
    return this.#harness!.commit(
      async (tx) => change(tx, await tx.doc(ExchangesDoc)),
      BACKGROUND_CONTEXT,
    );
  }

  /** One reconciliation at a time: a pass that is already queued runs after this one. */
  #enqueue<T>(run: () => Promise<T>): Promise<T> {
    const result = this.#queue.then(run, run);
    this.#queue = result.catch(() => undefined);
    return result;
  }

  /** The committed record of one exchange, copied: a snapshot's nodes are read-only views. */
  async #read(id: string): Promise<ExchangeRecord | undefined> {
    const doc = await this.#harness!.snapshot(ExchangesDoc, BACKGROUND_CONTEXT);
    const record = doc?.exchanges[id];
    return record === undefined ? undefined : clone(record);
  }

  /** The exchange one of whose two request ids this is, if the ledger still has it. */
  async #findByRequestId(requestId: string): Promise<ExchangeRecord | undefined> {
    const doc = await this.#harness!.snapshot(ExchangesDoc, BACKGROUND_CONTEXT);
    const found = Object.values(doc?.exchanges ?? {}).find(
      (exchange) => exchange.requestId === requestId || exchange.report?.requestId === requestId,
    );
    return found === undefined ? undefined : clone(found);
  }

  /** The committed submission record of one request id, or undefined when nothing was admitted. */
  async #submissionByRequest(
    convId: ConversationId,
    requestId: string,
  ): Promise<SubmissionRecord | undefined> {
    return this.#harness!.commit(
      async (tx) => tx.submissionByRequest(convId, requestId),
      BACKGROUND_CONTEXT,
    );
  }

  /** Whether a request pi-durable settled was never placed, so its work can never happen. */
  async #settledWithoutPlacement(convId: ConversationId, requestId: string): Promise<boolean> {
    const settled = await this.#submissionByRequest(convId, requestId);
    return settled !== undefined && !wasPlaced(settled);
  }

  /** Reserve one exchange, or refuse it against the caps, in a single commit. */
  async #reserve(input: SendExchangeInput): Promise<SendExchangeResult> {
    const senderId = String(input.senderId);
    return this.#commit(async (tx, doc) => {
      const existing = findExchange(doc, senderId, input.taskId);
      // A replay of the same tool invocation: never a second exchange.
      if (existing) return { ok: true as const, exchange: clone(existing), replay: true };

      const mine = Object.values(doc.exchanges).filter(
        (exchange) => exchange.senderId === senderId,
      );
      // Per human input first: with every other limit at its production value the
      // two coincide, and "you have already sent three in this turn" is the more
      // useful sentence when they do.
      const thisInput = mine.filter((exchange) => exchange.rootInputId === input.rootInputId);
      if (thisInput.length >= this.#maxPerInput) {
        return {
          ok: false as const,
          message:
            `You've already sent ${this.#maxPerInput} messages in this turn, which is the limit. ` +
            "Send another in the user's next message.",
        };
      }
      // Only an unanswered exchange holds a slot: one that has settled frees it,
      // whether its report has reached the sender yet or not.
      const unanswered = mine.filter((exchange) => isExchangeUnanswered(exchange.state));
      if (unanswered.length >= this.#maxUnanswered) {
        return {
          ok: false as const,
          message:
            `You already have ${this.#maxUnanswered} messages waiting for a reply, which is the limit. ` +
            "Wait for one to come back before sending another.",
        };
      }

      const id = String(doc.nextId);
      doc.nextId = doc.nextId + 1;
      const now = this.#now();
      const callEntryId = await callEntryOf(tx, input);
      const record: ExchangeRecord = {
        id,
        senderId,
        senderName: input.senderName,
        recipientId: String(input.recipient.id),
        recipientName: input.recipient.name,
        rootInputId: input.rootInputId,
        taskId: input.taskId,
        callId: input.callId,
        ...(callEntryId === undefined ? {} : { callEntryId }),
        message: input.message,
        deliveryText: botMessageText(input.senderName, input.message),
        requestId: `${BOT_MESSAGE_REQUEST_PREFIX}${id}`,
        createdAt: now,
        deadline: now + this.#deadlineMs,
        state: "reserved",
        submissionId: 0,
        submittedAt: 0,
        settledAt: 0,
        finishedAt: 0,
        reason: "",
        report: null,
        stop: null,
      };
      doc.exchanges[id] = record;
      await trimExchanges(tx, doc, this.#maxKept);
      return { ok: true as const, exchange: clone(record), replay: false };
    });
  }

  /**
   * Settle an exchange whose recipient's side ended without an answer, writing
   * the notice the sender gets in the same commit.
   *
   * The outcome and its payload are one write, exactly as they are on the answer
   * path: there is never a settled exchange without a report, so a crash between
   * the two can never lose the notice or send it twice.
   */
  async #settleNotice(id: string, state: ExchangeState, reason: ExchangeReason): Promise<void> {
    const now = this.#now();
    await this.#commit((_tx, doc) => {
      const exchange = doc.exchanges[id];
      if (!exchange) return;
      if (!canTransition(exchange.state, state)) return;
      exchange.state = state;
      exchange.reason = reason;
      exchange.settledAt = now;
      exchange.report = buildNotice(exchange, reason, now);
    });
  }

  /**
   * Attribute a relay that was withdrawn while its sender was being stopped.
   *
   * The abort settles the queued report `unanswered`, and the watcher may record
   * that as a `relay_failed` before `noteStop` runs; pi-durable's word for it is
   * `aborted`.  The stop is the one caller that knows who withdrew it, so it
   * refines the reason — the outcome itself is final either way, and is never
   * reopened.
   */
  async #attributeStop(id: string): Promise<void> {
    await this.#commit((_tx, doc) => {
      const exchange = doc.exchanges[id];
      if (!exchange || exchange.state !== "relay_failed") return;
      if (exchange.reason !== "aborted") return;
      exchange.reason = "sender_stopped";
    });
  }

  /**
   * Move one exchange forward and record whatever that step brings with it.
   *
   * A transition that is not forward is dropped rather than written: a late
   * reconciliation must never move a settled exchange back, turn an expiry into a
   * forwarded answer, or revive a relay the sender's stop already settled.
   * Every optional field is written only when the record does not have it yet, so
   * repeating a step changes nothing.
   */
  async #move(
    id: string,
    state: ExchangeState,
    options: { submissionId?: number; reason?: ExchangeReason } = {},
  ): Promise<boolean> {
    const now = this.#now();
    return this.#commit((_tx, doc) => {
      const exchange = doc.exchanges[id];
      if (!exchange) return false;
      if (!canTransition(exchange.state, state)) return false;
      exchange.state = state;
      if (state === "submitted") {
        if (options.submissionId !== undefined && exchange.submissionId === 0) {
          exchange.submissionId = options.submissionId;
        }
        if (exchange.submittedAt === 0) exchange.submittedAt = now;
      }
      if (
        options.submissionId !== undefined &&
        exchange.report !== null &&
        exchange.report.submissionId === 0 &&
        EXCHANGE_STATE_ORDER[state] >= EXCHANGE_STATE_ORDER.reported
      ) {
        exchange.report.submissionId = options.submissionId;
        exchange.report.submittedAt = now;
      }
      if (isExchangeSettled(state) && exchange.settledAt === 0) exchange.settledAt = now;
      if ((state === "relayed" || state === "relay_failed") && exchange.finishedAt === 0) {
        exchange.finishedAt = now;
      }
      // A reason is written once and never cleared: a later step of the same
      // exchange — its admission, its relay — must not erase why the recipient's
      // side ended, and every path that ends an exchange sets one.
      if (options.reason !== undefined && options.reason !== "") exchange.reason = options.reason;
      return true;
    });
  }

  /**
   * Record what a delivery submission says about its exchange: the outcome and,
   * in the same commit, the immutable report payload the sender will be told.
   *
   * The answer is the entry pi-durable settled the input with — never the last
   * message event, which a tool round's narration also produces.  A quiet result
   * is a real outcome, so it gets a report too, just a notice instead of text.
   */
  async #recordDelivery(id: string, submission: SubmissionRecord): Promise<void> {
    const answerId = submission.status === "done" ? submission.answer : undefined;
    await this.#seams?.beforeOutcome?.({ exchangeId: id, status: submission.status });
    const now = this.#now();
    const maxReportChars = this.#maxReportChars;
    await this.#commit(async (tx, doc) => {
      const exchange = doc.exchanges[id];
      if (!exchange || isExchangeSettled(exchange.state)) return;
      if (exchange.submissionId === 0) exchange.submissionId = Number(submission.id);
      const answer = answerId === undefined ? "" : answerText(await tx.entry(answerId));
      const recorded = deliveryOutcomeOf(submission, answer);
      if (recorded === undefined) return;
      const outcome = withStopIntent(exchange, submission, recorded);
      if (!canTransition(exchange.state, outcome.state)) return;
      exchange.state = outcome.state;
      exchange.reason = outcome.reason;
      exchange.settledAt = now;
      exchange.report = buildReport(exchange, outcome, answer, now, maxReportChars);
    });
  }

  /**
   * Admit the deliveries a crash recorded without an input — and expire the ones
   * whose deadline passed while the daemon was not running, because a message
   * nobody has started after an hour must not arrive as if it were new.
   */
  async #admitReservations(): Promise<void> {
    const doc = await this.#harness!.snapshot(ExchangesDoc, BACKGROUND_CONTEXT);
    const now = this.#now();
    for (const exchange of Object.values(doc?.exchanges ?? {})) {
      if (exchange.state !== "reserved") continue;
      const recipientId = Number(exchange.recipientId) as ConversationId;
      try {
        // The recipient was stopped before the crash: the stop was meant to end
        // its work, so this delivery must not arrive as new work now.
        if (exchange.stop?.side === "recipient") {
          await this.#settleNotice(exchange.id, "stopped", "stopped");
          await this.#reconcileReport(exchange.id);
          continue;
        }
        // Admitted by the attempt the crash interrupted: reconciliation above
        // has already recorded it, so there is nothing to submit.
        if ((await this.#submissionByRequest(recipientId, exchange.requestId)) !== undefined)
          continue;
        if (now >= exchange.deadline) {
          await this.#settleNotice(exchange.id, "expired", "expired");
          await this.#reconcileReport(exchange.id);
          continue;
        }
        const conv = await this.#harness!.conversation(recipientId, BACKGROUND_CONTEXT);
        if (!conv) {
          await this.#move(exchange.id, "failed", { reason: "unreachable" });
          continue;
        }
        const submission = await conv.submit(
          {
            type: "input",
            content: exchange.deliveryText,
            requestId: exchange.requestId,
            whenBusy: "followUp",
          },
          BACKGROUND_CONTEXT,
        );
        await this.#move(exchange.id, "submitted", { submissionId: Number(submission.id) });
      } catch (error) {
        process.stderr.write(
          `[hydra-bot-messages] recovering exchange ${exchange.id} failed (${describeError(error)})\n`,
        );
      }
    }
  }

  /**
   * Arm this module's sweep timer.
   *
   * Its own timer, deliberately: an input pi-durable left waiting after a failed
   * run has no other observer, and the deadline is the one thing no event will
   * ever announce.  It wakes at the earliest delivery deadline, or after one
   * interval when that comes first, and stops when no exchange is left with work
   * to do.  Not durable on purpose — a restart's `recover()` covers it, and this
   * never holds the process open.
   */
  async #armSweep(): Promise<void> {
    if (this.#stopped || this.#harness === undefined) return;
    const doc = await this.#harness
      .snapshot(ExchangesDoc, BACKGROUND_CONTEXT)
      .catch(() => undefined);
    let deadline: number | null = null;
    let pending = false;
    for (const exchange of Object.values(doc?.exchanges ?? {})) {
      if (isExchangeComplete(exchange.state, exchange.report)) continue;
      pending = true;
      // A settled exchange's deadline is spent: only a delivery that has not
      // started can expire.
      if (isExchangeSettled(exchange.state)) continue;
      if (deadline === null || exchange.deadline < deadline) deadline = exchange.deadline;
    }
    this.#cancelSweep();
    if (!pending) return;
    const remaining = deadline === null ? this.#sweepIntervalMs : deadline - this.#now();
    const delay =
      remaining <= 0 ? this.#sweepIntervalMs : Math.min(remaining, this.#sweepIntervalMs);
    const timer = setTimeout(() => {
      this.#timer = undefined;
      // A sweep that was already due when `stop()` ran must not read a closed
      // Session: nothing is left to settle once the daemon is shutting down.
      if (this.#stopped) return;
      void this.reconcile().catch((error: unknown) => {
        process.stderr.write(`[hydra-bot-messages] sweep failed (${describeError(error)})\n`);
      });
    }, delay);
    // Never hold the process open for a sweep.
    timer.unref();
    this.#timer = timer;
  }

  #cancelSweep(): void {
    if (this.#timer === undefined) return;
    clearTimeout(this.#timer);
    this.#timer = undefined;
  }
}

/**
 * The assistant entry this send's tool call was made in, read from the sending tool
 * task: pi-durable's `pi.tool` input names it (`{ kind: "model", assistant, callId }`,
 * see `createToolTask` in its generation round), and that entry is durable before the
 * tool runs.
 *
 * Read once, here, and recorded on the exchange — never looked for again on the
 * transcript, which a long chat would turn into a full walk of it on every read.
 *
 * Defensive about the shape: the dependency is pinned exactly, but a nested call, a
 * task migrated from an older version or a task this ledger did not come from must
 * leave the field out rather than place an item somewhere invented.  A record without
 * it is still placed, by `legacyAnchorOf`.
 */
async function callEntryOf(tx: Tx, input: SendExchangeInput): Promise<string | undefined> {
  // pi-durable's own task ids are numbers; anything else is not a tool task to read.
  const taskId = Number(input.taskId);
  if (!Number.isInteger(taskId) || taskId <= 0) return undefined;
  const task = await tx.task(taskId as TaskId);
  const taskInput = task?.input as
    | { kind?: unknown; assistant?: unknown; callId?: unknown }
    | undefined;
  // A model-issued call is the only shape whose entry is a place in this chat, and
  // the call id must be this call's, so an unrelated task cannot answer for it.
  if (taskInput === undefined || taskInput.kind !== "model") return undefined;
  if (taskInput.callId !== input.callId) return undefined;
  const assistant = taskInput.assistant;
  return typeof assistant === "number" ? String(assistant) : undefined;
}

/**
 * The exchange an earlier attempt at this tool call recorded, if there is one.
 *
 * Keyed on the tool task's id, never on the provider's call id: the provider
 * supplies that one and pi-durable does not enforce its uniqueness, so a reused
 * value would silently return an unrelated exchange and drop the new message.
 */
function findExchange(
  doc: ExchangesDocValue,
  senderId: string,
  taskId: string,
): ExchangeRecord | undefined {
  return Object.values(doc.exchanges).find(
    (exchange) => exchange.senderId === senderId && exchange.taskId === taskId,
  );
}

/**
 * Keep the ledger bounded: drop the oldest exchanges that are complete, never one
 * that still needs anything.  An unanswered exchange is a cap slot, one with a
 * report that is not relayed yet still needs a submission or a status, and the
 * record itself is what recognises a delivery turn and counts a turn's sends.
 *
 * What such an exchange's chats showed is copied into the archive first
 * (`ArchivedBotItem`), so pruning loses no history: only the record, with the
 * payload and turn bookkeeping nothing needs once the exchange is over.  The
 * archive is bounded too, oldest items first, so the document cannot grow for ever.
 */
async function trimExchanges(
  tx: Tx,
  doc: Draft<ExchangesDocValue>,
  maxKept: number,
): Promise<void> {
  const ids = Object.keys(doc.exchanges);
  if (ids.length <= maxKept) return;
  const complete = Object.values(doc.exchanges)
    .filter((exchange) => isExchangeComplete(exchange.state, exchange.report))
    .sort((a, b) => Number(a.id) - Number(b.id));
  // The calls each chat made, read once: a pruned send is placed by the entry its
  // call sits at, exactly as a live one is.
  const anchors = new CallAnchors(tx);
  for (const exchange of complete) {
    if (Object.keys(doc.exchanges).length <= maxKept) break;
    // A draft's nodes stop being readable once the commit settles, so the record is
    // read through a copy while its items are written out.
    const record = clone(exchange) as ExchangeRecord;
    for (const spec of await itemSpecsOf(tx, record, anchors, undefined)) {
      doc.archived.push(archivedItem(record.id, spec));
    }
    delete doc.exchanges[record.id];
  }
  if (doc.archived.length > MAX_ARCHIVED_ITEMS) {
    doc.archived.splice(0, doc.archived.length - MAX_ARCHIVED_ITEMS);
  }
}

/**
 * What a pruned exchange's item still needs to render, in the archive's shape.
 *
 * Two things and no more: where it sits (the transcript entry it renders, or the time
 * it happened when it has none) and, for an item whose entry cannot supply its text, a
 * ledger-backed way to get it back — a failed relay's ending, or the fixed text of a
 * status.  A request's, a reply's or a send's body is left out on purpose: its entry
 * holds it, and the entry outlives the record.  A send also keeps its call id, so the
 * entry can tell its call from another one made in the same response.
 */
function archivedItem(exchangeId: string, spec: ItemSpec): ArchivedBotItem {
  const item: ArchivedBotItem = {
    chatId: spec.chatId,
    exchangeId,
    kind: spec.kind,
    botId: spec.other.id,
    botName: spec.other.name,
    createdAt: spec.entry?.at ?? spec.at,
    ...(spec.entry === undefined ? {} : { entryId: spec.entry.id }),
    ...(spec.callId === undefined ? {} : { callId: spec.callId }),
  };
  if (spec.ending !== undefined) return { ...item, ending: spec.ending };
  if (spec.kind === "status" || spec.entry === undefined) return { ...item, text: spec.text };
  return item;
}

/**
 * Whether pi-durable placed this input in the transcript.
 *
 * Placement is durable evidence that the recipient's turn really ran: an input
 * withdrawn while still queued (`Submission.abort`, a chat reset) settles
 * `unanswered` with no entry, so it can never have been answered.  The stop and
 * expiry paths decide what that means; the submission alone does not say why.
 */
function wasPlaced(record: SubmissionRecord): boolean {
  return record.status === "placed" || record.status === "done" || record.entry !== undefined;
}

/** The visible text of the entry that answered an input. */
function answerText(entry: EntryRecord | undefined): string {
  const message = entry?.model?.[0];
  if (message === undefined || message.role !== "assistant") return "";
  const blocks: string[] = [];
  for (const block of message.content) {
    if (block.type === "text") blocks.push(block.text);
  }
  return blocks.join("");
}

/** What one delivery submission says about its exchange, before it is recorded. */
type DeliveryOutcome = { state: ExchangeState; reason: ExchangeReason };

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
function deliveryOutcomeOf(record: SubmissionRecord, answer: string): DeliveryOutcome | undefined {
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
function withStopIntent(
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
function buildReport(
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
function buildNotice(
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

// ─── The items a chat shows ──────────────────────────────────────────────────

/** One item an exchange renders, before the other bot's current name is looked up. */
type ItemSpec = {
  /** The bot whose chat shows it. */
  chatId: string;
  kind: BotMessageInfo["botMessage"]["kind"];
  /** The other bot: the sender of a request, the recipient of a reply or status. */
  other: { id: string; name: string };
  /**
   * The durable entry it renders: the input it was placed as, or — for a send —
   * the assistant entry whose tool call made it.
   */
  entry: { id: string; at: number } | undefined;
  /** The body, already without the marker line. */
  text: string;
  /** When it happened, for an item that has no entry to take its time from. */
  at: number;
  /** The ending this item's line is generated from, when it is not the report's body. */
  ending?: ArchivedEnding;
  /**
   * The provider's call id of the `message_bot` call a send renders: kept in the
   * archive so a pruned send can find its own call — and so its message — in the
   * entry, which may carry two of them.  Never used as an identity.
   */
  callId?: string;
};

/**
 * Everything one exchange shows, in the order its two chats show it: what the
 * sender's chat shows of the call it made, the request the recipient received,
 * then — for the sender — the reply or notice that came back, and the status of a
 * relay that never ran.
 *
 * One description for both readers of the ledger: `itemsFor` renders these for a
 * chat — passing that chat, so only what it shows is resolved — and `trimExchanges`
 * copies them into the archive before the record goes, asking for every chat's.
 * An item missing here is shown nowhere, so pruning cannot lose one.
 */
async function itemSpecsOf(
  tx: Tx,
  exchange: ExchangeRecord,
  anchors: CallAnchors,
  forChat: string | undefined,
): Promise<ItemSpec[]> {
  const specs: ItemSpec[] = [];
  const report = exchange.report;
  const recipient = { id: exchange.recipientId, name: exchange.recipientName };

  // The send: what this chat asked for, at the assistant entry whose tool call made
  // it, so it sits after the text the bot wrote before the call and before anything
  // that came after it.  Only a send that really went somewhere shows: a refusal at
  // admission has no submission, and the tool's own error was the whole of it.
  // No anchor, no item either: an item with nothing to sit at would be placed by its
  // time and would move.
  //
  // `forChat` is the chat whose items are being built: a send belongs to the sender's
  // own chat, so that is the only chat whose read ever resolves its anchor (a record
  // written before `callEntryId` would otherwise scan its sender's transcript while
  // the recipient's chat is being rendered).  Undefined means every chat — pruning.
  const sent =
    wasSubmitted(exchange) && (forChat === undefined || forChat === exchange.senderId)
      ? await anchorOfCall(tx, exchange, anchors)
      : undefined;
  if (sent !== undefined) {
    specs.push({
      chatId: exchange.senderId,
      kind: "sent",
      other: recipient,
      entry: sent,
      text: exchange.message,
      at: exchange.createdAt,
      callId: exchange.callId,
    });
  }

  // The request: the marked input another bot delivered into this chat.
  const delivered = await entryOfRequest(
    tx,
    Number(exchange.recipientId) as ConversationId,
    exchange.requestId,
  );
  if (delivered !== undefined) {
    specs.push({
      chatId: exchange.recipientId,
      kind: "request",
      other: { id: exchange.senderId, name: exchange.senderName },
      entry: delivered,
      text: exchange.message,
      at: exchange.createdAt,
    });
  }
  if (report === null) return specs;

  // The reply, or the notice that there is none: the report's input here.
  const reported = await entryOfRequest(
    tx,
    Number(exchange.senderId) as ConversationId,
    report.requestId,
  );
  if (reported !== undefined) {
    specs.push({
      chatId: exchange.senderId,
      kind: report.kind === "answer" ? "reply" : "status",
      other: recipient,
      entry: reported,
      text: markerBody(report.text),
      at: report.createdAt,
    });
  }

  // A relay this bot never ran is one more status: the answer it could not pass
  // on stays visible, and the ending is said in one short line.  A notice already
  // says it, so it never gets a second item.
  if (exchange.state !== "relay_failed") return specs;
  const endedAt = exchange.finishedAt || exchange.settledAt || exchange.createdAt;
  if (report.kind === "answer") {
    if (reported === undefined) {
      // The relay was withdrawn or never admitted, so its answer never reached
      // this chat's transcript — but the report holds it durably, and the person
      // must still see what came back (qubpun 8).  Rendered as a reply of its own,
      // placed by the time the answer arrived, with its status after it.
      specs.push({
        chatId: exchange.senderId,
        kind: "reply",
        other: recipient,
        entry: undefined,
        text: markerBody(report.text),
        at: report.createdAt,
      });
    }
    specs.push({
      chatId: exchange.senderId,
      kind: "status",
      other: recipient,
      entry: reported,
      text: relayFailedText(exchange.recipientName),
      at: endedAt,
      ending: "relay_failed",
    });
  } else if (reported === undefined) {
    // The notice was never placed — the sender was stopped, or its chat was reset
    // — so the status is all this chat can show of the exchange.
    specs.push({
      chatId: exchange.senderId,
      kind: "status",
      other: recipient,
      entry: undefined,
      text: markerBody(report.text),
      at: endedAt,
    });
  }
  return specs;
}

/** One item as the app shows it: the shape both `bots.history` and `bot.messages` carry. */
function renderedItem(options: {
  exchangeId: string;
  kind: BotMessageInfo["botMessage"]["kind"];
  /** The body, already without the marker line. */
  text: string;
  /** The durable input entry it renders, when it has one. */
  entryId: string | undefined;
  /** When it happened, in ms. */
  at: number;
  /** The other bot: its id, and the name recorded in the ledger as the fallback. */
  other: { id: string; name: string };
  nameOf: BotNameLookup;
}): BotMessageInfo {
  const { exchangeId, kind, text, entryId, at, other, nameOf } = options;
  return {
    // One item per exchange side and kind: stable across a refetch, and never the
    // entry id — a reply and the status of the relay it never got share one entry.
    id: `exchange-${exchangeId}-${kind}`,
    role: "bot",
    text,
    createdAt: new Date(at).toISOString(),
    botMessage: {
      exchangeId,
      kind,
      botId: other.id,
      botName: nameOf(other.id) ?? other.name,
      ...(entryId === undefined ? {} : { entryId }),
    },
  };
}

/**
 * The body of an archived item, read from the transcript entry it was placed as:
 * the marker line stripped, character for character what the item showed while its
 * exchange was still in the ledger.  Undefined when the entry is gone with the chat
 * it lived in, so nothing can be shown for it.
 */
async function entryBody(tx: Tx, entryId: string): Promise<string | undefined> {
  const entry = await tx.entry(Number(entryId) as EntryId);
  if (entry === undefined) return undefined;
  const text = userTextOf(entry);
  return text === undefined ? undefined : markerBody(text);
}

/**
 * The message an archived send carried, read back from the call in the entry it is
 * anchored to.  This is why the archive keeps no body: the assistant entry the tool
 * call was made in outlives the record, and its own arguments hold the message.
 *
 * `callId` picks this send's call out of an entry that may carry two.  Trimmed as
 * the live item's text was, since a live send records the message after trimming.
 * Undefined when the entry is gone, or holds no such call any more.
 */
async function sentBody(tx: Tx, item: ArchivedBotItem): Promise<string | undefined> {
  if (item.entryId === undefined) return undefined;
  const entry = await tx.entry(Number(item.entryId) as EntryId);
  if (entry === undefined) return undefined;
  const calls = messageBotCallsOf(entry);
  if (calls.length === 0) return undefined;
  const call = item.callId === undefined ? calls[0] : calls.find((each) => each.id === item.callId);
  const message = call?.args["message"];
  return typeof message === "string" ? message.trim() : undefined;
}

/**
 * What one archived item says.
 *
 * A request's or a reply's body is the transcript entry it was placed as, marker
 * stripped, and a send's is its own call's message in the entry that made it.  A
 * status is never read from an entry: the entry it may share with a reply holds only
 * the answer, so a failed relay's line is rebuilt from its recorded ending with the
 * same fixed text the live path writes, and a notice's fixed text is the text the
 * archive kept.  Undefined when there is nothing left to show.
 */
async function archivedText(tx: Tx, item: ArchivedBotItem): Promise<string | undefined> {
  if (item.kind === "status") {
    return item.ending === "relay_failed" ? relayFailedText(item.botName) : item.text;
  }
  if (item.kind === "sent") {
    const body = await sentBody(tx, item);
    return body === undefined ? item.text : body;
  }
  if (item.text !== undefined) return item.text;
  if (item.entryId === undefined) return undefined;
  return entryBody(tx, item.entryId);
}

/**
 * The `message_bot` calls one entry's model message carries, with their arguments.
 * The only reading of a tool call this module does: a chat's own transcript is where
 * the position of each of its sends comes from.
 */
function messageBotCallsOf(
  entry: EntryRecord,
): Array<{ id: string; args: Record<string, unknown> }> {
  const message = entry.model?.[0] as { content?: unknown } | undefined;
  if (message === undefined || !Array.isArray(message.content)) return [];
  const calls: Array<{ id: string; args: Record<string, unknown> }> = [];
  for (const block of message.content as Array<Record<string, unknown>>) {
    if (block["type"] !== "toolCall" || block["name"] !== MESSAGE_BOT_TOOL_NAME) continue;
    const id = block["id"];
    if (typeof id !== "string") continue;
    const args = block["arguments"];
    calls.push({
      id,
      args: typeof args === "object" && args !== null ? (args as Record<string, unknown>) : {},
    });
  }
  return calls;
}

/**
 * Whether an exchange's delivery was really admitted, so the sender's message went
 * somewhere its chat may show.
 *
 * A reservation refused at that step — a recipient with no chat in this daemon, an
 * admission that threw — settles `failed` with no submission at all, and the tool's
 * error was everything the sender was told: the send's item must not claim it went.
 */
function wasSubmitted(exchange: ExchangeRecord): boolean {
  return exchange.submissionId !== 0 || exchange.submittedAt !== 0;
}

/** Where one `message_bot` call sits: the assistant entry that carried it, and its time. */
type CallAnchor = { id: string; at: number };

/** One call a scan of a chat found: its entry, and the time that entry carries if any. */
type ScannedCall = { id: string; at: number | undefined };

/**
 * One chat's `message_bot` calls and the assistant entries that carried them, read in
 * one pass and remembered for the rest of one read of the ledger.
 *
 * Only a record that has no `callEntryId` asks: every exchange this version reserves
 * names its entry, so this is the path a record written before that field existed
 * takes — and it is the only path that reads a whole chat's transcript to place an
 * item, which is why it is never taken for a chat that shows no send.
 */
class CallAnchors {
  readonly #tx: Tx;
  readonly #chats = new Map<string, Promise<Map<string, ScannedCall[]>>>();

  constructor(tx: Tx) {
    this.#tx = tx;
  }

  async of(chatId: string): Promise<Map<string, ScannedCall[]>> {
    let found = this.#chats.get(chatId);
    if (found === undefined) {
      found = scanCallAnchors(this.#tx, chatId);
      this.#chats.set(chatId, found);
    }
    return found;
  }
}

/** One chat's calls, newest entry first per call id (see `CallAnchors`). */
async function scanCallAnchors(tx: Tx, chatId: string): Promise<Map<string, ScannedCall[]>> {
  const anchors = new Map<string, ScannedCall[]>();
  let cursor: Parameters<Tx["scanEntries"]>[2];
  do {
    const page = await tx.scanEntries(
      { conversationId: Number(chatId) as ConversationId },
      50,
      cursor,
    );
    for (const entry of page.items) {
      const at = (entry.model?.[0] as { timestamp?: number } | undefined)?.timestamp;
      for (const call of messageBotCallsOf(entry)) {
        const list = anchors.get(call.id);
        if (list === undefined) anchors.set(call.id, [{ id: String(entry.id), at }]);
        else list.push({ id: String(entry.id), at });
      }
    }
    cursor = page.next;
  } while (cursor);
  return anchors;
}

/**
 * The entry one exchange's send is anchored to, and when it happened; undefined when
 * nothing places it (a send made by something other than the tool).
 *
 * The recorded `callEntryId` answers it with one entry read.  That entry's own
 * timestamp is the item's `createdAt`, exactly as an input entry gives a request or a
 * reply its own, and `exchange.createdAt` stands in where it carries none — never the
 * clock, so two reads of one item can never disagree.
 *
 * A record without the field is placed by `legacyAnchorOf` instead.  Nothing else ever
 * reads a transcript for this.
 */
async function anchorOfCall(
  tx: Tx,
  exchange: ExchangeRecord,
  legacy: CallAnchors,
): Promise<CallAnchor | undefined> {
  if (exchange.callEntryId === undefined) return legacyAnchorOf(exchange, legacy);
  const entry = await tx.entry(Number(exchange.callEntryId) as EntryId);
  const at = (entry?.model?.[0] as { timestamp?: number } | undefined)?.timestamp;
  return { id: exchange.callEntryId, at: at ?? exchange.createdAt };
}

/**
 * Where an exchange reserved before the anchor was recorded sits, found by scanning
 * its chat once per read: the assistant entry carrying a `message_bot` call with the
 * exchange's call id.  Undefined when that chat's transcript has no such call (a send
 * made by something other than the tool, or one whose chat was reset and re-created).
 *
 * The call id alone does not identify a call across a chat, so the time decides too:
 * the newest entry carrying that id that was appended no later than the send — the
 * entry always precedes it — or, when the clocks disagree, the oldest entry carrying
 * it, so a re-used id still places the item at a real call.  A missing timestamp falls
 * back to the send's own time rather than the clock, so the item cannot move.
 */
async function legacyAnchorOf(
  exchange: ExchangeRecord,
  anchors: CallAnchors,
): Promise<CallAnchor | undefined> {
  const found = (await anchors.of(exchange.senderId)).get(exchange.callId);
  if (found === undefined || found.length === 0) return undefined;
  const chosen =
    found.find((anchor) => anchor.at !== undefined && anchor.at <= exchange.createdAt) ??
    found[found.length - 1];
  return chosen === undefined ? undefined : { id: chosen.id, at: chosen.at ?? exchange.createdAt };
}

/**
 * The durable input entry one request id was placed as, with its timestamp.
 * Undefined while the input is only queued, or when it was withdrawn before it
 * reached the transcript and so has nothing to render.
 */
async function entryOfRequest(
  tx: Tx,
  convId: ConversationId,
  requestId: string,
): Promise<{ id: string; at: number } | undefined> {
  const submission = await tx.submissionByRequest(convId, requestId);
  const entryId = submission?.entry;
  if (entryId === undefined) return undefined;
  const entry = await tx.entry(entryId);
  const message = entry?.model?.[0] as { timestamp?: number } | undefined;
  return { id: String(entryId), at: message?.timestamp ?? Date.now() };
}

// ─── Connectors' one question ────────────────────────────────────────────────

/**
 * Whether this turn is a message another bot delivered, recorded in the ledger.
 *
 * Connector tools normally need a human message somewhere in the bot's own chat,
 * which a bot the user never chatted with does not have; a delivery is a request
 * that person started through another bot, so it is enough (qubpun).  The turn is
 * identified by its newest user entry and verified by its exact delivery text
 * against this bot's recorded exchanges — never by parsing the marker, and never
 * by trusting a name in it.  A routine run, a CI wake or the intro matches no
 * delivery and stays refused.
 *
 * Never throws: any read failure answers false, so a broken ledger closes
 * connectors rather than opening them.
 */
export async function isBotMessageDeliveryTurn(
  api: ToolExecutionApi,
  ctx: Context,
): Promise<boolean> {
  try {
    const doc = await api.snapshot(ExchangesDoc, ctx);
    if (!doc) return false;
    const turn = await latestTurn(api, ctx);
    const text = turn.entry === undefined ? undefined : userTextOf(turn.entry);
    if (text === undefined || !text.startsWith(HYDRA_MARKER_PREFIX)) return false;
    const recipientId = String(api.conversationId);
    return Object.values(doc.exchanges).some(
      (exchange) => exchange.recipientId === recipientId && exchange.deliveryText === text,
    );
  } catch {
    return false;
  }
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

/**
 * Refusal of a send in a turn nobody started: a turn started by another bot's
 * message or reply, a routine run, a CI wake or the intro.  It tells the bot to
 * say what it would ask, so the person can start it.
 */
export const BOT_MESSAGE_NOT_REQUESTED_TEXT =
  "Not sent: bots only message each other in a turn the user started. " +
  "Tell the user what you'd ask and which bot, so they can ask for it.";

/** Only reachable if a daemon ran an extension it never bound; refuses rather than guesses. */
const BOT_MESSAGE_UNAVAILABLE_TEXT = "Not available: bot messaging is not connected to the daemon.";

// ─── Tool ─────────────────────────────────────────────────────────────────────

/**
 * `message_bot`, reading the host at call time: it is bound after the tool
 * exists.
 *
 * The tool is replay-safe: an interrupted call is rerun after a restart and
 * finds the exchange its reservation recorded by its own tool task id, so a
 * crash cannot turn one tool call into two messages.  pi-durable deduplicates the input by
 * request id as well, so even the reserve/submit window is safe.
 */
function messagingTools(
  readHost: () => BotMessageHost | undefined,
  service: ExchangeService,
): ToolRegistration[] {
  const messageBot = defineTool({
    name: MESSAGE_BOT_TOOL_NAME,
    description:
      "Send one message to another bot. It receives it in its own chat and works on it there; " +
      "its answer comes back to this chat afterwards. " +
      "Only a turn the user started can send, you cannot message yourself, and the message is " +
      `1–${service.maxMessageChars} characters. ` +
      `At most ${service.maxUnanswered} messages can be waiting for a reply, and at most ` +
      `${service.maxPerInput} can be sent in one of the user's messages. ` +
      "Use the name list_bots shows.",
    parameters: {
      type: "object" as const,
      properties: {
        name: {
          type: "string" as const,
          description: "The other bot's name, as list_bots shows it.",
        },
        message: {
          type: "string" as const,
          description:
            "What to say or ask, in full: the other bot sees this and nothing else of this chat.",
        },
      },
      required: ["name", "message"],
    },

    replay: "safe",

    execute: async (rawArgs, api, ctx): Promise<ToolExecutionResult> => {
      const host = readHost();
      if (!host) return refusalText(BOT_MESSAGE_UNAVAILABLE_TEXT);

      // Only a turn a person started may send.  Fails closed: a scan error, no
      // user entry, a marker-prefixed input or a custom-kind one all refuse.
      let turn: { id: unknown } | undefined;
      try {
        turn = await latestHumanTurn(api, ctx);
      } catch {
        turn = undefined;
      }
      if (!turn) return refusalText(BOT_MESSAGE_NOT_REQUESTED_TEXT);

      const args = rawArgs as { name?: unknown; message?: unknown };
      const name = typeof args["name"] === "string" ? args["name"].trim() : "";
      if (name.length === 0) return errorText("say which bot to message.");

      // Resolved exactly as describe_bot resolves it: trimmed, case-insensitive,
      // an exact match wins and an ambiguous name names its candidates.
      const lookup = findRosterBotByName(host.bots(), name);
      if (lookup.kind === "unknown") {
        // Name the roster, as describe_bot's unknown-name refusal does: the model
        // corrects itself in one call instead of spending another on list_bots.
        // Folded to one line each for the same reason list_bots folds them, so no
        // user-written name can start a line of its own.
        const names = host.bots().map((bot) => oneLine(bot.name));
        return errorText(
          names.length === 0
            ? `no bot is named "${name}", and there are no other bots yet.`
            : `no bot is named "${name}". The bots are: ${names.join(", ")}.`,
        );
      }
      if (lookup.kind === "ambiguous") {
        return errorText(
          `several bots match "${name}": ${lookup.matches.map((bot) => oneLine(bot.name)).join(", ")}. ` +
            "Call message_bot with one of those exact names.",
        );
      }

      const recipient = lookup.bot;
      const sender = host.bots().find((bot) => bot.id === String(api.conversationId));
      if (!sender) return refusalText(BOT_MESSAGE_UNAVAILABLE_TEXT);
      if (recipient.id === sender.id) {
        return errorText(`"${recipient.name}" is you. message_bot sends a message to another bot.`);
      }

      const cleaned = cleanMessage(args["message"], service.maxMessageChars);
      if ("error" in cleaned) return errorText(cleaned.error);

      const sent = await service.send({
        senderId: api.conversationId,
        senderName: sender.name,
        recipient: { id: Number(recipient.id) as ConversationId, name: recipient.name },
        message: cleaned.message,
        rootInputId: String(turn.id),
        taskId: String(api.taskId),
        callId: api.callId,
      });
      if (!sent.ok) return errorText(sent.message);
      // The chat this call was made in can show the send now, already anchored: the
      // assistant entry carrying this call is durable before the tool runs, so the
      // item history would return is the one emitted here, with the same id, entry
      // and time.  A refused call never reaches this line, so it adds no
      // item anywhere.
      host.sent?.({ botId: String(api.conversationId), exchangeId: sent.exchange.id });
      return text(`Sent to ${recipient.name}; its reply will come back here.`);
    },
  });

  return [messageBot] as ToolRegistration[];
}

// ─── Extension factory ───────────────────────────────────────────────────────

/**
 * Build the messaging extension: the `message_bot` tool over one exchange
 * service.  Installed like any other extension, so the default selection gives
 * it to every bot, BOSSMAN included, and to bots created later.
 */
export function createBotMessagingExtension(
  options: ExchangeServiceOptions = {},
): BotMessagingExtension {
  const service = new ExchangeService(options);
  let host: BotMessageHost | undefined;
  const extension = defineExtension({
    name: BOT_MESSAGING_EXTENSION_NAME,
    tools: messagingTools(() => host, service),
  });
  return {
    extension,
    service,
    setHost: (bound) => {
      host = bound;
    },
  };
}
