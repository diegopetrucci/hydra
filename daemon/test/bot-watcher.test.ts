/**
 * bot-watcher.test.ts – what the watcher tells the app about a turn that the
 * transcript alone cannot: the optional `background` marker on bot.error, and the
 * origin every `message.*` event carries; plus the frame handling that 1.7.0's
 * observers made necessary (a successor run in the same frame as its
 * predecessor's answer, entries found by id, dropped frames, retries).
 *
 * The cases drive the watcher's reducer with the frames pi-durable's observers
 * hand it (see watcher-frames.ts).  Timing against a real Harness is covered in
 * bot-watcher-observer.test.ts and the characterization suite.
 */

import { describe, expect, it } from "vitest";
import { CI_REQUEST_PREFIX } from "../src/ci-watch.js";
import { BOT_MESSAGE_REQUEST_PREFIX, BOT_REPLY_REQUEST_PREFIX } from "../src/markers.js";
import type {
  BotErrorEvent,
  MessageCompletedEvent,
  MessageDeltaEvent,
  MessageOrigin,
  ProtocolEvent,
} from "../src/protocol.js";
import { ROUTINE_REQUEST_PREFIX } from "../src/routines.js";
import { NO_REPLY } from "../src/system-prompt.js";
import {
  CONV_ID,
  assistantEntry,
  commitOf,
  frame,
  makeWatcher,
  placedRecord,
  storageOf,
  userEntry,
} from "./watcher-frames.js";

/** A person's message: `bots.send` passes the app's client message id, never a daemon id. */
const HUMAN_REQUEST_ID = "6F0C2A1B-4E1D-4E0A-9B3E-1C7A5C2D9F10";

const botErrors = (emitted: ProtocolEvent[]): BotErrorEvent[] =>
  emitted.filter((event): event is BotErrorEvent => event.event === "bot.error");

const completed = (emitted: ProtocolEvent[]): MessageCompletedEvent[] =>
  emitted.filter((event): event is MessageCompletedEvent => event.event === "message.completed");

const activities = (emitted: ProtocolEvent[]): string[] =>
  emitted.flatMap((event) => (event.event === "bot.activity" ? [event.activity] : []));

const FAILED = {
  taskId: 11,
  inputs: [1],
  reason: "model_error",
  detail: "Context window exceeded",
};

// ─── bot.error ───────────────────────────────────────────────────────────────

