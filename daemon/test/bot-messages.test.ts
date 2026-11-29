/**
 * bot-messages.test.ts
 *
 * Bot-to-bot messaging (gnosis qubpun): the `message_bot` tool,
 * the exchange ledger and delivery to the receiving bot.
 *
 * What is covered: a person's turn delivers exactly one marked `pi.user` input
 * into the other bot's chat and nothing else; the two caps, their atomicity and
 * their refusal texts; every refusal (background turns, a custom entry kind even
 * after the person's own message, the sending bot itself, unknown and ambiguous
 * names, empty and oversized messages); a delivered turn stays background for
 * the memory, routine, create_bot and message_bot guards while connectors may
 * use it; a delivery is a follow-up that waits for a busy recipient; reciprocal
 * sends deliver once and stop; a crash or replay at either boundary leaves one
 * exchange and one input; two calls sharing one provider call id stay two
 * messages; and real restarts on a SQLite database, after a reservation that
 * was never admitted and after one admitted behind a busy recipient, deliver
 * exactly once and re-admit nothing.
 *
 * The faux provider streams one character per token at the fast default rate
 * (see createTestModels), so a turn finishes as soon as the harness can observe
 * it.  A test that needs a turn to stay in flight holds it with a gate; the
 * turn-heavy tests carry explicit longer timeouts.
 *
 * Design and decisions: gnosis qubpun and the oracle's design review.
 */

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  Harness,
  MemoryStorage,
  ToolResultEntry,
  UserEntry,
  createRegistry,
  defineExtension,
  defineTool,
} from "@earendil-works/pi-durable";
import type {
  Conversation,
  ConversationId,
  DocumentId,
  EntryRecord,
  Extension,
  JsonObject,
  Registry,
  Storage,
  SubmissionRecord,
  ToolExecutionResult,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import { createInMemoryTransportPair } from "@earendil-works/pi-mcp/testing";
import type { JsonRpcMessage, McpTransport } from "@earendil-works/pi-mcp";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { FauxProviderHandle, FauxResponseFactory } from "@earendil-works/pi-ai/providers/faux";
import type { TranscriptContext } from "@earendil-works/pi-ai";
import { DaemonCore } from "../src/daemon-core.js";
import { FileConnectorStore } from "../src/connector-store.js";
import { ConnectorManager } from "../src/connectors.js";
import { attachConnectorTools, CONNECTOR_NOT_REQUESTED_TEXT } from "../src/connector-tools.js";
import { TEST_BOT_MODEL, createTestModels } from "../src/models.js";
import { BOSSMAN_NOT_REQUESTED_TEXT, createBossmanExtension } from "../src/bossman.js";
import { createBotDiscoveryExtension } from "../src/bot-discovery.js";
import { createMemoryExtension } from "../src/memory.js";
import { MEMORY_NOT_REQUESTED_TEXT } from "../src/memory-tools.js";
import { createRoutinesExtension } from "../src/routines.js";
import {
  NOT_REQUESTED_TEXT,
  conversationHasHumanInput,
  latestUserInputIsHuman,
  latestTurn,
} from "../src/user-input.js";
import {
  BOT_MESSAGE_MARKER_PREFIX,
  BOT_MESSAGE_NOT_REQUESTED_TEXT,
  BOT_MESSAGE_REQUEST_PREFIX,
  BOT_MESSAGE_SWEEP_INTERVAL_MS,
  BOT_NOTICE_MARKER_PREFIX,
  BOT_REPLY_MARKER_PREFIX,
  BOT_REPLY_REQUEST_PREFIX,
  EXCHANGE_DEADLINE_MS,
  ExchangesDoc,
  MAX_BOT_MESSAGE_CHARS,
  MAX_EXCHANGES_PER_HUMAN_INPUT,
  MAX_REPORT_CHARS,
  MAX_UNANSWERED_EXCHANGES,
  botMessageText,
  botNoticeText,
  botReplyText,
  canTransition,
  createBotMessagingExtension,
  cutAnswer,
  isBotMessageDeliveryTurn,
  isExchangeComplete,
  isExchangeSettled,
  isExchangeUnanswered,
  markerName,
  queuePlacementProblem,
  stateRank,
} from "../src/bot-messages.js";
import type { ExchangeRecord, ExchangeSeams, ExchangeService } from "../src/bot-messages.js";
import { CI_MARKER } from "../src/ci-watch.js";
import { HYDRA_MARKER_PREFIX, HYDRA_REQUEST_PREFIX } from "../src/markers.js";
import { ROUTINE_MARKER } from "../src/routines-prompt.js";
import { INTRO_MARKER, hydraExtension } from "../src/system-prompt.js";
import type { BotMessageInfo, HistoryItem, ProtocolEvent } from "../src/protocol.js";

const ctx = BACKGROUND_CONTEXT;

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn().catch(() => undefined);
});

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(
  condition: () => boolean | Promise<boolean>,
  timeoutMs = 40_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error("waitFor timeout");
    await new Promise<void>((r) => setTimeout(r, 20));
  }
}

// ─── The document, its states and its constants ──────────────────────────────

describe("exchange states", () => {
  it("move forward only", () => {
    expect(canTransition("reserved", "submitted")).toBe(true);
    expect(canTransition("reserved", "answered")).toBe(true);
    expect(canTransition("submitted", "answered")).toBe(true);
    expect(canTransition("submitted", "expired")).toBe(true);
    expect(canTransition("answered", "reported")).toBe(true);
    expect(canTransition("reported", "relayed")).toBe(true);
    expect(canTransition("reported", "relay_failed")).toBe(true);
    // Never back: a late reconciliation cannot revive a settled exchange.
    expect(canTransition("submitted", "reserved")).toBe(false);
    expect(canTransition("answered", "submitted")).toBe(false);
    expect(canTransition("answered", "quiet")).toBe(false);
    expect(canTransition("expired", "submitted")).toBe(false);
    // The one race that matters: an expiry can never be followed by forwarding
    // that delivery's answer, in either commit order.
    expect(canTransition("expired", "answered")).toBe(false);
    expect(canTransition("answered", "expired")).toBe(false);
    expect(canTransition("relayed", "relay_failed")).toBe(false);
    expect(canTransition("relay_failed", "reported")).toBe(false);
  });

  it("frees a slot once the recipient's side ends, and keeps the record until the relay is over", () => {
    expect(isExchangeUnanswered("reserved")).toBe(true);
    expect(isExchangeUnanswered("submitted")).toBe(true);
    for (const state of [
      "answered",
      "quiet",
      "failed",
      "stopped",
      "expired",
      "reported",
      "relayed",
      "relay_failed",
    ] as const) {
      expect(isExchangeSettled(state)).toBe(true);
      expect(isExchangeUnanswered(state)).toBe(false);
    }
  });

  it("keeps every record that still has something to do", () => {
    const report = {
      kind: "answer" as const,
      text: "x",
      cut: false,
      requestId: "hydra-reply-1",
      createdAt: 1,
      submissionId: 0,
      submittedAt: 0,
    };
    // Unanswered, or a report not yet relayed: never trimmed.
    expect(isExchangeComplete("reserved", null)).toBe(false);
    expect(isExchangeComplete("submitted", null)).toBe(false);
    expect(isExchangeComplete("answered", report)).toBe(false);
    expect(isExchangeComplete("reported", report)).toBe(false);
    // Once the relay is over, the record may go.
    expect(isExchangeComplete("relayed", report)).toBe(true);
    expect(isExchangeComplete("relay_failed", report)).toBe(true);
    // A delivery that was never admitted has nothing to forward: the send itself
    // was refused in the sender's turn.
    expect(isExchangeComplete("failed", null)).toBe(true);
  });

  it("holds the product limits and the shared prefixes", () => {
    expect(MAX_UNANSWERED_EXCHANGES).toBe(3);
    expect(MAX_EXCHANGES_PER_HUMAN_INPUT).toBe(3);
    expect(MAX_BOT_MESSAGE_CHARS).toBe(2_000);
    expect(MAX_REPORT_CHARS).toBe(4_000);
    expect(EXCHANGE_DEADLINE_MS).toBe(60 * 60 * 1000);
    expect(BOT_MESSAGE_SWEEP_INTERVAL_MS).toBe(30_000);
    expect(BOT_MESSAGE_REQUEST_PREFIX.startsWith(HYDRA_REQUEST_PREFIX)).toBe(true);
    expect(BOT_REPLY_REQUEST_PREFIX.startsWith(HYDRA_REQUEST_PREFIX)).toBe(true);
    expect(BOT_MESSAGE_MARKER_PREFIX.startsWith(HYDRA_MARKER_PREFIX)).toBe(true);
    expect(BOT_REPLY_MARKER_PREFIX.startsWith(HYDRA_MARKER_PREFIX)).toBe(true);
    expect(BOT_NOTICE_MARKER_PREFIX.startsWith(HYDRA_MARKER_PREFIX)).toBe(true);
    expect(ExchangesDoc.definition.kind).toBe("hydra.bot-exchanges");
    expect(ExchangesDoc.definition.scope).toBe("session");
  });
});

describe("the delivered text", () => {
  it("is the marker line, then the message unchanged", () => {
    const text = botMessageText("CI bot", "line one\nline two");
    expect(text).toBe("[Hydra message from CI bot]\nline one\nline two");
    expect(text.startsWith(HYDRA_MARKER_PREFIX)).toBe(true);
  });

  it("keeps a sender's name on one line and out of the marker's bracket", () => {
    expect(markerName("  Big\nBot ]  ")).toBe("Big Bot");
    expect(botMessageText("A]B", "hi")).toBe("[Hydra message from AB]\nhi");
  });
});

describe("the ledger document", () => {
  it("fills in what a version-1 exchange never recorded, so an older ledger still reads", () => {
    const migrate = ExchangesDoc.definition.migrate;
    expect(migrate).toBeDefined();
    const v1 = {
      nextId: 2,
      exchanges: {
        "1": {
          id: "1",
          senderId: "2",
          senderName: "Alice",
          recipientId: "9",
          recipientName: "Bob",
          rootInputId: "3",
          taskId: "t",
          callId: "c",
          message: "hi",
          deliveryText: "[Hydra message from Alice]\nhi",
          requestId: `${BOT_MESSAGE_REQUEST_PREFIX}1`,
          createdAt: 10,
          deadline: 20,
          state: "submitted",
          submissionId: 4,
          submittedAt: 11,
        },
      },
    };
    const migrated = migrate!(v1 as never, 1) as unknown as {
      exchanges: Record<string, Record<string, unknown>>;
    };
    expect(migrated.exchanges["1"]).toMatchObject({
      state: "submitted",
      settledAt: 0,
      finishedAt: 0,
      reason: "",
      report: null,
    });
    // A current document is passed through untouched.
    expect(migrate!(v1 as never, 4)).toBe(v1);
    // A document written before the archive existed keeps nothing but gains it.
    expect(migrate!(v1 as never, 3)).toEqual({ ...v1, archived: [] });
  });

  /** A version-1 record, as the removed `cancelled` state left it. */
  function v1Record(id: string, overrides: Record<string, unknown>): Record<string, unknown> {
    return {
      id,
      senderId: "900",
      senderName: "Alice",
      recipientId: "901",
      recipientName: "Bob",
      rootInputId: "902",
      taskId: `t-${id}`,
      callId: `c-${id}`,
      message: "hi",
      deliveryText: "[Hydra message from Alice]\nhi",
      requestId: `${BOT_MESSAGE_REQUEST_PREFIX}${id}`,
      createdAt: 10,
      deadline: 20,
      state: "cancelled",
      submissionId: 0,
      submittedAt: 0,
      ...overrides,
    };
  }

  it("translates version 1's removed cancelled state into one this version settles", () => {
    const migrate = ExchangesDoc.definition.migrate;
    const migrated = migrate!(
      {
        nextId: 5,
        exchanges: {
          // Never admitted: there is nothing to forward, and the send was refused
          // in the sender's own turn, so the record is simply over.
          "1": v1Record("1", {}),
          // Admitted before it was cancelled: reconciliation reads the submission
          // and decides, exactly as for any other delivery.
          "2": v1Record("2", { submissionId: 7, submittedAt: 11 }),
          // A state this version does not know at all: terminal, never a slot.
          "3": v1Record("3", { state: "frozen" }),
        },
      } as never,
      1,
    ) as unknown as { exchanges: Record<string, ExchangeRecord> };

    expect(migrated.exchanges["1"]).toMatchObject({
      state: "failed",
      reason: "cancelled",
      report: null,
    });
    expect(isExchangeSettled(migrated.exchanges["1"]!.state)).toBe(true);
    expect(isExchangeUnanswered(migrated.exchanges["1"]!.state)).toBe(false);
    expect(
      isExchangeComplete(migrated.exchanges["1"]!.state, migrated.exchanges["1"]!.report),
    ).toBe(true);

    expect(migrated.exchanges["2"]).toMatchObject({ state: "submitted", reason: "" });
    expect(isExchangeUnanswered(migrated.exchanges["2"]!.state)).toBe(true);

    expect(migrated.exchanges["3"]).toMatchObject({ state: "failed", reason: "model_error" });
    expect(isExchangeSettled(migrated.exchanges["3"]!.state)).toBe(true);
    expect(
      isExchangeComplete(migrated.exchanges["3"]!.state, migrated.exchanges["3"]!.report),
    ).toBe(true);
    // Two ranked records can be relayed; the unranked one is never moved again.
    expect(canTransition(migrated.exchanges["2"]!.state, "answered")).toBe(true);
    expect(canTransition(migrated.exchanges["3"]!.state, "answered")).toBe(false);
  });

  it("migrates a cancelled record when the database is reopened", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hydra-botmsg-"));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    const dbPath = join(dir, "harness.sqlite");

    // What a version-1 daemon left on disk: one cancelled exchange that never
    // reached its recipient, one that did, and a state this version has no rank for.
    const storage = await openNodeSqliteStorage(dbPath);
    const id = await storage.mintId<DocumentId>();
    await commitWrites(
      storage,
      [
        {
          type: "document.create",
          record: { id, kind: ExchangesDoc.definition.kind, scope: { kind: "session" } },
          content: {
            version: 1,
            kind: "base",
            value: {
              nextId: 4,
              exchanges: {
                "1": v1Record("1", {}),
                "2": v1Record("2", { submissionId: 7, submittedAt: 11 }),
                "3": v1Record("3", { state: "frozen" }),
              },
            } as JsonObject,
          },
        },
      ],
      ctx,
    );
    await storage.close(ctx);

    // A daemon opening that file migrates it: every record is one it can settle.
    const f = await makeFixture({ storage: await openNodeSqliteStorage(dbPath) });
    const exchanges = await f.service.list();
    expect(exchanges).toHaveLength(3);
    const [never, admitted, unknown] = exchanges;

    expect(never).toMatchObject({ state: "failed", reason: "cancelled", report: null });
    expect(isExchangeComplete(never!.state, never!.report)).toBe(true);
    expect(isExchangeUnanswered(never!.state)).toBe(false);
    expect(admitted).toMatchObject({ state: "submitted" });
    expect(unknown).toMatchObject({ state: "failed", reason: "model_error" });
    expect(isExchangeSettled(unknown!.state)).toBe(true);

    // Nothing about them is left waiting on the sweep: they are over.
    await f.service.reconcile();
    expect(await f.service.list()).toHaveLength(3);
    for (const exchange of await f.service.list()) {
      expect(exchange.state).not.toBe("cancelled");
      expect(exchange.state).not.toBe("frozen");
    }
  }, 120_000);
});

describe("the forwarded report", () => {
  it("is the reply marker, then the answer", () => {
    expect(botReplyText("Bob", "the deploy is green")).toBe(
      "[Hydra reply from Bob]\nthe deploy is green",
    );
    expect(botReplyText("Bob", "x").startsWith(HYDRA_MARKER_PREFIX)).toBe(true);
  });

  it("cuts a long answer at the limit with a marker that says so", () => {
    expect(cutAnswer("short", 10)).toEqual({ body: "short", cut: false });
    // Code points, so a cut never splits a surrogate pair.
    const cut = cutAnswer("abcdefghijkl", 5);
    expect(cut.cut).toBe(true);
    expect(cut.body).toBe("abcde\n\n[reply cut at 5 characters]");
    const emoji = cutAnswer("\u{1f600}\u{1f600}\u{1f600}", 2);
    expect(emoji.body.startsWith("\u{1f600}\u{1f600}")).toBe(true);
    expect(emoji.body).toContain("[reply cut at 2 characters]");
  });

  it("tells the sender why there is no answer, in fixed text and never upstream detail", () => {
    const notices = [
      botNoticeText("Bob", "quiet"),
      botNoticeText("Bob", "expired"),
      botNoticeText("Bob", "stopped"),
      botNoticeText("Bob", "unreachable"),
      botNoticeText("Bob", "model_error"),
      botNoticeText("Bob", "no_model"),
    ];
    for (const notice of notices) {
      expect(notice.startsWith(BOT_NOTICE_MARKER_PREFIX)).toBe(true);
      expect(notice.startsWith(HYDRA_MARKER_PREFIX)).toBe(true);
      expect(notice).toMatch(/^\[Hydra no reply from Bob\]\nBob /);
      expect(notice.split("\n")).toHaveLength(2);
    }
    expect(notices[0]).toBe("[Hydra no reply from Bob]\nBob had nothing to add.");
    expect(notices[1]).toBe("[Hydra no reply from Bob]\nBob didn't get to that message in time.");
    expect(notices[2]).toBe("[Hydra no reply from Bob]\nBob was stopped before it answered.");
    // A failed run's reason is never forwarded: every failure reads the same.
    expect(notices[4]).toBe("[Hydra no reply from Bob]\nBob couldn't answer that.");
    expect(notices[5]).toBe(notices[4]);
    expect(botNoticeText("Big\nBot ]", "quiet")).toBe(
      "[Hydra no reply from Big Bot]\nBig Bot had nothing to add.",
    );
  });
});

// ─── The one-at-a-time invariant ─────────────────────────────────────────────

describe("queuePlacementProblem", () => {
  it("accepts pi-durable's default, which is what every delivery relies on", () => {
    expect(queuePlacementProblem({})).toBeUndefined();
    expect(queuePlacementProblem({ followUpMode: "one-at-a-time" })).toBeUndefined();
  });

  it("fails when a bot's settings would place several queued inputs at once", () => {
    // With "all", a delivery queued behind a person's message joins that run, and
    // the newest input — not the run's initiator — decides the turn's origin.
    expect(queuePlacementProblem({ followUpMode: "all" })).toContain("one-at-a-time");
  });
});

// ─── Fixture ─────────────────────────────────────────────────────────────────

/** Every tool result, as the model saw it. */
interface SeenResult {
  isError: boolean;
  text: string;
  toolName: string;
}

/** What the probe tool recorded inside one turn, for the guard test. */
interface ProbedGuards {
  human: boolean;
  background: boolean;
  anyHuman: boolean;
  delivery: boolean;
}

/** One scripted model call: which tool, with what arguments. */
interface CallSpec {
  name: string;
  args: JsonObject;
}

/**
 * A scripted model: the newest user message's first word picks the tool calls
 * (see intentOf), and the model answers "done" once it has a tool result.
 */
