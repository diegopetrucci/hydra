/**
 * characterization.test.ts
 *
 * Black-box characterization of the daemon's protocol events, written on pi-durable
 * 1.2.0 before the 1.7.0 upgrade and meant to pass unchanged on both.
 *
 * Every test drives a DaemonCore with the faux provider and asserts only on what a
 * client sees: the emitted protocol events and `bots.history`.  Nothing here imports
 * a pi-durable event type or reads pi-durable internals, and nothing counts deltas:
 * the contracts are of the form "the completed message's id is the history id, and
 * it is emitted exactly once", "the deltas of a message add up to its text", and
 * "a run's origin and failure marker follow the run's inputs".
 */

import { afterEach, describe, expect, it } from "vitest";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  Harness,
  MemoryStorage,
  createRegistry,
  defineExtension,
  defineTool,
} from "@earendil-works/pi-durable";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { FauxProviderHandle, FauxResponseFactory } from "@earendil-works/pi-ai/providers/faux";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { TranscriptContext } from "@earendil-works/pi-ai";
import { DaemonCore } from "../src/daemon-core.js";
import { createBotDiscoveryExtension } from "../src/bot-discovery.js";
import { createBotMessagingExtension } from "../src/bot-messages.js";
import { TEST_BOT_MODEL, createTestModels } from "../src/models.js";
import { BOT_REPLY_REQUEST_PREFIX } from "../src/markers.js";
import { NO_REPLY, hydraExtension } from "../src/system-prompt.js";
import type {
  BotErrorEvent,
  BotMessageEvent,
  HistoryItem,
  MessageCompletedEvent,
  MessageDeltaEvent,
  MessageInfo,
  MessageStartedEvent,
  ProtocolEvent,
} from "../src/protocol.js";

const ctx = BACKGROUND_CONTEXT;

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn().catch(() => undefined);
});

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(
  condition: () => boolean | Promise<boolean>,
  timeoutMs = 30_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error("waitFor timeout");
    await sleep(20);
  }
}

// ─── A scripted conversation ─────────────────────────────────────────────────

/** A turn held open until the test releases it. */
interface Gate {
  readonly promise: Promise<void>;
  release(): void;
}

function makeGate(): Gate {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  const gate: Gate = { promise, release: () => release() };
  // Never leave a held turn behind, whatever the test did.
  cleanup.push(async () => gate.release());
  return gate;
}

interface Turn {
  /** Visible text written before the tool calls (narration), or the answer. */
  text?: string;
  /** Tool calls to make first; the turn after their results gets `afterTools`. */
  calls?: Array<{ name: string; args: Record<string, string> }>;
  /** Make the model call fail the way a provider error does. */
  error?: boolean;
  /** Keep the model call in flight until this gate opens. */
  wait?: Gate;
  /** Set once the model call has started. */
  started?: { value: boolean };
}

interface Script {
  /** What a turn does, by the text of the newest user message. */
  turn(userText: string): Turn;
  /** What the model says once its tool calls have returned; defaults to `done`. */
  afterTools?(userText: string): Turn;
}

function newestUserText(context: TranscriptContext): string {
  for (const message of [...context.messages].reverse()) {
    if (message.role !== "user") continue;
    const content = (message as { content: unknown }).content;
    return typeof content === "string"
      ? content
      : (content as Array<{ type: string; text?: string }>)
          .filter((block) => block.type === "text")
          .map((block) => block.text ?? "")
          .join("");
  }
  return "";
}

function lastRole(context: TranscriptContext): string {
  return [...context.messages].reverse().find((m) => m.role !== "system")?.role ?? "";
}

