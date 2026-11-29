/**
 * core-shutdown.test.ts – closing a DaemonCore joins its Harness work: a hook or
 * host callback that fires once the core is closing starts nothing, touches no
 * storage and emits nothing.
 */

import { afterEach, describe, expect, it } from "vitest";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { Harness, MemoryStorage, createRegistry } from "@earendil-works/pi-durable";
import type { ConversationId, SubmissionRecord } from "@earendil-works/pi-durable";
import { DaemonCore } from "../src/daemon-core.js";
import type { BotEventHooks } from "../src/bot-watcher.js";
import { createBotDiscoveryExtension } from "../src/bot-discovery.js";
import { createBotMessagingExtension } from "../src/bot-messages.js";
import { ExchangesDoc } from "../src/bot-messages-model.js";
import { BOT_MESSAGE_REQUEST_PREFIX } from "../src/markers.js";
import { TEST_BOT_MODEL, createTestModels } from "../src/models.js";
import type { ProtocolEvent } from "../src/protocol.js";

const ctx = BACKGROUND_CONTEXT;
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

let authCalls = 0;
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn().catch(() => undefined);
});

async function makeRig(opts: { intro?: boolean; holdAuth?: Promise<void> } = {}) {
  const { models } = await createTestModels();
  if (opts.holdAuth) {
    const real = models.getAuth.bind(models);
    const hold = opts.holdAuth;
    (models as { getAuth: unknown }).getAuth = async (...a: Parameters<typeof real>) => {
      authCalls++;
      await hold;
      return real(...a);
    };
  }
  const registry = createRegistry();
  const discovery = createBotDiscoveryExtension();
  registry.install(discovery.extension);
  const messaging = createBotMessagingExtension();
  registry.install(messaging.extension);
  const harness = await Harness.open(new MemoryStorage(), { models, registry }, ctx);
  messaging.service.setHarness(harness);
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
    opts.intro ?? false,
    undefined,
    undefined,
    TEST_BOT_MODEL,
    undefined,
    false,
    messaging.service,
  );
  core.useBotDiscovery(discovery);
  core.useBotMessaging(messaging);
  await core.start();
  cleanup.push(() => harness.close(ctx));
  const creating = core.handleRequest({
    id: "c",
    type: "bots.create",
    name: "Bob",
    instructions: "",
    model: "faux/faux-1",
  });
  if (opts.holdAuth) {
    void creating.catch(() => undefined);
    return { harness, core, events, botId: "", messaging };
  }
  const created = await creating;
  const botId = (created as unknown as { result: { id: string } }).result.id;
  return { harness, core, events, botId, messaging };
}

/** Count every storage-facing read or write the Harness is asked for. */
function countStorageCalls(harness: Harness): () => number {
  let calls = 0;
  const target = harness as unknown as Record<string, unknown>;
  for (const name of ["snapshot", "commit", "conversation", "submission", "scanEntries"]) {
    const method = target[name];
    if (typeof method !== "function") continue;
    const original = method.bind(harness) as (...args: unknown[]) => unknown;
    target[name] = (...args: unknown[]) => {
      calls += 1;
      return original(...args);
    };
  }
  return () => calls;
}

