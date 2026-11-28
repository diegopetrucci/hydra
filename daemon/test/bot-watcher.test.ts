/**
 * bot-watcher.test.ts – the two things the watcher tells the app about a turn
 * that the transcript alone cannot: the optional `background` marker on bot.error,
 * and the origin every `message.*` event carries.
 *
 * A routine run (scheduled or Run Now), a CI wake, the intro and a message another
 * bot delivered all look exactly like a person's turn in the protocol: the
 * trigger message is hidden, so the app cannot tell from the text who started the
 * turn. The watcher is the one place that can, from the submission records it
 * forwards (or reads back after an attach or an overflow), so it marks a failed
 * background run and names the origin of the run a message belongs to.
 *
 * The cases drive the watcher's event handling directly, in the order
 * pi-durable commits them: submission records first, then run_start, then the
 * messages and the failure.
 */

import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { describe, expect, it } from "vitest";
import { BotWatcher } from "../src/bot-watcher.js";
import { CI_REQUEST_PREFIX } from "../src/ci-watch.js";
import { BOT_MESSAGE_REQUEST_PREFIX, BOT_REPLY_REQUEST_PREFIX } from "../src/markers.js";
import type {
  BotErrorEvent,
  MessageCompletedEvent,
  MessageOrigin,
  ProtocolEvent,
} from "../src/protocol.js";
import { ROUTINE_REQUEST_PREFIX } from "../src/routines.js";

// ─── Helpers ──────────────────────────────────────────────────────────────────

const CONV_ID = 7;

/** A watcher whose emitted protocol events are collected, with event handling exposed. */
function makeWatcher(emitted: ProtocolEvent[], harness: unknown = {}) {
  const watcher = new BotWatcher(
    harness as never,
    CONV_ID as never,
    (event) => emitted.push(event),
    () => undefined,
    async () => undefined,
    BACKGROUND_CONTEXT,
  );
  const handleEvent = (event: unknown): Promise<void> =>
    (
      watcher as unknown as { handleEvent: (ev: unknown, botId: string) => Promise<void> }
    ).handleEvent.call(watcher, event, String(CONV_ID));
  return { watcher, handleEvent };
}

/** A submission record for an input the active run has placed. */
function placedInput(id: number, requestId: string): unknown {
  return {
    type: "submission",
    record: {
      id,
      conversationId: CONV_ID,
      requestId,
      type: "input",
      status: "placed",
      entry: id + 100,
    },
  };
}

/** A committed assistant entry, as message_end carries it. */
function assistantEntry(id: number, text: string): unknown {
  return {
    id,
    conversationId: CONV_ID,
    kind: "pi.assistant",
    model: [
      {
        role: "assistant",
        content: text === "" ? [] : [{ type: "text", text }],
        timestamp: 1_700_000_000_000,
        provider: "anthropic",
        model: "test",
        usage: {},
      },
    ],
  };
}

/** A generation failure, as pi-durable reports it. */
const FAILED = {
  type: "task_failed",
  taskId: 11,
  kind: "pi.generation",
  message: "Context window exceeded",
};

function botErrors(emitted: ProtocolEvent[]): BotErrorEvent[] {
  return emitted.filter((event): event is BotErrorEvent => event.event === "bot.error");
}

/** A person's message: `bots.send` passes the app's client message id, never a daemon id. */
const HUMAN_REQUEST_ID = "6F0C2A1B-4E1D-4E0A-9B3E-1C7A5C2D9F10";

// ─── Tests ────────────────────────────────────────────────────────────────────