function install(faux: FauxProviderHandle, script: Script): void {
  const responder: FauxResponseFactory = async (context) => {
    const userText = newestUserText(context);
    const afterTools = lastRole(context) === "toolResult";
    const turn = afterTools
      ? (script.afterTools?.(userText) ?? { text: "done" })
      : script.turn(userText);
    if (turn.started) turn.started.value = true;
    if (turn.wait) await turn.wait.promise;
    if (turn.error) {
      return fauxAssistantMessage(fauxText(""), { stopReason: "error", errorMessage: "boom" });
    }
    if (turn.calls && !afterTools) {
      const blocks = turn.calls.map((call) => fauxToolCall(call.name, call.args));
      return fauxAssistantMessage(turn.text ? [fauxText(turn.text), ...blocks] : blocks, {
        stopReason: "toolUse",
      });
    }
    return fauxAssistantMessage(fauxText(turn.text ?? "done"));
  };
  faux.setResponses(Array.from({ length: 200 }, () => responder));
}

/** The result of a request that must have succeeded. */
function resultOf<T>(response: { type: string; result?: unknown }): T {
  if (response.type !== "result") throw new Error(`request failed: ${JSON.stringify(response)}`);
  return response.result as T;
}

// ─── The daemon under test ───────────────────────────────────────────────────

interface Rig {
  harness: Harness;
  storage: MemoryStorage;
  core: DaemonCore;
  events: ProtocolEvent[];
  faux: FauxProviderHandle;
  /** The one gate `hold_chat` waits on. */
  hold: Gate;
  /** Another daemon core on the same durable state, e.g. one that attaches mid-run. */
  attach(): Promise<{ core: DaemonCore; events: ProtocolEvent[] }>;
  createBot(name: string): Promise<string>;
  send(botId: string, text: string): Promise<void>;
  history(botId: string): Promise<HistoryItem[]>;
}

async function makeRig(
  options: { holdAfterFirstDelta?: Gate; intro?: boolean; noRetry?: boolean } = {},
): Promise<Rig> {
  const { models, faux } = await createTestModels();
  const held = options.holdAfterFirstDelta;
  if (held) {
    // Pass the faux stream through, but stop it after its first text delta until the
    // gate opens: the reply is then provably in flight, not just slow.
    const hold =
      <A extends unknown[]>(
        inner: (...args: A) => ReturnType<typeof faux.provider.stream>,
      ): ((...args: A) => ReturnType<typeof faux.provider.stream>) =>
      (...args) => {
        const source = inner(...args);
        const out = createAssistantMessageEventStream();
        void (async () => {
          let paused = false;
          for await (const event of source) {
            out.push(event);
            if (!paused && event.type === "text_delta") {
              paused = true;
              await held.promise;
            }
          }
          out.end();
        })();
        return out;
      };
    const base = faux.provider;
    models.setProvider({
      ...base,
      stream: hold(base.stream.bind(base)),
      streamSimple: hold(base.streamSimple.bind(base)),
    });
  }
  const hold = makeGate();
  const registry = createRegistry();
  registry.install(hydraExtension);
  const discovery = createBotDiscoveryExtension();
  registry.install(discovery.extension);
  const messaging = createBotMessagingExtension();
  registry.install(messaging.extension);
  registry.install(
    defineExtension({
      name: "characterization-tools",
      tools: [
        defineTool({
          name: "hold_chat",
          description: "Test-only: keep the turn busy until the test releases it.",
          parameters: { type: "object" as const, properties: {}, required: [] as string[] },
          execute: async () => {
            await hold.promise;
            return { output: [{ type: "text" as const, text: "held" }] };
          },
        }),
        defineTool({
          name: "ping",
          description: "Test-only: return immediately.",
          parameters: { type: "object" as const, properties: {}, required: [] as string[] },
          execute: async () => ({ output: [{ type: "text" as const, text: "pong" }] }),
        }),
      ],
    }),
  );
  const storage = new MemoryStorage();
  const harness = await Harness.open(
    storage,
    {
      models,
      registry,
      settings: {
        progress: { partialIntervalMs: 100, outputIntervalMs: 100 },
        ...(options.noRetry ? { retry: { enabled: false } } : {}),
      },
    },
    ctx,
  );
  messaging.service.setHarness(harness);

  const build = async (): Promise<{ core: DaemonCore; events: ProtocolEvent[] }> => {
    const events: ProtocolEvent[] = [];
    const core = new DaemonCore(
      harness,
      models,
      (event) => events.push(event),
      ctx,
      undefined,
      undefined,
      [],
      undefined,
      options.intro === true,
      undefined,
      undefined,
      TEST_BOT_MODEL,
      undefined,
      false, // no BOSSMAN: keep the bot list and the scripted turns to the test's own
      messaging.service,
    );
    core.useBotDiscovery(discovery);
    core.useBotMessaging(messaging);
    await core.start();
    cleanup.push(() => core.close());
    return { core, events };
  };
  const { core, events } = await build();
  cleanup.push(async () => {
    hold.release();
    held?.release();
    await harness.close(ctx);
  });

  let seq = 0;
  return {
    harness,
    storage,
    core,
    events,
    faux,
    hold,
    attach: build,
    createBot: async (name) => {
      const res = await core.handleRequest({
        id: `create-${name}`,
        type: "bots.create",
        name,
        instructions: "",
        model: "faux/faux-1",
      });
      return resultOf<{ id: string }>(res).id;
    },
    send: async (botId, text) => {
      const res = await core.handleRequest({
        id: `send-${++seq}`,
        type: "bots.send",
        botId,
        text,
        clientMessageId: `6F0C2A1B-4E1D-4E0A-9B3E-1C7A5C2D9F${String(seq).padStart(2, "0")}`,
      });
      expect(res).toMatchObject({ type: "result" });
    },
    history: async (botId) => {
      const res = await core.handleRequest({ id: `hist-${++seq}`, type: "bots.history", botId });
      return resultOf<HistoryItem[]>(res);
    },
  };
}