type Plan = Record<string, CallSpec | CallSpec[]>;

interface FixtureOptions {
  /** Injected caps, so a test needs fewer turns.  Production values by default. */
  maxUnanswered?: number;
  maxPerInput?: number;
  maxMessageChars?: number;
  /** Injected report limit: the faux provider streams a character a token. */
  maxReportChars?: number;
  /** Injected delivery deadline, so a test can expire without waiting an hour. */
  deadlineMs?: number;
  /** Injected sweep interval, so an expiry is noticed within the test. */
  sweepIntervalMs?: number;
  /** Injected ledger retention, so a test prunes with fewer exchanges. */
  maxKept?: number;
  /** Injected clock, so a test moves past a deadline without waiting. */
  now?: () => number;
  /** Install memory, routines, BOSSMAN's extension and the guard probe. */
  guards?: boolean;
  /** Connect a fake Sentry, for the connector test. */
  connectors?: boolean;
  /** Test-only hold points on the exchange service. */
  seams?: ExchangeSeams;
  /**
   * Open an existing database instead of a fresh in-memory one, so a test can
   * stop a daemon and start another on the same durable state.
   */
  storage?: Storage;
  /** Extra harness settings, e.g. `retry: { enabled: false }` for a failing run. */
  settings?: Record<string, unknown>;
  /**
   * A responder installed before `start()`, for a daemon that must answer the
   * moment it recovers — a restart's recovery can submit a report immediately,
   * and the faux provider fails a request it has no scripted response for.
   */
  responder?: FauxResponseFactory;
  /**
   * Install a `hold_chat` tool that keeps the turn it runs in busy until the
   * gate is released.  Shared across restarts: the same gate is released later.
   */
  hold?: Gate;
}

/** A turn held open until the test releases it. */
interface Gate {
  readonly promise: Promise<void>;
  release(): void;
  /** Set once the held turn saw its run being aborted. */
  abortSeen: boolean;
}

function makeGate(): Gate {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return {
    promise,
    abortSeen: false,
    release: (): void => {
      release();
    },
  };
}

interface Fixture {
  core: DaemonCore;
  harness: Harness;
  storage: Storage;
  registry: Registry;
  faux: FauxProviderHandle;
  events: ProtocolEvent[];
  service: ExchangeService;
  memory: ReturnType<typeof createMemoryExtension>["service"] | undefined;
  probes: ProbedGuards[];
  server: FakeMcpServer | undefined;
  createBot(name: string): Promise<string>;
  /** Send a person's message to a bot and wait for the turn to finish. */
  say(botId: string, text: string): Promise<void>;
  plan(calls: Plan, reply?: string): void;
  exchanges(): Promise<ExchangeRecord[]>;
  entries(botId: string): Promise<EntryRecord[]>;
  toolResults(botId: string): Promise<SeenResult[]>;
  waitForToolResults(botId: string, count: number): Promise<SeenResult[]>;
}

/** The newest non-system message of a request: what the model is answering. */
function newestMessage(context: TranscriptContext): {
  role: string;
  text: string;
  toolName: string;
} {
  const message = [...context.messages].reverse().find((m) => m.role !== "system")!;
  const content = (message as { content: unknown }).content;
  const text =
    typeof content === "string"
      ? content
      : Array.isArray(content)
        ? (content as Array<{ type: string; text?: string }>)
            .map((block) => block.text ?? "")
            .join("")
        : "";
  return { role: message.role, text, toolName: (message as { toolName?: string }).toolName ?? "" };
}

/**
 * What a request is about, from the newest user message: its first word,
 * `delivery:<sender>` for a message another bot delivered, `reply:<sender>` for a
 * forwarded answer and `notice:<sender>` for a notice that there is none.
 */
function intentOf(text: string): string {
  if (text.startsWith(BOT_MESSAGE_MARKER_PREFIX)) {
    const match = /^\[Hydra message from ([^\]\n]*)\]/.exec(text);
    return `delivery:${(match?.[1] ?? "").trim()}`;
  }
  if (text.startsWith(BOT_REPLY_MARKER_PREFIX)) {
    const match = /^\[Hydra reply from ([^\]\n]*)\]/.exec(text);
    return `reply:${(match?.[1] ?? "").trim()}`;
  }
  if (text.startsWith(BOT_NOTICE_MARKER_PREFIX)) {
    const match = /^\[Hydra no reply from ([^\]\n]*)\]/.exec(text);
    return `notice:${(match?.[1] ?? "").trim()}`;
  }
  // Any other hidden trigger: a routine run, a CI wake, the intro.
  if (text.trimStart().startsWith(HYDRA_MARKER_PREFIX)) return "marker";
  return text.trim().split(/\s+/)[0] ?? "";
}

/**
 * The text of the newest user message in a request: the turn it belongs to,
 * whatever a tool round has appended since.
 */
function turnText(context: TranscriptContext): string {
  for (const message of [...context.messages].reverse()) {
    if (message.role !== "user") continue;
    const content = (message as { content: unknown }).content;
    return typeof content === "string"
      ? content
      : Array.isArray(content)
        ? (content as Array<{ type: string; text?: string }>)
            .filter((block) => block.type === "text")
            .map((block) => block.text ?? "")
            .join("")
        : "";
  }
  return "";
}

/** One scripted turn: what it calls first, then what it answers — or what fails. */
interface TurnSpec {
  calls?: CallSpec | CallSpec[];
  /** Visible text the turn writes alongside its tool calls, before the answer. */
  narration?: string;
  answer?: string;
  /** Make the turn fail with this upstream error, as a provider would. */
  error?: string;
  /**
   * Keep the turn in its model call until this gate opens (or the run is
   * aborted): an explicit in-flight window another input queues behind.
   */
  wait?: Gate;
}

/**
 * Play a scripted conversation by intent, for as long as the test needs it.
 *
 * Unlike `Fixture.plan`, every turn can answer differently, which is what a
 * handoff needs: the sender's question, the recipient's answer and the sender's
 * own turn on the forwarded reply are three turns with three different texts.
 */
function planTurns(
  f: Fixture,
  turns: Record<string, TurnSpec>,
  fallback: TurnSpec = { answer: "done" },
): void {
  const respond = (
    turn: TurnSpec,
    afterTools: boolean,
  ): ReturnType<typeof fauxAssistantMessage> => {
    if (turn.error !== undefined) {
      return fauxAssistantMessage(fauxText(""), {
        stopReason: "error",
        errorMessage: turn.error,
      });
    }
    if (!afterTools && turn.calls !== undefined) {
      const calls = Array.isArray(turn.calls) ? turn.calls : [turn.calls];
      const blocks = calls.map((call) => fauxToolCall(call.name, call.args));
      return fauxAssistantMessage(
        turn.narration === undefined ? blocks : [fauxText(turn.narration), ...blocks],
        { stopReason: "toolUse" },
      );
    }
    return fauxAssistantMessage(fauxText(turn.answer ?? "done"));
  };
  const responder: FauxResponseFactory = async (context, streamOptions) => {
    const turn = turns[intentOf(turnText(context))] ?? fallback;
    if (turn.wait !== undefined) await untilAborted(turn.wait.promise, streamOptions?.signal);
    return respond(turn, newestMessage(context).role === "toolResult");
  };
  f.faux.setResponses(Array.from({ length: 200 }, () => responder));
}

/**
 * Wait for `gate`, or stop waiting the moment the run is aborted, so a held turn
 * never outlives the run it belongs to.
 */
async function untilAborted(gate: Promise<void>, signal: AbortSignal | undefined): Promise<void> {
  if (signal === undefined) return gate;
  if (signal.aborted) return;
  await Promise.race([
    gate,
    new Promise<void>((resolve) => {
      signal.addEventListener("abort", () => resolve(), { once: true });
    }),
  ]);
}