describe("bot.error background marker", () => {
  it.each([
    ["a routine run", `${ROUTINE_REQUEST_PREFIX}r1-s-1700000000000`],
    ["a CI wake", `${CI_REQUEST_PREFIX}42-1`],
    ["the intro", "hydra-intro"],
  ])("marks a failed %s as background", async (_label, requestId) => {
    const { watcher, emitted } = makeWatcher();
    await watcher.seedFrame(frame());

    await watcher.commit(commitOf({ submissions: [placedRecord(1, requestId)] }));
    await watcher.view(frame({ run: { inputs: [1] } }));
    await watcher.view(frame({ failure: FAILED }));

    expect(botErrors(emitted)).toHaveLength(1);
    expect(botErrors(emitted)[0]).toMatchObject({ code: "generation_failed", background: true });
    // Still a stable message and never the upstream text.
    expect(JSON.stringify(emitted)).not.toContain("Context window exceeded");
    expect(activities(emitted).at(-1)).toBe("idle");
  });

  it("leaves a failed person's turn unmarked, even after commentary and a tool", async () => {
    const { watcher, emitted } = makeWatcher();
    await watcher.seedFrame(frame());

    await watcher.commit(commitOf({ submissions: [placedRecord(2, HUMAN_REQUEST_ID)] }));
    await watcher.view(frame({ run: { inputs: [2] } }));
    await watcher.view(frame({ run: { inputs: [2] }, partial: "I'll check" }));
    await watcher.view(
      frame({
        run: { inputs: [2] },
        entries: [assistantEntry(200, "I'll check")],
        tools: [{ callId: "c1", name: "web_search", status: "running" }],
      }),
    );
    await watcher.view(
      frame({
        failure: { ...FAILED, inputs: [2] },
        entries: [assistantEntry(200, "I'll check")],
      }),
    );

    expect(botErrors(emitted)).toHaveLength(1);
    expect(botErrors(emitted)[0]?.background).toBeUndefined();
  });

  it("leaves a failure unmarked when a person's input waits behind the routine's run", async () => {
    // A person's message is a follow-up: it waits in the inbox while the routine's
    // run fails, and the failure policy keeps it queued.
    const { watcher, emitted } = makeWatcher();
    await watcher.seedFrame(frame());

    await watcher.commit(
      commitOf({
        submissions: [
          placedRecord(3, `${ROUTINE_REQUEST_PREFIX}r1-s-1`),
          { ...placedRecord(4, HUMAN_REQUEST_ID), status: "queued" } as never,
        ],
      }),
    );
    await watcher.view(frame({ run: { inputs: [3] } }));
    await watcher.view(
      frame({
        failure: { ...FAILED, inputs: [3] },
        inbox: [{ id: 4, mode: "followUp" }],
      }),
    );

    expect(botErrors(emitted)).toHaveLength(1);
    expect(botErrors(emitted)[0]?.background).toBeUndefined();
  });

  it("ignores a passive write waiting in the inbox", async () => {
    const { watcher, emitted } = makeWatcher();
    await watcher.seedFrame(frame());
    await watcher.commit(
      commitOf({ submissions: [placedRecord(1, `${ROUTINE_REQUEST_PREFIX}r1-s-3`)] }),
    );
    await watcher.view(frame({ run: { inputs: [1] } }));
    await watcher.view(frame({ failure: FAILED, inbox: [{ id: 5, mode: "write" }] }));

    expect(botErrors(emitted)[0]).toMatchObject({ background: true });
  });

  it("omits the marker when a failed input's request id cannot be read", async () => {
    const { watcher, emitted } = makeWatcher();
    await watcher.seedFrame(frame());
    await watcher.view(frame({ failure: { ...FAILED, inputs: [9] } }));

    expect(botErrors(emitted)).toHaveLength(1);
    expect(botErrors(emitted)[0]?.background).toBeUndefined();
  });

  it("reads the request ids of a failed run from storage after an attach", async () => {
    const { watcher, emitted } = makeWatcher({ harness: storageOf({ 9: "hydra-intro" }) });
    await watcher.seedFrame(frame({ run: { inputs: [9] } }));
    await watcher.view(frame({ failure: { ...FAILED, inputs: [9] } }));

    expect(botErrors(emitted)[0]).toMatchObject({ background: true });
  });

  it("reports one failure once, and not one that was already there at attach", async () => {
    const { watcher, emitted } = makeWatcher();
    await watcher.seedFrame(frame({ failure: FAILED }));
    await watcher.view(frame({ failure: FAILED }));
    expect(botErrors(emitted)).toHaveLength(0);

    await watcher.view(frame({ failure: { ...FAILED, taskId: 12 } }));
    await watcher.view(frame({ failure: { ...FAILED, taskId: 12 } }));
    expect(botErrors(emitted)).toHaveLength(1);
  });

  it.each([
    ["aborted", false],
    ["reset", false],
    ["nothing_to_answer", false],
    ["turn_limit", true],
    ["interrupted", true],
    ["restart_limit", true],
    ["no_model", true],
    ["orphaned", true],
    ["faulted", true],
  ])("a run ending %s reports an error: %s", async (reason, reported) => {
    const { watcher, emitted } = makeWatcher();
    await watcher.seedFrame(frame({ run: { inputs: [1] } }));
    await watcher.view(frame({ failure: { ...FAILED, reason } }));

    expect(botErrors(emitted)).toHaveLength(reported ? 1 : 0);
    // Either way the bot is idle afterwards.
    expect(activities(emitted).at(-1)).toBe("idle");
  });

  it("classifies a model error from its detail, and never emits the detail", async () => {
    const { watcher, emitted } = makeWatcher();
    await watcher.seedFrame(frame());
    await watcher.view(
      frame({
        failure: { ...FAILED, detail: "HTTP 401 SENTINEL_RAW_ERROR_sk_live_abc123 unauthorized" },
      }),
    );

    expect(botErrors(emitted)[0]).toMatchObject({
      code: "auth_required",
      message: "Sign-in has expired or is missing.",
    });
    expect(JSON.stringify(emitted)).not.toContain("SENTINEL_RAW_ERROR");
  });

  it.each([
    [
      "subscription_sharing_user_not_eligible",
      "not_eligible",
      "Your ChatGPT plan can't be used from other apps.",
    ],
    [
      "subscription_sharing_usage_limit_exceeded",
      "usage_limit",
      "You've reached your ChatGPT usage limit.",
    ],
    [
      "subscription_sharing_usage_unavailable",
      "generation_failed",
      "ChatGPT usage is temporarily unavailable. Try again.",
    ],
  ])(
    "maps the ChatGPT plan error %s without treating it as a sign-in problem",
    async (text, code, message) => {
      const { watcher, emitted } = makeWatcher();
      await watcher.seedFrame(frame());
      // The 403 in the text would otherwise read as an auth failure.
      await watcher.view(
        frame({ failure: { ...FAILED, detail: `403 ${text} SENTINEL_RAW_ERROR_sk_live_abc123` } }),
      );
      expect(botErrors(emitted)[0]).toMatchObject({ code, message });
      expect(botErrors(emitted)[0]).not.toHaveProperty("providerId");
      expect(JSON.stringify(emitted)).not.toContain("SENTINEL_RAW_ERROR");
    },
  );

  it("names the provider of the failed request in an auth error, and only then", async () => {
    const { watcher, emitted } = makeWatcher();
    await watcher.seedFrame(frame());
    await watcher.view(frame({ failure: { ...FAILED, detail: "HTTP 401 unauthorized" } }), [
      assistantEntry(10, "", { stopReason: "error" }),
    ]);
    expect(botErrors(emitted)[0]).toMatchObject({
      code: "auth_required",
      message: "Claude sign-in has expired or is missing.",
      providerId: "anthropic",
    });
  });

  it("does not name a provider from an error entry an earlier frame saw", async () => {
    const { watcher, emitted } = makeWatcher();
    await watcher.seedFrame(frame());
    // A retry's failed attempt is persisted without ending the run ...
    await watcher.view(frame({ run: { inputs: [1] } }), [
      assistantEntry(10, "", { stopReason: "error" }),
    ]);
    // ... and a later, different failure arrives with no assistant entry of its own.
    await watcher.view(frame({ failure: { ...FAILED, detail: "HTTP 401 unauthorized" } }));
    expect(botErrors(emitted)[0]).toMatchObject({
      code: "auth_required",
      message: "Sign-in has expired or is missing.",
    });
    expect(botErrors(emitted)[0]).not.toHaveProperty("providerId");
  });

  it("emits exactly one idle for a visible failure, then thinking for the successor", async () => {
    const { watcher, emitted } = makeWatcher();
    await watcher.seedFrame(frame());
    await watcher.view(frame({ run: { inputs: [1] } }));
    // The failure and the bot going idle arrive in one frame, and a later idle frame follows.
    await watcher.view(frame({ failure: FAILED }));
    await watcher.view(frame({ failure: FAILED }));
    await watcher.view(frame({ run: { inputs: [2] }, failure: FAILED }));

    expect(activities(emitted)).toEqual(["thinking", "idle", "thinking"]);
  });

  it("closes a streaming predecessor's bubble with one idle when its successor arrives with the failure", async () => {
    const { watcher, emitted } = makeWatcher();
    await watcher.seedFrame(frame());
    await watcher.view(frame({ run: { inputs: [1] }, partial: "Hel" }));
    await watcher.view(frame({ failure: FAILED, run: { inputs: [2] } }));

    expect(emitted.filter((e) => e.event === "message.started")).toHaveLength(1);
    expect(activities(emitted)).toEqual(["thinking", "idle", "thinking"]);
  });

  it("keeps one bubble when a retry's persisted failed attempt is recovered during an overflow", async () => {
    const failed = assistantEntry(10, "First try", { stopReason: "error" });
    const { watcher, emitted } = makeWatcher({
      harness: {
        conversation: async () => ({ entries: async () => ({ items: [failed] }) }),
        submission: async () => undefined,
      },
    });
    await watcher.seedFrame(frame());
    await watcher.view(frame({ run: { inputs: [1] }, partial: "First try" }));
    // Frames were dropped: the recovery reads the failed attempt's entry while the
    // same run still streams its retry.
    await watcher.lost(
      frame({
        run: { inputs: [1] },
        partial: "First try",
        entries: [assistantEntry(10, "First try", { stopReason: "error" })],
      }),
    );
    await watcher.view(frame({ run: { inputs: [1] }, partial: "First try, then more" }));
    await watcher.view(
      frame({
        run: { inputs: [1] },
        entries: [
          assistantEntry(10, "First try", { stopReason: "error" }),
          assistantEntry(11, "First try, then more"),
        ],
      }),
    );

    const started = emitted.filter((e) => e.event === "message.started");
    expect(started).toHaveLength(1);
    const done = completed(emitted);
    expect(done).toHaveLength(1);
    expect(done[0]?.messageId).toBe((started[0] as { messageId: string }).messageId);
    expect(done[0]?.message.text).toBe("First try, then more");
  });

  it("closes the bubble with an idle when a retry ends in whitespace, before the successor", async () => {
    const { watcher, emitted } = makeWatcher();
    await watcher.seedFrame(frame());
    await watcher.view(frame({ run: { inputs: [1] }, partial: "Hel" }));
    await watcher.view(frame({ run: { inputs: [1] }, entries: [assistantEntry(10, "  \n")] }));
    await watcher.view(frame({ run: { inputs: [2] } }));

    expect(completed(emitted)).toHaveLength(0);
    expect(activities(emitted)).toEqual(["thinking", "idle", "thinking"]);
  });

  it("keeps one bubble open through a failed attempt and a textless tool round, and completes it with the final answer", async () => {
    const { watcher, emitted } = makeWatcher();
    await watcher.seedFrame(frame());
    const run = { inputs: [1] };
    await watcher.view(frame({ run, partial: "Draft" }));
    const failed = assistantEntry(10, "Draft", { stopReason: "error" });
    await watcher.view(frame({ run, entries: [failed] }));
    const tool = assistantEntry(11, "", { toolCalls: [{ id: "c1", name: "ping", args: {} }] });
    await watcher.view(frame({ run, entries: [failed, tool] }));
    await watcher.view(frame({ run, entries: [failed, tool], partial: "Final answer" }));
    await watcher.view(frame({ run, entries: [failed, tool, assistantEntry(12, "Final answer")] }));
    await watcher.view(frame({}));

    // No idle until the run ends, and one bubble completed with the final text.
    expect(activities(emitted)).toEqual(["thinking", "idle"]);
    const started = emitted.filter((e) => e.event === "message.started");
    expect(started).toHaveLength(1);
    const [done] = completed(emitted);
    expect(completed(emitted)).toHaveLength(1);
    expect(done?.messageId).toBe((started[0] as { messageId: string }).messageId);
    expect(done?.message.text).toBe("Final answer");
    const deltas = emitted.filter((e): e is MessageDeltaEvent => e.event === "message.delta");
    expect(deltas.map((e) => e.text).join("")).toBe("Draft");
  });

  it("announces the successor run again after an error, which idles the app", async () => {
    const { watcher, emitted } = makeWatcher();
    await watcher.seedFrame(frame());
    await watcher.view(frame({ run: { inputs: [1] } }));
    // The failed run's end and the queued follow-up's start in one frame.
    await watcher.view(frame({ failure: FAILED, run: { inputs: [2] } }));

    expect(activities(emitted)).toEqual(["thinking", "idle", "thinking"]);
    expect(botErrors(emitted)).toHaveLength(1);
  });
});