// ─── Reading the events ──────────────────────────────────────────────────────

const completedOf = (events: ProtocolEvent[], botId: string): MessageCompletedEvent[] =>
  events.filter(
    (e): e is MessageCompletedEvent => e.event === "message.completed" && e.botId === botId,
  );

const errorsOf = (events: ProtocolEvent[], botId: string): BotErrorEvent[] =>
  events.filter((e): e is BotErrorEvent => e.event === "bot.error" && e.botId === botId);

const botMessagesOf = (events: ProtocolEvent[], botId: string): BotMessageEvent[] =>
  events.filter((e): e is BotMessageEvent => e.event === "bot.messages" && e.botId === botId);

const isActivity = (e: ProtocolEvent, botId: string, activity: string): boolean =>
  e.event === "bot.activity" && e.botId === botId && e.activity === activity;

const assistantMessages = (history: HistoryItem[]): MessageInfo[] =>
  history.filter((m): m is MessageInfo => m.role === "assistant");

/** Wait until the bot has gone idle after having started a run. */
async function untilIdle(events: ProtocolEvent[], botId: string): Promise<void> {
  await waitFor(() => {
    const last = [...events].reverse().find((e) => e.event === "bot.activity" && e.botId === botId);
    return last !== undefined && isActivity(last, botId, "idle");
  });
}

/**
 * The contract every reply shares: each assistant message in `bots.history` that
 * has text was announced by exactly one `message.completed` whose `message.id` is
 * that history id, and nothing else was announced.  Returns the completed events.
 */
async function expectCompletedMatchesHistory(
  rig: Rig,
  events: ProtocolEvent[],
  botId: string,
): Promise<MessageCompletedEvent[]> {
  const completed = completedOf(events, botId);
  const ids = completed.map((e) => e.message.id);
  expect(new Set(ids).size, "a message was completed more than once").toBe(ids.length);
  const assistant = assistantMessages(await rig.history(botId));
  expect([...ids].sort()).toEqual(assistant.map((m) => m.id).sort());
  for (const event of completed) {
    const entry = assistant.find((m) => m.id === event.message.id)!;
    expect(event.message.text).toBe(entry.text);
    expect(event.message.role).toBe("assistant");
  }
  return completed;
}