describe("bot.error background marker", () => {
  it.each([
    ["a routine run", `${ROUTINE_REQUEST_PREFIX}r1-s-1700000000000`],
    ["a CI wake", `${CI_REQUEST_PREFIX}42-1`],
    ["the intro", "hydra-intro"],
  ])("marks a failed %s as background", async (_label, requestId) => {
    const emitted: ProtocolEvent[] = [];
    const { handleEvent } = makeWatcher(emitted);

    await handleEvent(placedInput(1, String(requestId)));
    await handleEvent({ type: "run_start", inputs: [1] });
    await handleEvent(FAILED);

    expect(botErrors(emitted)).toHaveLength(1);
    expect(botErrors(emitted)[0]).toMatchObject({ code: "generation_failed", background: true });
    // Still a stable message and never the upstream text.
    expect(JSON.stringify(emitted)).not.toContain("Context window exceeded");
  });

  it("leaves a failed person's turn unmarked, even after commentary and a tool", async () => {
    const emitted: ProtocolEvent[] = [];
    const { handleEvent } = makeWatcher(emitted);

    await handleEvent(placedInput(2, HUMAN_REQUEST_ID));
    await handleEvent({ type: "run_start", inputs: [2] });
    // The model says something visible, calls a tool, and then the generation fails.
    await handleEvent({ type: "message_start", message: { role: "assistant", content: [] } });
    await handleEvent({ type: "message_end", entry: assistantEntry(200, "I'll check") });
    await handleEvent({
      type: "tool_execution_start",
      toolCallId: "c1",
      toolName: "web_search",
      args: {},
    });
    await handleEvent({ type: "tool_execution_end", toolCallId: "c1", toolName: "web_search" });
    await handleEvent(FAILED);

    expect(botErrors(emitted)).toHaveLength(1);
    expect(botErrors(emitted)[0]?.background).toBeUndefined();
  });

  it("leaves a failure unmarked when a person's input joined the routine's run", async () => {
    const emitted: ProtocolEvent[] = [];
    const { handleEvent } = makeWatcher(emitted);

    // A routine run holds the chat; a person's message queues behind it and
    // pi-durable folds it into the same run at the tool boundary, so the failure
    // covers that person's turn too.
    await handleEvent(placedInput(3, `${ROUTINE_REQUEST_PREFIX}r1-s-1`));
    await handleEvent({ type: "run_start", inputs: [3] });
    await handleEvent(placedInput(4, HUMAN_REQUEST_ID));
    await handleEvent(FAILED);

    expect(botErrors(emitted)).toHaveLength(1);
    expect(botErrors(emitted)[0]?.background).toBeUndefined();
  });

  it("omits the marker when the run's inputs are unknown", async () => {
    const emitted: ProtocolEvent[] = [];
    const { handleEvent } = makeWatcher(emitted);

    // A run the watcher never saw admitted (carried over from before it attached).
    await handleEvent({ type: "run_start", inputs: [9] });
    await handleEvent(FAILED);

    expect(botErrors(emitted)).toHaveLength(1);
    expect(botErrors(emitted)[0]?.background).toBeUndefined();
  });

  it("omits the marker for a run in the snapshot it never saw admitted", async () => {
    const emitted: ProtocolEvent[] = [];
    const { handleEvent } = makeWatcher(emitted);

    await handleEvent({
      type: "snapshot",
      entries: [],
      run: { inputs: [9] },
      tools: [],
      nestedTools: [],
      compactions: [],
      inbox: [],
      agent: {},
      usage: {},
    });
    await handleEvent(FAILED);

    expect(botErrors(emitted)).toHaveLength(1);
    expect(botErrors(emitted)[0]?.background).toBeUndefined();
  });

  it("classifies each run on its own and keeps only the current run's request ids", async () => {
    const emitted: ProtocolEvent[] = [];
    const { watcher, handleEvent } = makeWatcher(emitted);

    // A routine run finishes cleanly…
    await handleEvent(placedInput(5, `${ROUTINE_REQUEST_PREFIX}r1-s-2`));
    await handleEvent({ type: "run_start", inputs: [5] });
    await handleEvent({ type: "run_end", inputs: [5] });
    // …and the person's next turn is judged on its own.
    await handleEvent(placedInput(6, HUMAN_REQUEST_ID));
    await handleEvent({ type: "run_start", inputs: [6] });
    await handleEvent(FAILED);

    expect(botErrors(emitted)).toHaveLength(1);
    expect(botErrors(emitted)[0]?.background).toBeUndefined();

    // The map is bounded by the current run's inputs, not by the bot's history.
    const requestIds = (watcher as unknown as { submissionRequestIds: Map<string, string> })
      .submissionRequestIds;
    expect([...requestIds.keys()]).toEqual(["6"]);
  });
});

