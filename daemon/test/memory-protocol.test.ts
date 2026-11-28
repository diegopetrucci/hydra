/**
 * memory-protocol.test.ts
 *
 * The memory.list, memory.forget and aboutYou.clear commands, the
 * memory.changed and aboutYou.changed events they and the memory tools cause,
 * and their errors.  Faux provider + pi-durable storage; no network.
 *
 * These commands come from the person in the app, so they carry no human-turn
 * guard: the app can forget an entry or clear a shared field directly, and
 * MemoryService bumps the revision and reports the change exactly as it does
 * for a bot tool.  See memory.ts and PROTOCOL.md ("Bot memory").
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { Harness, MemoryStorage, createRegistry } from "@earendil-works/pi-durable";
import type { ConversationId, JsonObject } from "@earendil-works/pi-durable";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { FauxProviderHandle, FauxResponseFactory } from "@earendil-works/pi-ai/providers/faux";
import { DaemonCore } from "../src/daemon-core.js";
import { createMemoryExtension } from "../src/memory.js";
import type { MemoryService } from "../src/memory.js";
import { MEMORY_TOOL_NAMES } from "../src/memory-tools.js";
import { TEST_BOT_MODEL, createTestModels } from "../src/models.js";
import { hydraExtension } from "../src/system-prompt.js";
import type { ProtocolEvent } from "../src/protocol.js";

const ctx = BACKGROUND_CONTEXT;

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn().catch(() => undefined);
});

async function waitFor(
  condition: () => boolean | Promise<boolean>,
  timeoutMs = 10_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error("waitFor timeout");
    await new Promise<void>((r) => setTimeout(r, 20));
  }
}

// ─── Fixture ─────────────────────────────────────────────────────────────────

interface Fixture {
  core: DaemonCore;
  harness: Harness;
  service: MemoryService;
  faux: FauxProviderHandle;
  events: ProtocolEvent[];
  createBot(name: string): Promise<string>;
  queue(...factories: FauxResponseFactory[]): void;
  say(botId: string, text: string): Promise<void>;
}

interface FixtureOptions {
  /** Build a core with no memory service at all, as an older wiring would. */
  withoutMemory?: boolean;
}

async function makeFixture(options: FixtureOptions = {}): Promise<Fixture> {
  const { models, faux } = await createTestModels();
  const { extension, service } = createMemoryExtension();

  const registry = createRegistry();
  registry.install(hydraExtension);
  registry.install(extension);

  const harness = await Harness.open(
    new MemoryStorage(),
    { models, registry, settings: { progress: { partialIntervalMs: 100, outputIntervalMs: 100 } } },
    ctx,
  );
  service.setHarness(harness);

  const events: ProtocolEvent[] = [];
  const core = new DaemonCore(
    harness,
    models,
    (event) => events.push(event),
    ctx,
    undefined,
    undefined,
    [...MEMORY_TOOL_NAMES],
    undefined,
    false, // enableIntro: an intro turn would consume a scripted response
    undefined,
    undefined,
    TEST_BOT_MODEL,
    options.withoutMemory ? undefined : service,
    false, // createPrimaryBot
  );
  // Registered before start() so a failed start still releases the harness.
  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    try {
      await core.close();
    } finally {
      await harness.close(ctx);
    }
  };
  cleanup.push(close);
  await core.start();

  // Scripted responses: each queued factory answers one model request.
  const scripted: FauxResponseFactory[] = [];
  const responder: FauxResponseFactory = (context, streamOptions, state, model) => {
    const next = scripted.shift();
    if (next) return next(context, streamOptions, state, model);
    return fauxAssistantMessage(fauxText("done"));
  };
  faux.setResponses(Array.from({ length: 100 }, () => responder));

  return {
    core,
    harness,
    service,
    faux,
    events,
    createBot: async (name) => {
      const res = await core.handleRequest({
        id: `create-${name}`,
        type: "bots.create",
        name,
        instructions: "",
        model: "faux/faux-1",
      });
      return resultOf(res)["id"] as string;
    },
    queue: (...factories) => {
      scripted.push(...factories);
    },
    say: async (botId, text) => {
      const before = messageCount(events);
      await core.handleRequest({
        id: `send-${Math.random()}`,
        type: "bots.send",
        botId,
        text,
        clientMessageId: `cm-${Math.random()}`,
      });
      await waitFor(() => messageCount(events) > before);
    },
  };
}