/** What a client assembles from the stream: per streaming id, the started marker and its deltas. */
function streamed(events: ProtocolEvent[], botId: string, messageId: string) {
  const started = events.filter(
    (e): e is MessageStartedEvent =>
      e.event === "message.started" && e.botId === botId && e.messageId === messageId,
  );
  const deltas = events.filter(
    (e): e is MessageDeltaEvent =>
      e.event === "message.delta" && e.botId === botId && e.messageId === messageId,
  );
  return { started, text: deltas.map((d) => d.text).join("") };
}

// ─── Replies ─────────────────────────────────────────────────────────────────

describe("a reply", () => {
  it("fast, with no partial observed: completed once, under the history id", async () => {
    const rig = await makeRig();
    install(rig.faux, { turn: () => ({ text: "All good." }) });
    const botId = await rig.createBot("Quick");

    await rig.send(botId, "hello");
    await waitFor(() => completedOf(rig.events, botId).length > 0);
    await untilIdle(rig.events, botId);
    await sleep(200);

    const [completed, ...rest] = await expectCompletedMatchesHistory(rig, rig.events, botId);
    expect(rest).toHaveLength(0);
    expect(completed!.message.text).toBe("All good.");
    expect(completed!.origin).toBe("person");
    // Whatever was streamed under this message adds up to it, and was announced once.
    const stream = streamed(rig.events, botId, completed!.messageId);
    expect(stream.started).toHaveLength(1);
    expect(stream.text).toBe("All good.");
  });

  it("slow and streamed: a started message, deltas that add up to it, then completed", async () => {
    const release = makeGate();
    const rig = await makeRig({ holdAfterFirstDelta: release });
    install(rig.faux, { turn: () => ({ text: "Hello, this is a normal reply!" }) });
    const botId = await rig.createBot("Slow");

    await rig.send(botId, "hi");
    // The model stream is held after its first delta: a partial is seen, and nothing
    // can have completed, before the test lets the reply finish.
    await waitFor(() => rig.events.some((e) => e.event === "message.delta" && e.botId === botId));
    expect(completedOf(rig.events, botId)).toHaveLength(0);
    const partial = rig.events.find(
      (e): e is MessageDeltaEvent => e.event === "message.delta" && e.botId === botId,
    );
    expect(partial).toBeDefined();
    release.release();
    await waitFor(() => completedOf(rig.events, botId).length > 0);

    const [completed, ...rest] = await expectCompletedMatchesHistory(rig, rig.events, botId);
    expect(rest).toHaveLength(0);
    // The partial belongs to the message that completed.
    expect(partial!.messageId).toBe(completed!.messageId);
    const stream = streamed(rig.events, botId, completed!.messageId);
    expect(stream.started).toHaveLength(1);
    expect(stream.text).toBe(completed!.message.text);
    // Started before completed, and every delta before completed too.
    const completedAt = rig.events.indexOf(completed!);
    const startedAt = rig.events.indexOf(stream.started[0]!);
    expect(startedAt).toBeLessThan(completedAt);
    for (const e of rig.events) {
      if (e.event === "message.delta" && e.messageId === completed!.messageId) {
        expect(rig.events.indexOf(e)).toBeLessThan(completedAt);
        expect(rig.events.indexOf(e)).toBeGreaterThan(startedAt);
      }
    }
  });

  it("NO_REPLY: nothing is announced and nothing lands in history", async () => {
    const rig = await makeRig();
    install(rig.faux, { turn: () => ({ text: `  ${NO_REPLY}  ` }) });
    const botId = await rig.createBot("Silent");

    await rig.send(botId, "anything to add?");
    await untilIdle(rig.events, botId);
    await sleep(200);

    for (const event of ["message.started", "message.delta", "message.completed"]) {
      expect(
        rig.events.filter((e) => e.event === event && "botId" in e && e.botId === botId),
      ).toEqual([]);
    }
    expect(assistantMessages(await rig.history(botId))).toEqual([]);
    expect(errorsOf(rig.events, botId)).toEqual([]);
  });

  it("a textless tool turn announces only the text the bot wrote", async () => {
    const rig = await makeRig();
    install(rig.faux, {
      turn: () => ({ calls: [{ name: "ping", args: {} }] }),
      afterTools: () => ({ text: "Pong received." }),
    });
    const botId = await rig.createBot("Tooler");

    await rig.send(botId, "ping it");
    await waitFor(() => completedOf(rig.events, botId).length > 0);
    await untilIdle(rig.events, botId);
    await sleep(200);

    const completed = await expectCompletedMatchesHistory(rig, rig.events, botId);
    expect(completed.map((e) => e.message.text)).toEqual(["Pong received."]);
    // The tool ran and was reported as activity.
    expect(
      rig.events.some(
        (e) => e.event === "bot.activity" && e.activity === "tool" && e.tool === "ping",
      ),
    ).toBe(true);
  });

  it("two messages in a row are two runs: each completed once, each person-started", async () => {
    const rig = await makeRig();
    install(rig.faux, { turn: (text) => ({ text: `re: ${text}` }) });
    const botId = await rig.createBot("Busy");

    await rig.send(botId, "first");
    await rig.send(botId, "second");
    await waitFor(() => completedOf(rig.events, botId).length >= 2);
    await untilIdle(rig.events, botId);
    await sleep(200);

    const completed = await expectCompletedMatchesHistory(rig, rig.events, botId);
    expect(completed.map((e) => e.message.text)).toEqual(["re: first", "re: second"]);
    expect(completed.map((e) => e.origin)).toEqual(["person", "person"]);
  });

  it("a person's message right behind the intro: the runs keep their own origins", async () => {
    const rig = await makeRig({ intro: true });
    install(rig.faux, {
      turn: (text) =>
        text.includes("[Hydra intro]") ? { text: "I'm Hello Bot." } : { text: "Hi." },
    });
    const botId = await rig.createBot("Hello Bot");
    await rig.send(botId, "hey");

    await waitFor(() => completedOf(rig.events, botId).length >= 2);
    await untilIdle(rig.events, botId);
    await sleep(200);

    const completed = await expectCompletedMatchesHistory(rig, rig.events, botId);
    const byText = new Map(completed.map((e) => [e.message.text, e.origin]));
    expect(byText.get("I'm Hello Bot.")).toBe("intro");
    expect(byText.get("Hi.")).toBe("person");
  });
});