describe("DaemonCore.close", () => {
  it("submits no intro when close begins while credentials are being looked up", async () => {
    authCalls = 0;
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const rig = await makeRig({ intro: true, holdAuth: held });
    // makeRig's own bots.create is blocked on auth; wait for it, then close.
    await sleep(50);
    expect(authCalls).toBeGreaterThan(0);
    const closing = rig.core.close();
    const calls = countStorageCalls(rig.harness);
    release();
    await closing;
    await sleep(50);
    expect(calls()).toBe(0);
  });

  it("starts no hook work, reads no storage and emits nothing once closing", async () => {
    const rig = await makeRig();
    const convId = Number(rig.botId) as ConversationId;
    const hooks = (
      rig.core as unknown as { botEventHooks(id: ConversationId): BotEventHooks }
    ).botEventHooks(convId);
    expect(hooks).toBeDefined();

    // A hook the watcher's drain loop had not yet delivered when the core began to close.
    const closing = rig.core.close();
    const calls = countStorageCalls(rig.harness);
    const emitted = rig.events.length;
    const record = {
      id: 99,
      conversationId: convId,
      type: "input",
      status: "placed",
      requestId: `${BOT_MESSAGE_REQUEST_PREFIX}1`,
      entry: 5,
    } as unknown as SubmissionRecord;
    hooks?.submission?.(record);
    hooks?.entry?.({ id: 5, conversationId: convId, kind: "pi.user" } as never);
    hooks?.resync?.();
    // The messaging host's `sent` callback is core work too.
    const host = (
      rig.messaging as unknown as {
        host?: { sent?: (info: { botId: string; exchangeId: string }) => void };
      }
    ).host;
    host?.sent?.({ botId: rig.botId, exchangeId: "x" });

    await closing;
    await sleep(50);
    expect(calls()).toBe(0);
    expect(rig.events.length).toBe(emitted);
  });

  it("starts no storage call from work suspended before close and released after it begins", async () => {
    const rig = await makeRig();
    const convId = Number(rig.botId) as ConversationId;
    // A ledger item for this chat, so reading its items ends in a commit.
    await rig.harness.commit(async (tx) => {
      const doc = await tx.doc(ExchangesDoc);
      doc.archived.push({
        chatId: rig.botId,
        exchangeId: "1",
        kind: "status",
        botId: "9",
        botName: "Ann",
        createdAt: 1,
      } as never);
    }, ctx);
    const hooks = (
      rig.core as unknown as { botEventHooks(id: ConversationId): BotEventHooks }
    ).botEventHooks(convId);

    // Hold the ledger snapshot the hook's read awaits.
    const target = rig.harness as unknown as Record<string, (...args: unknown[]) => unknown>;
    const snapshot = target["snapshot"]!.bind(rig.harness);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let held = false;
    target["snapshot"] = async (...args: unknown[]) => {
      held = true;
      await gate;
      return snapshot(...args);
    };
    hooks?.resync?.();
    await sleep(20);
    expect(held).toBe(true);

    const closing = rig.core.close();
    const calls = countStorageCalls(rig.harness);
    const emitted = rig.events.length;
    release();
    await closing;
    await sleep(50);
    expect(calls()).toBe(0);
    expect(rig.events.length).toBe(emitted);
  });

  it("starts no follower commit or read from an operation released after close", async () => {
    const rig = await makeRig();
    const convId = Number(rig.botId) as ConversationId;
    const requestId = `${BOT_MESSAGE_REQUEST_PREFIX}77`;
    // A live exchange this chat is the recipient of, so a resumed follower would commit.
    await rig.harness.commit(async (tx) => {
      const doc = await tx.doc(ExchangesDoc);
      doc.exchanges["77"] = {
        id: "77",
        requestId,
        senderId: "9",
        recipientId: rig.botId,
        state: "reserved",
        submissionId: 0,
        report: null,
        deadline: Date.now() + 3_600_000,
      } as never;
    }, ctx);

    const target = rig.harness as unknown as Record<string, (...args: unknown[]) => unknown>;
    const snapshot = target["snapshot"]!.bind(rig.harness);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let held = false;
    target["snapshot"] = async (...args: unknown[]) => {
      held = true;
      await gate;
      return snapshot(...args);
    };
    const record = {
      id: 99,
      conversationId: convId,
      type: "input",
      status: "done",
      requestId,
      entry: 5,
    } as unknown as SubmissionRecord;
    // The follower is suspended on its ledger lookup when the core begins to close.
    const following = rig.messaging.service.noteSubmission(convId, record);
    await sleep(20);
    expect(held).toBe(true);

    await rig.core.close();
    const calls = countStorageCalls(rig.harness);
    const emitted = rig.events.length;
    release();
    await following;
    await sleep(50);
    expect(calls()).toBe(0);
    expect(rig.events.length).toBe(emitted);
  });

  it("submits no delivery from a recovery pass resumed after close began", async () => {
    const rig = await makeRig();
    const requestId = `${BOT_MESSAGE_REQUEST_PREFIX}78`;
    await rig.harness.commit(async (tx) => {
      const doc = await tx.doc(ExchangesDoc);
      doc.exchanges["78"] = {
        id: "78",
        requestId,
        senderId: "9",
        recipientId: rig.botId,
        state: "reserved",
        submissionId: 0,
        submittedAt: 0,
        deliveryText: "hello",
        report: null,
        deadline: Date.now() + 3_600_000,
      } as never;
    }, ctx);

    // The recipient's conversation lookup is held while the core begins to close.
    const target = rig.harness as unknown as Record<string, (...args: unknown[]) => unknown>;
    const lookup = target["conversation"]!.bind(rig.harness);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let held = false;
    let submits = 0;
    target["conversation"] = async (...args: unknown[]) => {
      held = true;
      await gate;
      const conv = (await lookup(...args)) as Record<string, unknown> | undefined;
      if (!conv) return conv;
      conv["submit"] = () => {
        submits += 1;
        return Promise.reject(new Error("submitted after close"));
      };
      return conv;
    };
    const recovering = rig.messaging.service.recover();
    await sleep(50);
    expect(held).toBe(true);

    await rig.core.close();
    release();
    await recovering;
    await sleep(50);
    expect(submits).toBe(0);
  });

  it("attaches no watcher and announces nothing from a create_bot resumed after close began", async () => {
    const rig = await makeRig();
    const target = rig.harness as unknown as Record<string, (...args: unknown[]) => unknown>;
    const create = target["createConversation"]!.bind(rig.harness);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let held = false;
    target["createConversation"] = async (...args: unknown[]) => {
      held = true;
      await gate;
      return create(...args);
    };
    const host = (
      rig.core as unknown as {
        creationHost(): {
          createBot(input: { name: string; instructions: string }): Promise<unknown>;
        };
      }
    ).creationHost();
    const creating = host.createBot({ name: "Late", instructions: "" });
    await sleep(20);
    expect(held).toBe(true);

    await rig.core.close();
    const calls = countStorageCalls(rig.harness);
    const emitted = rig.events.length;
    release();
    await creating.catch(() => undefined);
    await sleep(50);
    expect(rig.events.length).toBe(emitted);
    expect(calls()).toBe(0);
    const watchers = (rig.core as unknown as { watchers: Map<unknown, unknown> }).watchers;
    expect(watchers.size).toBe(0);
  });
});