/** Reject when a promise a test is waiting on never arrives, instead of hanging forever. */
async function within<T>(promise: Promise<T>, label: string, timeoutMs = 30_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => reject(new Error(`${label} did not finish within ${timeoutMs} ms`)),
      timeoutMs,
    );
  });
  try {
    return await Promise.race([promise, deadline]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** A fake MCP server with one tool, so a connector is really connected. */
class FakeMcpServer {
  calls: string[] = [];
  private reply: ((m: JsonRpcMessage) => void) | undefined;
  attach(server: McpTransport): void {
    this.reply = (m) => void server.send(m);
    server.onMessage((m) => {
      const msg = m as { id?: number; method?: string; params?: { name?: string } };
      if (msg.id === undefined || !msg.method) return;
      const respond = (result: unknown): void =>
        this.reply?.({ jsonrpc: "2.0", id: msg.id!, result } as JsonRpcMessage);
      if (msg.method === "initialize") {
        respond({
          protocolVersion: "2025-11-25",
          capabilities: { tools: {} },
          serverInfo: { name: "fake", version: "1" },
        });
      } else if (msg.method === "tools/list") {
        respond({
          tools: [
            {
              name: "search_issues",
              description: "Search issues",
              inputSchema: { type: "object", properties: {} },
            },
          ],
        });
      } else if (msg.method === "tools/call") {
        this.calls.push(msg.params?.name ?? "");
        respond({ content: [{ type: "text", text: "found one issue" }] });
      } else respond({});
    });
    void server.start();
  }
}

async function makeFixture(options: FixtureOptions = {}): Promise<Fixture> {
  const { models, faux } = await createTestModels();
  if (options.responder !== undefined) {
    faux.setResponses(Array.from({ length: 200 }, () => options.responder!));
  }
  const registry = createRegistry();
  registry.install(hydraExtension);

  const discovery = createBotDiscoveryExtension();
  registry.install(discovery.extension);
  const messaging = createBotMessagingExtension({
    ...(options.maxUnanswered === undefined ? {} : { maxUnanswered: options.maxUnanswered }),
    ...(options.maxPerInput === undefined ? {} : { maxPerInput: options.maxPerInput }),
    ...(options.maxMessageChars === undefined ? {} : { maxMessageChars: options.maxMessageChars }),
    ...(options.maxReportChars === undefined ? {} : { maxReportChars: options.maxReportChars }),
    ...(options.deadlineMs === undefined ? {} : { deadlineMs: options.deadlineMs }),
    ...(options.sweepIntervalMs === undefined ? {} : { sweepIntervalMs: options.sweepIntervalMs }),
    ...(options.maxKept === undefined ? {} : { maxKept: options.maxKept }),
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(options.seams === undefined ? {} : { seams: options.seams }),
  });
  registry.install(messaging.extension);

  const memory = options.guards === true ? createMemoryExtension() : undefined;
  if (memory) registry.install(memory.extension);
  const routines = options.guards === true ? createRoutinesExtension() : undefined;
  if (routines) registry.install(routines.extension);
  const bossman = options.guards === true ? createBossmanExtension() : undefined;
  if (bossman) registry.install(bossman.extension);

  const probes: ProbedGuards[] = [];
  if (options.guards === true) registry.install(probeExtension(probes));

  const hold = options.hold;
  if (hold) {
    registry.install(
      defineExtension({
        name: "test-hold",
        tools: [
          defineTool({
            name: "hold_chat",
            description: "Test-only: keep this turn busy until the test releases it.",
            parameters: { type: "object" as const, properties: {}, required: [] as string[] },
            execute: async (_args, _api, context) => {
              // Record the abort, so a test can tell the stop has reached this turn.
              context.abortSignal?.addEventListener("abort", () => (hold.abortSeen = true), {
                once: true,
              });
              if (context.abortSignal?.aborted === true) hold.abortSeen = true;
              await hold.promise;
              return { output: [{ type: "text" as const, text: "held" }] };
            },
          }),
        ],
      }),
    );
  }

  let manager: ConnectorManager | undefined;
  let server: FakeMcpServer | undefined;
  if (options.connectors === true) {
    const dir = await mkdtemp(join(tmpdir(), "hydra-botmsg-"));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    const store = new FileConnectorStore(dir);
    await store.forConnector("sentry").save({
      serverUrl: "https://sentry.test",
      clientInformation: { client_id: "cid" },
      tokens: { access_token: "t", token_type: "Bearer", refresh_token: "r" },
    });
    server = new FakeMcpServer();
    const mcp = server;
    manager = new ConnectorManager(store, () => undefined, {
      createTransport: () => {
        const { client, server: transport } = createInMemoryTransportPair();
        mcp.attach(transport);
        return client;
      },
      retryDelayMs: 1,
    });
    cleanup.push(() => manager!.close());
    const detach = attachConnectorTools(registry, manager);
    cleanup.push(async () => detach());
  }

  const storage = options.storage ?? new MemoryStorage();
  const harness = await Harness.open(
    storage,
    {
      models,
      registry,
      settings: {
        progress: { partialIntervalMs: 100, outputIntervalMs: 100 },
        ...options.settings,
      },
    },
    ctx,
  );
  const events: ProtocolEvent[] = [];
  const core = new DaemonCore(
    harness,
    models,
    (event) => events.push(event),
    ctx,
    undefined, // credentials
    undefined, // loginFn
    [], // toolNames
    undefined, // onRunStart
    false, // enableIntro: it would consume a scripted response
    manager,
    routines?.service,
    TEST_BOT_MODEL,
    memory?.service,
    options.guards === true, // createPrimaryBot: BOSSMAN only where the guard test needs it
    messaging.service,
  );
  messaging.service.setHarness(harness);
  memory?.service.setHarness(harness);
  routines?.service.setHarness(harness);
  core.useBotDiscovery(discovery);
  core.useBotMessaging(messaging);
  if (bossman) core.useBossman(bossman);
  await core.start();
  cleanup.push(async () => {
    await core.close();
    await harness.close(ctx);
  });
  await manager?.settled();

  let seq = 0;
  const f: Fixture = {
    core,
    harness,
    storage,
    registry,
    faux,
    events,
    service: messaging.service,
    memory: memory?.service,
    probes,
    server,
    createBot: async (name) => {
      const res = await core.handleRequest({
        id: `create-${name}`,
        type: "bots.create",
        name,
        instructions: "",
        model: "faux/faux-1",
      });
      return (res as unknown as { result: { id: string } }).result.id;
    },
    say: async (botId, text) => {
      // Count this bot's completions only: when two bots are sent to at once,
      // the other one finishing must not satisfy this wait.
      const completedFor = (): number =>
        events.filter(
          (e) => e.type === "event" && e.event === "message.completed" && e.botId === botId,
        ).length;
      const before = completedFor();
      const response = await core.handleRequest({
        id: `send-${++seq}`,
        type: "bots.send",
        botId,
        text,
        clientMessageId: `cm-${seq}`,
      });
      expect(response).toMatchObject({ type: "result" });
      await waitFor(() => completedFor() > before, 60_000);
    },
    plan: (calls, reply = "done") => {
      const responder: FauxResponseFactory = (context) => {
        const message = newestMessage(context);
        // After a tool result the model answers, which ends the round.
        if (message.role === "toolResult") return fauxAssistantMessage(fauxText(reply));
        const spec = calls[intentOf(message.text)];
        if (spec === undefined) return fauxAssistantMessage(fauxText(reply));
        const list = Array.isArray(spec) ? spec : [spec];
        return fauxAssistantMessage(
          list.map((call) => fauxToolCall(call.name, call.args)),
          { stopReason: "toolUse" },
        );
      };
      faux.setResponses(Array.from({ length: 200 }, () => responder));
    },
    exchanges: () => messaging.service.list(),
    entries: (botId) => allEntries(harness, botId),
    toolResults: async (botId) => seenResults(await allEntries(harness, botId)),
    waitForToolResults: async (botId, count) => {
      await waitFor(async () => seenResults(await allEntries(harness, botId)).length >= count);
      return seenResults(await allEntries(harness, botId));
    },
  };
  return f;
}

async function allEntries(harness: Harness, botId: string): Promise<EntryRecord[]> {
  const conv = (await harness.conversation(Number(botId) as ConversationId, ctx)) as Conversation;
  const entries: EntryRecord[] = [];
  let cursor: Parameters<Conversation["entries"]>[2];
  do {
    const page = await conv.entries({ order: "ascending" }, 100, cursor, ctx);
    entries.push(...page.items);
    cursor = page.next;
  } while (cursor);
  return entries;
}

/** The text of one entry's model message, whatever shape its content has. */
function textOf(entry: EntryRecord): string {
  const message = entry.model?.[0] as { content: string | Array<{ text?: string }> } | undefined;
  if (!message) return "";
  return typeof message.content === "string"
    ? message.content
    : message.content.map((block) => block.text ?? "").join("");
}

function seenResults(entries: EntryRecord[]): SeenResult[] {
  return entries
    .filter((entry) => ToolResultEntry.is(entry))
    .map((entry) => {
      const message = entry.model?.[0] as { isError: boolean; toolName?: string };
      return { isError: message.isError, text: textOf(entry), toolName: message.toolName ?? "" };
    });
}

/** The user entries of a bot, as text. */
async function userTexts(f: Fixture, botId: string): Promise<string[]> {
  return (await f.entries(botId)).filter((entry) => UserEntry.is(entry)).map(textOf);
}

/** The delivery inputs a bot received. */
async function deliveries(f: Fixture, botId: string): Promise<EntryRecord[]> {
  return (await f.entries(botId))
    .filter((entry) => UserEntry.is(entry))
    .filter((entry) => textOf(entry).startsWith(BOT_MESSAGE_MARKER_PREFIX));
}

/** The report inputs a bot received: a forwarded answer or a notice. */
async function reports(f: Fixture, botId: string): Promise<EntryRecord[]> {
  return (await f.entries(botId))
    .filter((entry) => UserEntry.is(entry))
    .filter((entry) => {
      const text = textOf(entry);
      return text.startsWith(BOT_REPLY_MARKER_PREFIX) || text.startsWith(BOT_NOTICE_MARKER_PREFIX);
    });
}

/** The report texts a bot received, in order. */
async function reportTexts(f: Fixture, botId: string): Promise<string[]> {
  return (await reports(f, botId)).map(textOf);
}

/** The one exchange the fixture made, asserting there is exactly one. */
async function onlyExchange(f: Fixture): Promise<ExchangeRecord> {
  const exchanges = await f.exchanges();
  expect(exchanges).toHaveLength(1);
  return exchanges[0]!;
}

/** Wait until the one exchange reaches a state. */
async function waitForState(
  f: Fixture,
  state: ExchangeRecord["state"],
  timeoutMs = 90_000,
): Promise<ExchangeRecord> {
  await waitFor(async () => (await f.exchanges())[0]?.state === state, timeoutMs);
  return onlyExchange(f);
}

/**
 * A test-only tool that records what the shared guard predicates say inside the
 * turn it runs in: how a delivered turn is classified against the very functions
 * the memory, routine, create_bot and message_bot guards use.
 */
function probeExtension(probes: ProbedGuards[]): Extension {
  return defineExtension({
    name: "test-guard-probe",
    tools: [
      defineTool({
        name: "probe_guards",
        description: "Test-only: record the turn's origin classification.",
        parameters: { type: "object" as const, properties: {}, required: [] as string[] },
        execute: async (_args, api, context): Promise<ToolExecutionResult> => {
          probes.push({
            human: await latestUserInputIsHuman(api, context),
            background: (await latestTurn(api, context)).origin === "background",
            anyHuman: await conversationHasHumanInput(api, context),
            delivery: await isBotMessageDeliveryTurn(api, context),
          });
          return { output: [{ type: "text", text: "probed" }] };
        },
      }),
    ],
  });
}

/** The submission of one request id in one bot's chat, if pi-durable holds it. */
async function submissionStatus(
  f: Fixture,
  botId: string,
  requestId: string,
): Promise<string | undefined> {
  const record = (await f.harness.commit(
    async (tx) => tx.submissionByRequest(Number(botId) as ConversationId, requestId),
    ctx,
  )) as { status: string } | undefined;
  return record?.status;
}

/** Every durable submission of one bot's chat carrying this request id. */
async function submissionsFor(
  f: Fixture,
  botId: string,
  requestId: string,
): Promise<SubmissionRecord[]> {
  const items: SubmissionRecord[] = [];
  let cursor: Parameters<Storage["scanSubmissions"]>[2];
  do {
    const page = await f.storage.scanSubmissions(
      { conversationId: Number(botId) as ConversationId },
      100,
      cursor,
      ctx,
    );
    items.push(...page.items);
    cursor = page.next;
  } while (cursor);
  return items.filter((item) => item.requestId === requestId);
}

/**
 * What the tool would pass: a message from Alice to Bob from one tool call.
 * The tool task id is the reservation key; the call id is only recorded.  The root
 * input is the person's message the send is counted against, so a test sending
 * several exchanges names a different one each time.
 */
function sendInput(
  sender: string,
  recipient: string,
  taskId = "task-1",
  callId = "call-1",
  rootInputId = "7",
) {
  return {
    senderId: Number(sender) as ConversationId,
    senderName: "Alice",
    recipient: { id: Number(recipient) as ConversationId, name: "Bob" },
    message: "what changed?",
    rootInputId,
    taskId,
    callId,
  };
}

/** Whether the bot reported running a tool by that name (its activity event). */
function sawTool(f: Fixture, botId: string, tool: string): boolean {
  return f.events.some((event) => {
    const value = event as { type?: string; event?: string; botId?: string; tool?: string };
    return (
      value.type === "event" &&
      value.event === "bot.activity" &&
      value.botId === botId &&
      value.tool === tool
    );
  });
}

/**
 * Stop this daemon the way the real one stops: close the core, then the
 * harness — which seals admission first, so a queued input is not placed while
 * the process is going away — and only then release a held turn, so the close
 * can join it.
 */
async function stopFixture(f: Fixture, release?: () => void): Promise<void> {
  await f.core.close();
  const closing = f.harness.close(ctx);
  release?.();
  await closing;
}

/** `bots.stop` on one bot, through the protocol, as the app sends it. */
async function stopBot(f: Fixture, botId: string): Promise<void> {
  const response = (await f.core.handleRequest({
    id: `stop-${botId}`,
    type: "bots.stop",
    botId,
  })) as unknown as {
    result?: { stopped: boolean };
  };
  expect(response.result).toEqual({ stopped: true });
}

/** `bots.stop` that does not wait for the abort to finish, so a test can release a held turn. */
async function stopBotWith(f: Fixture, botId: string, hold: Gate): Promise<void> {
  const stopping = stopBot(f, botId);
  // Release only once the stop has reached the held turn, not after a guess.
  await waitFor(() => hold.abortSeen);
  hold.release();
  await stopping;
}

// ─── Delivery ────────────────────────────────────────────────────────────────

describe("message_bot in a turn the user started", () => {
  it("delivers one marked input to the other bot and reports it", async () => {
    const f = await makeFixture();
    const a = await f.createBot("Alice");
    const b = await f.createBot("Bob");
    f.plan({
      ask: { name: "message_bot", args: { name: "Bob", message: "what changed in the deploy?" } },
    });

    await f.say(a, "ask Bob what changed in the deploy");
    const [result] = await f.waitForToolResults(a, 1);

    expect(result!.isError).toBe(false);
    expect(result!.text).toBe("Sent to Bob; its reply will come back here.");

    // Exactly one exchange, recorded against the human input that started it.
    const exchanges = await f.exchanges();
    expect(exchanges).toHaveLength(1);
    const exchange = exchanges[0]!;
    expect(exchange).toMatchObject({
      senderId: a,
      senderName: "Alice",
      recipientId: b,
      recipientName: "Bob",
      message: "what changed in the deploy?",
      deliveryText: "[Hydra message from Alice]\nwhat changed in the deploy?",
    });
    // Delivered: the state may already have moved on to Bob's answer and its
    // forwarding (the next describe block is about that), never back to reserved.
    expect(exchange.state).not.toBe("reserved");
    expect(exchange.requestId).toBe(`${BOT_MESSAGE_REQUEST_PREFIX}${exchange.id}`);
    expect(exchange.deadline).toBe(exchange.createdAt + EXCHANGE_DEADLINE_MS);
    expect(exchange.callId).not.toBe("");
    // The root input is a real entry id: the person's message.
    expect(exchange.rootInputId).toMatch(/^\d+$/);
    expect(Number(exchange.rootInputId)).toBeGreaterThan(0);

    // Exactly one input in Bob's chat: an ordinary pi.user entry with the marker,
    // never a custom entry kind.
    const bobUsers = (await f.entries(b)).filter((entry) => UserEntry.is(entry));
    expect(bobUsers).toHaveLength(1);
    expect(bobUsers[0]!.kind).toBe("pi.user");
    expect(textOf(bobUsers[0]!)).toBe(exchange.deliveryText);
    expect(exchange.deliveryText.startsWith(HYDRA_MARKER_PREFIX)).toBe(true);

    // The delivered input is admitted under the exchange's own request id.
    expect(await submissionStatus(f, b, exchange.requestId)).toBe("done");
  }, 30_000);

  it("delivers by the id list_bots shows, even when the displayed name folds whitespace", async () => {
    const f = await makeFixture();
    const a = await f.createBot("Alice");
    const b = await f.createBot("Release  Bot");
    f.plan({ ask: { name: "message_bot", args: { id: b, message: "ship it" } } });

    await f.say(a, "ask Release Bot to ship it");
    const [result] = await f.waitForToolResults(a, 1);

    expect(result!.isError).toBe(false);
    expect((await f.exchanges())[0]).toMatchObject({ recipientId: b, message: "ship it" });
  }, 30_000);

  it("waits for a busy recipient's turn instead of joining it", async () => {
    const f = await makeFixture();
    const a = await f.createBot("Alice");
    const b = await f.createBot("Bob");

    // Bob's first reply stays open until the test releases it, so Bob is busy
    // while Alice's message is delivered.
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    cleanup.push(async () => release?.());
    let held = false;
    const after: FauxResponseFactory = (context) => {
      const message = newestMessage(context);
      if (message.role === "toolResult") return fauxAssistantMessage(fauxText("done"));
      if (intentOf(message.text) === "ask") {
        return fauxAssistantMessage(
          fauxToolCall("message_bot", { name: "Bob", message: "what changed?" }),
          {
            stopReason: "toolUse",
          },
        );
      }
      return fauxAssistantMessage(fauxText("done"));
    };
    f.faux.setResponses([
      async () => {
        held = true;
        await gate;
        return fauxAssistantMessage(fauxText("ok"));
      },
      ...Array.from({ length: 200 }, () => after),
    ]);

    // Bob takes a person's message and is still answering it.
    await f.core.handleRequest({
      id: "bob-person",
      type: "bots.send",
      botId: b,
      text: "hello Bob",
      clientMessageId: "cm-bob",
    });
    await waitFor(() => held);

    await f.say(a, "ask Bob what changed");
    await f.waitForToolResults(a, 1);

    // The delivery is queued, not placed: a follow-up waits its turn, so Bob's
    // in-flight run is never joined by a bot's message.
    const [exchange] = await f.exchanges();
    expect(await submissionStatus(f, b, exchange!.requestId)).toBe("queued");
    expect(await deliveries(f, b)).toHaveLength(0);

    release!();
    await waitFor(async () => (await deliveries(f, b)).length === 1);
    const [placed] = await deliveries(f, b);
    expect(textOf(placed!)).toBe("[Hydra message from Alice]\nwhat changed?");
  }, 30_000);

  it("is background for every guard, while connectors may use the turn", async () => {
    const f = await makeFixture({ guards: true });
    const a = await f.createBot("Alice");
    const b = await f.createBot("Bob");
    await f.createBot("Carol");
    // One plan for both turns: the delivery may start as soon as Alice's tool
    // call returns, so its script must already be in place.
    f.plan({
      ask: { name: "message_bot", args: { name: "Bob", message: "what changed?" } },
      // Bob's delivered turn tries everything a person's turn may do.
      "delivery:Alice": [
        { name: "probe_guards", args: {} },
        { name: "remember", args: { kind: "fact", text: "Alice is the deploy bot." } },
        {
          name: "create_routine",
          args: { name: "Standup", instruction: "Report.", kind: "every", every_minutes: 30 },
        },
        { name: "message_bot", args: { name: "Carol", message: "pass it on" } },
      ],
    });

    await f.say(a, "ask Bob what changed");
    await f.waitForToolResults(a, 1);
    await waitFor(async () => (await f.toolResults(b)).length >= 4);
    const byTool = new Map((await f.toolResults(b)).map((r) => [r.toolName, r]));

    expect(byTool.get("remember")).toMatchObject({
      isError: true,
      text: MEMORY_NOT_REQUESTED_TEXT,
    });
    expect(byTool.get("create_routine")).toMatchObject({ isError: true, text: NOT_REQUESTED_TEXT });
    expect(byTool.get("message_bot")).toMatchObject({
      isError: true,
      text: BOT_MESSAGE_NOT_REQUESTED_TEXT,
    });
    expect(byTool.get("probe_guards")?.isError).toBe(false);

    // The classification itself: background for every guard, yet a delivery the
    // ledger knows — and Bob had no human message of its own.
    expect(f.probes).toEqual([{ human: false, background: true, anyHuman: false, delivery: true }]);

    // Nothing was saved, scheduled or sent on.
    expect(await f.memory!.list(Number(b) as ConversationId)).toEqual([]);
    expect(await f.service.list()).toHaveLength(1);
  }, 120_000);

  it("does not let BOSSMAN create a bot in a delivered turn", async () => {
    const f = await makeFixture({ guards: true });
    const listed = (await f.core.handleRequest({ id: "list", type: "bots.list" })) as unknown as {
      result: Array<{ id: string; primary: boolean }>;
    };
    const bossmanId = listed.result.find((bot) => bot.primary)!.id;
    const a = await f.createBot("Alice");

    f.plan({
      ask: { name: "message_bot", args: { name: "BOSSMAN", message: "make me a bot" } },
      "delivery:Alice": {
        name: "create_bot",
        args: { name: "Rogue", instructions: "Do nothing." },
      },
    });
    await f.say(a, "ask BOSSMAN to make a bot");
    await f.waitForToolResults(a, 1);

    await waitFor(async () => (await f.toolResults(bossmanId)).length > 0);
    const [result] = await f.toolResults(bossmanId);

    expect(result).toMatchObject({ isError: true, text: BOSSMAN_NOT_REQUESTED_TEXT });
    const after = (await f.core.handleRequest({ id: "list2", type: "bots.list" })) as unknown as {
      result: Array<{ name: string }>;
    };
    expect(after.result.map((bot) => bot.name)).toEqual(expect.not.arrayContaining(["Rogue"]));
  }, 120_000);
});

// ─── Refusals ────────────────────────────────────────────────────────────────

describe("message_bot refusals", () => {
  it.each([
    ["a routine run", ROUTINE_MARKER],
    ["a CI wake", CI_MARKER],
    ["the intro", INTRO_MARKER],
  ])(
    "refuses a send in %s",
    async (_what, marker) => {
      const f = await makeFixture();
      const a = await f.createBot("Alice");
      const b = await f.createBot("Bob");
      f.plan({ marker: { name: "message_bot", args: { name: "Bob", message: "hi" } } });
      // A hidden trigger arrives as a marked message, which is how the transcript
      // shows one; it is not a person's turn.
      await f.core.handleRequest({
        id: "marker",
        type: "bots.send",
        botId: a,
        text: `${marker} do the thing`,
        clientMessageId: "cm-marker",
      });
      const results = await f.waitForToolResults(a, 1);

      expect(results[0]).toMatchObject({ isError: true, text: BOT_MESSAGE_NOT_REQUESTED_TEXT });
      expect(await f.exchanges()).toHaveLength(0);
      expect(await deliveries(f, b)).toHaveLength(0);
    },
    30_000,
  );

  it("refuses a turn started by a custom entry kind, even after a person's message", async () => {
    const f = await makeFixture({ guards: true });
    const b = await f.createBot("Bob");
    await f.createBot("Carol");

    // The person chatted with Bob first, so a scan that skipped the custom-kind
    // input would find this real message and call the next turn theirs.
    f.plan({});
    await f.say(b, "hello Bob");

    f.plan({
      ask: [
        { name: "message_bot", args: { name: "Carol", message: "hi" } },
        { name: "remember", args: { kind: "fact", text: "Carol owns the deploy." } },
      ],
    });

    // An input placed as a custom entry kind still carries a user message, but
    // it is not a `pi.user` entry: the classification stops at it and answers
    // background, so a bot-started turn can never pass as a person's this way.
    const conv = (await f.harness.conversation(Number(b) as ConversationId, ctx)) as Conversation;
    await conv.submit(
      {
        type: "input",
        content: "ask Carol to help",
        entry: { kind: "test.custom", data: { hidden: true } },
        requestId: "custom-kind-1",
      },
      ctx,
    );

    const results = await f.waitForToolResults(b, 2);
    // Every human-only guard refuses: the send, and the memory write.
    expect(results[0]).toMatchObject({ isError: true, text: BOT_MESSAGE_NOT_REQUESTED_TEXT });
    expect(results[1]).toMatchObject({ isError: true, text: MEMORY_NOT_REQUESTED_TEXT });
    expect(await f.exchanges()).toHaveLength(0);
    expect(await f.memory!.list(Number(b) as ConversationId)).toEqual([]);
  }, 90_000);

  it("refuses messaging itself, an unknown name and an ambiguous one", async () => {
    const f = await makeFixture();
    const a = await f.createBot("Alice");
    await f.createBot("CI");
    await f.createBot("ci");
    f.plan({
      self: { name: "message_bot", args: { name: "Alice", message: "hi" } },
      unknown: { name: "message_bot", args: { name: "Nobody", message: "hi" } },
      ambiguous: { name: "message_bot", args: { name: "Ci", message: "hi" } },
    });

    await f.say(a, "self message");
    expect((await f.waitForToolResults(a, 1))[0]).toMatchObject({
      isError: true,
      text: 'Error: "Alice" is you. message_bot sends a message to another bot.',
    });

    await f.say(a, "unknown bot");
    expect((await f.waitForToolResults(a, 2))[1]).toMatchObject({
      isError: true,
      text: 'Error: no bot is named "Nobody". The bots are: Alice, CI, ci.',
    });

    await f.say(a, "ambiguous name");
    const third = (await f.waitForToolResults(a, 3))[2]!;
    expect(third.isError).toBe(true);
    expect(third.text).toMatch(/several bots match "Ci": CI \[id \d+\], ci \[id \d+\]/);
    expect(third.text).toContain("one of those ids");

    expect(await f.exchanges()).toHaveLength(0);
  }, 30_000);

  it("refuses an empty message and one over the character limit", async () => {
    // A small injected limit, so a 41-character message is over it without
    // building a very long one: the limit's text is what this test is about.
    const f = await makeFixture({ maxMessageChars: 40 });
    const a = await f.createBot("Alice");
    await f.createBot("Bob");
    f.plan({
      empty: { name: "message_bot", args: { name: "Bob", message: "   " } },
      long: { name: "message_bot", args: { name: "Bob", message: "x".repeat(41) } },
    });

    await f.say(a, "empty message");
    expect((await f.waitForToolResults(a, 1))[0]).toMatchObject({
      isError: true,
      text: 'Error: "message" is empty: write what to say.',
    });

    await f.say(a, "long message");
    const second = (await f.waitForToolResults(a, 2))[1]!;
    expect(second.isError).toBe(true);
    expect(second.text).toBe(
      "Error: that message is 41 characters; a message can be at most 40. Shorten it.",
    );

    expect(await f.exchanges()).toHaveLength(0);
  }, 30_000);

  it("refuses a fourth unanswered message, and frees a slot once one settles", async () => {
    const hold = makeGate();
    const f = await makeFixture({ hold });
    cleanup.push(async () => hold.release());
    const a = await f.createBot("Alice");
    const b = await f.createBot("Bob");
    // Bob is busy, so every delivery queues and nothing settles: a slot is held.
    f.plan({
      hold: { name: "hold_chat", args: {} },
      ask: { name: "message_bot", args: { name: "Bob", message: "hi" } },
    });
    await f.core.handleRequest({
      id: "busy",
      type: "bots.send",
      botId: b,
      text: "hold please",
      clientMessageId: "cm-busy",
    });
    await waitFor(() => sawTool(f, b, "hold_chat"), 60_000);

    for (let turn = 1; turn <= MAX_UNANSWERED_EXCHANGES; turn += 1) {
      await f.say(a, `ask Bob number ${turn}`);
    }
    await f.say(a, "ask Bob again");

    const results = await f.waitForToolResults(a, MAX_UNANSWERED_EXCHANGES + 1);
    expect(results.slice(0, MAX_UNANSWERED_EXCHANGES).every((r) => !r.isError)).toBe(true);
    expect(results[MAX_UNANSWERED_EXCHANGES]).toMatchObject({
      isError: true,
      text:
        `Error: You already have ${MAX_UNANSWERED_EXCHANGES} messages waiting for a reply, which is the limit. ` +
        "Wait for one to come back before sending another.",
    });
    expect(await f.exchanges()).toHaveLength(MAX_UNANSWERED_EXCHANGES);
    expect(await deliveries(f, b)).toHaveLength(0);

    // Bob answers one: that exchange settles, so its slot is free again.
    hold.release();
    await waitFor(
      async () => (await f.exchanges()).some((exchange) => isExchangeSettled(exchange.state)),
      90_000,
    );
    f.plan({ ask: { name: "message_bot", args: { name: "Bob", message: "hi" } } });
    await f.say(a, "ask Bob once more");
    const after = await f.waitForToolResults(a, MAX_UNANSWERED_EXCHANGES + 2);
    expect(after[MAX_UNANSWERED_EXCHANGES + 1]).toMatchObject({
      isError: false,
      text: "Sent to Bob; its reply will come back here.",
    });
    expect(await f.exchanges()).toHaveLength(MAX_UNANSWERED_EXCHANGES + 1);
  }, 180_000);

  it("refuses the fourth send of one human turn, even when they run in parallel", async () => {
    const f = await makeFixture();
    const a = await f.createBot("Alice");
    const b = await f.createBot("Bob");
    // Four calls in one assistant message: the round runs them at once, so only
    // an atomic reserve can keep them inside the cap.
    f.plan({
      ask: [1, 2, 3, 4].map((n) => ({
        name: "message_bot",
        args: { name: "Bob", message: `parallel ${n}` },
      })),
    });

    await f.say(a, "ask Bob four things at once");
    const results = await f.waitForToolResults(a, MAX_EXCHANGES_PER_HUMAN_INPUT + 1);

    expect(results.filter((r) => !r.isError)).toHaveLength(MAX_EXCHANGES_PER_HUMAN_INPUT);
    const refused = results.filter((r) => r.isError);
    expect(refused).toHaveLength(1);
    expect(refused[0]!.text).toContain(
      `You've already sent ${MAX_EXCHANGES_PER_HUMAN_INPUT} messages in this turn, which is the limit.`,
    );
    expect(await f.exchanges()).toHaveLength(MAX_EXCHANGES_PER_HUMAN_INPUT);
    // Three deliveries, placed one turn after another.
    await waitFor(async () => (await deliveries(f, b)).length === MAX_EXCHANGES_PER_HUMAN_INPUT);
  }, 120_000);
});

// ─── Connectors ──────────────────────────────────────────────────────────────

describe("connectors in a delivered turn", () => {
  it("allows them in a delivery even with no human message, and not in an intro turn", async () => {
    const f = await makeFixture({ connectors: true });
    const a = await f.createBot("Alice");
    const b = await f.createBot("Bob");
    const tool = "mcp__sentry__search_issues";

    // The tool is deferred, so the model finds it with tool_search first.  The
    // responder plays that out for the two turns this test is about: the intro
    // trigger and the delivered message (a marker or `delivery:<sender>` user
    // input).  Alice's turn on Bob's forwarded answer (`reply:<sender>`) gets
    // plain text: it is not part of the test, and the fake server's call log is
    // shared, so a connector call there would count as a second `search_issues`.
    const responder: FauxResponseFactory = (context) => {
      const message = newestMessage(context);
      if (message.role === "toolResult") {
        if (message.toolName === "tool_search") {
          return fauxAssistantMessage(fauxToolCall(tool, {}), { stopReason: "toolUse" });
        }
        return fauxAssistantMessage(fauxText("done"));
      }
      const intent = intentOf(message.text);
      if (intent === "ask") {
        return fauxAssistantMessage(
          fauxToolCall("message_bot", { name: "Bob", message: "look in Sentry" }),
          {
            stopReason: "toolUse",
          },
        );
      }
      if (intent === "marker" || intent.startsWith("delivery:")) {
        return fauxAssistantMessage(fauxToolCall("tool_search", { query: "search issues" }), {
          stopReason: "toolUse",
        });
      }
      return fauxAssistantMessage(fauxText("done"));
    };
    f.faux.setResponses(Array.from({ length: 100 }, () => responder));

    // Bob has never been chatted with: an intro-style trigger is still refused,
    // and the connector is never called.
    await f.core.handleRequest({
      id: "intro",
      type: "bots.send",
      botId: b,
      text: `${INTRO_MARKER} introduce yourself`,
      clientMessageId: "cm-intro",
    });
    const intro = await f.waitForToolResults(b, 2);
    expect(intro.map((r) => r.toolName)).toEqual(["tool_search", tool]);
    expect(intro[1]).toMatchObject({ isError: true, text: CONNECTOR_NOT_REQUESTED_TEXT });
    expect(f.server!.calls).toEqual([]);

    // The delivery is a request the person started, relayed by Alice: connectors
    // work, and Bob still has no human message of its own.
    await f.say(a, "ask Bob about Sentry");
    await f.waitForToolResults(b, 4);

    const results = await f.toolResults(b);
    expect(results.slice(2).map((r) => r.toolName)).toEqual(["tool_search", tool]);
    expect(results[3]).toMatchObject({ isError: false, text: "found one issue" });
    expect(f.server!.calls).toEqual(["search_issues"]);
    expect((await userTexts(f, b)).some((text) => !text.startsWith(HYDRA_MARKER_PREFIX))).toBe(
      false,
    );
  }, 90_000);
});

// ─── Reciprocal sends and idempotency ───────────────────────────────────────

describe("reciprocal sends", () => {
  it("deliver once each and cannot produce further messages", async () => {
    const f = await makeFixture();
    const a = await f.createBot("Alice");
    const b = await f.createBot("Bob");
    // Each delivered turn tries to send onwards and is refused: a reply is the
    // end of the exchange, not a new one (no chains, no loops).  All four turns
    // are scripted up front, because a delivery can start the moment a person's
    // tool call returns.
    f.plan({
      ask: { name: "message_bot", args: { name: "Bob", message: "over to you" } },
      hand: { name: "message_bot", args: { name: "Alice", message: "over to you" } },
      "delivery:Alice": { name: "message_bot", args: { name: "Bob", message: "and again" } },
      "delivery:Bob": { name: "message_bot", args: { name: "Alice", message: "and again" } },
    });

    // Both people's turns happen at the same moment.
    await Promise.all([f.say(a, "ask Bob about the deploy"), f.say(b, "hand Alice the review")]);
    await f.waitForToolResults(a, 1);
    await f.waitForToolResults(b, 1);
    await waitFor(
      async () => (await f.toolResults(a)).length >= 2 && (await f.toolResults(b)).length >= 2,
    );

    for (const bot of [a, b]) {
      const refused = (await f.toolResults(bot))
        .filter((r) => r.toolName === "message_bot")
        .at(-1)!;
      expect(refused).toMatchObject({ isError: true, text: BOT_MESSAGE_NOT_REQUESTED_TEXT });
    }
    expect(await f.exchanges()).toHaveLength(2);
    expect(await deliveries(f, a)).toHaveLength(1);
    expect(await deliveries(f, b)).toHaveLength(1);
  }, 120_000);
});

describe("crash and replay", () => {
  it("recovers a reservation that never reached pi-durable, once", async () => {
    const f = await makeFixture({
      seams: {
        beforeSubmit: () => {
          throw new Error("crash before the input was admitted");
        },
      },
    });
    const a = await f.createBot("Alice");
    const b = await f.createBot("Bob");

    await expect(f.service.send(sendInput(a, b))).rejects.toThrow("crash before");
    const [reserved] = await f.exchanges();
    expect(reserved).toMatchObject({ state: "reserved", submissionId: 0 });
    expect(await deliveries(f, b)).toHaveLength(0);

    // The next start resubmits the same payload under the same request id.
    await f.service.recover();
    const [recovered] = await f.exchanges();
    expect(recovered).toMatchObject({ state: "submitted", requestId: reserved!.requestId });
    expect(recovered!.submissionId).toBeGreaterThan(0);
    expect(await deliveries(f, b)).toHaveLength(1);

    // A second recovery, and a replay of the same tool call, add nothing.
    await f.service.recover();
    expect(await f.service.send(sendInput(a, b))).toMatchObject({ ok: true, replay: true });
    expect(await f.exchanges()).toHaveLength(1);
    expect(await deliveries(f, b)).toHaveLength(1);
  }, 30_000);

  it("records a delivery admitted before the crash without resubmitting", async () => {
    const f = await makeFixture({
      seams: {
        afterSubmit: () => {
          throw new Error("crash after the input was admitted");
        },
      },
    });
    const a = await f.createBot("Alice");
    const b = await f.createBot("Bob");
    // pi-durable 1.7 starts scheduling on any submit, so the recipient would answer
    // before the recovery below: keep its turn in flight, as the test assumes.
    const gate = makeGate();
    cleanup.push(async () => gate.release());
    planTurns(f, {}, { answer: "done", wait: gate });

    await expect(f.service.send(sendInput(a, b))).rejects.toThrow("crash after");
    const [reserved] = await f.exchanges();
    // The input is durable; only the recorded state lags behind.
    expect(reserved).toMatchObject({ state: "reserved", submissionId: 0 });
    expect(await deliveries(f, b)).toHaveLength(1);

    await f.service.recover();
    const [recovered] = await f.exchanges();
    expect(recovered).toMatchObject({ state: "submitted" });
    expect(recovered!.submissionId).toBeGreaterThan(0);
    expect(await deliveries(f, b)).toHaveLength(1);
    expect(await f.exchanges()).toHaveLength(1);
  }, 30_000);

  it("ignores a placed or done continue that carries an exchange's request id", async () => {
    const f = await makeFixture();
    const a = await f.createBot("Alice");
    const b = await f.createBot("Bob");
    const gate = makeGate();
    cleanup.push(async () => gate.release());
    planTurns(f, {}, { answer: "done", wait: gate });

    await f.service.send(sendInput(a, b));
    const [before] = await f.exchanges();
    expect(before).toMatchObject({ state: "submitted" });

    // A continue has no input entry: it is neither a placement nor a settlement.
    for (const status of ["placed", "done"] as const) {
      const record = {
        id: 9_000,
        conversationId: Number(b),
        type: "continue",
        status,
        requestId: before!.requestId,
        ...(status === "done" ? { answer: 1 } : {}),
      } as unknown as SubmissionRecord;
      await f.service.noteSubmission(Number(b) as ConversationId, record);
    }
    const [after] = await f.exchanges();
    expect(after).toMatchObject({ state: "submitted" });
    expect(after!.submissionId).toBe(before!.submissionId);
  }, 30_000);

  it("sends once when the same tool call is made twice", async () => {
    const f = await makeFixture();
    const a = await f.createBot("Alice");
    const b = await f.createBot("Bob");
    f.plan({});

    const first = await f.service.send(sendInput(a, b));
    const again = await f.service.send(sendInput(a, b));

    expect(first).toMatchObject({ ok: true, replay: false });
    expect(again).toMatchObject({ ok: true, replay: true });
    expect(await f.exchanges()).toHaveLength(1);
    expect(await deliveries(f, b)).toHaveLength(1);
    // A different tool call is a different message, subject to the caps; it is
    // a follow-up, so it is placed once Bob's turn on the first one ends.
    expect(await f.service.send(sendInput(a, b, "task-2", "call-2"))).toMatchObject({
      ok: true,
      replay: false,
    });
    expect(await f.exchanges()).toHaveLength(2);
    await waitFor(async () => (await deliveries(f, b)).length === 2);
  }, 60_000);

  it("keeps two sends apart when the provider reuses one call id", async () => {
    const f = await makeFixture();
    const a = await f.createBot("Alice");
    const b = await f.createBot("Bob");
    f.plan({});

    // The provider supplies call ids and pi-durable does not enforce that they
    // are unique, so two separate calls can carry the same one.  The reservation
    // is keyed on the tool task, so the second is a new message, not a replay.
    const first = await f.service.send(sendInput(a, b, "task-a", "call-x"));
    const second = await f.service.send(sendInput(a, b, "task-b", "call-x"));

    expect(first).toMatchObject({ ok: true, replay: false });
    expect(second).toMatchObject({ ok: true, replay: false });
    const exchanges = await f.exchanges();
    expect(exchanges).toHaveLength(2);
    expect(exchanges.map((exchange) => exchange.callId)).toEqual(["call-x", "call-x"]);
    expect(exchanges.map((exchange) => exchange.taskId)).toEqual(["task-a", "task-b"]);
    await waitFor(async () => (await deliveries(f, b)).length === 2);
  }, 60_000);
});

// ─── Forwarding B's answer to A ──────────────────────────────────────────────

describe("forwarding the answer", () => {
  it("sends the sender exactly one reply input, and settles the exchange", async () => {
    const f = await makeFixture();
    const a = await f.createBot("Alice");
    const b = await f.createBot("Bob");
    planTurns(f, {
      ask: { calls: { name: "message_bot", args: { name: "Bob", message: "what changed?" } } },
      "delivery:Alice": { answer: "The deploy is green." },
    });

    await f.say(a, "ask Bob what changed");
    await f.waitForToolResults(a, 1);
    // Bob answers, and Alice's chat gets it back as an ordinary input.
    await waitFor(async () => (await reportTexts(f, a)).length === 1, 90_000);

    expect(await reportTexts(f, a)).toEqual(["[Hydra reply from Bob]\nThe deploy is green."]);
    // An ordinary `pi.user` input under the exchange's own report request id.
    const reply = (await reports(f, a))[0]!;
    expect(reply.kind).toBe("pi.user");
    const exchange = await waitForState(f, "relayed");
    expect(exchange).toMatchObject({
      state: "relayed",
      reason: "",
      settledAt: exchange.settledAt,
      finishedAt: exchange.finishedAt,
    });
    expect(exchange.report).toMatchObject({
      kind: "answer",
      text: "[Hydra reply from Bob]\nThe deploy is green.",
      cut: false,
      requestId: `${BOT_REPLY_REQUEST_PREFIX}${exchange.id}`,
    });
    expect(exchange.report!.createdAt).toBeGreaterThan(0);
    expect(exchange.report!.submittedAt).toBeGreaterThan(0);
    expect(exchange.finishedAt).toBeGreaterThan(0);
    expect(exchange.settledAt).toBeGreaterThan(0);
    // Exactly one submission per exchange, delivery and report.
    expect(await submissionsFor(f, a, exchange.report!.requestId)).toHaveLength(1);
    expect(await submissionsFor(f, b, exchange.requestId)).toHaveLength(1);
  }, 120_000);

  it("cuts a long answer at the report limit and says it was cut", async () => {
    // A small injected limit: the faux provider streams a character per token.
    const f = await makeFixture({ maxReportChars: 20 });
    const a = await f.createBot("Alice");
    await f.createBot("Bob");
    planTurns(f, {
      ask: { calls: { name: "message_bot", args: { name: "Bob", message: "what changed?" } } },
      "delivery:Alice": { answer: "one two three four five six" },
    });

    await f.say(a, "ask Bob what changed");
    await waitFor(async () => (await reportTexts(f, a)).length === 1, 120_000);

    const exchange = await onlyExchange(f);
    expect(exchange.report).toMatchObject({ kind: "answer", cut: true });
    expect(exchange.report!.text).toBe(
      "[Hydra reply from Bob]\none two three four f\n\n[reply cut at 20 characters]",
    );
    expect(await reportTexts(f, a)).toEqual([exchange.report!.text]);
  }, 120_000);

  it("makes the sender's reply turn background for every guard", async () => {
    const f = await makeFixture({ guards: true });
    const a = await f.createBot("Alice");
    await f.createBot("Bob");
    await f.createBot("Carol");
    planTurns(f, {
      ask: { calls: { name: "message_bot", args: { name: "Bob", message: "what changed?" } } },
      "delivery:Alice": { answer: "Green." },
      // Alice's turn on the forwarded answer tries everything a person's may do.
      "reply:Bob": {
        calls: [
          { name: "probe_guards", args: {} },
          { name: "remember", args: { kind: "fact", text: "Bob said it was green." } },
          {
            name: "create_routine",
            args: { name: "Deploy", instruction: "Report.", kind: "every", every_minutes: 30 },
          },
          { name: "message_bot", args: { name: "Carol", message: "pass it on" } },
        ],
      },
    });

    await f.say(a, "ask Bob what changed");
    await waitFor(async () => (await f.toolResults(a)).length >= 5, 120_000);
    const byTool = new Map((await f.toolResults(a)).map((result) => [result.toolName, result]));

    expect(byTool.get("remember")).toMatchObject({
      isError: true,
      text: MEMORY_NOT_REQUESTED_TEXT,
    });
    expect(byTool.get("create_routine")).toMatchObject({ isError: true, text: NOT_REQUESTED_TEXT });
    expect(byTool.get("message_bot")?.isError).toBe(true);
    expect(byTool.get("probe_guards")?.isError).toBe(false);

    // A reply turn is background: it can reach connectors, but nothing else.
    expect(f.probes.at(-1)).toEqual({
      human: false,
      background: true,
      anyHuman: true,
      delivery: false,
    });
    expect(await f.memory!.list(Number(a) as ConversationId)).toEqual([]);
    expect(await f.exchanges()).toHaveLength(1);
    // Exactly one report: the guards above never sent anything onwards.
    expect(await reports(f, a)).toHaveLength(1);
  }, 180_000);
});

// ─── Endings without an answer ───────────────────────────────────────────────

describe("endings without an answer", () => {
  it("gives a quiet notice when the bot narrates and then answers NO_REPLY", async () => {
    const f = await makeFixture();
    const a = await f.createBot("Alice");
    await f.createBot("Bob");
    planTurns(f, {
      ask: {
        calls: { name: "message_bot", args: { name: "Bob", message: "anything to report?" } },
      },
      // Narration and a tool round first; the final answer is the sentinel, which
      // leaves the sender nothing to relay.
      "delivery:Alice": {
        narration: "Let me check the other bots first.",
        calls: { name: "list_bots", args: {} },
        answer: "NO_REPLY",
      },
    });

    await f.say(a, "ask Bob if anything is up");
    await waitFor(async () => (await reportTexts(f, a)).length === 1, 120_000);
    await waitForState(f, "relayed", 120_000);

    const exchange = await onlyExchange(f);
    expect(exchange.state).toBe("relayed");
    expect(exchange.reason).toBe("quiet");
    expect(exchange.report).toMatchObject({ kind: "notice", cut: false });
    expect(exchange.report!.text).toBe("[Hydra no reply from Bob]\nBob had nothing to add.");
    // The narration never reached Alice: one notice, no reply.
    expect(await reportTexts(f, a)).toEqual([exchange.report!.text]);
    expect(JSON.stringify(await history(f, a))).not.toContain("check the other bots");
  }, 120_000);

  it("gives a quiet notice when the bot's final answer has no visible text", async () => {
    const f = await makeFixture();
    const a = await f.createBot("Alice");
    await f.createBot("Bob");
    planTurns(f, {
      ask: {
        calls: { name: "message_bot", args: { name: "Bob", message: "anything to report?" } },
      },
      "delivery:Alice": { answer: "" },
    });

    await f.say(a, "ask Bob if anything is up");
    await waitFor(async () => (await reportTexts(f, a)).length === 1, 120_000);
    await waitForState(f, "relayed", 120_000);

    const exchange = await onlyExchange(f);
    expect(exchange.state).toBe("relayed");
    expect(exchange.reason).toBe("quiet");
    expect(exchange.report).toMatchObject({ kind: "notice" });
    expect(await reportTexts(f, a)).toEqual(["[Hydra no reply from Bob]\nBob had nothing to add."]);
  }, 120_000);

  it("gives one sanitised notice when the recipient's run fails", async () => {
    const secret = "sk-ant-provider-text-that-must-not-be-stored";
    const f = await makeFixture({ settings: { retry: { enabled: false } } });
    const a = await f.createBot("Alice");
    await f.createBot("Bob");
    planTurns(f, {
      ask: { calls: { name: "message_bot", args: { name: "Bob", message: "what changed?" } } },
      "delivery:Alice": {
        error: `401 Unauthorized: invalid x-api-key ${secret} at https://api.example.test/v1`,
      },
    });

    await f.say(a, "ask Bob what changed");
    await waitFor(async () => (await reportTexts(f, a)).length === 1, 120_000);
    await waitForState(f, "relayed", 120_000);

    const exchange = await onlyExchange(f);
    expect(exchange.state).toBe("relayed");
    expect(exchange.reason).toBe("model_error");
    expect(exchange.report).toMatchObject({ kind: "notice" });
    expect(exchange.report!.text).toBe("[Hydra no reply from Bob]\nBob couldn't answer that.");
    // Nothing of the provider's error reached the record or the sender's chat.
    const stored = JSON.stringify(exchange);
    expect(stored).not.toContain(secret);
    expect(stored).not.toContain("Unauthorized");
    expect(stored).not.toContain("api.example.test");
    expect(await reportTexts(f, a)).toEqual([exchange.report!.text]);
  }, 120_000);

  it("gives one notice when the recipient is stopped before it answers", async () => {
    const hold = makeGate();
    const f = await makeFixture({ hold });
    // Whatever the test gets to, teardown must never wait on the held turn.
    cleanup.push(async () => hold.release());
    const a = await f.createBot("Alice");
    const b = await f.createBot("Bob");
    planTurns(f, {
      hold: { calls: { name: "hold_chat", args: {} } },
      ask: { calls: { name: "message_bot", args: { name: "Bob", message: "what changed?" } } },
    });
    // Bob is busy, so Alice's delivery is queued behind his held turn.
    await f.core.handleRequest({
      id: "busy",
      type: "bots.send",
      botId: b,
      text: "hold please",
      clientMessageId: "cm-busy",
    });
    await waitFor(() => sawTool(f, b, "hold_chat"), 60_000);

    await f.say(a, "ask Bob what changed");
    await f.waitForToolResults(a, 1);
    expect((await onlyExchange(f)).state).toBe("submitted");

    // Stopping Bob withdraws his queued inputs and ends his held turn.
    await stopBotWith(f, b, hold);
    await waitFor(async () => (await reportTexts(f, a)).length === 1, 90_000);
    await waitForState(f, "relayed", 90_000);

    const exchange = await onlyExchange(f);
    expect(exchange.state).toBe("relayed");
    expect(exchange.reason).toBe("stopped");
    expect(exchange.report).toMatchObject({ kind: "notice" });
    expect(exchange.report!.text).toBe(
      "[Hydra no reply from Bob]\nBob was stopped before it answered.",
    );
    // The queued delivery was withdrawn, never placed, and only one notice came.
    expect(await deliveries(f, b)).toHaveLength(0);
    expect(await reportTexts(f, a)).toEqual([exchange.report!.text]);
  }, 180_000);

  it("gives one notice, and forwards no answer, when a queued delivery expires", async () => {
    // A controlled clock: the deadline passes only when the test moves it.
    let clock = 0;
    const hold = makeGate();
    const f = await makeFixture({ hold, now: () => clock, deadlineMs: 1_000 });
    cleanup.push(async () => hold.release());
    const a = await f.createBot("Alice");
    const b = await f.createBot("Bob");
    planTurns(f, {
      hold: { calls: { name: "hold_chat", args: {} } },
      ask: { calls: { name: "message_bot", args: { name: "Bob", message: "what changed?" } } },
      "delivery:Alice": { answer: "Too late." },
    });
    await f.core.handleRequest({
      id: "busy",
      type: "bots.send",
      botId: b,
      text: "hold please",
      clientMessageId: "cm-busy",
    });
    await waitFor(() => sawTool(f, b, "hold_chat"), 60_000);

    await f.say(a, "ask Bob what changed");
    await f.waitForToolResults(a, 1);
    const queued = await onlyExchange(f);
    expect(queued.state).toBe("submitted");
    expect(await submissionStatus(f, b, queued.requestId)).toBe("queued");

    // The sweep withdraws the input at its deadline, and Bob is told why.
    clock = 5_000;
    await f.service.reconcile();
    await waitFor(async () => (await reportTexts(f, a)).length === 1, 90_000);
    await waitForState(f, "relayed", 90_000);
    const expired = await onlyExchange(f);
    expect(expired.reason).toBe("expired");
    expect(expired.report!.text).toBe(
      "[Hydra no reply from Bob]\nBob didn't get to that message in time.",
    );
    // Withdrawn, not run and not re-admitted: one submission, settled unanswered
    // by the sweep's own abort.
    const withdrawn = await submissionsFor(f, b, expired.requestId);
    expect(withdrawn).toHaveLength(1);
    expect(withdrawn[0]).toMatchObject({ status: "unanswered", reason: "aborted" });

    // Freeing Bob afterwards forwards nothing: expiry already settled it.
    hold.release();
    await sleep(3_000);
    expect(await deliveries(f, b)).toHaveLength(0);
    expect(await reportTexts(f, a)).toEqual([expired.report!.text]);
    const after = await onlyExchange(f);
    expect(after.report!.kind).toBe("notice");
    expect(after.state).toBe("relayed");
    expect(after.reason).toBe("expired");
  }, 180_000);

  it("expires nothing whose delivery was already placed", async () => {
    const hold = makeGate();
    let clock = 0;
    const f = await makeFixture({ hold, now: () => clock, deadlineMs: 1_000 });
    // Whatever the test gets to, teardown must never wait on the held turn.
    cleanup.push(async () => hold.release());
    const a = await f.createBot("Alice");
    const b = await f.createBot("Bob");
    planTurns(f, {
      ask: { calls: { name: "message_bot", args: { name: "Bob", message: "what changed?" } } },
      // Bob is answering, in flight, while the deadline passes and the sweep runs.
      "delivery:Alice": {
        calls: { name: "hold_chat", args: {} },
        answer: "one two three four five six seven",
      },
    });

    await f.say(a, "ask Bob what changed");
    await waitFor(() => sawTool(f, b, "hold_chat"), 60_000);
    // Past the deadline, with a sweep run while the delivery is placed: a placed
    // input is work in progress, so only the answer can end it.
    clock = 5_000;
    await f.service.reconcile();
    expect(await onlyExchange(f)).toMatchObject({ state: "submitted", reason: "" });
    hold.release();
    await waitFor(async () => (await reportTexts(f, a)).length === 1, 120_000);
    await waitForState(f, "relayed", 120_000);

    const exchange = await onlyExchange(f);
    // Placement won the race: the answer was forwarded and no notice was ever sent.
    expect(exchange.report).toMatchObject({ kind: "answer" });
    expect(exchange.report!.text).toBe("[Hydra reply from Bob]\none two three four five six seven");
    expect(await reportTexts(f, a)).toEqual([exchange.report!.text]);
    expect(exchange.state).toBe("relayed");
  }, 120_000);
});

// ─── Stopping the sender's relay ─────────────────────────────────────────────

describe("stopping the sender", () => {
  it("settles a queued relay as relay-failed and never resubmits it", async () => {
    const hold = makeGate();
    // Alice's own turn stays in flight until she is stopped, so Bob's answer
    // queues behind it.  The abort ends the wait, so nothing has to release it.
    const work = makeGate();
    const f = await makeFixture({ hold });
    cleanup.push(async () => hold.release());
    const a = await f.createBot("Alice");
    const b = await f.createBot("Bob");
    planTurns(f, {
      hold: { calls: { name: "hold_chat", args: {} } },
      ask: { calls: { name: "message_bot", args: { name: "Bob", message: "what changed?" } } },
      "delivery:Alice": { answer: "Green." },
      // Alice's own turn stays in flight, so Bob's answer queues behind it.
      work: { wait: work, answer: "waiting waiting waiting waiting waiting" },
    });

    // Bob is busy first, so Alice's delivery waits for him.
    await f.core.handleRequest({
      id: "busy",
      type: "bots.send",
      botId: b,
      text: "hold please",
      clientMessageId: "cm-busy",
    });
    await waitFor(() => sawTool(f, b, "hold_chat"), 60_000);

    await f.say(a, "ask Bob what changed");
    expect((await onlyExchange(f)).state).toBe("submitted");
    // Alice is busy with her own long turn when Bob's answer arrives.
    await f.core.handleRequest({
      id: "alice-work",
      type: "bots.send",
      botId: a,
      text: "work please",
      clientMessageId: "cm-alice-work",
    });
    hold.release();

    const reportRequestId = `${BOT_REPLY_REQUEST_PREFIX}1`;
    await waitFor(
      async () => (await submissionStatus(f, a, reportRequestId)) === "queued",
      120_000,
    );
    expect(await reportTexts(f, a)).toHaveLength(0);

    // Stopping Alice withdraws the relay she never ran.
    await stopBot(f, a);
    await waitForState(f, "relay_failed", 90_000);

    const exchange = await onlyExchange(f);
    expect(exchange.reason).toBe("sender_stopped");
    expect(exchange.report!.kind).toBe("answer");
    expect(exchange.finishedAt).toBeGreaterThan(0);
    // The relay was admitted once, withdrawn, and never re-admitted.
    expect(await submissionsFor(f, a, reportRequestId)).toHaveLength(1);
    expect(await reportTexts(f, a)).toHaveLength(0);
    await f.service.reconcile();
    expect((await onlyExchange(f)).state).toBe("relay_failed");
    expect(await submissionsFor(f, a, reportRequestId)).toHaveLength(1);
    expect(await reportTexts(f, a)).toHaveLength(0);
  }, 240_000);

  it("does not cancel the recipient's work", async () => {
    const hold = makeGate();
    const f = await makeFixture({ hold });
    cleanup.push(async () => hold.release());
    const a = await f.createBot("Alice");
    const b = await f.createBot("Bob");
    planTurns(f, {
      hold: { calls: { name: "hold_chat", args: {} } },
      ask: { calls: { name: "message_bot", args: { name: "Bob", message: "what changed?" } } },
      "delivery:Alice": { answer: "Green." },
    });
    await f.core.handleRequest({
      id: "busy",
      type: "bots.send",
      botId: b,
      text: "hold please",
      clientMessageId: "cm-busy",
    });
    await waitFor(() => sawTool(f, b, "hold_chat"), 60_000);

    await f.say(a, "ask Bob what changed");
    expect((await onlyExchange(f)).state).toBe("submitted");

    // Alice is stopped while Bob has not answered: his delivery must survive.
    await stopBot(f, a);
    expect((await onlyExchange(f)).state).toBe("submitted");
    expect(await submissionStatus(f, b, (await onlyExchange(f)).requestId)).toBe("queued");

    // Bob answers when he is free, and the answer still reaches Alice's chat.
    hold.release();
    await waitFor(async () => (await reportTexts(f, a)).length === 1, 120_000);
    const exchange = await waitForState(f, "relayed");
    expect(exchange.report).toMatchObject({
      kind: "answer",
      text: "[Hydra reply from Bob]\nGreen.",
    });
    expect(await deliveries(f, b)).toHaveLength(1);
  }, 240_000);

  it("keeps a final status when the sender's relay run fails", async () => {
    const f = await makeFixture({ settings: { retry: { enabled: false } } });
    const a = await f.createBot("Alice");
    await f.createBot("Bob");
    planTurns(f, {
      ask: { calls: { name: "message_bot", args: { name: "Bob", message: "what changed?" } } },
      "delivery:Alice": { answer: "Green." },
      "reply:Bob": { error: "500 upstream failure at https://api.example.test/v2" },
    });

    await f.say(a, "ask Bob what changed");
    await waitForState(f, "relay_failed", 120_000);

    const exchange = await onlyExchange(f);
    expect(exchange.reason).toBe("model_error");
    // The payload is still there for the sender's chat to show.
    expect(exchange.report).toMatchObject({
      kind: "answer",
      text: "[Hydra reply from Bob]\nGreen.",
    });
    expect(exchange.finishedAt).toBeGreaterThan(0);
    expect(JSON.stringify(exchange)).not.toContain("api.example.test");
    // It was admitted once and settled; a later pass submits nothing again.
    expect(await submissionsFor(f, a, exchange.report!.requestId)).toHaveLength(1);
    await f.service.reconcile();
    expect((await onlyExchange(f)).state).toBe("relay_failed");
    expect(await submissionsFor(f, a, exchange.report!.requestId)).toHaveLength(1);
  }, 180_000);

  it("admits no relay for a sender stopped while the admission was waiting", async () => {
    const entered = makeGate();
    const hold = makeGate();
    const f = await makeFixture({
      seams: {
        // Stands in for any long step between deciding to admit the relay and
        // admitting it: Alice is stopped in exactly that window.
        beforeReportSubmit: async () => {
          entered.release();
          await hold.promise;
        },
      },
    });
    cleanup.push(async () => hold.release());
    const a = await f.createBot("Alice");
    await f.createBot("Bob");
    planTurns(f, {
      ask: { calls: { name: "message_bot", args: { name: "Bob", message: "what changed?" } } },
      "delivery:Alice": { answer: "Green." },
    });

    await f.say(a, "ask Bob what changed");
    await within(entered.promise, "the report admission boundary");
    // The answer is durable and Bob's side is settled; only the admission waits.
    expect((await onlyExchange(f)).state).toBe("answered");

    // Alice is stopped while her relay is mid-admission.  The stop must not wait
    // for that admission, and the admission must not outlive it.
    const stopping = stopBot(f, a);
    await waitFor(async () => (await onlyExchange(f)).state === "relay_failed", 90_000);
    hold.release();
    await within(stopping, "the stop");

    const exchange = await onlyExchange(f);
    expect(exchange.state).toBe("relay_failed");
    expect(exchange.reason).toBe("sender_stopped");
    expect(exchange.report).toMatchObject({
      kind: "answer",
      text: "[Hydra reply from Bob]\nGreen.",
    });
    // Nothing was admitted, so Alice's chat never received the relay and never ran
    // a turn on it.
    expect(await submissionsFor(f, a, exchange.report!.requestId)).toHaveLength(0);
    expect(await reports(f, a)).toHaveLength(0);
    expect(await f.toolResults(a)).toHaveLength(1);

    // And no later pass resurrects it.
    await f.service.reconcile();
    await sleep(1_500);
    expect((await onlyExchange(f)).state).toBe("relay_failed");
    expect(await submissionsFor(f, a, exchange.report!.requestId)).toHaveLength(0);
    expect(await reports(f, a)).toHaveLength(0);
  }, 240_000);
});

// ─── Stop attribution ───────────────────────────────────────────────────────

describe("stop attribution", () => {
  /**
   * A fixture where Bob is busy, so Alice's delivery is queued behind him and the
   * sweep has nothing to do until the test acts.
   */
  async function busyRecipient(
    seams: ExchangeSeams,
  ): Promise<{ f: Fixture; a: string; b: string; requestId: string }> {
    const hold = makeGate();
    const f = await makeFixture({ hold, seams });
    cleanup.push(async () => hold.release());
    const a = await f.createBot("Alice");
    const b = await f.createBot("Bob");
    planTurns(f, {
      hold: { calls: { name: "hold_chat", args: {} } },
      ask: { calls: { name: "message_bot", args: { name: "Bob", message: "what changed?" } } },
      "delivery:Alice": { answer: "Green." },
    });
    await f.core.handleRequest({
      id: "busy",
      type: "bots.send",
      botId: b,
      text: "hold please",
      clientMessageId: "cm-busy",
    });
    await waitFor(() => sawTool(f, b, "hold_chat"), 60_000);
    await f.say(a, "ask Bob what changed");
    const queued = await onlyExchange(f);
    expect(queued.state).toBe("submitted");
    expect(await submissionStatus(f, b, queued.requestId)).toBe("queued");
    return { f, a, b, requestId: queued.requestId };
  }

  /**
   * Withdraw the queued delivery the way `bots.stop` does, holding the watcher's
   * own first attempt to record it, so the pass this test runs is the one that
   * reaches the deadline check.
   */
  function withdrawalSeam(): { seams: ExchangeSeams; entered: Gate; gate: Gate } {
    const entered = makeGate();
    const gate = makeGate();
    let once = true;
    return {
      entered,
      gate,
      seams: {
        beforeOutcome: async () => {
          if (!once) return;
          once = false;
          entered.release();
          await gate.promise;
        },
      },
    };
  }

  it("settles a queued delivery a stop withdrew as stopped, not expired", async () => {
    const { seams, entered, gate } = withdrawalSeam();
    const { f, a, b, requestId } = await busyRecipient(seams);
    cleanup.push(async () => gate.release());

    // Exactly the order `bots.stop` uses: the intent, then the abort.
    await f.service.noteStopIntent(Number(b) as ConversationId);
    const submission = (await submissionsFor(f, b, requestId))[0]!;
    expect(await f.harness.abortSubmission(submission.id, ctx, Number(b) as ConversationId)).toBe(
      "aborted",
    );
    await within(entered.promise, "the withdrawal");

    // A reconciliation that arrives before the stop's own settlement: the deadline
    // is an hour away, so this can only ever be the stop.
    await f.service.reconcile();
    await waitForState(f, "relayed", 120_000);

    const exchange = await onlyExchange(f);
    expect(exchange.reason).toBe("stopped");
    expect(exchange.report!.text).toBe(
      "[Hydra no reply from Bob]\nBob was stopped before it answered.",
    );
    expect(await reportTexts(f, a)).toEqual([exchange.report!.text]);
  }, 240_000);

  it("never calls a withdrawal before the deadline an expiry", async () => {
    const { seams, entered, gate } = withdrawalSeam();
    const { f, a, b, requestId } = await busyRecipient(seams);
    cleanup.push(async () => gate.release());

    // No stop: something else withdrew the queued delivery — a chat reset, say —
    // and the deadline is still an hour away.
    const submission = (await submissionsFor(f, b, requestId))[0]!;
    expect(await f.harness.abortSubmission(submission.id, ctx, Number(b) as ConversationId)).toBe(
      "aborted",
    );
    await within(entered.promise, "the withdrawal");

    await f.service.reconcile();
    await waitForState(f, "relayed", 120_000);

    const exchange = await onlyExchange(f);
    expect(exchange.reason).toBe("aborted");
    expect(exchange.report!.text).toBe("[Hydra no reply from Bob]\nBob couldn't answer that.");
    expect(await reportTexts(f, a)).toEqual([exchange.report!.text]);
  }, 240_000);

  it("settles an active delivery as stopped, not failed", async () => {
    const hold = makeGate();
    const f = await makeFixture({ hold, settings: { retry: { enabled: false } } });
    cleanup.push(async () => hold.release());
    const a = await f.createBot("Alice");
    const b = await f.createBot("Bob");
    planTurns(f, {
      ask: { calls: { name: "message_bot", args: { name: "Bob", message: "what changed?" } } },
      // Bob's run on the delivery is placed and holding when he is stopped, so the
      // abort settles a run that was really active.
      "delivery:Alice": { calls: { name: "hold_chat", args: {} } },
    });

    await f.say(a, "ask Bob what changed");
    await waitFor(() => sawTool(f, b, "hold_chat"), 60_000);
    expect((await onlyExchange(f)).state).toBe("submitted");

    await stopBotWith(f, b, hold);
    await waitForState(f, "relayed", 120_000);

    const exchange = await onlyExchange(f);
    expect(exchange.reason).toBe("stopped");
    expect(exchange.report).toMatchObject({ kind: "notice" });
    expect(exchange.report!.text).toBe(
      "[Hydra no reply from Bob]\nBob was stopped before it answered.",
    );
    expect(await reportTexts(f, a)).toEqual([exchange.report!.text]);
    expect(await deliveries(f, b)).toHaveLength(1);
  }, 240_000);
});

// ─── Crashes at each forwarding boundary ─────────────────────────────────────

describe("crash at each forwarding boundary", () => {
  /** A fresh SQLite database in its own temp dir, removed after the test. */
  async function database(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), "hydra-botmsg-"));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    return join(dir, "harness.sqlite");
  }

  it("forwards once after a crash between the answer and its record", async () => {
    const dbPath = await database();
    const entered = makeGate();
    const hold = makeGate();
    const first = await makeFixture({
      storage: await openNodeSqliteStorage(dbPath),
      seams: {
        // Stand in for the process dying between reading Bob's answer and
        // recording it: his delivery is answered on disk, nothing else is.
        beforeOutcome: async () => {
          entered.release();
          await hold.promise;
        },
      },
    });
    const a = await first.createBot("Alice");
    const b = await first.createBot("Bob");
    first.plan({ ask: { name: "message_bot", args: { name: "Bob", message: "what changed?" } } });

    await first.say(a, "ask Bob what changed");
    await within(entered.promise, "the answer boundary");
    const [pending] = await first.exchanges();
    expect(pending).toMatchObject({ state: "submitted", report: null });
    // The answer is durable; only the record of it is missing.
    expect((await submissionsFor(first, b, pending!.requestId))[0]).toMatchObject({
      status: "done",
    });
    expect(
      await submissionsFor(first, a, `${BOT_REPLY_REQUEST_PREFIX}${pending!.id}`),
    ).toHaveLength(0);
    await stopFixture(first);

    // The next daemon reads the answer, persists the report and forwards it once.
    const second = await makeFixture({
      storage: await openNodeSqliteStorage(dbPath),
      responder: () => fauxAssistantMessage(fauxText("done")),
    });
    await waitForState(second, "relayed", 120_000);
    const [recovered] = await second.exchanges();
    expect(recovered!.report).toMatchObject({
      kind: "answer",
      requestId: `${BOT_REPLY_REQUEST_PREFIX}${recovered!.id}`,
      text: "[Hydra reply from Bob]\ndone",
    });
    expect(await reportTexts(second, a)).toEqual(["[Hydra reply from Bob]\ndone"]);
    expect(await submissionsFor(second, b, recovered!.requestId)).toHaveLength(1);
    expect(await submissionsFor(second, a, recovered!.report!.requestId)).toHaveLength(1);

    await stopFixture(second);

    // And a further restart forwards nothing twice.
    const third = await makeFixture({ storage: await openNodeSqliteStorage(dbPath) });
    third.plan({});
    await sleep(1_500);
    expect(await reportTexts(third, a)).toHaveLength(1);
    expect(await submissionsFor(third, a, recovered!.report!.requestId)).toHaveLength(1);
    expect(await deliveries(third, b)).toHaveLength(1);
  }, 300_000);

  it("forwards once after a crash between the report payload and its admission", async () => {
    const dbPath = await database();
    const entered = makeGate();
    const hold = makeGate();
    const first = await makeFixture({
      storage: await openNodeSqliteStorage(dbPath),
      seams: {
        beforeReportSubmit: async () => {
          entered.release();
          await hold.promise;
        },
      },
    });
    const a = await first.createBot("Alice");
    const b = await first.createBot("Bob");
    first.plan({ ask: { name: "message_bot", args: { name: "Bob", message: "what changed?" } } });

    await first.say(a, "ask Bob what changed");
    await within(entered.promise, "the report payload boundary");
    const [pending] = await first.exchanges();
    // The payload is durable and immutable; it was never submitted.
    expect(pending).toMatchObject({ state: "answered" });
    expect(pending!.report).toMatchObject({ kind: "answer", submissionId: 0 });
    const reportRequestId = pending!.report!.requestId;
    expect(await submissionsFor(first, a, reportRequestId)).toHaveLength(0);
    await stopFixture(first);

    // The next daemon submits exactly that payload, once.
    const second = await makeFixture({
      storage: await openNodeSqliteStorage(dbPath),
      responder: () => fauxAssistantMessage(fauxText("done")),
    });
    await waitForState(second, "relayed", 120_000);
    const [recovered] = await second.exchanges();
    expect(recovered!.report!.text).toBe(pending!.report!.text);
    expect(recovered!.report!.submissionId).toBeGreaterThan(0);
    expect(await reportTexts(second, a)).toEqual([pending!.report!.text]);
    expect(await submissionsFor(second, a, reportRequestId)).toHaveLength(1);
    expect(await submissionsFor(second, b, recovered!.requestId)).toHaveLength(1);
  }, 300_000);

  it("records a report admitted before the crash without resubmitting it", async () => {
    const dbPath = await database();
    const entered = makeGate();
    const hold = makeGate();
    const first = await makeFixture({
      storage: await openNodeSqliteStorage(dbPath),
      seams: {
        afterReportSubmit: async () => {
          entered.release();
          await hold.promise;
        },
      },
    });
    const a = await first.createBot("Alice");
    const b = await first.createBot("Bob");
    first.plan({ ask: { name: "message_bot", args: { name: "Bob", message: "what changed?" } } });

    await first.say(a, "ask Bob what changed");
    await within(entered.promise, "the report admission boundary");
    const [pending] = await first.exchanges();
    const reportRequestId = pending!.report!.requestId;
    // The report is durable and was admitted exactly once; whether the record of
    // that admission exists yet is what the crash boundary is about.
    expect(await submissionsFor(first, a, reportRequestId)).toHaveLength(1);
    expect(await submissionsFor(first, b, pending!.requestId)).toHaveLength(1);
    await stopFixture(first);

    // The next daemon finds that submission by its request id, and admits nothing.
    const second = await makeFixture({
      storage: await openNodeSqliteStorage(dbPath),
      responder: () => fauxAssistantMessage(fauxText("done")),
    });
    await waitForState(second, "relayed", 120_000);
    const [recovered] = await second.exchanges();
    expect(recovered!.report!.submissionId).toBeGreaterThan(0);
    expect(await submissionsFor(second, a, reportRequestId)).toHaveLength(1);
    expect(await reportTexts(second, a)).toHaveLength(1);
    expect(await submissionsFor(second, b, recovered!.requestId)).toHaveLength(1);
  }, 300_000);
});