// ─── Turn origin and runs ────────────────────────────────────────────────────

/** A streamed reply: the partial, then its committed entry. */
async function replyTurn(
  watcher: ReturnType<typeof makeWatcher>["watcher"],
  inputs: number[],
  id: number,
  text: string,
): Promise<void> {
  await watcher.view(frame({ run: { inputs }, partial: text }));
  await watcher.view(frame({ run: { inputs }, entries: [assistantEntry(id, text)] }));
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
    const { watcher, emitted } = makeWatcher();
    await watcher.seedFrame(frame());

    await watcher.commit(commitOf({ submissions: [placedRecord(1, requestId)] }));
    await replyTurn(watcher, [1], 200, "Hello");

    expect(completed(emitted).map((event) => event.origin)).toEqual([origin]);
    // Started and delta carry it too, so a client can decide from the first event.
    for (const event of emitted) {
      if (event.event === "message.started" || event.event === "message.delta") {
        expect(event.origin).toBe(origin);
      }
    }
  });

  it("marks every message of one bot-request run, its narration included", async () => {
    const { watcher, emitted } = makeWatcher();
    await watcher.seedFrame(frame());

    await watcher.commit(
      commitOf({ submissions: [placedRecord(1, `${BOT_MESSAGE_REQUEST_PREFIX}3`)] }),
    );
    await replyTurn(watcher, [1], 200, "I'll check the deploy");
    await watcher.view(
      frame({
        run: { inputs: [1] },
        entries: [assistantEntry(200, "I'll check the deploy")],
        tools: [{ callId: "c1", name: "web_search", status: "running" }],
      }),
    );
    await watcher.view(
      frame({
        run: { inputs: [1] },
        entries: [assistantEntry(200, "I'll check the deploy"), assistantEntry(201, "Green")],
      }),
    );

    expect(completed(emitted).map((event) => event.origin)).toEqual(["botRequest", "botRequest"]);
  });

  it("finishes the predecessor's answer before the successor run starts, in one frame", async () => {
    const { watcher, emitted } = makeWatcher({
      harness: storageOf({ 1: HUMAN_REQUEST_ID, 2: "hydra-intro" }),
    });
    await watcher.seedFrame(frame());

    await watcher.view(frame({ run: { inputs: [1] }, partial: "Hi there" }));
    // The answer, the end of run 1 and the start of run 2 are one commit.
    await watcher.view(frame({ run: { inputs: [2] }, entries: [assistantEntry(300, "Hi there")] }));
    await replyTurn(watcher, [2], 301, "Intro");

    expect(completed(emitted).map((event) => [event.message.id, event.origin])).toEqual([
      ["300", "person"],
      ["301", "intro"],
    ]);
  });

  it("keeps a folded steer in the run it joined", async () => {
    const budget: string[] = [];
    const { watcher, emitted } = makeWatcher({
      harness: storageOf({ 1: HUMAN_REQUEST_ID }),
      onRunStart: () => budget.push("start"),
    });
    await watcher.seedFrame(frame());

    for (const inputs of [[1], [1, 2], [1, 2]]) watcher.observe(frame({ run: { inputs } }));
    await watcher.view(frame({ run: { inputs: [1, 2] }, partial: "Both" }));
    await watcher.view(frame({ run: { inputs: [1, 2] }, entries: [assistantEntry(5, "Both")] }));

    expect(budget).toEqual(["start"]);
    expect(completed(emitted)[0]?.origin).toBe("person");
  });

  it("restores the origin of a run in progress from storage at attach", async () => {
    const { watcher, emitted } = makeWatcher({
      harness: storageOf({ 9: `${BOT_MESSAGE_REQUEST_PREFIX}4` }),
    });
    await watcher.seedFrame(frame({ run: { inputs: [9] } }));
    await watcher.view(
      frame({ run: { inputs: [9] }, entries: [assistantEntry(300, "Here it is")] }),
    );

    expect(completed(emitted)[0]?.origin).toBe("botRequest");
    // No historical replay, and no run start for a run already going.
    expect(completed(emitted)).toHaveLength(1);
  });

  it("leaves the origin out when the daemon cannot tell, and after the run ends", async () => {
    const { watcher, emitted } = makeWatcher({ harness: storageOf({ 2: "hydra-checkin-1" }) });
    await watcher.seedFrame(frame());

    // No request id can be read: never a guess.
    await replyTurn(watcher, [9], 200, "Unknown");
    // A retired namespace is a daemon id this version cannot name.
    await replyTurn(watcher, [2], 201, "Unknown too");
    // No run at all, so a stray message carries none.
    await watcher.view(
      frame({
        entries: [
          assistantEntry(200, "x"),
          assistantEntry(201, "y"),
          assistantEntry(202, "No run"),
        ],
      }),
    );

    expect(completed(emitted).map((event) => event.origin)).toEqual([
      undefined,
      undefined,
      undefined,
    ]);
  });
});