// ─── Failures ────────────────────────────────────────────────────────────────

/**
 * A model failure ends the run with nothing announced and the bot idle again.  On
 * pi-durable 1.2.0 it does not surface as `bot.error` at all (the generation task
 * ends `failed`, and only a `faulted` or `orphaned` task is reported), so these
 * tests pin what is true on both sides of the upgrade: the run settles, no
 * provider text leaks, and *any* `bot.error` that is emitted follows the marker
 * rule — `background: true` exactly when no person's input was in the failed run.
 */
describe("a failed run", () => {
  it("a person's turn: settles idle, announces nothing, and any bot.error is not background", async () => {
    const rig = await makeRig({ noRetry: true });
    const started = { value: false };
    install(rig.faux, { turn: () => ({ error: true, started }) });
    const botId = await rig.createBot("Failing");

    await rig.send(botId, "try this");
    await waitFor(() => started.value);
    await untilIdle(rig.events, botId);
    await sleep(300);

    expect(completedOf(rig.events, botId)).toEqual([]);
    expect(assistantMessages(await rig.history(botId)).every((m) => m.text === "")).toBe(true);
    for (const error of errorsOf(rig.events, botId)) {
      expect(error.code).toBe("generation_failed");
      expect(error.background).toBeUndefined();
    }
    expect(JSON.stringify(rig.events)).not.toContain("boom");
  });

  it("the intro's turn: settles idle, and any bot.error is marked background", async () => {
    const rig = await makeRig({ intro: true, noRetry: true });
    const started = { value: false };
    install(rig.faux, { turn: () => ({ error: true, started }) });
    const botId = await rig.createBot("Failing Intro");

    await waitFor(() => started.value);
    await untilIdle(rig.events, botId);
    await sleep(300);

    expect(completedOf(rig.events, botId)).toEqual([]);
    for (const error of errorsOf(rig.events, botId)) expect(error.background).toBe(true);
    expect(JSON.stringify(rig.events)).not.toContain("boom");
  });

  it("mixed origin: a person's message joins the intro's run; no failure of it is background", async () => {
    const rig = await makeRig({ intro: true, noRetry: true });
    const started = { value: false };
    // The intro holds the chat in a tool; the person's message queues behind it and
    // the next model call, after the tool, fails.
    install(rig.faux, {
      turn: (text) =>
        text.includes("[Hydra intro]")
          ? { calls: [{ name: "hold_chat", args: {} }], started }
          : { text: "ok" },
      afterTools: () => ({ error: true }),
    });
    const botId = await rig.createBot("Mixed");
    await waitFor(() =>
      rig.events.some((e) => e.event === "bot.activity" && e.activity === "tool"),
    );
    await rig.send(botId, "are you there?");
    await sleep(300);
    rig.hold.release();

    await untilIdle(rig.events, botId);
    await sleep(500);

    expect(JSON.stringify(rig.events)).not.toContain("boom");
    // The person's input was in (or behind) the failed run: it is never marked as
    // nobody's to retry.
    for (const error of errorsOf(rig.events, botId)) expect(error.background).toBeUndefined();
  });
});