// ─── Real restarts: a daemon stops and another starts on the same database ───

describe("restart", () => {
  /** A fresh SQLite database in its own temp dir, removed after the test. */
  async function database(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), "hydra-botmsg-"));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    return join(dir, "harness.sqlite");
  }

  it("delivers once after a restart following a reservation that was never admitted", async () => {
    const dbPath = await database();

    const first = await makeFixture({
      storage: await openNodeSqliteStorage(dbPath),
      seams: {
        beforeSubmit: () => {
          throw new Error("crash before the input was admitted");
        },
      },
    });
    const a = await first.createBot("Alice");
    const b = await first.createBot("Bob");

    await expect(first.service.send(sendInput(a, b))).rejects.toThrow("crash before");
    const [reserved] = await first.exchanges();
    // The reservation is durable; nothing was admitted, so nothing is delivered.
    expect(reserved).toMatchObject({ state: "reserved", submissionId: 0 });
    expect(await submissionsFor(first, b, reserved!.requestId)).toHaveLength(0);
    expect(await deliveries(first, b)).toHaveLength(0);

    await stopFixture(first);

    // Start another daemon on the same file.  Its start() recovers: the same
    // payload is submitted under the same request id.
    const second = await makeFixture({ storage: await openNodeSqliteStorage(dbPath) });
    second.plan({});
    await waitFor(async () => (await second.exchanges())[0]?.state === "submitted", 60_000);

    const [recovered] = await second.exchanges();
    expect(recovered).toMatchObject({ requestId: reserved!.requestId, state: "submitted" });
    expect(recovered!.submissionId).toBeGreaterThan(0);
    expect(await submissionsFor(second, b, recovered!.requestId)).toHaveLength(1);
    await waitFor(async () => (await deliveries(second, b)).length === 1, 60_000);
    expect(await second.exchanges()).toHaveLength(1);

    await stopFixture(second);

    // A further restart re-admits nothing and delivers nothing twice.
    const third = await makeFixture({ storage: await openNodeSqliteStorage(dbPath) });
    third.plan({});
    await sleep(1_000);
    const after = await third.exchanges();
    expect(after).toHaveLength(1);
    // Answered and forwarded before the stop, so the record has settled; what
    // matters here is that nothing was admitted a second time.
    expect(isExchangeSettled(after[0]!.state)).toBe(true);
    expect(await submissionsFor(third, b, after[0]!.requestId)).toHaveLength(1);
    expect(await deliveries(third, b)).toHaveLength(1);
  }, 180_000);

  it("records a delivery admitted while the recipient was busy, resubmits nothing and delivers it once", async () => {
    const dbPath = await database();
    const gate = makeGate();

    const first = await makeFixture({
      storage: await openNodeSqliteStorage(dbPath),
      hold: gate,
      seams: {
        afterSubmit: () => {
          throw new Error("crash after the input was admitted");
        },
      },
    });
    const a = await first.createBot("Alice");
    const b = await first.createBot("Bob");

    // Bob is busy: his turn waits on the hold tool, so a delivery has to queue.
    first.plan({ hold: { name: "hold_chat", args: {} } });
    await first.core.handleRequest({
      id: "busy",
      type: "bots.send",
      botId: b,
      text: "hold please",
      clientMessageId: "cm-busy",
    });
    await waitFor(() => sawTool(first, b, "hold_chat"), 60_000);

    await expect(first.service.send(sendInput(a, b))).rejects.toThrow("crash after");
    const [exchange] = await first.exchanges();
    // Admitted but not recorded, and still waiting for Bob's turn to end.
    expect(exchange).toMatchObject({ state: "reserved", submissionId: 0 });
    expect(await deliveries(first, b)).toHaveLength(0);
    const [queued] = await submissionsFor(first, b, exchange!.requestId);
    expect(queued).toMatchObject({ status: "queued" });

    // Stop the daemon: admission is sealed before the held turn is released, so
    // the delivery is still queued in the database.
    await stopFixture(first, gate.release);

    const second = await makeFixture({ storage: await openNodeSqliteStorage(dbPath) });
    second.plan({});
    // Recovery finds the admitted input by request id and records it; it never
    // submits again.
    await waitFor(async () => (await second.exchanges())[0]?.state === "submitted", 60_000);
    const [recovered] = await second.exchanges();
    expect(recovered!.submissionId).toBeGreaterThan(0);
    expect(await submissionsFor(second, b, recovered!.requestId)).toHaveLength(1);

    // Bob's chat is free now, so the queued delivery is placed and answered.
    await waitFor(async () => (await deliveries(second, b)).length === 1, 60_000);
    await waitFor(
      () =>
        second.events.some((event) => (event as { event?: string }).event === "message.completed"),
      60_000,
    );
    expect(await second.exchanges()).toHaveLength(1);
    expect(await submissionsFor(second, b, recovered!.requestId)).toHaveLength(1);

    await stopFixture(second);

    // A further restart admits nothing again, and adds no second delivery.
    const third = await makeFixture({ storage: await openNodeSqliteStorage(dbPath) });
    third.plan({});
    await sleep(1_000);
    const after = await third.exchanges();
    expect(after).toHaveLength(1);
    expect(isExchangeSettled(after[0]!.state)).toBe(true);
    expect(await submissionsFor(third, b, after[0]!.requestId)).toHaveLength(1);
    expect(await deliveries(third, b)).toHaveLength(1);
  }, 180_000);
});