// ─── Presenting replies ──────────────────────────────────────────────────────

describe("replies", () => {
  it("announces a reply with no observed partial as started, one delta and completed", async () => {
    const { watcher, emitted } = makeWatcher();
    await watcher.seedFrame(frame());
    await watcher.view(frame({ run: { inputs: [1] }, entries: [assistantEntry(10, "Quick")] }));

    expect(emitted.filter((e) => e.event.startsWith("message.")).map((e) => e.event)).toEqual([
      "message.started",
      "message.delta",
      "message.completed",
    ]);
    expect(completed(emitted)[0]?.message).toMatchObject({ id: "10", text: "Quick" });
  });

  it("streams suffixes of growing partials and the tail of the entry", async () => {
    const { watcher, emitted } = makeWatcher();
    await watcher.seedFrame(frame());
    await watcher.view(frame({ run: { inputs: [1] }, partial: "Hel" }));
    await watcher.view(frame({ run: { inputs: [1] }, partial: "Hello wor" }));
    await watcher.view(
      frame({ run: { inputs: [1] }, entries: [assistantEntry(10, "Hello world")] }),
    );

    const text = emitted
      .filter((e): e is MessageDeltaEvent => e.event === "message.delta")
      .map((e) => e.text)
      .join("");
    expect(text).toBe("Hello world");
    expect(completed(emitted)).toHaveLength(1);
  });

  it("holds back NO_REPLY and a textless tool turn, and announces nothing for them", async () => {
    const { watcher, emitted } = makeWatcher();
    await watcher.seedFrame(frame());
    await watcher.view(frame({ run: { inputs: [1] }, partial: NO_REPLY.slice(0, 4) }));
    await watcher.view(frame({ run: { inputs: [1] }, entries: [assistantEntry(10, NO_REPLY)] }));
    await watcher.view(
      frame({
        run: { inputs: [1] },
        entries: [
          assistantEntry(10, NO_REPLY),
          assistantEntry(11, "", { toolCalls: [{ id: "c", name: "ping", args: {} }] }),
        ],
      }),
    );

    expect(emitted.filter((e) => e.event.startsWith("message."))).toEqual([]);
  });

  it("releases a held-back reply that turns out to be something else", async () => {
    const { watcher, emitted } = makeWatcher();
    await watcher.seedFrame(frame());
    await watcher.view(frame({ run: { inputs: [1] }, partial: "NO" }));
    await watcher.view(frame({ run: { inputs: [1] }, entries: [assistantEntry(10, "NO way")] }));

    const deltas = emitted.filter((e): e is MessageDeltaEvent => e.event === "message.delta");
    expect(deltas.map((e) => e.text).join("")).toBe("NO way");
    expect(completed(emitted)[0]?.message.text).toBe("NO way");
  });

  it("presents neither aborted nor errored entries", async () => {
    const { watcher, emitted } = makeWatcher();
    await watcher.seedFrame(frame());
    await watcher.view(
      frame({
        run: { inputs: [1] },
        entries: [
          assistantEntry(10, "half a sentence", { stopReason: "aborted" }),
          assistantEntry(11, "oops", { stopReason: "error" }),
        ],
      }),
    );
    expect(emitted.filter((e) => e.event.startsWith("message."))).toEqual([]);
  });

  it("stops sending suffixes when a retry's text diverges, and completes with the full text", async () => {
    const { watcher, emitted } = makeWatcher();
    await watcher.seedFrame(frame());
    await watcher.view(frame({ run: { inputs: [1] }, partial: "First try" }));
    await watcher.view(frame({ run: { inputs: [1] }, partial: "Second" }));
    await watcher.view(frame({ run: { inputs: [1] }, partial: "Second attempt, longer" }));
    await watcher.view(
      frame({ run: { inputs: [1] }, entries: [assistantEntry(10, "Second attempt, longer")] }),
    );

    const deltas = emitted.filter((e): e is MessageDeltaEvent => e.event === "message.delta");
    expect(deltas.map((e) => e.text)).toEqual(["First try"]);
    expect(completed(emitted).map((e) => e.message.text)).toEqual(["Second attempt, longer"]);
  });

  it("keeps the streaming id through a retry that persisted an aborted entry between attempts", async () => {
    const { watcher, emitted } = makeWatcher();
    await watcher.seedFrame(frame());
    await watcher.view(frame({ run: { inputs: [1] }, partial: "First try" }));
    await watcher.view(
      frame({
        run: { inputs: [1] },
        entries: [assistantEntry(10, "First try", { stopReason: "aborted" })],
      }),
    );
    await watcher.view(frame({ run: { inputs: [1] }, partial: "First try, then more" }));
    await watcher.view(
      frame({
        run: { inputs: [1] },
        entries: [
          assistantEntry(10, "First try", { stopReason: "aborted" }),
          assistantEntry(11, "First try, then more"),
        ],
      }),
    );

    const started = emitted.filter((e) => e.event === "message.started");
    expect(started).toHaveLength(1);
    const [done] = completed(emitted);
    expect(done?.messageId).toBe((started[0] as { messageId: string }).messageId);
    expect(done?.message.text).toBe("First try, then more");
  });

  it("closes the predecessor's bubble on a silent handoff, out of reach of the successor's error", async () => {
    const { watcher, emitted } = makeWatcher();
    await watcher.seedFrame(frame());
    await watcher.view(frame({ run: { inputs: [1] }, partial: "Alpha" }));
    // The first run ends without a reply and the second starts: no idle frame between.
    await watcher.view(frame({ run: { inputs: [2] }, partial: "Beta" }));
    await watcher.view(frame({ run: { inputs: [2] }, failure: FAILED }));

    const kinds = emitted.map((e) =>
      e.event === "bot.activity" ? `activity:${e.activity}` : e.event,
    );
    const firstStart = kinds.indexOf("message.started");
    const secondStart = kinds.indexOf("message.started", firstStart + 1);
    expect(kinds.slice(firstStart, secondStart)).toContain("activity:idle");
    const ids = emitted
      .filter((e) => e.event === "message.started")
      .map((e) => (e as { messageId: string }).messageId);
    expect(new Set(ids).size).toBe(2);
    // The error is its own message, never A's bubble.
    for (const e of emitted) {
      if (e.event === "message.completed") expect(e.messageId).not.toBe(ids[0]);
    }
  });

  it("announces an entry once even when a commit repeats it", async () => {
    const { watcher, emitted } = makeWatcher();
    await watcher.seedFrame(frame());
    const entry = assistantEntry(10, "Once");
    await watcher.view(frame({ run: { inputs: [1] }, entries: [entry] }));
    await watcher.view(frame({ run: { inputs: [1] }, entries: [entry] }));
    await watcher.commit(commitOf({ entries: [entry] }));

    expect(completed(emitted)).toHaveLength(1);
  });

  it("announces every entry of a commit larger than the view's window, in id order", async () => {
    const { watcher, emitted, previews } = makeWatcher();
    await watcher.seedFrame(frame());
    // The window kept only the newest entry; the insertion op carries the whole commit.
    await watcher.view(frame({ run: { inputs: [1] }, entries: [assistantEntry(21, "Newest")] }), [
      assistantEntry(20, "Older"),
      assistantEntry(21, "Newest"),
    ]);
    // The router's copy of the same commit adds nothing.
    await watcher.commit(
      commitOf({ entries: [assistantEntry(20, "Older"), assistantEntry(21, "Newest")] }),
    );

    expect(completed(emitted).map((e) => e.message.id)).toEqual(["20", "21"]);
    // The preview ends on the newest reply.
    expect(previews).toEqual(["Older", "Newest"]);
  });

  it("keeps the inserted entries of a frame coalesced into a partial-only successor", async () => {
    const { watcher, emitted } = makeWatcher();
    await watcher.seedFrame(frame());
    const run = { inputs: [1] };
    const entry = assistantEntry(10, "Kept");
    // Observed back to back, so the second replaces the first in the queue.
    watcher.observe(frame({ run, entries: [entry], partial: "now" }), [entry]);
    watcher.observe(frame({ run, entries: [entry], partial: "next" }));
    await watcher.drained();

    // One coalesced view carried the entry; a separate pass per view would apply two.
    expect(watcher.appliedViews).toHaveLength(1);
    expect(completed(emitted).map((e) => e.message.id)).toEqual(["10"]);
  });

  it("does not announce replies that were already in the transcript at attach", async () => {
    const { watcher, emitted } = makeWatcher();
    await watcher.seedFrame(frame({ entries: [assistantEntry(10, "Old")] }));
    await watcher.view(frame({ entries: [assistantEntry(10, "Old")] }));
    await watcher.commit(commitOf({ entries: [assistantEntry(10, "Old")] }));

    expect(emitted).toEqual([]);
  });
});