/** A responder that calls `tool` with `args` on the turn's first request, then answers "done". */
function callsTool(tool: string, args: JsonObject): FauxResponseFactory {
  return (context) => {
    const last = context.messages.at(-1);
    if (last?.role === "toolResult") return fauxAssistantMessage(fauxText("done"));
    return fauxAssistantMessage(fauxToolCall(tool, args), { stopReason: "toolUse" });
  };
}

function messageCount(events: ProtocolEvent[]): number {
  return events.filter((e) => e.type === "event" && e.event === "message.completed").length;
}

/** The committed events of one name, oldest first. */
function eventsNamed(events: ProtocolEvent[], name: ProtocolEvent["event"]): ProtocolEvent[] {
  return events.filter((e) => e.type === "event" && e.event === name);
}

function resultOf(response: { type: string }): Record<string, unknown> {
  const result = (response as unknown as { result?: unknown }).result;
  if (response.type !== "result" || typeof result !== "object" || result === null) {
    throw new Error(`expected a result, got ${JSON.stringify(response)}`);
  }
  return result as Record<string, unknown>;
}

function errorOf(response: { type: string }): { code: string; message: string } {
  const error = (response as unknown as { error?: unknown }).error;
  if (response.type !== "error" || typeof error !== "object" || error === null) {
    throw new Error(`expected an error, got ${JSON.stringify(response)}`);
  }
  return error as { code: string; message: string };
}

/** Seed memory straight through the service, so a read test needs no model turn. */
async function seedMemory(writes: Array<() => Promise<unknown>>): Promise<void> {
  for (const write of writes) await write();
}

// ─── memory.list ─────────────────────────────────────────────────────────────

describe("memory.list", () => {
  it("reports an empty bot as empty, with both revisions at 0", async () => {
    const f = await makeFixture();
    const botId = await f.createBot("Empty Bot");

    const res = await f.core.handleRequest({ id: "l1", type: "memory.list", botId });
    expect(resultOf(res)).toEqual({
      entries: [],
      aboutYou: {},
      revision: 0,
      aboutYouRevision: 0,
    });
  });

  it("reports entries by kind then id, the set about-you fields and both revisions", async () => {
    const f = await makeFixture();
    const botId = await f.createBot("Memory Bot");
    const convId = Number(botId) as ConversationId;
    await seedMemory([
      () => f.service.remember(convId, "fact", "The team is TIMMERFLOTTE."),
      () => f.service.remember(convId, "preference", "Use bullet points."),
      () => f.service.remember(convId, "rule", "Never deploy on Fridays."),
      () => f.service.remember(convId, "preference", "PR links first."),
      () => f.service.setAboutYouField("name", "Diego"),
      () => f.service.setAboutYouField("working_hours", "09:00-17:00"),
    ]);

    const res = await f.core.handleRequest({ id: "l1", type: "memory.list", botId });
    const result = resultOf(res);
    const entries = result["entries"] as Array<Record<string, unknown>>;

    // preference (ids 2, 4), then rule (3), then fact (1): kind first, id second.
    expect(entries.map((entry) => [entry["id"], entry["kind"]])).toEqual([
      ["2", "preference"],
      ["4", "preference"],
      ["3", "rule"],
      ["1", "fact"],
    ]);
    expect(entries[0]).toEqual({
      id: "2",
      kind: "preference",
      text: "Use bullet points.",
      savedAt: expect.any(String),
      updatedAt: expect.any(String),
    });
    // The protocol reports the entry fields and nothing internal.
    expect(Object.keys(entries[0]!).sort()).toEqual(["id", "kind", "savedAt", "text", "updatedAt"]);

    expect(result["aboutYou"]).toEqual({ name: "Diego", workingHours: "09:00-17:00" });
    expect(result["aboutYou"]).not.toHaveProperty("role");
    expect(result["revision"]).toBe(4);
    expect(result["aboutYouRevision"]).toBe(2);
  }, 30_000);

  it("refuses a missing botId, an unknown bot, and reports unavailable without memory", async () => {
    const f = await makeFixture();

    expect(errorOf(await f.core.handleRequest({ id: "l1", type: "memory.list" })).code).toBe(
      "bad_request",
    );
    const unknown = errorOf(
      await f.core.handleRequest({ id: "l2", type: "memory.list", botId: "999" }),
    );
    expect(unknown).toEqual({ code: "not_found", message: "Bot not found: 999" });

    const bare = await makeFixture({ withoutMemory: true });
    const unavailable = errorOf(
      await bare.core.handleRequest({ id: "l3", type: "memory.list", botId: "999" }),
    );
    expect(unavailable.code).toBe("unavailable");
  }, 30_000);

  it("a bot's memory is not another bot's", async () => {
    const f = await makeFixture();
    const first = await f.createBot("First Bot");
    const second = await f.createBot("Second Bot");
    const seeded = await f.service.remember(
      Number(first) as ConversationId,
      "fact",
      "Only the first knows.",
    );
    expect(seeded.ok).toBe(true);
    const own = await f.core.handleRequest({ id: "l0", type: "memory.list", botId: first });
    expect(resultOf(own)["entries"]).toHaveLength(1);

    const res = await f.core.handleRequest({ id: "l1", type: "memory.list", botId: second });
    expect(resultOf(res)["entries"]).toEqual([]);
  }, 30_000);
});