// ─── What the app shows ────────────────────────────────────────────

/** One bot's history, as `bots.history` returns it. */
async function history(f: Fixture, botId: string): Promise<HistoryItem[]> {
  const answer = (await f.core.handleRequest({
    id: `history-${botId}-${Math.random().toString(36).slice(2, 8)}`,
    type: "bots.history",
    botId,
  })) as unknown as { result: HistoryItem[] };
  return answer.result;
}

/** Only the bot-to-bot items of a history. */
function botItems(items: HistoryItem[]): BotMessageInfo[] {
  return items.filter((item): item is BotMessageInfo => item.role === "bot");
}

/** The bot-to-bot items of one kind, in the order the history shows them. */
function itemsOfKind(
  items: HistoryItem[],
  kind: BotMessageInfo["botMessage"]["kind"],
): BotMessageInfo[] {
  return botItems(items).filter((item) => item.botMessage.kind === kind);
}

/** The live events one bot was sent, filtered by name. */
function eventsFor(f: Fixture, name: string, botId: string): Array<Record<string, unknown>> {
  return f.events
    .filter((event) => event.type === "event")
    .filter((event) => (event as { event: string }).event === name)
    .filter((event) => (event as { botId?: string }).botId === botId) as unknown as Array<
    Record<string, unknown>
  >;
}