// ─── Activity ────────────────────────────────────────────────────────────────

describe("bot.activity", () => {
  it("follows the run and its tool slots, once per change", async () => {
    const { watcher, emitted } = makeWatcher();
    await watcher.seedFrame(frame());
    const run = { inputs: [1] };
    await watcher.view(frame({ run }));
    await watcher.view(frame({ run, partial: "Let me look" }));
    await watcher.view(
      frame({
        run,
        entries: [
          assistantEntry(10, "", {
            toolCalls: [
              { id: "c1", name: "fetch_content", args: { url: "https://nodejs.org/en/docs?q=1" } },
            ],
          }),
        ],
        tools: [{ callId: "c1", name: "fetch_content", status: "running" }],
      }),
    );
    await watcher.view(
      frame({ run, tools: [{ callId: "c1", name: "fetch_content", status: "done" }] }),
    );
    await watcher.view(frame({}));

    const events = emitted.filter((e) => e.event === "bot.activity");
    expect(events.map((e) => [e.activity, e.tool, e.label])).toEqual([
      ["thinking", undefined, undefined],
      ["tool", "fetch_content", "Reading nodejs.org"],
      ["thinking", undefined, undefined],
      ["idle", undefined, undefined],
    ]);
  });

  it("emits nothing for a frame that changes nothing the app shows", async () => {
    const { watcher, emitted } = makeWatcher();
    await watcher.seedFrame(frame({ run: { inputs: [1] } }));
    await watcher.view(frame({ run: { inputs: [1] } }));
    expect(emitted).toEqual([]);
  });
});