// ─── memory.forget ───────────────────────────────────────────────────────────

describe("memory.forget", () => {
  it("removes one entry, returns removed, and emits memory.changed with the new revision", async () => {
    const f = await makeFixture();
    const botId = await f.createBot("Memory Bot");
    const convId = Number(botId) as ConversationId;
    await seedMemory([
      () => f.service.remember(convId, "preference", "Use bullet points."),
      () => f.service.remember(convId, "fact", "The team is TIMMERFLOTTE."),
    ]);
    const before = f.events.length;

    const res = await f.core.handleRequest({
      id: "f1",
      type: "memory.forget",
      botId,
      entryId: "1",
    });
    expect(resultOf(res)).toEqual({ removed: true });
    expect(await f.service.list(convId)).toEqual([
      expect.objectContaining({ id: "2", text: "The team is TIMMERFLOTTE." }),
    ]);

    expect(f.events.slice(before)).toEqual([
      { type: "event", event: "memory.changed", botId, revision: 3 },
    ]);
    const list = resultOf(await f.core.handleRequest({ id: "l1", type: "memory.list", botId }));
    expect(list["entries"]).toEqual([expect.objectContaining({ id: "2" })]);
    expect(list["revision"]).toBe(3);

    // The id is not reused: the next entry gets a fresh one.
    const saved = await f.service.remember(convId, "rule", "Ask before deploying.");
    expect(saved.ok && saved.value.id).toBe("3");
  }, 30_000);

  it("refuses a missing entryId, an unknown bot and an unknown entry, changing nothing", async () => {
    const f = await makeFixture();
    const botId = await f.createBot("Memory Bot");
    const convId = Number(botId) as ConversationId;
    await f.service.remember(convId, "preference", "Use bullet points.");
    const before = f.events.length;

    expect(errorOf(await f.core.handleRequest({ id: "f1", type: "memory.forget", botId }))).toEqual(
      { code: "bad_request", message: "entryId is required" },
    );

    expect(
      errorOf(
        await f.core.handleRequest({ id: "f2", type: "memory.forget", botId: "999", entryId: "1" }),
      ),
    ).toEqual({ code: "not_found", message: "Bot not found: 999" });

    expect(
      errorOf(
        await f.core.handleRequest({ id: "f3", type: "memory.forget", botId, entryId: "99" }),
      ),
    ).toEqual({ code: "not_found", message: "There is no memory entry with id 99." });

    // Nothing was removed and no event was emitted for a refused forget.
    expect(await f.service.list(convId)).toHaveLength(1);
    expect(f.events.length).toBe(before);

    const bare = await makeFixture({ withoutMemory: true });
    expect(
      errorOf(
        await bare.core.handleRequest({
          id: "f4",
          type: "memory.forget",
          botId: "999",
          entryId: "1",
        }),
      ).code,
    ).toBe("unavailable");
  }, 30_000);
});

// ─── aboutYou.clear ──────────────────────────────────────────────────────────