describe("bot-message items in history", () => {
  it("shows the delivery and the reply as bot items, and the relay as an assistant message", async () => {
    const f = await makeFixture();
    const a = await f.createBot("Alice");
    const b = await f.createBot("Bob");
    planTurns(f, {
      ask: {
        calls: {
          name: "message_bot",
          args: { name: "Bob", message: "what changed in the deploy?" },
        },
      },
      "delivery:Alice": { answer: "The deploy is green." },
    });

    await f.say(a, "ask Bob what changed");
    await waitFor(async () => (await reportTexts(f, a)).length === 1, 120_000);
    const exchange = await waitForState(f, "relayed", 120_000);

    // Bob's chat: the delivery is a bot item, not a hidden trigger and not a
    // person's message, and its body has none of the marker line.
    const bob = await history(f, b);
    expect(botItems(bob)).toEqual([
      {
        id: `exchange-${exchange.id}-request`,
        role: "bot",
        text: "what changed in the deploy?",
        createdAt: expect.any(String),
        botMessage: {
          exchangeId: exchange.id,
          kind: "request",
          botId: a,
          botName: "Alice",
          entryId: expect.any(String),
        },
      },
    ]);
    expect(bob.filter((item) => item.role === "user")).toEqual([]);
    expect(JSON.stringify(bob)).not.toContain("[Hydra");
    // The item renders the entry pi-durable really placed there.
    const delivered = (await deliveries(f, b))[0]!;
    expect(botItems(bob)[0]!.botMessage.entryId).toBe(String(delivered.id));

    // Alice's chat: her own send, the reply from Bob, then Alice's relay of it.
    const alice = await history(f, a);
    expect(botItems(alice).map((item) => item.botMessage.kind)).toEqual(["sent", "reply"]);
    const [sent, reply] = botItems(alice);
    expect(sent).toEqual({
      id: `exchange-${exchange.id}-sent`,
      role: "bot",
      text: "what changed in the deploy?",
      createdAt: expect.any(String),
      botMessage: {
        exchangeId: exchange.id,
        kind: "sent",
        botId: b,
        botName: "Bob",
        entryId: expect.any(String),
      },
    });
    expect(reply).toEqual({
      id: `exchange-${exchange.id}-reply`,
      role: "bot",
      text: "The deploy is green.",
      createdAt: expect.any(String),
      botMessage: {
        exchangeId: exchange.id,
        kind: "reply",
        botId: b,
        botName: "Bob",
        entryId: String((await reports(f, a))[0]!.id),
      },
    });
    // The send sits at the entry its call was made in, before the reply's entry.
    expect(Number(sent!.botMessage.entryId)).toBeLessThan(Number(reply!.botMessage.entryId));
    expect(alice[alice.indexOf(reply!) + 1]).toMatchObject({ role: "assistant" });
    // No marker leaked into any item, and the person's own message is untouched.
    expect(JSON.stringify(alice)).not.toContain("[Hydra");
    expect(alice.filter((item) => item.role === "user").map((item) => item.text)).toEqual([
      "ask Bob what changed",
    ]);
  }, 180_000);

  it("keeps a person's message that matches a bot item's body a normal user item", async () => {
    const f = await makeFixture();
    const a = await f.createBot("Alice");
    await f.createBot("Bob");
    planTurns(f, {
      ask: { calls: { name: "message_bot", args: { name: "Bob", message: "what changed?" } } },
      "delivery:Alice": { answer: "The deploy is green." },
    });
    await f.say(a, "ask Bob what changed");
    await waitFor(async () => (await reportTexts(f, a)).length === 1, 120_000);
    await waitForState(f, "relayed", 120_000);

    // The person says exactly what Bob said: the ledger matches entries, not text.
    await f.say(a, "The deploy is green.");

    const alice = await history(f, a);
    expect(alice.filter((item) => item.role === "user").map((item) => item.text)).toEqual([
      "ask Bob what changed",
      "The deploy is green.",
    ]);
    // Still exactly one item of each: Alice's send, and Bob's reply.
    expect(botItems(alice).map((item) => item.botMessage.kind)).toEqual(["sent", "reply"]);
  }, 180_000);

  it("gives a quiet ending one status item, never the sentinel", async () => {
    const f = await makeFixture();
    const a = await f.createBot("Alice");
    await f.createBot("Bob");
    planTurns(f, {
      ask: {
        calls: { name: "message_bot", args: { name: "Bob", message: "anything to report?" } },
      },
      "delivery:Alice": { answer: "NO_REPLY" },
    });
    await f.say(a, "ask Bob if anything is up");
    await waitFor(async () => (await reportTexts(f, a)).length === 1, 120_000);
    await waitForState(f, "relayed", 120_000);

    const alice = await history(f, a);
    expect(botItems(alice).map((item) => item.botMessage.kind)).toEqual(["sent", "status"]);
    expect(itemsOfKind(alice, "status")[0]).toMatchObject({
      role: "bot",
      text: "Bob had nothing to add.",
      botMessage: { kind: "status", botName: "Bob", entryId: expect.any(String) },
    });
    expect(JSON.stringify(alice)).not.toContain("NO_REPLY");
    expect(JSON.stringify(alice)).not.toContain("[Hydra");
  }, 180_000);

  it("gives a failed ending one status item, in fixed text", async () => {
    const secret = "sk-ant-provider-text-that-must-not-be-shown";
    const f = await makeFixture({ settings: { retry: { enabled: false } } });
    const a = await f.createBot("Alice");
    await f.createBot("Bob");
    planTurns(f, {
      ask: { calls: { name: "message_bot", args: { name: "Bob", message: "what changed?" } } },
      "delivery:Alice": { error: `401 Unauthorized: invalid x-api-key ${secret}` },
    });
    await f.say(a, "ask Bob what changed");
    await waitFor(async () => (await reportTexts(f, a)).length === 1, 120_000);
    await waitForState(f, "relayed", 120_000);

    const alice = await history(f, a);
    expect(botItems(alice).map((item) => item.botMessage.kind)).toEqual(["sent", "status"]);
    expect(itemsOfKind(alice, "status")[0]).toMatchObject({
      text: "Bob couldn't answer that.",
      botMessage: { kind: "status" },
    });
    expect(JSON.stringify(alice)).not.toContain(secret);
    expect(JSON.stringify(alice)).not.toContain("Unauthorized");
  }, 180_000);

  it("gives a stopped ending one status item", async () => {
    const hold = makeGate();
    const f = await makeFixture({ hold });
    cleanup.push(async () => hold.release());
    const a = await f.createBot("Alice");
    const b = await f.createBot("Bob");
    planTurns(f, {
      hold: { calls: { name: "hold_chat", args: {} } },
      ask: { calls: { name: "message_bot", args: { name: "Bob", message: "what changed?" } } },
    });
    await f.core.handleRequest({
      id: "busy",
      type: "bots.send",
      botId: b,
      text: "hold please",
      clientMessageId: "cm-busy",
    });
    await waitFor(() => sawTool(f, b, "hold_chat"), 60_000);
    await f.say(a, "ask Bob what changed");
    await f.waitForToolResults(a, 1);
    await stopBotWith(f, b, hold);
    await waitFor(async () => (await reportTexts(f, a)).length === 1, 90_000);
    await waitForState(f, "relayed", 90_000);

    // Bob never saw the message, so his chat shows no request item.
    expect(botItems(await history(f, b))).toEqual([]);
    const alice = await history(f, a);
    expect(botItems(alice).map((item) => item.botMessage.kind)).toEqual(["sent", "status"]);
    expect(itemsOfKind(alice, "status")[0]).toMatchObject({
      text: "Bob was stopped before it answered.",
      botMessage: { kind: "status", entryId: expect.any(String) },
    });
  }, 180_000);

  it("gives an expired ending one status item", async () => {
    let clock = 0;
    const hold = makeGate();
    const f = await makeFixture({ hold, now: () => clock, deadlineMs: 1_000 });
    cleanup.push(async () => hold.release());
    const a = await f.createBot("Alice");
    const b = await f.createBot("Bob");
    planTurns(f, {
      hold: { calls: { name: "hold_chat", args: {} } },
      ask: { calls: { name: "message_bot", args: { name: "Bob", message: "what changed?" } } },
    });
    await f.core.handleRequest({
      id: "busy",
      type: "bots.send",
      botId: b,
      text: "hold please",
      clientMessageId: "cm-busy",
    });
    await waitFor(() => sawTool(f, b, "hold_chat"), 60_000);
    await f.say(a, "ask Bob what changed");
    await f.waitForToolResults(a, 1);
    expect((await onlyExchange(f)).state).toBe("submitted");
    clock = 5_000;
    await f.service.reconcile();
    await waitFor(async () => (await reportTexts(f, a)).length === 1, 90_000);
    await waitForState(f, "relayed", 90_000);

    expect(botItems(await history(f, b))).toEqual([]);
    const alice = await history(f, a);
    expect(botItems(alice).map((item) => item.botMessage.kind)).toEqual(["sent", "status"]);
    expect(itemsOfKind(alice, "status")[0]).toMatchObject({
      text: "Bob didn't get to that message in time.",
      botMessage: { kind: "status" },
    });
    hold.release();
  }, 180_000);

  it("keeps the reply and adds one status item when the sender's relay fails", async () => {
    const f = await makeFixture({ settings: { retry: { enabled: false } } });
    const a = await f.createBot("Alice");
    await f.createBot("Bob");
    planTurns(f, {
      ask: { calls: { name: "message_bot", args: { name: "Bob", message: "what changed?" } } },
      "delivery:Alice": { answer: "The deploy is green." },
      // Alice's turn on the reply fails: the answer is in her chat, but she never
      // passed it on.
      "reply:Bob": { error: "connection reset" },
    });
    await f.say(a, "ask Bob what changed");
    await waitFor(async () => (await reportTexts(f, a)).length === 1, 120_000);
    const exchange = await waitForState(f, "relay_failed", 120_000);
    expect(exchange.report!.kind).toBe("answer");

    const alice = await history(f, a);
    const items = botItems(alice);
    expect(items.map((item) => item.botMessage.kind)).toEqual(["sent", "reply", "status"]);
    expect(items[1]!.text).toBe("The deploy is green.");
    expect(items[2]!.text).toBe("Bob replied, but the reply couldn't be passed on.");
    // The status is the same exchange and is ordered after the reply it explains.
    expect(items[2]!.botMessage.exchangeId).toBe(exchange.id);
    expect(items[2]!.id).toBe(`exchange-${exchange.id}-status`);
    expect(items[2]!.botMessage.entryId).toBe(items[1]!.botMessage.entryId);
    expect(alice.indexOf(items[2]!)).toBe(alice.indexOf(items[1]!) + 1);
    // Never the relay's own error text.
    expect(JSON.stringify(alice)).not.toContain("connection reset");
  }, 180_000);

  it("keeps the answer as its own reply when the relay was withdrawn before it ran", async () => {
    const hold = makeGate();
    // Alice's own turn stays in flight until she is stopped, so Bob's answer
    // queues behind it.  The abort ends the wait, so nothing has to release it.
    const work = makeGate();
    const f = await makeFixture({ hold });
    cleanup.push(async () => hold.release());
    const a = await f.createBot("Alice");
    const b = await f.createBot("Bob");
    planTurns(f, {
      hold: { calls: { name: "hold_chat", args: {} } },
      ask: { calls: { name: "message_bot", args: { name: "Bob", message: "what changed?" } } },
      "delivery:Alice": { answer: "Green." },
      // Alice's own turn stays in flight, so Bob's answer queues behind it.
      work: { wait: work, answer: "waiting waiting waiting waiting waiting" },
    });

    // Bob is busy first, so Alice's delivery waits for him.
    await f.core.handleRequest({
      id: "busy",
      type: "bots.send",
      botId: b,
      text: "hold please",
      clientMessageId: "cm-busy",
    });
    await waitFor(() => sawTool(f, b, "hold_chat"), 60_000);
    await f.say(a, "ask Bob what changed");
    await f.core.handleRequest({
      id: "alice-work",
      type: "bots.send",
      botId: a,
      text: "work please",
      clientMessageId: "cm-alice-work",
    });
    hold.release();

    const reportRequestId = `${BOT_REPLY_REQUEST_PREFIX}1`;
    await waitFor(
      async () => (await submissionStatus(f, a, reportRequestId)) === "queued",
      120_000,
    );

    // Stopping Alice withdraws the relay while it is still queued: her chat never
    // ran a turn on Bob's answer, so it has no entry of its own there.
    await stopBot(f, a);
    const exchange = await waitForState(f, "relay_failed", 90_000);
    expect(exchange.reason).toBe("sender_stopped");
    expect(await reportTexts(f, a)).toHaveLength(0);

    const alice = await history(f, a);
    const items = botItems(alice);
    // The send stays anchored where it was made; the answer stays visible, and the
    // ending is said in one short line after it.
    expect(items.map((item) => item.botMessage.kind)).toEqual(["sent", "reply", "status"]);
    expect(items[0]!.botMessage.entryId).toBeDefined();
    expect(items[1]!.text).toBe("Green.");
    expect(items[1]!.id).toBe(`exchange-${exchange.id}-reply`);
    expect(items[1]!.botMessage.entryId).toBeUndefined();
    expect(items[2]!.text).toBe("Bob replied, but the reply couldn't be passed on.");
    expect(items[2]!.botMessage.entryId).toBeUndefined();
    expect(alice.indexOf(items[2]!)).toBe(alice.indexOf(items[1]!) + 1);
    expect(JSON.stringify(alice)).not.toContain("[Hydra");

    // The live events carry the same items the history shows.  The stop and the
    // withdrawal can each re-read them, so they are taken by id, as a client does.
    const emitted = new Map<string, BotMessageInfo>();
    for (const event of eventsFor(f, "bot.messages", a)) {
      for (const item of event.messages as BotMessageInfo[]) emitted.set(item.id, item);
    }
    expect(eventsFor(f, "bot.messages", a).length).toBeGreaterThan(0);
    expect([...emitted.values()]).toEqual(items);
  }, 240_000);
});