// ─── Attaching and resyncing ─────────────────────────────────────────────────

describe("a watcher that attaches", () => {
  it("mid-run: reports the rest of the run once, with the origin and the history id", async () => {
    const rig = await makeRig();
    const gate = makeGate();
    const started = { value: false };
    install(rig.faux, { turn: () => ({ text: "Finished.", wait: gate, started }) });
    const botId = await rig.createBot("Attach");

    await rig.send(botId, "start something long");
    await waitFor(() => started.value);
    const late = await rig.attach();
    gate.release();

    await waitFor(() => completedOf(late.events, botId).length > 0);
    await untilIdle(late.events, botId);
    await sleep(200);

    for (const events of [rig.events, late.events]) {
      const completed = await expectCompletedMatchesHistory(rig, events, botId);
      expect(completed).toHaveLength(1);
      expect(completed[0]!.message.text).toBe("Finished.");
    }
    // The daemon that saw the run begin knows who started it.  One that attached
    // mid-run may not (on 1.2.0 it does not); it must never name the wrong origin.
    expect(completedOf(rig.events, botId)[0]!.origin).toBe("person");
    expect([undefined, "person"]).toContain(completedOf(late.events, botId)[0]!.origin);
  });

  it("after a reply finished: resyncs without announcing the reply again", async () => {
    const rig = await makeRig();
    install(rig.faux, { turn: () => ({ text: "Already said." }) });
    const botId = await rig.createBot("Resync");
    await rig.send(botId, "say it");
    await waitFor(() => completedOf(rig.events, botId).length > 0);
    await untilIdle(rig.events, botId);
    await sleep(200);

    const late = await rig.attach();
    await sleep(500);

    // A client counts message.completed (and what follows it) as news; an attach
    // must not produce any, nor a failure.
    expect(late.events.filter((e) => e.event === "message.completed")).toEqual([]);
    expect(late.events.filter((e) => e.event === "message.started")).toEqual([]);
    expect(late.events.filter((e) => e.event === "bot.error")).toEqual([]);
    // And the first daemon's count did not move.
    expect(completedOf(rig.events, botId)).toHaveLength(1);
    // Bot-message catch-ups, if any, are marked as such, never as arrivals.
    for (const e of botMessagesOf(late.events, botId)) expect(e.resync).toBe(true);
  });
});

