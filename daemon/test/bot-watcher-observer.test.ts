/**
 * bot-watcher-observer.test.ts – the watcher against a real Harness: what the two
 * observers (conversation view, commit router) deliver, and the lifecycle the
 * frame-level tests cannot show: a run's budget reset, one atomic answer-then-
 * successor commit, attaching mid-run, and stopping.
 */

import { afterEach, describe, expect, it } from "vitest";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  AssistantEntry,
  Harness,
  MemoryStorage,
  createRegistry,
  defineExtension,
  defineTool,
} from "@earendil-works/pi-durable";
import type { ConversationId } from "@earendil-works/pi-durable";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { FauxProviderHandle } from "@earendil-works/pi-ai/providers/faux";
import { BotWatcher } from "../src/bot-watcher.js";
import type { WatcherLimits } from "../src/bot-watcher.js";
import { BOT_MESSAGE_REQUEST_PREFIX } from "../src/markers.js";
import { CommitRouter } from "../src/commit-router.js";
import { SLOW_FAUX_TOKENS_PER_SECOND, createTestModels } from "../src/models.js";
import type { MessageCompletedEvent, ProtocolEvent } from "../src/protocol.js";

const ctx = BACKGROUND_CONTEXT;
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn().catch(() => undefined);
});

async function waitFor(condition: () => boolean, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("waitFor timeout");
    await sleep(10);
  }
}

async function makeRig(
  options: {
    slow?: boolean;
    responses?: Parameters<FauxProviderHandle["setResponses"]>[0];
    watcherLimits?: WatcherLimits;
  } = {},
) {
  const { models, faux } = await createTestModels(undefined, {
    tokensPerSecond: options.slow ? SLOW_FAUX_TOKENS_PER_SECOND : undefined,
  });
  const registry = createRegistry();
  const noopExtension = defineExtension({
    name: "test-noop",
    tools: [
      defineTool({
        name: "noop",
        description: "Does nothing.",
        parameters: { type: "object" as const, properties: {}, required: [] as string[] },
        execute: async () => ({ output: [{ type: "text" as const, text: "ok" }] }),
      }),
    ],
  });
  registry.install(noopExtension);
  const harness = await Harness.open(
    new MemoryStorage(),
    {
      models,
      registry,
      settings: { progress: { partialIntervalMs: 100, outputIntervalMs: 100 } },
    },
    ctx,
  );
  cleanup.push(() => harness.close(ctx));
  const conv = await harness.createConversation(
    {
      ownership: { kind: "ownerless" },
      agent: {
        model: { provider: "faux", modelId: "faux-1" },
        instructions: "",
        extensions: { add: [noopExtension] },
      },
    },
    ctx,
  );
  faux.setResponses(
    options.responses ??
      Array.from({ length: 50 }, (_, index) =>
        fauxAssistantMessage(fauxText(`Answer ${index + 1}`)),
      ),
  );
  const events: ProtocolEvent[] = [];
  const hooked: string[] = [];
  const attach = (extra: { onRunStart?: () => void; router?: CommitRouter } = {}) =>
    new BotWatcher(
      harness,
      conv.id as ConversationId,
      (event) => events.push(event),
      () => undefined,
      async () => undefined,
      ctx,
      extra.onRunStart,
      {
        submission: (record) => hooked.push(`submission:${record.type}:${record.status}`),
        entry: (entry) => hooked.push(`entry:${entry.kind}`),
      },
      extra.router,
      options.watcherLimits,
    );
  return { harness, conv, events, hooked, attach, faux };
}

const completedOf = (events: ProtocolEvent[]): MessageCompletedEvent[] =>
  events.filter((e): e is MessageCompletedEvent => e.event === "message.completed");