describe("bot-message items live", () => {
  it("delivers the same items as events, and names the origin of every run", async () => {
    const f = await makeFixture();
    const a = await f.createBot("Alice");
    const b = await f.createBot("Bob");
    planTurns(f, {
      ask: { calls: { name: "message_bot", args: { name: "Bob", message: "what changed?" } } },
      "delivery:Alice": { answer: "The deploy is green." },
    });
    await f.say(a, "ask Bob what changed");
    await waitFor(async () => (await reportTexts(f, a)).length === 1, 120_000);
    await waitForState(f, "relayed", 120_000);

    const exchange = await onlyExchange(f);
    // Bob hears about the delivery as an event, with the same item history shows.
    expect(eventsFor(f, "bot.messages", b)).toEqual([
      {
        type: "event",
        event: "bot.messages",
        botId: b,
        messages: [expect.objectContaining({ id: `exchange-${exchange.id}-request`, role: "bot" })],
      },
    ]);
    // Alice hears about the reply the same way.
    const aliceEvents = eventsFor(f, "bot.messages", a).flatMap(
      (event) => event.messages as BotMessageInfo[],
    );
    expect(aliceEvents).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: `exchange-${exchange.id}-reply` })]),
    );
    // History and live events agree, item for item — the send included.
    const aliceItems = botItems(await history(f, a));
    expect(aliceItems.map((item) => item.id)).toEqual([
      `exchange-${exchange.id}-sent`,
      `exchange-${exchange.id}-reply`,
    ]);
    for (const item of aliceItems) {
      expect(aliceEvents.find((event) => event.id === item.id)).toEqual(item);
    }

    // Who started each run: Alice's first turn is the person's, Bob's answer is
    // the delivered request, and Alice's turn on the reply is the relay.
    const origins = (botId: string): unknown[] =>
      eventsFor(f, "message.completed", botId).map(
        (event) => (event as { origin?: string }).origin,
      );
    expect(origins(a)).toEqual(["person", "botReply"]);
    expect(origins(b)).toEqual(["botRequest"]);
  }, 180_000);

  it("restores the items when a watcher attaches again", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hydra-botmsg-"));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    const dbPath = join(dir, "harness.sqlite");

    const first = await makeFixture({ storage: await openNodeSqliteStorage(dbPath) });
    const a = await first.createBot("Alice");
    const b = await first.createBot("Bob");
    planTurns(first, {
      ask: { calls: { name: "message_bot", args: { name: "Bob", message: "what changed?" } } },
      "delivery:Alice": { answer: "The deploy is green." },
    });
    await first.say(a, "ask Bob what changed");
    await waitFor(async () => (await reportTexts(first, a)).length === 1, 120_000);
    await waitForState(first, "relayed", 120_000);
    await stopFixture(first);

    // A watcher attaching to a chat that already has bot messages sends them
    // again: the batches a client missed are gone, the ledger is not.
    const second = await makeFixture({ storage: await openNodeSqliteStorage(dbPath) });
    second.plan({});
    await waitFor(() => eventsFor(second, "bot.messages", b).length > 0, 60_000);
    await waitFor(() => eventsFor(second, "bot.messages", a).length > 0, 60_000);

    const exchange = await onlyExchange(second);
    expect(
      eventsFor(second, "bot.messages", b).flatMap((event) => event.messages as BotMessageInfo[]),
    ).toEqual(botItems(await history(second, b)));
    expect(
      eventsFor(second, "bot.messages", a).flatMap((event) => event.messages as BotMessageInfo[]),
    ).toEqual(botItems(await history(second, a)));
    expect(botItems(await history(second, a)).map((item) => item.id)).toEqual([
      `exchange-${exchange.id}-sent`,
      `exchange-${exchange.id}-reply`,
    ]);
    // A whole-list re-send says so, so a client can tell it from an item arriving.
    expect(eventsFor(second, "bot.messages", b)[0]).toMatchObject({ resync: true });
  }, 180_000);
});

/**
 * The assistant entry in this chat whose model message carries a tool call with this
 * id: where pi-durable wrote the call, and where the item that renders it belongs.
 */
function entryCarryingCall(entries: EntryRecord[], callId: string): EntryRecord | undefined {
  return entries.find((entry) => {
    const message = entry.model?.[0] as
      | { content?: string | Array<{ type?: string; id?: string }> }
      | undefined;
    const content = message?.content;
    if (!Array.isArray(content)) return false;
    return content.some((block) => block.type === "toolCall" && block.id === callId);
  });
}

/**
 * A storage that counts the transcript scans of each chat, so a read can be priced:
 * placing an item must cost one lookup, and only a record written before the anchor
 * was recorded may cost a walk of its sender's chat.
 */
function countingStorage(inner: Storage): { storage: Storage; scans: (botId: string) => number } {
  const counts = new Map<string, number>();
  const scanned = new Proxy(inner, {
    get(target, property) {
      if (property === "scanEntries") {
        return (
          query: { conversationId?: unknown },
          limit: number,
          cursor?: unknown,
          context?: unknown,
        ) => {
          const chat = String(query.conversationId);
          counts.set(chat, (counts.get(chat) ?? 0) + 1);
          return (
            target as unknown as {
              scanEntries: (q: unknown, l: number, c?: unknown, x?: unknown) => unknown;
            }
          ).scanEntries(query, limit, cursor, context);
        };
      }
      const value = Reflect.get(target, property, target);
      return typeof value === "function"
        ? (value as (...args: unknown[]) => unknown).bind(target)
        : value;
    },
  }) as Storage;
  return { storage: scanned, scans: (botId) => counts.get(botId) ?? 0 };
}

describe("the sent item in the sender's own chat", () => {
  it("sits after the text written before the call, and arrives already anchored", async () => {
    const f = await makeFixture();
    const a = await f.createBot("Alice");
    const b = await f.createBot("Bob");
    // A turn that says something first, then asks Bob: the entry carries both.
    const responder: FauxResponseFactory = (context) => {
      const message = newestMessage(context);
      if (message.role === "toolResult")
        return fauxAssistantMessage(fauxText("Bob has the answer."));
      const intent = intentOf(turnText(context));
      if (intent === "ask") {
        return fauxAssistantMessage(
          [
            fauxText("Bob knows the deploy best. "),
            fauxToolCall("message_bot", { name: "Bob", message: "what changed?" }),
          ],
          { stopReason: "toolUse" },
        );
      }
      return fauxAssistantMessage(
        fauxText(intent === "delivery:Alice" ? "The deploy is green." : "Noted."),
      );
    };
    f.faux.setResponses(Array.from({ length: 200 }, () => responder));

    await f.say(a, "ask Bob what changed");
    await waitFor(async () => (await reportTexts(f, a)).length === 1, 120_000);
    const exchange = await waitForState(f, "relayed", 120_000);

    const alice = await history(f, a);
    const sent = itemsOfKind(alice, "sent")[0]!;
    expect(sent).toMatchObject({
      id: `exchange-${exchange.id}-sent`,
      role: "bot",
      text: "what changed?",
      botMessage: { exchangeId: exchange.id, kind: "sent", botId: b, botName: "Bob" },
    });
    // Anchored to the assistant entry the call was made in, which is the entry that
    // holds the text written before the call.
    const callEntry = entryCarryingCall(await f.entries(a), exchange.callId);
    expect(callEntry).toBeDefined();
    expect(sent.botMessage.entryId).toBe(String(callEntry!.id));
    // And the entry is on the record, written when the exchange was reserved.
    expect(exchange.callEntryId).toBe(String(callEntry!.id));
    const preCall = alice.find(
      (item) => item.role === "assistant" && item.text === "Bob knows the deploy best. ",
    )!;
    expect(preCall.id).toBe(String(callEntry!.id));
    expect(alice.indexOf(sent)).toBe(alice.indexOf(preCall) + 1);
    // Nothing the bot said afterwards is before it.
    const postCall = alice.find(
      (item) => item.role === "assistant" && item.text === "Bob has the answer.",
    )!;
    expect(alice.indexOf(postCall)).toBeGreaterThan(alice.indexOf(sent));

    // The live event carried the item history shows — same id, entry and time — and
    // it was an arrival, not a resync.
    const arrivals = eventsFor(f, "bot.messages", a).filter((event) => event.resync === undefined);
    const arrival = arrivals.find((event) =>
      (event.messages as BotMessageInfo[]).some((item) => item.id === sent.id),
    );
    expect(arrival).toBeDefined();
    expect(arrival!.messages).toEqual([sent]);

    // The recipient's chat shows the delivery only.
    expect(botItems(await history(f, b)).map((item) => item.botMessage.kind)).toEqual(["request"]);
  }, 180_000);

  it("gives two calls in one response two items, in exchange order", async () => {
    const f = await makeFixture();
    const a = await f.createBot("Alice");
    await f.createBot("Bob");
    planTurns(f, {
      ask: {
        calls: [
          { name: "message_bot", args: { name: "Bob", message: "what changed?" } },
          { name: "message_bot", args: { name: "Bob", message: "and the tests?" } },
        ],
      },
      "delivery:Alice": { answer: "Green." },
    });
    await f.say(a, "ask Bob twice");
    await f.waitForToolResults(a, 2);
    expect((await f.exchanges()).map((exchange) => exchange.id)).toEqual(["1", "2"]);

    const alice = await history(f, a);
    const sent = itemsOfKind(alice, "sent");
    expect(sent.map((item) => item.id)).toEqual(["exchange-1-sent", "exchange-2-sent"]);
    expect(sent.map((item) => item.text)).toEqual(["what changed?", "and the tests?"]);
    // One entry made both calls: one anchor, and each send after the one before it.
    expect(sent[0]!.botMessage.entryId).toBeDefined();
    expect(sent[1]!.botMessage.entryId).toBe(sent[0]!.botMessage.entryId);
    expect(alice.indexOf(sent[0]!)).toBeLessThan(alice.indexOf(sent[1]!));
  }, 180_000);

  it("adds no item for a send that was refused at admission", async () => {
    const f = await makeFixture();
    const a = await f.createBot("Alice");
    const b = await f.createBot("Bob");
    planTurns(f, {
      ask: { calls: { name: "message_bot", args: { name: "Bob", message: "first" } } },
    });
    await f.say(a, "ask Bob what changed");
    await f.waitForToolResults(a, 1);
    const [first] = await f.exchanges();

    // A recipient with no chat in this daemon: the send is refused after its record
    // exists, and only the tool's error tells the sender.  Its call id is a real one,
    // so only the refusal itself keeps it from being rendered.
    const refused = await f.service.send({
      ...sendInput(a, "9999", "task-2", first!.callId, "input-2"),
      recipient: { id: 9999 as ConversationId, name: "Ghost" },
    });
    expect(refused.ok).toBe(false);
    expect((await f.exchanges()).map((exchange) => exchange.state)).toContain("failed");

    expect(itemsOfKind(await history(f, a), "sent").map((item) => item.id)).toEqual([
      "exchange-1-sent",
    ]);
    expect(botItems(await history(f, b)).map((item) => item.id)).toEqual(["exchange-1-request"]);
  }, 180_000);

  it("adds no item for a refused call", async () => {
    const f = await makeFixture();
    const a = await f.createBot("Alice");
    await f.createBot("Bob");
    planTurns(f, {
      ask: { calls: { name: "message_bot", args: { name: "Nobody", message: "anyone there?" } } },
    });
    await f.say(a, "ask nobody");

    const [result] = await f.waitForToolResults(a, 1);
    expect(result!.isError).toBe(true);
    expect(await f.exchanges()).toHaveLength(0);
    expect(botItems(await history(f, a))).toEqual([]);
  }, 180_000);

  it("places a send from the call id alone, with no anchor in the record", async () => {
    const f = await makeFixture();
    const a = await f.createBot("Alice");
    const b = await f.createBot("Bob");
    planTurns(f, {
      ask: { calls: { name: "message_bot", args: { name: "Bob", message: "first" } } },
    });
    await f.say(a, "ask Bob what changed");
    await f.waitForToolResults(a, 1);
    const [first] = await f.exchanges();

    // A record with no anchor in it — one written before the field existed, or one
    // sent straight through the service with no tool task to read — is placed by its
    // call id in the sender's transcript, so it shows its item too.
    expect(await f.service.send(sendInput(a, b, "task-2", first!.callId, "input-2"))).toMatchObject(
      { ok: true },
    );

    const sent = itemsOfKind(await history(f, a), "sent");
    expect(sent.map((item) => item.id)).toEqual(["exchange-1-sent", "exchange-2-sent"]);
    expect(sent.map((item) => item.text)).toEqual(["first", "what changed?"]);
    expect(sent[0]!.botMessage.entryId).toBeDefined();
    expect(sent[1]!.botMessage.entryId).toBe(sent[0]!.botMessage.entryId);
  }, 180_000);

  it("records the anchor at send time, so reading the chat does not scan its transcript", async () => {
    const counter = countingStorage(new MemoryStorage());
    const f = await makeFixture({ storage: counter.storage });
    const a = await f.createBot("Alice");
    await f.createBot("Bob");
    planTurns(f, {
      ask: { calls: { name: "message_bot", args: { name: "Bob", message: "what changed?" } } },
      "delivery:Alice": { answer: "Green." },
      "reply:Bob": { answer: "Noted." },
    });
    await f.say(a, "ask Bob what changed");
    await waitFor(async () => (await reportTexts(f, a)).length === 1, 120_000);
    const exchange = await waitForState(f, "relayed", 120_000);

    // The sending tool task named the entry, and the reservation kept it.
    const callEntry = entryCarryingCall(await f.entries(a), exchange.callId)!;
    expect(exchange.callEntryId).toBe(String(callEntry.id));

    // Reading that chat costs one pass of its transcript — its own history, one page
    // for a chat this short — and placing the send adds no second pass to find its
    // call: the anchor was recorded when the send was made.
    const before = counter.scans(a);
    const sent = itemsOfKind(await history(f, a), "sent");
    expect(counter.scans(a) - before).toBe(1);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.botMessage.entryId).toBe(String(callEntry.id));
  }, 180_000);

  it("places a record written before the anchor was recorded, scanning the sender's chat once", async () => {
    const counter = countingStorage(new MemoryStorage());
    const f = await makeFixture({ storage: counter.storage });
    const a = await f.createBot("Alice");
    await f.createBot("Bob");
    planTurns(f, {
      ask: { calls: { name: "message_bot", args: { name: "Bob", message: "what changed?" } } },
      "delivery:Alice": { answer: "Green." },
      "reply:Bob": { answer: "Noted." },
    });
    await f.say(a, "ask Bob what changed");
    await waitFor(async () => (await reportTexts(f, a)).length === 1, 120_000);
    const exchange = await waitForState(f, "relayed", 120_000);

    // The same chat, read with the anchor in the record.
    const recorded = itemsOfKind(await history(f, a), "sent")[0]!;
    expect(recorded.botMessage.entryId).toBeDefined();

    // Now as a daemon that recorded no anchor would have left it: the field is the
    // only thing that changed.
    await f.harness.commit(async (tx) => {
      const doc = await tx.doc(ExchangesDoc);
      delete doc.exchanges[exchange.id]!.callEntryId;
    }, ctx);
    expect((await f.exchanges())[0]!.callEntryId).toBeUndefined();

    const before = counter.scans(a);
    const legacy = itemsOfKind(await history(f, a), "sent");
    // Its own history, then one walk of that chat to find the call — the one read
    // that is allowed to cost a scan, and only once however many records need it.
    expect(counter.scans(a) - before).toBe(2);
    // And the item is the same one, item for item.
    expect(legacy).toHaveLength(1);
    expect(legacy[0]).toEqual(recorded);
  }, 180_000);

  it("never looks up a send's anchor for the receiving bot's chat", async () => {
    const counter = countingStorage(new MemoryStorage());
    const f = await makeFixture({ storage: counter.storage });
    const a = await f.createBot("Alice");
    const b = await f.createBot("Bob");
    planTurns(f, {
      ask: { calls: { name: "message_bot", args: { name: "Bob", message: "what changed?" } } },
      "delivery:Alice": { answer: "Green." },
      "reply:Bob": { answer: "Noted." },
    });
    await f.say(a, "ask Bob what changed");
    await waitFor(async () => (await reportTexts(f, a)).length === 1, 120_000);
    const exchange = await waitForState(f, "relayed", 120_000);

    // Without the field, only looking the call up could place the item — so a scan of
    // the sender's chat here would be one that rendering the recipient did not need.
    await f.harness.commit(async (tx) => {
      const doc = await tx.doc(ExchangesDoc);
      delete doc.exchanges[exchange.id]!.callEntryId;
    }, ctx);

    const before = counter.scans(a);
    const items = await history(f, b);
    // Bob's own transcript is read; Alice's is never touched, because a send belongs
    // to the chat that made it and Bob's shows the delivery only.
    expect(counter.scans(a) - before).toBe(0);
    expect(botItems(items).map((item) => item.botMessage.kind)).toEqual(["request"]);
  }, 180_000);

  it("keeps the item identical after pruning, without storing the message", async () => {
    const f = await makeFixture({ maxKept: 1 });
    const a = await f.createBot("Alice");
    const b = await f.createBot("Bob");
    planTurns(f, {
      ask: { calls: { name: "message_bot", args: { name: "Bob", message: "what changed?" } } },
      "delivery:Alice": { answer: "Green." },
      "reply:Bob": { answer: "Noted." },
    });
    await f.say(a, "ask Bob what changed");
    await waitFor(async () => (await reportTexts(f, a)).length === 1, 120_000);
    await waitForState(f, "relayed", 120_000);

    const before = itemsOfKind(await history(f, a), "sent");
    expect(before.map((item) => item.id)).toEqual(["exchange-1-sent"]);

    // One more exchange with room for one: the first record is pruned, its items kept.
    expect(await f.service.send(sendInput(a, b, "task-2", "call-2", "input-2"))).toMatchObject({
      ok: true,
    });
    expect((await f.exchanges()).map((exchange) => exchange.id)).not.toContain("1");

    // The same item, item for item, read back out of the transcript.
    expect(itemsOfKind(await history(f, a), "sent")[0]).toEqual(before[0]);

    // What the archive kept: where it sits and which call it was — never its message.
    const doc = (await f.harness.snapshot(ExchangesDoc, ctx)) as unknown as {
      archived: Array<Record<string, unknown>>;
    };
    const archived = doc.archived.find(
      (item) => item["exchangeId"] === "1" && item["kind"] === "sent",
    );
    expect(archived).toMatchObject({
      chatId: a,
      entryId: before[0]!.botMessage.entryId,
      callId: expect.any(String),
    });
    expect(archived!["text"]).toBeUndefined();
  }, 180_000);
});