// ─── Bot-to-bot messaging ────────────────────────────────────────────────────

const ASK = { name: "message_bot", args: { name: "Bob", message: "what changed in the deploy?" } };

describe("bot-to-bot messaging", () => {
  it("narration, then the Messaged item, then the answer, in that order", async () => {
    const rig = await makeRig();
    install(rig.faux, {
      turn: (text) => {
        if (text.startsWith("[Hydra message from Alice]")) return { text: "The deploy is fixed." };
        if (text.startsWith("[Hydra reply from Bob]")) return { text: "Bob says it is fixed." };
        return { text: "Let me ask Bob.", calls: [ASK] };
      },
      afterTools: () => ({ text: "Asked Bob." }),
    });
    const alice = await rig.createBot("Alice");
    const bob = await rig.createBot("Bob");

    await rig.send(alice, "ask Bob what changed in the deploy");
    await waitFor(() => completedOf(rig.events, alice).some((e) => e.origin === "botReply"));
    await untilIdle(rig.events, alice);
    await sleep(300);

    // Alice's chat: narration, the sent item, then what she says next.
    const history = await rig.history(alice);
    const labels = history.map((m) =>
      m.role === "bot" ? `bot:${m.botMessage.kind}` : `${m.role}:${m.text}`,
    );
    const narration = labels.indexOf("assistant:Let me ask Bob.");
    const sent = labels.indexOf("bot:sent");
    const answer = labels.indexOf("assistant:Asked Bob.");
    expect(narration).toBeGreaterThanOrEqual(0);
    expect(sent).toBe(narration + 1);
    expect(answer).toBeGreaterThan(sent);
    expect(labels.filter((l) => l === "bot:sent")).toHaveLength(1);
    expect(labels.filter((l) => l === "bot:reply")).toHaveLength(1);
    // The relayed answer is Bob's, then Alice's own turn on it.
    expect(labels.indexOf("bot:reply")).toBeGreaterThan(sent);
    expect(labels.at(-1)).toBe("assistant:Bob says it is fixed.");

    // Alice: every message completed once; the person's turn is person-started and
    // the turn on the relayed answer is a reply.
    const aliceCompleted = await expectCompletedMatchesHistory(rig, rig.events, alice);
    expect(aliceCompleted.map((e) => [e.message.text, e.origin] as const)).toEqual([
      ["Let me ask Bob.", "person"],
      ["Asked Bob.", "person"],
      ["Bob says it is fixed.", "botReply"],
    ]);
    // The sent item was announced live under one stable id, and every time it is
    // announced it is the same item, so a client that keys on the id counts it once.
    const sentItems = botMessagesOf(rig.events, alice)
      .filter((e) => e.resync !== true)
      .flatMap((e) => e.messages.filter((m) => m.botMessage.kind === "sent"));
    expect(sentItems.length).toBeGreaterThan(0);
    expect(new Set(sentItems.map((m) => JSON.stringify(m))).size).toBe(1);
    expect(sentItems[0]!.id).toBe(history[sent]!.id);

    // Bob answered in his own chat: one message, a bot-request turn (nobody to notify).
    const bobCompleted = await expectCompletedMatchesHistory(rig, rig.events, bob);
    expect(bobCompleted.map((e) => [e.message.text, e.origin] as const)).toEqual([
      ["The deploy is fixed.", "botRequest"],
    ]);
    const bobKinds = (await rig.history(bob)).flatMap((m) =>
      m.role === "bot" ? [m.botMessage.kind] : [],
    );
    expect(bobKinds).toEqual(["request"]);
  }, 60_000);

  it("a silent recipient: nothing from Bob is announced and Alice is told there is no reply", async () => {
    const rig = await makeRig();
    const noticeGate = makeGate();
    const noticeStarted = { value: false };
    install(rig.faux, {
      turn: (text) => {
        if (text.startsWith("[Hydra message from Alice]")) return { text: NO_REPLY };
        if (text.startsWith("[Hydra no reply from Bob]")) {
          return { text: NO_REPLY, started: noticeStarted, wait: noticeGate };
        }
        return { calls: [ASK] };
      },
      afterTools: () => ({ text: "Asked Bob." }),
    });
    const alice = await rig.createBot("Alice");
    const bob = await rig.createBot("Bob");

    await rig.send(alice, "ask Bob what changed in the deploy");
    await waitFor(async () =>
      (await rig.history(alice)).some((m) => m.role === "bot" && m.botMessage.kind === "status"),
    );
    // Alice's notice turn is the scripted model call; hold it, release it, then wait
    // for that turn's own submission to settle and for the watcher's idle after it.
    await waitFor(() => noticeStarted.value);
    const mark = rig.events.length;
    noticeGate.release();
    await waitFor(async () => {
      const page = await rig.storage.scanSubmissions(
        { conversationId: Number(alice) as ConversationId },
        100,
        undefined,
        ctx,
      );
      const notices = page.items.filter((item) =>
        item.requestId?.startsWith(BOT_REPLY_REQUEST_PREFIX),
      );
      return notices.length > 0 && notices.every((item) => item.status === "done");
    });
    await waitFor(() =>
      rig.events
        .slice(mark)
        .some((e) => e.event === "bot.activity" && isActivity(e, alice, "idle")),
    );

    // Bob never spoke: no message events, no assistant history, no failure.
    expect(
      rig.events.filter((e) => e.event.startsWith("message.") && "botId" in e && e.botId === bob),
    ).toEqual([]);
    expect(assistantMessages(await rig.history(bob))).toEqual([]);
    expect(errorsOf(rig.events, bob)).toEqual([]);
    // He did receive the question, which is what marks his chat unread.
    expect(
      (await rig.history(bob)).some((m) => m.role === "bot" && m.botMessage.kind === "request"),
    ).toBe(true);
    // Alice's chat shows a quiet status and no reply bubble.
    const aliceKinds = (await rig.history(alice)).flatMap((m) =>
      m.role === "bot" ? [m.botMessage.kind] : [],
    );
    expect(aliceKinds).toEqual(["sent", "status"]);
    await expectCompletedMatchesHistory(rig, rig.events, alice);
  }, 60_000);

  it("a resync after the exchange announces none of it again", async () => {
    const rig = await makeRig();
    install(rig.faux, {
      turn: (text) =>
        text.startsWith("[Hydra message from Alice]")
          ? { text: "Fixed." }
          : text.startsWith("[Hydra reply from Bob]")
            ? { text: "Relayed." }
            : { calls: [ASK] },
      afterTools: () => ({ text: "Asked." }),
    });
    const alice = await rig.createBot("Alice");
    const bob = await rig.createBot("Bob");
    await rig.send(alice, "ask Bob what changed in the deploy");
    await waitFor(() => completedOf(rig.events, alice).some((e) => e.origin === "botReply"));
    await untilIdle(rig.events, alice);
    await sleep(300);

    const late = await rig.attach();
    await sleep(500);

    for (const botId of [alice, bob]) {
      expect(completedOf(late.events, botId)).toEqual([]);
      for (const e of botMessagesOf(late.events, botId)) expect(e.resync).toBe(true);
    }
    expect(completedOf(rig.events, alice)).toHaveLength(2);
    expect(completedOf(rig.events, bob)).toHaveLength(1);
  }, 60_000);
});