// ─── Followers ───────────────────────────────────────────────────────────────

describe("hooks", () => {
  it("hands every submission record and non-assistant entry on, without rendering them", async () => {
    const records: string[] = [];
    const entries: number[] = [];
    const { watcher, emitted } = makeWatcher({
      hooks: {
        submission: (record) => records.push(`${record.type}:${record.status}`),
        entry: (entry) => entries.push(Number(entry.id)),
      },
    });
    await watcher.seedFrame(frame({ entries: [userEntry(5, "old")] }));

    await watcher.commit(
      commitOf({
        submissions: [
          placedRecord(1, HUMAN_REQUEST_ID),
          { id: 2, conversationId: 7, type: "continue", status: "placed" } as never,
        ],
        // An assistant entry is the view's; the historical one is dropped.
        entries: [userEntry(5, "old"), userEntry(6, "hello"), assistantEntry(7, "ignored here")],
      }),
    );
    expect(records).toEqual(["input:placed", "continue:placed"]);
    expect(entries).toEqual([6]);
    // An assistant entry is the view's to announce, never the router's.
    expect(emitted.filter((e) => e.event === "message.started")).toHaveLength(0);
  });

  it("contains a hook that throws, so the watch survives", async () => {
    const seen: string[] = [];
    const { watcher } = makeWatcher({
      hooks: {
        submission: (record) => {
          seen.push(`submission:${String(record.id)}`);
          throw new Error("hook boom");
        },
        entry: () => {
          throw new Error("follower failed");
        },
        resync: () => {
          seen.push("resync");
          throw new Error("hook boom");
        },
      },
    });
    await watcher.seedFrame(frame());

    await expect(
      watcher.commit(
        commitOf({
          submissions: [placedRecord(4, HUMAN_REQUEST_ID)],
          entries: [userEntry(401, "hello")],
        }),
      ),
    ).resolves.toBeUndefined();
    await expect(watcher.lost(undefined)).resolves.toBeUndefined();
    expect(seen).toEqual(["submission:4", "resync"]);
  });
});

// ─── Dropped frames ──────────────────────────────────────────────────────────