describe("BotWatcher on a real Harness", () => {
  it("announces each answer once, resets the budget once per run, and feeds the hooks", async () => {
    const rig = await makeRig();
    let runs = 0;
    const watcher = rig.attach({ onRunStart: () => void runs++ });
    await watcher.start();
    cleanup.push(() => watcher.stop());

    // Two messages back to back: the second is the first's successor, so the
    // answer to one and the start of the other can share a commit.
    await rig.conv.submit(
      { type: "input", content: "one", requestId: "a", whenBusy: "followUp" },
      ctx,
    );
    await rig.conv.submit(
      { type: "input", content: "two", requestId: "b", whenBusy: "followUp" },
      ctx,
    );
    await waitFor(() => completedOf(rig.events).length === 2);
    await sleep(100);

    const done = completedOf(rig.events);
    expect(done.map((e) => e.message.text)).toEqual(["Answer 1", "Answer 2"]);
    expect(new Set(done.map((e) => e.message.id)).size).toBe(2);
    expect(done.every((e) => e.origin === "person")).toBe(true);
    expect(runs).toBe(2);
    expect(rig.events.at(-1)).toMatchObject({ event: "bot.activity", activity: "idle" });
    // The router fed the hooks: both inputs' records and their entries.
    expect(rig.hooked.filter((h) => h === "submission:input:done")).toHaveLength(2);
    expect(rig.hooked.filter((h) => h === "entry:pi.user")).toHaveLength(2);
    expect(rig.hooked).not.toContain("entry:pi.assistant");
  });

  it("attaching mid-run announces the rest of the run once", async () => {
    const gate = deferred();
    const entered = deferred();
    const rig = await makeRig({
      responses: [
        async () => {
          entered.resolve();
          await gate.promise;
          return fauxAssistantMessage(fauxText("Answer 1"));
        },
      ],
    });
    cleanup.push(async () => gate.resolve());
    await rig.conv.submit(
      { type: "input", content: "go", requestId: "a", whenBusy: "followUp" },
      ctx,
    );
    // The provider is mid-generation before the watcher attaches.
    await entered.promise;
    const watcher = rig.attach();
    await watcher.start();
    cleanup.push(() => watcher.stop());
    cleanup.push(async () => gate.resolve());
    gate.resolve();

    await waitFor(() => completedOf(rig.events).length === 1);
    await rig.conv.waitForIdle(ctx);
    await waitFor(() => rig.events.at(-1)?.event === "bot.activity");
    expect(completedOf(rig.events)).toHaveLength(1);
    expect(completedOf(rig.events)[0]?.origin).toBe("person");
    expect(rig.events.at(-1)).toMatchObject({ event: "bot.activity", activity: "idle" });
  });

  it("emits nothing after stop, detaches, and settles `closed` as stopped", async () => {
    const rig = await makeRig();
    const router = new CommitRouter(rig.harness);
    const watcher = rig.attach({ router });
    router.install();
    await watcher.start();

    await watcher.stop();
    const before = rig.events.length;
    await rig.conv.submit(
      { type: "input", content: "late", requestId: "z", whenBusy: "followUp" },
      ctx,
    );
    await rig.conv.waitForIdle(ctx);
    await sleep(100);
    router.detach();

    expect(rig.events.length).toBe(before);
    await expect(watcher.closed).resolves.toEqual({ kind: "stopped" });
    // Stopping twice is harmless.
    await expect(watcher.stop()).resolves.toBeUndefined();
  });

  it("a watcher stopped while its attach is pending never starts", async () => {
    const rig = await makeRig();
    const watcher = rig.attach();
    const starting = watcher.start();
    await watcher.stop();
    await expect(starting).resolves.toBeUndefined();
    await rig.conv.submit(
      { type: "input", content: "x", requestId: "q", whenBusy: "followUp" },
      ctx,
    );
    await rig.conv.waitForIdle(ctx);
    expect(rig.events).toEqual([]);
  });

  it("gated A→B: the answer and the successor's start land together, each with its own origin", async () => {
    const gate = deferred();
    const entered = deferred();
    const rig = await makeRig({
      responses: [
        async () => {
          entered.resolve();
          await gate.promise;
          return fauxAssistantMessage(fauxText("From A"));
        },
        fauxAssistantMessage(fauxText("From B")),
      ],
    });
    const watcher = rig.attach();
    await watcher.start();
    cleanup.push(() => watcher.stop());
    cleanup.push(async () => gate.resolve());

    await rig.conv.submit(
      {
        type: "input",
        content: "a",
        requestId: `${BOT_MESSAGE_REQUEST_PREFIX}1`,
        whenBusy: "followUp",
      },
      ctx,
    );
    await entered.promise;
    await rig.conv.submit(
      { type: "input", content: "b", requestId: "person-b", whenBusy: "followUp" },
      ctx,
    );
    gate.resolve();
    await waitFor(() => completedOf(rig.events).length >= 2);
    await rig.conv.waitForIdle(ctx);

    const done = completedOf(rig.events);
    expect(done.map((e) => [e.message.text, e.origin])).toEqual([
      ["From A", "botRequest"],
      ["From B", "person"],
    ]);
    expect(await assistantIds(rig)).toEqual(done.map((e) => e.message.id));
  });

  it("a steer folded into a run starts no run; a queued follow-up does", async () => {
    const gate = deferred();
    const entered = deferred();
    const rig = await makeRig({
      responses: [
        async () => {
          entered.resolve();
          await gate.promise;
          return fauxAssistantMessage(fauxText("First"));
        },
        fauxAssistantMessage(fauxText("Second")),
        fauxAssistantMessage(fauxText("Third")),
      ],
    });
    let runs = 0;
    const watcher = rig.attach({ onRunStart: () => void runs++ });
    await watcher.start();
    cleanup.push(() => watcher.stop());
    cleanup.push(async () => gate.resolve());

    await rig.conv.submit(
      { type: "input", content: "go", requestId: "person-a", whenBusy: "followUp" },
      ctx,
    );
    await entered.promise;
    await waitFor(() => runs === 1);
    await rig.conv.submit(
      {
        type: "input",
        content: "steer",
        requestId: `${BOT_MESSAGE_REQUEST_PREFIX}2`,
        whenBusy: "steer",
      },
      ctx,
    );
    await rig.conv.submit(
      {
        type: "input",
        content: "later",
        requestId: `${BOT_MESSAGE_REQUEST_PREFIX}3`,
        whenBusy: "followUp",
      },
      ctx,
    );
    expect(runs).toBe(1);
    gate.resolve();
    await rig.conv.waitForIdle(ctx);
    await waitFor(() => rig.events.at(-1)?.event === "bot.activity");

    const done = completedOf(rig.events);
    expect(runs).toBe(2);
    // The steer was answered inside the first run (no reply of its own); the follow-up's run is its own.
    expect(done.map((e) => [e.message.text, e.origin])).toEqual([
      ["First", "person"],
      ["Second", "botRequest"],
    ]);
    expect(done.map((e) => e.message.id)).toEqual(await assistantIds(rig));
  });

  it("overflowing the queue over several durable pages announces each new answer once, in order", async () => {
    // The queue is roomy while the first answer lands live, then shrinks.
    const limits: { maxQueue?: number; pageSize?: number } = { pageSize: 2 };
    const rig = await makeRig({ watcherLimits: limits });
    const pages: Array<{ size: number; cursor: unknown }> = [];
    const open = rig.harness.conversation.bind(rig.harness);
    // Hold the watcher's storage reads so its queue backs up while the runs commit.
    let hold = deferred();
    hold.resolve();
    const submission = rig.harness.submission.bind(rig.harness);
    (rig.harness as { submission: unknown }).submission = async (
      ...args: Parameters<typeof submission>
    ) => {
      await hold.promise;
      return submission(...args);
    };
    (rig.harness as { conversation: unknown }).conversation = async (
      ...args: Parameters<typeof open>
    ) => {
      const conversation = await open(...args);
      if (conversation === undefined) return conversation;
      const entries = conversation.entries.bind(conversation);
      conversation.entries = ((...a: Parameters<typeof entries>) => {
        pages.push({ size: Number(a[1]), cursor: a[2] });
        return entries(...a);
      }) as typeof conversation.entries;
      return conversation;
    };
    const router = new CommitRouter(rig.harness);
    const watcher = rig.attach({ router });
    router.install();
    cleanup.push(async () => router.detach());
    await watcher.start();
    cleanup.push(() => watcher.stop());
    // Release the held reads before the watcher stops, whatever the test's outcome.
    cleanup.push(async () => hold.resolve());

    // One answer lands live first, so its origin is seen; the reads are held after it.
    const first = await rig.conv.submit(
      { type: "input", content: "first", requestId: "person-first", whenBusy: "followUp" },
      ctx,
    );
    await waitFor(() => completedOf(rig.events).length >= 1);
    await rig.conv.waitForIdle(ctx);
    hold = deferred();
    limits.maxQueue = 1;

    const total = 8;
    // Mixed origins: people and bots, alternating.
    const requestIds = Array.from({ length: total }, (_, index) =>
      index % 2 === 0 ? `person-${index}` : `${BOT_MESSAGE_REQUEST_PREFIX}${index}`,
    );
    const submissions = [];
    for (let index = 0; index < total; index += 1) {
      submissions.push(
        await rig.conv.submit(
          {
            type: "input",
            content: `m${index}`,
            requestId: requestIds[index]!,
            whenBusy: "followUp",
          },
          ctx,
        ),
      );
    }
    await rig.conv.waitForIdle(ctx);
    hold.resolve();
    await waitFor(() => completedOf(rig.events).length >= total + 1);
    await rig.conv.waitForIdle(ctx);

    const ids = completedOf(rig.events).map((e) => e.message.id);
    expect(ids).toEqual(await assistantIds(rig));
    expect(new Set(ids).size).toBe(total + 1);
    // Recovery really ran, in pages of the shrunken size.
    expect(pages.length).toBeGreaterThan(1);
    expect(pages.every((page) => page.size === 2)).toBe(true);
    // At least one read continued from a cursor: the recovery paged through the history.
    expect(pages.some((page) => page.cursor !== undefined)).toBe(true);

    // Origins: each answer settles its own input.  The settlements arrived while the
    // queue overflowed, yet every recovered answer keeps its own input's origin (a
    // bot-to-bot answer must not lose it and post a banner).
    const truth = new Map<string, string>();
    truth.set(String((await first.status(ctx)).answer), "person");
    for (const [index, submission] of submissions.entries()) {
      const record = await submission.status(ctx);
      if (record.status === "done") {
        truth.set(String(record.answer), index % 2 === 0 ? "person" : "botRequest");
      }
    }
    const recovered = completedOf(rig.events).slice(1);
    expect(recovered).toHaveLength(total);
    for (const e of recovered) expect(e.origin).toBe(truth.get(e.message.id));
    expect(recovered.filter((e) => e.origin === "botRequest")).toHaveLength(total / 2);
    // A known settlement: the answer that landed live before the queue backed up.
    const liveAnswer = String((await first.status(ctx)).answer);
    const live = completedOf(rig.events).find((e) => e.message.id === liveAnswer);
    expect(live?.origin).toBe("person");
  });

  it("an overflow during a bot-request run keeps that origin on narration before a tool call", async () => {
    const limits: { maxQueue?: number } = { maxQueue: 1 };
    const rig = await makeRig({
      watcherLimits: limits,
      responses: [
        fauxAssistantMessage([fauxText("Looking into it"), fauxToolCall("noop", {})], {
          stopReason: "toolUse",
        }),
        fauxAssistantMessage(fauxText("All done")),
      ],
    });
    // Hold the watcher's storage reads so its queue backs up while the run commits.
    const hold = deferred();
    cleanup.push(async () => hold.resolve());
    const submission = rig.harness.submission.bind(rig.harness);
    (rig.harness as { submission: unknown }).submission = async (
      ...args: Parameters<typeof submission>
    ) => {
      await hold.promise;
      return submission(...args);
    };
    const router = new CommitRouter(rig.harness);
    const watcher = rig.attach({ router });
    router.install();
    cleanup.push(async () => router.detach());
    await watcher.start();
    cleanup.push(() => watcher.stop());
    cleanup.push(async () => hold.resolve());

    await rig.conv.submit(
      {
        type: "input",
        content: "ask",
        requestId: `${BOT_MESSAGE_REQUEST_PREFIX}1`,
        whenBusy: "followUp",
      },
      ctx,
    );
    await rig.conv.waitForIdle(ctx);
    hold.resolve();
    await waitFor(() => completedOf(rig.events).length >= 2);

    expect(completedOf(rig.events).map((e) => [e.message.text, e.origin])).toEqual([
      ["Looking into it", "botRequest"],
      ["All done", "botRequest"],
    ]);
  });

  it("an overflow while the same run is still streaming keeps its one bubble", async () => {
    const limits: { maxQueue?: number } = {};
    const rig = await makeRig({
      slow: true,
      watcherLimits: limits,
      responses: [fauxAssistantMessage(fauxText("A long streamed answer"))],
    });
    const router = new CommitRouter(rig.harness);
    const watcher = rig.attach({ router });
    router.install();
    cleanup.push(async () => router.detach());
    await watcher.start();
    cleanup.push(() => watcher.stop());

    await rig.conv.submit(
      { type: "input", content: "go", requestId: "person-1", whenBusy: "followUp" },
      ctx,
    );
    await waitFor(() => rig.events.some((e) => e.event === "message.started"));
    limits.maxQueue = 0; // every later frame overflows into a recovery
    await waitFor(() => completedOf(rig.events).length >= 1);
    await rig.conv.waitForIdle(ctx);
    await sleep(100);

    const started = rig.events.filter((e) => e.event === "message.started");
    const done = completedOf(rig.events);
    expect(started).toHaveLength(1);
    expect(done).toHaveLength(1);
    expect(done[0]!.messageId).toBe((started[0] as { messageId: string }).messageId);
    const startedAt = rig.events.indexOf(started[0]!);
    const doneAt = rig.events.indexOf(done[0]!);
    expect(
      rig.events
        .slice(startedAt, doneAt)
        .some((e) => e.event === "bot.activity" && e.activity === "idle"),
    ).toBe(false);
  });

  it("announces every entry of a single commit larger than the view's window, once, in order", async () => {
    const rig = await makeRig();
    const watcher = rig.attach();
    await watcher.start();
    cleanup.push(() => watcher.stop());

    const total = 40;
    await rig.harness.commit(async (tx) => {
      for (let index = 0; index < total; index += 1) {
        await tx.appendEntry(
          AssistantEntry,
          rig.conv.id as ConversationId,
          {
            model: [
              {
                role: "assistant",
                content: [{ type: "text", text: `Bulk ${index}` }],
                api: "faux",
                provider: "faux",
                model: "faux-1",
                usage: {
                  input: 0,
                  output: 0,
                  cacheRead: 0,
                  cacheWrite: 0,
                  totalTokens: 0,
                  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
                },
                stopReason: "stop",
                timestamp: Date.now(),
              },
            ],
          } as never,
        );
      }
    }, ctx);
    await waitFor(() => completedOf(rig.events).length >= total);
    await sleep(100);

    const done = completedOf(rig.events);
    expect(done.map((e) => e.message.text)).toEqual(
      Array.from({ length: total }, (_, index) => `Bulk ${index}`),
    );
    expect(done.map((e) => e.message.id)).toEqual(await assistantIds(rig));
  });

  it("a persisted divergent retry keeps one streaming id and completes with the final text", async () => {
    const rig = await makeRig({
      slow: true,
      responses: [
        fauxAssistantMessage([fauxText("Partial draft that stops")], {
          stopReason: "error",
          errorMessage: "503 service unavailable: overloaded",
        }),
        fauxAssistantMessage(fauxText("A different final answer")),
      ],
    });
    const watcher = rig.attach();
    await watcher.start();
    cleanup.push(() => watcher.stop());

    await rig.conv.submit(
      { type: "input", content: "go", requestId: "person-a", whenBusy: "followUp" },
      ctx,
    );
    await waitFor(() => completedOf(rig.events).length >= 1, 60_000);
    await rig.conv.waitForIdle(ctx);

    const done = completedOf(rig.events);
    expect(done).toHaveLength(1);
    expect(done[0]?.message.text).toBe("A different final answer");
    const streamIds = new Set(
      rig.events.flatMap((e) =>
        e.event === "message.started" || e.event === "message.delta" ? [e.messageId] : [],
      ),
    );
    expect(streamIds.size).toBe(1);
    expect(done[0]?.messageId).toBe([...streamIds][0]);
    // The failed attempt really streamed a draft and was persisted as an errored entry.
    const draft = rig.events.flatMap((e) => (e.event === "message.delta" ? [e.text] : [])).join("");
    expect(draft.length).toBeGreaterThan(0);
    expect("Partial draft that stops".startsWith(draft.slice(0, 5))).toBe(true);
    const stopReasons: unknown[] = [];
    let cursor;
    do {
      const page = await rig.conv.entries({ order: "ascending" }, 100, cursor, ctx);
      for (const entry of page.items) {
        if (entry.kind === "pi.assistant") {
          stopReasons.push((entry.model?.[0] as { stopReason?: string } | undefined)?.stopReason);
        }
      }
      cursor = page.next;
    } while (cursor !== undefined);
    expect(stopReasons).toEqual(["error", "stop"]);
  });
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

async function assistantIds(rig: Awaited<ReturnType<typeof makeRig>>): Promise<string[]> {
  const out: string[] = [];
  let cursor;
  do {
    const page = await rig.conv.entries({ order: "ascending" }, 100, cursor, ctx);
    for (const entry of page.items) if (entry.kind === "pi.assistant") out.push(String(entry.id));
    cursor = page.next;
  } while (cursor !== undefined);
  return out;
}