// ─── Turn origin ─────────────────────────────────────────────────────────────

/** The origin carried by the latest `message.completed` the watcher emitted. */
function completedOrigin(emitted: ProtocolEvent[]): unknown {
  const completed = emitted.filter(
    (event): event is MessageCompletedEvent => event.event === "message.completed",
  );
  expect(completed.length).toBeGreaterThan(0);
  return completed[completed.length - 1]?.origin;
}

/** A full assistant turn: the partial, its committed entry, and the reply. */
async function replyTurn(
  handleEvent: (event: unknown) => Promise<void>,
  id: number,
  text: string,
): Promise<void> {
  await handleEvent({ type: "message_start", message: { role: "assistant", content: [] } });
  await handleEvent({
    type: "message_update",
    usage: {},
    changes: [{ type: "text_delta", contentIndex: 0, delta: text }],
  });
  await handleEvent({ type: "message_end", entry: assistantEntry(id, text) });
}

/** A user input's entry, as message_end carries it when pi-durable places it. */
function userEntry(id: number, text: string): unknown {
  return {
    id,
    conversationId: CONV_ID,
    kind: "pi.user",
    model: [{ role: "user", content: [{ type: "text", text }], timestamp: 1_700_000_000_000 }],
  };
}

describe("message origin", () => {
  it.each<[string, string, MessageOrigin]>([
    ["a person's message", HUMAN_REQUEST_ID, "person"],
    ["a routine run", `${ROUTINE_REQUEST_PREFIX}r1-s-1700000000000`, "routine"],
    ["a CI wake", `${CI_REQUEST_PREFIX}42-1`, "ci"],
    ["the intro", "hydra-intro", "intro"],
    ["another bot's message", `${BOT_MESSAGE_REQUEST_PREFIX}3`, "botRequest"],
    ["another bot's reply", `${BOT_REPLY_REQUEST_PREFIX}3`, "botReply"],
  ])("names the origin of %s", async (_label, requestId, origin) => {
    const emitted: ProtocolEvent[] = [];
    const { handleEvent } = makeWatcher(emitted);

    await handleEvent(placedInput(1, requestId));
    await handleEvent({ type: "run_start", inputs: [1] });
    await replyTurn(handleEvent, 200, "Hello");

    expect(completedOrigin(emitted)).toBe(origin);
    // Started and delta carry it too, so a client can decide from the first event.
    for (const event of emitted) {
      if (event.event === "message.started" || event.event === "message.delta") {
        expect(event.origin).toBe(origin);
      }
    }
  });

  it("marks every message of one bot-request run, its narration included", async () => {
    const emitted: ProtocolEvent[] = [];
    const { handleEvent } = makeWatcher(emitted);

    await handleEvent(placedInput(1, `${BOT_MESSAGE_REQUEST_PREFIX}3`));
    await handleEvent({ type: "run_start", inputs: [1] });
    // Narration, then the tool round, then the answer: all the same run.
    await replyTurn(handleEvent, 200, "I'll check the deploy");
    await handleEvent({
      type: "tool_execution_start",
      toolCallId: "c1",
      toolName: "web_search",
      args: {},
    });
    await handleEvent({ type: "tool_execution_end", toolCallId: "c1", toolName: "web_search" });
    await replyTurn(handleEvent, 201, "The deploy is green");

    const origins = emitted
      .filter((event): event is MessageCompletedEvent => event.event === "message.completed")
      .map((event) => event.origin);
    expect(origins).toEqual(["botRequest", "botRequest"]);
  });

  it("restores the origin from durable state after an overflow", async () => {
    const emitted: ProtocolEvent[] = [];
    // No submission record ever reached this watcher: an overflow replaced them,
    // so the only source is the storage record the input was admitted under.
    const harness = {
      submission: (id: number) =>
        id === 9
          ? { status: async () => ({ requestId: `${BOT_MESSAGE_REQUEST_PREFIX}4` }) }
          : undefined,
    };
    const { handleEvent } = makeWatcher(emitted, harness);

    await handleEvent({
      type: "snapshot",
      entries: [],
      run: { inputs: [9] },
      tools: [],
      nestedTools: [],
      compactions: [],
      inbox: [],
      agent: {},
      usage: {},
    });
    await replyTurn(handleEvent, 300, "Here it is");

    expect(completedOrigin(emitted)).toBe("botRequest");
  });

  it("leaves the origin out when the daemon cannot tell, and after the run ends", async () => {
    const emitted: ProtocolEvent[] = [];
    const { handleEvent } = makeWatcher(emitted);

    // No request id was ever seen and none can be read: never a guess.
    await handleEvent({ type: "run_start", inputs: [9] });
    await replyTurn(handleEvent, 200, "Unknown");
    expect(completedOrigin(emitted)).toBeUndefined();

    // A retired namespace is a daemon id this version cannot name.
    await handleEvent(placedInput(2, "hydra-checkin-1"));
    await handleEvent({ type: "run_start", inputs: [2] });
    await replyTurn(handleEvent, 201, "Unknown too");
    expect(completedOrigin(emitted)).toBeUndefined();

    // After run_end there is no run, so a stray message carries no origin.
    await handleEvent({ type: "run_end", inputs: [2] });
    await replyTurn(handleEvent, 202, "No run");
    expect(completedOrigin(emitted)).toBeUndefined();
  });
});