describe("dropped frames", () => {
  it("announces the replies newer than the cursor, in durable order, and asks for a resync", async () => {
    const stored = [assistantEntry(11, "One"), userEntry(12, "mid"), assistantEntry(13, "Two")];
    const resyncs: string[] = [];
    const { watcher, emitted } = makeWatcher({
      harness: {
        conversation: async () => ({
          entries: async (query: { minEntryId: number; maxEntryId?: number }) => ({
            items: stored.filter(
              (entry) =>
                Number(entry.id) >= query.minEntryId &&
                (query.maxEntryId === undefined || Number(entry.id) <= query.maxEntryId),
            ),
          }),
        }),
      },
      hooks: { resync: () => resyncs.push("resync") },
    });
    await watcher.seedFrame(frame({ entries: [assistantEntry(10, "Old")] }));

    await watcher.lost(frame({ entries: stored }));

    expect(completed(emitted).map((e) => e.message.id)).toEqual(["11", "13"]);
    // An entry whose run is not known carries no origin.
    expect(completed(emitted).every((e) => e.origin === undefined)).toBe(true);
    expect(resyncs).toEqual(["resync"]);
  });

  /** A harness whose first `failures` entry reads reject, then serve `stored`. */
  function flakyHarness(stored: ReturnType<typeof assistantEntry>[], failures: number) {
    let remaining = failures;
    return {
      conversation: async () => ({
        entries: async (query: { minEntryId: number }) => {
          if (remaining > 0) {
            remaining -= 1;
            throw new Error("read failed");
          }
          return { items: stored.filter((entry) => Number(entry.id) >= query.minEntryId) };
        },
      }),
    };
  }

  it("redoes a failed recovery before the next frame, announcing the missed entries once", async () => {
    const stored = [assistantEntry(11, "One"), assistantEntry(12, "Two")];
    const resyncs: string[] = [];
    const { watcher, emitted } = makeWatcher({
      harness: flakyHarness(stored, 1),
      hooks: { resync: () => resyncs.push("resync") },
    });
    await watcher.seedFrame(frame({ entries: [assistantEntry(10, "Old")] }));

    watcher["enqueue"]({ kind: "lost", value: frame({ entries: stored }) });
    await watcher.drained();
    expect(completed(emitted)).toEqual([]);
    expect(resyncs).toEqual([]);

    watcher.observe(frame({ entries: stored, run: { inputs: [1] } }));
    await watcher.drained();

    expect(completed(emitted).map((e) => e.message.id)).toEqual(["11", "12"]);
    expect(resyncs).toEqual(["resync"]);
  });

  it("still reports a resync when recovery keeps failing", async () => {
    const stored = [assistantEntry(11, "One")];
    const resyncs: string[] = [];
    const { watcher } = makeWatcher({
      harness: flakyHarness(stored, 100),
      hooks: { resync: () => resyncs.push("resync") },
    });
    await watcher.seedFrame(frame({ entries: [assistantEntry(10, "Old")] }));

    watcher["enqueue"]({ kind: "lost", value: frame({ entries: stored }) });
    for (let index = 0; index < 6; index += 1) {
      watcher.observe(frame({ entries: stored, run: { inputs: [index + 1] } }));
      await watcher.drained();
    }

    expect(resyncs).toEqual(["resync"]);
  });

  /** A watcher over stored entries and submission records, with a stream of `partial` open for submission 1. */
  async function streamingOver(
    stored: ReturnType<typeof assistantEntry>[],
    records: Record<number, { status: string; answer?: number; requestId: string }>,
    partial: string,
    entriesOf?: (query: { minEntryId: number }, cursor: unknown) => unknown,
  ) {
    const submissions = Object.fromEntries(
      Object.entries(records).map(([id, record]) => [
        id,
        { id: Number(id), conversationId: CONV_ID, type: "input", ...record },
      ]),
    );
    const { watcher, emitted } = makeWatcher({
      harness: {
        conversation: async () => ({
          entries: async (query: { minEntryId: number }, _size: number, cursor: unknown) =>
            entriesOf !== undefined
              ? entriesOf(query, cursor)
              : { items: stored.filter((entry) => Number(entry.id) >= query.minEntryId) },
        }),
        submission: async (id: number) =>
          submissions[id] === undefined ? undefined : { status: async () => submissions[id] },
      },
    });
    await watcher.seedFrame(frame());
    // Both were seen placed; their settlement frames are the ones that get dropped.
    await watcher.commit(
      commitOf({
        submissions: [
          placedRecord(1, HUMAN_REQUEST_ID),
          placedRecord(2, `${BOT_MESSAGE_REQUEST_PREFIX}9`),
        ],
      }),
    );
    await watcher.view(frame({ run: { inputs: [1] }, partial }));
    const started = emitted.filter((e) => e.event === "message.started");
    expect(started).toHaveLength(1);
    const streamingId = (started[0] as unknown as { messageId: string }).messageId;
    return { watcher, emitted, streamingId };
  }

  it("completes the stream under its own id and gives an origin only to owned entries", async () => {
    const stored = [
      assistantEntry(105, "Unrelated"),
      assistantEntry(110, "Hello"),
      assistantEntry(120, "From a bot"),
    ];
    const { watcher, emitted, streamingId } = await streamingOver(
      stored,
      {
        1: { status: "done", answer: 110, requestId: HUMAN_REQUEST_ID },
        2: { status: "done", answer: 120, requestId: `${BOT_MESSAGE_REQUEST_PREFIX}9` },
      },
      "Hel",
    );
    await watcher.lost(frame({ entries: stored }));

    const done = completed(emitted);
    expect(done.map((e) => e.message.id)).toEqual(["105", "110", "120"]);
    // Entry 105 is claimed by no record: no origin, never borrowed from a neighbour.
    expect(done.map((e) => e.origin)).toEqual([undefined, "person", "botRequest"]);
    // Replacing the bubble in place would show 110 before 105: it is closed once
    // and every entry is announced fresh, so the app's order is the durable one.
    expect(done.map((e) => e.messageId)).not.toContain(streamingId);
    const kinds = emitted.map((e) =>
      e.event === "bot.activity" ? `activity:${e.activity}` : e.event,
    );
    const firstDone = kinds.indexOf("message.completed");
    const idle = kinds.indexOf("activity:idle", firstDone);
    expect(idle).toBeGreaterThan(firstDone);
    expect(idle).toBeLessThan(kinds.indexOf("message.completed", firstDone + 1));
    expect(activities(emitted).filter((activity) => activity === "idle")).toHaveLength(1);
  });

  it("keeps the streaming bubble out of a retried recovery that already announced an entry", async () => {
    const stored = [assistantEntry(11, "One"), assistantEntry(12, "Two")];
    let failed = false;
    const { watcher, emitted, streamingId } = await streamingOver(
      stored,
      { 1: { status: "done", answer: 12, requestId: HUMAN_REQUEST_ID } },
      "Tw",
      (query, cursor) => {
        if (cursor === undefined && query.minEntryId <= 11)
          return { items: [stored[0]], next: "p2" };
        if (cursor === "p2" && !failed) {
          failed = true;
          throw new Error("read failed");
        }
        return { items: stored.filter((entry) => Number(entry.id) >= query.minEntryId) };
      },
    );
    watcher["enqueue"]({
      kind: "lost",
      value: frame({ entries: stored, run: { inputs: [1] }, partial: "Tw" }),
    });
    await watcher.drained();
    expect(failed).toBe(true);

    watcher.observe(frame({ entries: stored, run: { inputs: [1] }, partial: "Tw" }));
    await watcher.drained();

    const done = completed(emitted);
    expect(done.map((e) => e.message.id)).toEqual(["11", "12"]);
    expect(done.map((e) => e.messageId)).not.toContain(streamingId);
    expect(activities(emitted).filter((activity) => activity === "idle")).toHaveLength(1);
  });

  it("keeps a passive write's assistant entry unowned inside a run's range", async () => {
    // Input 1 was placed at entry 101; a queued write landed at a post-tool boundary
    // as entry 110, between the run's narration (115) and its start.
    const stored = [
      assistantEntry(110, "Passive note"),
      assistantEntry(115, "Narration"),
      assistantEntry(120, "Answer"),
    ];
    const { watcher, emitted } = makeWatcher({
      harness: {
        conversation: async () => ({ entries: async () => ({ items: stored }) }),
        submission: async () => undefined,
      },
    });
    await watcher.seedFrame(frame());
    await watcher.commit(
      commitOf({
        submissions: [
          placedRecord(1, HUMAN_REQUEST_ID),
          {
            id: 7,
            conversationId: CONV_ID,
            type: "write",
            status: "done",
            entry: 110,
          } as unknown as ReturnType<typeof placedRecord>,
          {
            id: 1,
            conversationId: CONV_ID,
            requestId: HUMAN_REQUEST_ID,
            type: "input",
            status: "done",
            entry: 101,
            answer: 120,
          } as unknown as ReturnType<typeof placedRecord>,
        ],
      }),
    );
    await watcher.view(frame({ run: { inputs: [1] } }));
    await watcher.lost(frame({ entries: stored }));

    const done = completed(emitted);
    expect(done.map((e) => e.message.id)).toEqual(["110", "115", "120"]);
    expect(done.map((e) => e.origin)).toEqual([undefined, "person", "person"]);
  });

  it("reuses the stream when its completion is the first of the pass", async () => {
    const stored = [assistantEntry(110, "Hello"), assistantEntry(120, "From a bot")];
    const { watcher, emitted, streamingId } = await streamingOver(
      stored,
      {
        1: { status: "done", answer: 110, requestId: HUMAN_REQUEST_ID },
        2: { status: "done", answer: 120, requestId: `${BOT_MESSAGE_REQUEST_PREFIX}9` },
      },
      "Hel",
    );
    await watcher.lost(frame({ entries: stored }));

    const done = completed(emitted);
    expect(done.map((e) => e.message.id)).toEqual(["110", "120"]);
    expect(done[0]!.messageId).toBe(streamingId);
    expect(done[1]!.messageId).not.toBe(streamingId);
  });

  it("leaves the origin undefined when the lowest settled input has no request id", async () => {
    const stored = [assistantEntry(110, "Hello")];
    const records: Record<number, unknown> = {
      1: { id: 1, conversationId: CONV_ID, type: "input", status: "done", answer: 110 },
      2: {
        id: 2,
        conversationId: CONV_ID,
        type: "input",
        status: "done",
        answer: 110,
        requestId: `${BOT_MESSAGE_REQUEST_PREFIX}9`,
      },
    };
    const { watcher, emitted } = makeWatcher({
      harness: {
        conversation: async () => ({ entries: async () => ({ items: stored }) }),
        submission: async (id: number) => ({ status: async () => records[id] }),
      },
    });
    await watcher.seedFrame(frame());
    // Both were seen unsettled; the settlement frames are the ones dropped.
    await watcher.commit(
      commitOf({
        submissions: [
          { ...placedRecord(1, HUMAN_REQUEST_ID), requestId: undefined },
          placedRecord(2, `${BOT_MESSAGE_REQUEST_PREFIX}9`),
        ],
      }),
    );
    await watcher.view(frame({ run: { inputs: [1, 2] } }));
    await watcher.lost(frame({ entries: stored }));

    // Input 1 owns the answer; a folded input never supplies the origin.
    const done = completed(emitted);
    expect(done).toHaveLength(1);
    expect(done[0]!.origin).toBeUndefined();
  });

  it("closes the open bubble once, and steals nothing, when a successor shares its opening", async () => {
    // Submission 1 never settled with an answer; the entry is a bot request's reply.
    const stored = [assistantEntry(110, "Hello there")];
    const { watcher, emitted, streamingId } = await streamingOver(
      stored,
      {
        1: { status: "placed", requestId: HUMAN_REQUEST_ID },
        2: { status: "done", answer: 110, requestId: `${BOT_MESSAGE_REQUEST_PREFIX}9` },
      },
      "Hello",
    );
    await watcher.lost(frame({ entries: stored }));

    const done = completed(emitted);
    expect(done).toHaveLength(1);
    expect(done[0]!.messageId).not.toBe(streamingId);
    expect(done[0]!.origin).toBe("botRequest");
    expect(activities(emitted).filter((activity) => activity === "idle")).toHaveLength(1);
  });

  it("does not repeat a reply a later frame shows again", async () => {
    const stored = [assistantEntry(11, "One")];
    const { watcher, emitted } = makeWatcher({
      harness: {
        conversation: async () => ({ entries: async () => ({ items: stored }) }),
      },
    });
    await watcher.seedFrame(frame());
    await watcher.lost(frame({ entries: stored }));
    await watcher.view(frame({ entries: stored }));

    expect(completed(emitted)).toHaveLength(1);
  });
});