describe("aboutYou.clear", () => {
  it("clears one field, emits aboutYou.changed, and a second clear reports cleared: false", async () => {
    const f = await makeFixture();
    const botId = await f.createBot("Memory Bot");
    await f.service.setAboutYouField("name", "Diego");
    await f.service.setAboutYouField("role", "Staff engineer");
    const before = f.events.length;

    const res = await f.core.handleRequest({ id: "c1", type: "aboutYou.clear", field: "role" });
    expect(resultOf(res)).toEqual({ cleared: true });
    expect(await f.service.aboutYou()).toEqual({
      name: "Diego",
      updatedAt: expect.any(String),
      revision: 3,
    });
    expect(f.events.slice(before)).toEqual([
      { type: "event", event: "aboutYou.changed", revision: 3 },
    ]);

    const list = resultOf(await f.core.handleRequest({ id: "l1", type: "memory.list", botId }));
    expect(list["aboutYou"]).toEqual({ name: "Diego" });
    expect(list["aboutYouRevision"]).toBe(3);

    // Already empty: a successful no-op that reports no event.
    const after = f.events.length;
    const again = await f.core.handleRequest({ id: "c2", type: "aboutYou.clear", field: "role" });
    expect(resultOf(again)).toEqual({ cleared: false });
    expect(f.events.length).toBe(after);
  }, 30_000);

  it("refuses a field the protocol does not name", async () => {
    const f = await makeFixture();
    // "working_hours" is the model's name for the field; the protocol says "workingHours".
    for (const field of ["working_hours", "nickname", 42, undefined]) {
      const res = await f.core.handleRequest({ id: "c1", type: "aboutYou.clear", field });
      expect(errorOf(res).code).toBe("bad_request");
    }

    const bare = await makeFixture({ withoutMemory: true });
    expect(
      errorOf(await bare.core.handleRequest({ id: "c2", type: "aboutYou.clear", field: "name" }))
        .code,
    ).toBe("unavailable");
  }, 30_000);
});

// ─── Events from bot tools ───────────────────────────────────────────────────

describe("memory events from tools", () => {
  it("a tool write emits memory.changed, and an about-you tool write emits aboutYou.changed", async () => {
    const f = await makeFixture();
    const botId = await f.createBot("Memory Bot");

    f.queue(callsTool("remember", { kind: "preference", text: "Use bullet points." }));
    await f.say(botId, "Remember: I like bullet points.");
    expect(eventsNamed(f.events, "memory.changed").at(-1)).toEqual({
      type: "event",
      event: "memory.changed",
      botId,
      revision: 1,
    });

    f.queue(callsTool("remember", { kind: "name", text: "Diego" }));
    await f.say(botId, "I'm Diego.");
    expect(eventsNamed(f.events, "aboutYou.changed").at(-1)).toEqual({
      type: "event",
      event: "aboutYou.changed",
      revision: 1,
    });

    const list = resultOf(await f.core.handleRequest({ id: "l1", type: "memory.list", botId }));
    expect(list["entries"]).toEqual([
      {
        id: "1",
        kind: "preference",
        text: "Use bullet points.",
        savedAt: expect.any(String),
        updatedAt: expect.any(String),
      },
    ]);
    expect(list["aboutYou"]).toEqual({ name: "Diego" });
    expect(list["revision"]).toBe(1);
    expect(list["aboutYouRevision"]).toBe(1);
  }, 45_000);
});

// ─── stdout ──────────────────────────────────────────────────────────────────

describe("stdout", () => {
  it("memory commands and events write no protocol line to stdout themselves", async () => {
    const f = await makeFixture();
    const botId = await f.createBot("Memory Bot");
    await f.service.remember(Number(botId) as ConversationId, "fact", "A fact.");

    // main.ts owns stdout: it writes the result of each request and each
    // event.  The daemon core must never write protocol lines itself, and its
    // logs go to stderr, so capture anything written to stdout meanwhile.
    const written: string[] = [];
    const spy = vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
      written.push(String(chunk));
      return true;
    });
    try {
      await f.core.handleRequest({ id: "l1", type: "memory.list", botId });
      await f.core.handleRequest({ id: "c1", type: "aboutYou.clear", field: "name" });
      await f.core.handleRequest({ id: "f1", type: "memory.forget", botId, entryId: "1" });
    } finally {
      spy.mockRestore();
    }

    // Nothing at all may reach stdout: a stray log would corrupt the protocol stream.
    expect(written).toEqual([]);
    // And every event the commands produced is a protocol event.
    for (const event of f.events) {
      expect(event.type).toBe("event");
      expect(["memory.changed", "aboutYou.changed", "bot.updated"]).toContain(event.event);
    }
  }, 30_000);
});