describe("input entries", () => {
  it("hands a committed input entry to the follower, without rendering it", async () => {
    const emitted: ProtocolEvent[] = [];
    const seen: number[] = [];
    const watcher = new BotWatcher(
      {} as never,
      CONV_ID as never,
      (event) => emitted.push(event),
      () => undefined,
      async () => undefined,
      BACKGROUND_CONTEXT,
      undefined,
      { entry: (entry) => seen.push(Number(entry.id)) },
    );
    const handleEvent = (event: unknown): Promise<void> =>
      (
        watcher as unknown as { handleEvent: (ev: unknown, botId: string) => Promise<void> }
      ).handleEvent.call(watcher, event, String(CONV_ID));

    // A user message is not a message.* event: the follower decides what it is.
    await handleEvent({ type: "message_start", message: { role: "user", content: [] } });
    await handleEvent({ type: "message_end", entry: userEntry(400, "hello") });
    expect(seen).toEqual([400]);
    expect(emitted.filter((event) => event.event.startsWith("message."))).toHaveLength(0);
  });

  it("contains a follower that throws, so the watch survives", async () => {
    const emitted: ProtocolEvent[] = [];
    const watcher = new BotWatcher(
      {} as never,
      CONV_ID as never,
      (event) => emitted.push(event),
      () => undefined,
      async () => undefined,
      BACKGROUND_CONTEXT,
      undefined,
      {
        entry: () => {
          throw new Error("follower failed");
        },
      },
    );
    const handleEvent = (event: unknown): Promise<void> =>
      (
        watcher as unknown as { handleEvent: (ev: unknown, botId: string) => Promise<void> }
      ).handleEvent.call(watcher, event, String(CONV_ID));

    await handleEvent({ type: "message_start", message: { role: "user", content: [] } });
    await expect(
      handleEvent({ type: "message_end", entry: userEntry(401, "hello") }),
    ).resolves.toBeUndefined();
  });
});