describe("submission evidence", () => {
  const settled = (id: number) =>
    ({
      id,
      conversationId: CONV_ID,
      type: "input",
      status: "done",
      answer: id + 100,
    }) as unknown as ReturnType<typeof placedRecord>;
  const openIds = (w: unknown) => (w as { openSubmissions: Set<number> }).openSubmissions;

  it("does not re-open a submission when a stale queued commit is applied after its settlement", async () => {
    const { watcher } = makeWatcher();
    await watcher.seedFrame(frame());
    const queued = commitOf({ submissions: [placedRecord(1, "r1")] });
    // The sink saw both frames on arrival, in order; the queue applies them later.
    await watcher.commit(queued);
    await watcher.commit(commitOf({ submissions: [settled(1)] }));
    expect(openIds(watcher).has(1)).toBe(false);

    await watcher.applyQueued(queued);
    expect(openIds(watcher).has(1)).toBe(false);
  });

  it("bounds the open submission ids", async () => {
    const { watcher } = makeWatcher();
    await watcher.seedFrame(frame());
    for (let i = 1; i <= 600; i++) {
      await watcher.commit(commitOf({ submissions: [placedRecord(i, `r${i}`)] }));
    }
    expect(openIds(watcher).size).toBeLessThanOrEqual(256);
  });

  it("bounds the remembered input entries, evicting the oldest submission first", async () => {
    const { watcher } = makeWatcher();
    await watcher.seedFrame(frame());
    for (let i = 1; i <= 300; i++) {
      await watcher.commit(commitOf({ submissions: [placedRecord(i, `r${i}`)] }));
    }
    const entries = (watcher as unknown as { inputEntries: Map<number, number> }).inputEntries;
    expect(entries.size).toBe(256);
    expect(entries.has(44)).toBe(false);
    expect(entries.has(45)).toBe(true);
    expect(entries.has(300)).toBe(true);
  });
});