describe("history after the ledger is pruned", () => {
  it("keeps showing an older exchange's items once its record is gone", async () => {
    const f = await makeFixture({ maxKept: 2 });
    const a = await f.createBot("Alice");
    const b = await f.createBot("Bob");
    planTurns(f, {
      "delivery:Alice": { answer: "G" },
      "reply:Bob": { answer: "R" },
    });

    // One handoff, all the way through: Bob answers, Alice relays it.
    const sendOnce = async (n: number): Promise<void> => {
      expect(
        await f.service.send(sendInput(a, b, `task-${n}`, `call-${n}`, `input-${n}`)),
      ).toMatchObject({
        ok: true,
        replay: false,
      });
      await waitFor(
        async () =>
          (await f.exchanges()).find((exchange) => exchange.id === String(n))?.state === "relayed",
        120_000,
      );
    };

    await sendOnce(1);
    // What each chat showed while its exchange was still in the ledger.
    const aliceBefore = botItems(await history(f, a));
    const bobBefore = botItems(await history(f, b));
    expect(aliceBefore.map((item) => item.id)).toEqual(["exchange-1-reply"]);
    expect(bobBefore.map((item) => item.id)).toEqual(["exchange-1-request"]);

    // Three more exchanges with room for two: the first record is pruned...
    await sendOnce(2);
    await sendOnce(3);
    await sendOnce(4);
    expect((await f.exchanges()).map((exchange) => exchange.id)).toEqual(["3", "4"]);

    // ...and both chats still show its items, item for item.
    const aliceAfter = botItems(await history(f, a));
    const bobAfter = botItems(await history(f, b));
    expect(aliceAfter.map((item) => item.id)).toEqual([
      "exchange-1-reply",
      "exchange-2-reply",
      "exchange-3-reply",
      "exchange-4-reply",
    ]);
    expect(bobAfter.map((item) => item.id)).toEqual([
      "exchange-1-request",
      "exchange-2-request",
      "exchange-3-request",
      "exchange-4-request",
    ]);
    expect(aliceAfter[0]).toEqual(aliceBefore[0]);
    expect(bobAfter[0]).toEqual(bobBefore[0]);
  }, 300_000);

  it("keeps a failed relay's answer and its status line apart once the record is gone", async () => {
    const f = await makeFixture({ maxKept: 1, settings: { retry: { enabled: false } } });
    const a = await f.createBot("Alice");
    const b = await f.createBot("Bob");
    planTurns(f, {
      ask: { calls: { name: "message_bot", args: { name: "Bob", message: "what changed?" } } },
      "delivery:Alice": { answer: "Green." },
      // Alice's turn on the reply fails: the answer is in her chat, but never relayed.
      "reply:Bob": { error: "connection reset" },
    });

    await f.say(a, "ask Bob what changed");
    await waitFor(async () => (await reportTexts(f, a)).length === 1, 120_000);
    await waitForState(f, "relay_failed", 120_000);

    // The reply and the status share the report's entry, which holds only the answer.
    const beforeItems = await history(f, a);
    const before = itemsOfKind(beforeItems, "reply").concat(itemsOfKind(beforeItems, "status"));
    expect(before.map((item) => item.botMessage.kind)).toEqual(["reply", "status"]);
    expect(before[0]!.text).toBe("Green.");
    expect(before[1]!.text).toBe("Bob replied, but the reply couldn't be passed on.");
    expect(before[1]!.botMessage.entryId).toBe(before[0]!.botMessage.entryId);

    // One more exchange with room for one: this record is pruned, its items archived.
    expect(await f.service.send(sendInput(a, b, "task-2", "call-2", "input-2"))).toMatchObject({
      ok: true,
      replay: false,
    });
    expect((await f.exchanges()).map((exchange) => exchange.id)).not.toContain("1");

    // History shows what it showed while the record was there: the send with the
    // answer once, then the failure line — never the answer a second time in place of
    // it.  Taken by kind, since a later exchange adds items of its own.
    const after = await history(f, a);
    const afterAnchored = itemsOfKind(after, "reply").concat(itemsOfKind(after, "status"));
    expect(afterAnchored.slice(0, 2)).toEqual(before);
    expect(
      botItems(after)
        .map((item) => item.botMessage.kind)
        .slice(0, 3),
    ).toEqual(["sent", "reply", "status"]);
  }, 300_000);
});

// ─── Sweep and ledger recovery ───────────────────────────────────────────────

describe("the ledger's shape on migration", () => {
  it("starts a ledger that omitted its exchanges with none, and reads unknown states as terminal", () => {
    const migrate = ExchangesDoc.definition.migrate!;
    expect(migrate({ nextId: 3 }, 3)).toMatchObject({ exchanges: {}, nextId: 3 });
    expect(migrate({ nextId: 3 }, 4)).toMatchObject({ exchanges: {} });

    // An inherited property's name is no more a state than any other unknown one.
    const odd = migrate(
      { nextId: 2, exchanges: { "1": { id: "1", state: "toString", createdAt: 5 } } },
      2,
    );
    expect(odd.exchanges["1"]).toMatchObject({ state: "failed", reason: "model_error" });
    expect(stateRank("toString" as ExchangeRecord["state"])).toBe(stateRank("relay_failed"));
  });
});

/** Wrap a method of the harness, restoring nothing: each test owns its fixture. */
function interceptHarness(
  f: Fixture,
  method: "snapshot" | "abortSubmission" | "conversation",
  wrap: (original: (...args: unknown[]) => unknown, args: unknown[]) => unknown,
): void {
  const target = f.harness as unknown as Record<string, (...args: unknown[]) => unknown>;
  const original = target[method]!.bind(f.harness);
  target[method] = async (...args: unknown[]) => wrap(original, args);
}

describe("sweep and ledger recovery", () => {
  it("keeps a refused delivery refused when the tool call replays", async () => {
    const f = await makeFixture();
    const a = await f.createBot("Alice");
    const missing = "9999";

    const first = await f.service.send(sendInput(a, missing));
    expect(first).toMatchObject({ ok: false });
    expect(await f.service.send(sendInput(a, missing))).toMatchObject({ ok: false });
    expect(await f.exchanges()).toHaveLength(1);
  }, 30_000);

  it("settles a reservation nothing admitted once its deadline passes, on a normal sweep", async () => {
    let clock = 1_000;
    const f = await makeFixture({
      now: () => clock,
      deadlineMs: 1_000,
      sweepIntervalMs: 30,
      seams: {
        beforeSubmit: () => {
          throw new Error("crash before the input was admitted");
        },
      },
    });
    const a = await f.createBot("Alice");
    const b = await f.createBot("Bob");
    await expect(f.service.send(sendInput(a, b))).rejects.toThrow("crash before");
    expect(await onlyExchange(f)).toMatchObject({ state: "reserved" });

    clock += 5_000;
    await f.service.reconcile();
    await waitFor(async () => (await f.exchanges())[0]?.state !== "reserved", 30_000);
    expect(await onlyExchange(f)).toMatchObject({ reason: "expired" });
    expect(await deliveries(f, b)).toHaveLength(0);
  }, 60_000);

  it("reads the clock for each recovered reservation, not once before them all", async () => {
    let clock = 0;
    const f = await makeFixture({
      now: () => clock,
      deadlineMs: 1_000,
      seams: {
        beforeSubmit: () => {
          throw new Error("crash before the input was admitted");
        },
      },
    });
    const a = await f.createBot("Alice");
    const b = await f.createBot("Bob");
    await expect(f.service.send(sendInput(a, b, "t1", "c1"))).rejects.toThrow("crash");
    await expect(f.service.send(sendInput(a, b, "t2", "c2"))).rejects.toThrow("crash");
    clock = 500;
    // Admitting the first takes the clock past the second's deadline.
    interceptHarness(f, "conversation", (original, args) => {
      clock = 2_000;
      return original(...args);
    });
    await f.service.recover();

    const [, second] = await f.exchanges();
    expect(second).toBeDefined();
    expect(await submissionsFor(f, b, second!.requestId)).toHaveLength(0);
  }, 60_000);

  it("settles one exchange's failure without stranding the others", async () => {
    let clock = 0;
    const hold = makeGate();
    const f = await makeFixture({ hold, now: () => clock, deadlineMs: 1_000 });
    cleanup.push(async () => hold.release());
    const a = await f.createBot("Alice");
    const b = await f.createBot("Bob");
    planTurns(f, { hold: { calls: { name: "hold_chat", args: {} } } });
    await f.core.handleRequest({
      id: "busy",
      type: "bots.send",
      botId: b,
      text: "hold please",
      clientMessageId: "cm-busy",
    });
    await waitFor(() => sawTool(f, b, "hold_chat"), 60_000);
    await f.service.send(sendInput(a, b, "t1", "c1"));
    await f.service.send(sendInput(a, b, "t2", "c2"));

    let failures = 1;
    interceptHarness(f, "abortSubmission", (original, args) => {
      if (failures-- > 0) throw new Error("abort failed");
      return original(...args);
    });
    clock = 5_000;
    await f.service.reconcile();
    const states = (await f.exchanges()).map((exchange) => exchange.reason);
    expect(states).toContain("expired");
  }, 90_000);

  it("rearms the sweep after a pass whose ledger read failed", async () => {
    const hold = makeGate();
    const f = await makeFixture({ hold, deadlineMs: 400, sweepIntervalMs: 50 });
    cleanup.push(async () => hold.release());
    const a = await f.createBot("Alice");
    const b = await f.createBot("Bob");
    planTurns(f, { hold: { calls: { name: "hold_chat", args: {} } } });
    await f.core.handleRequest({
      id: "busy",
      type: "bots.send",
      botId: b,
      text: "hold please",
      clientMessageId: "cm-busy",
    });
    await waitFor(() => sawTool(f, b, "hold_chat"), 60_000);
    await f.service.send(sendInput(a, b));

    // The next two ledger reads fail: the sweep's pass, and the arming after it.
    // Polled through the unwrapped original, so the test's own reads spend no failure.
    const settle = f.harness.snapshot.bind(f.harness);
    let failures = 2;
    interceptHarness(f, "snapshot", (original, args) => {
      if (failures-- > 0) throw new Error("ledger read failed");
      return original(...args);
    });
    await waitFor(async () => {
      const doc = await settle(ExchangesDoc, ctx).catch(() => undefined);
      return Object.values(doc?.exchanges ?? {})[0]?.reason === "expired";
    }, 30_000);
  }, 90_000);

  it("expires a delivery only when this sweep withdrew it", async () => {
    let clock = 0;
    const hold = makeGate();
    const f = await makeFixture({ hold, now: () => clock, deadlineMs: 1_000 });
    cleanup.push(async () => hold.release());
    const a = await f.createBot("Alice");
    const b = await f.createBot("Bob");
    planTurns(f, { hold: { calls: { name: "hold_chat", args: {} } } });
    await f.core.handleRequest({
      id: "busy",
      type: "bots.send",
      botId: b,
      text: "hold please",
      clientMessageId: "cm-busy",
    });
    await waitFor(() => sawTool(f, b, "hold_chat"), 60_000);
    await f.service.send(sendInput(a, b));

    // Something else settled the input first, so the abort reports "settled".
    interceptHarness(f, "abortSubmission", () => "settled");
    clock = 5_000;
    await f.service.reconcile();
    expect(await onlyExchange(f)).toMatchObject({ state: "submitted", reason: "" });
  }, 90_000);

  it("looks up an exchange's entries only in the chat being rendered", async () => {
    const lookups: string[] = [];
    const inner = new MemoryStorage();
    const storage = new Proxy(inner, {
      get(target, property) {
        const value = Reflect.get(target, property, target);
        if (property !== "submissionByRequest") {
          return typeof value === "function"
            ? (value as (...args: unknown[]) => unknown).bind(target)
            : value;
        }
        return (conversationId: unknown, ...rest: unknown[]) => {
          lookups.push(String(conversationId));
          return (value as (...args: unknown[]) => unknown).call(target, conversationId, ...rest);
        };
      },
    }) as Storage;
    const f = await makeFixture({ storage });
    const a = await f.createBot("Alice");
    const b = await f.createBot("Bob");
    planTurns(f, {
      ask: { calls: { name: "message_bot", args: { name: "Bob", message: "what changed?" } } },
      "delivery:Alice": { answer: "Green." },
      "reply:Bob": { answer: "Noted." },
    });
    await f.say(a, "ask Bob what changed");
    await waitFor(async () => (await reportTexts(f, a)).length === 1, 120_000);
    await waitForState(f, "relayed", 120_000);

    lookups.length = 0;
    await history(f, b);
    // Bob's chat shows the delivery; the report's input sits in Alice's chat.
    expect(lookups).not.toContain(a);
  }, 180_000);
});
