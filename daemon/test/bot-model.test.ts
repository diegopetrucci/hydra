/**
 * bot-model.test.ts
 *
 * Every bot runs on one model, `BOT_MODEL` in src/models.ts, and the daemon
 * reconciles stored bots onto it at startup.
 *
 * A bot's model is stored twice: in its record in BotsRegistryDoc and in its
 * conversation's `pi.agent` document (pi-durable 1.2.0 has no harness-wide
 * default model). These tests cover both places, the move at start, and the
 * protocol surface around it: models.list and bots.create.
 *
 * No network: models come from the faux collection (createTestModels) or — for
 * the bot-model identity — the credential-less Anthropic collection, and no
 * conversation ever generates a reply.
 */

import { describe, it, expect, vi } from "vitest";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { Harness, MemoryStorage, createRegistry } from "@earendil-works/pi-durable";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { MutableModels } from "@earendil-works/pi-ai";
import { BOT_MODEL, TEST_BOT_MODEL, createTestModels } from "../src/models.js";
import type { BotModel } from "../src/models.js";
import { BotsRegistryDoc, metaToRecord } from "../src/docs.js";
import { DaemonCore } from "../src/daemon-core.js";
import { createRoutinesExtension } from "../src/routines.js";
import type { RoutineService } from "../src/routines.js";

const ctx = BACKGROUND_CONTEXT;

/** A model bots used to run on, and the model a future BOT_MODEL switch might name. */
const HAIKU: BotModel = { provider: "anthropic", modelId: "claude-haiku-4-5" };
const OPUS: BotModel = { provider: "anthropic", modelId: "claude-opus-4-5" };

const ref = (model: BotModel): string => `${model.provider}/${model.modelId}`;

// ─── Fixtures ────────────────────────────────────────────────────────────────

async function openHarness(): Promise<{ harness: Harness; models: MutableModels }> {
  const { models } = await createTestModels();
  const harness = await Harness.open(
    new MemoryStorage(),
    { models, registry: createRegistry() },
    ctx,
  );
  return { harness, models };
}

/**
 * A DaemonCore whose bots run on `botModel`.
 *
 * The intro and routines are off: these tests care about the model, and an
 * intro turn would ask the faux model for a reply.
 */
function makeCore(
  harness: Harness,
  models: MutableModels,
  botModel: BotModel,
  routines?: RoutineService,
): DaemonCore {
  return new DaemonCore(
    harness,
    models,
    () => {},
    ctx,
    undefined,
    undefined,
    [],
    undefined,
    false, // enableIntro
    undefined,
    routines,
    botModel,
    undefined, // memory
    false, // createPrimaryBot: these tests care about the model, not BOSSMAN
  );
}

/**
 * Seed a bot the way `bots.create` does: a conversation whose `pi.agent` model is
 * `agentModel`, and a registry record naming `recordModel` (the same unless the
 * fixture needs the two sides to disagree).
 */
async function seedBot(
  harness: Harness,
  recordModel: BotModel,
  agentModel: BotModel = recordModel,
  name = "Seeded Bot",
): Promise<ConversationId> {
  const conv = await harness.createConversation(
    {
      ownership: { kind: "ownerless" },
      agent: { model: { provider: agentModel.provider, modelId: agentModel.modelId } },
      init: async (tx, convId) => {
        const doc = await tx.doc(BotsRegistryDoc);
        doc.bots[String(convId)] = metaToRecord({
          name,
          role: "",
          instructions: "Seeded by the bot-model tests.",
          provider: recordModel.provider,
          modelId: recordModel.modelId,
          createdAt: new Date(0).toISOString(),
          lastMessagePreview: "",
          lastMessageAt: "",
        });
      },
    },
    ctx,
  );
  return conv.id;
}

/** The model the bot's registry record names, as "provider/modelId". */
async function storedModel(harness: Harness, convId: ConversationId): Promise<string | undefined> {
  const registry = await harness.snapshot(BotsRegistryDoc, ctx);
  const record = registry?.bots[String(convId)];
  return record ? `${record["provider"]}/${record["modelId"]}` : undefined;
}

/** The model the bot's conversation runs with, as "provider/modelId". */
async function conversationModel(
  harness: Harness,
  convId: ConversationId,
): Promise<string | undefined> {
  const conv = await harness.conversation(convId, ctx);
  if (!conv) return undefined;
  const model = (await conv.agent(ctx)).model;
  return model ? `${model.provider}/${model.modelId}` : undefined;
}

/** Collect what the daemon writes to stderr while a test runs. */
function captureStderr(): { text: () => string; restore: () => void } {
  const chunks: string[] = [];
  const spy = vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
    chunks.push(String(chunk));
    return true;
  });
  return { text: () => chunks.join(""), restore: () => spy.mockRestore() };
}

type BotInfoResult = { model: string; id: string };

// ─── Startup reconciliation ──────────────────────────────────────────────────

describe("startup model reconciliation", () => {
  it("(a) moves a bot stored on Haiku onto the bot model, in the record and in its conversation", async () => {
    const { harness, models } = await openHarness();
    const convId = await seedBot(harness, HAIKU, HAIKU, "Haiku Bot");
    const stderr = captureStderr();
    const core = makeCore(harness, models, BOT_MODEL);
    try {
      await core.start();

      expect(await storedModel(harness, convId)).toBe(ref(BOT_MODEL));
      expect(await conversationModel(harness, convId)).toBe(ref(BOT_MODEL));

      // The app reads the model from bots.list, so it sees the move too.
      const list = (await core.handleRequest({ id: "l1", type: "bots.list" })) as {
        result: BotInfoResult[];
      };
      expect(list.result.map((b) => b.model)).toEqual([ref(BOT_MODEL)]);

      // One line, a count only: no bot name, no instructions, no content.
      expect(stderr.text()).toContain("moved 1 bot(s)");
      expect(stderr.text()).not.toContain("Haiku Bot");
    } finally {
      stderr.restore();
      await core.close();
      await harness.close(ctx);
    }
  });

  it("(a) fixes either side: a record or a conversation that still names another model", async () => {
    const { harness, models } = await openHarness();
    const recordOnly = await seedBot(harness, HAIKU, BOT_MODEL, "Record Bot");
    const agentOnly = await seedBot(harness, BOT_MODEL, HAIKU, "Agent Bot");
    const stderr = captureStderr();
    const core = makeCore(harness, models, BOT_MODEL);
    try {
      await core.start();

      for (const convId of [recordOnly, agentOnly]) {
        expect(await storedModel(harness, convId)).toBe(ref(BOT_MODEL));
        expect(await conversationModel(harness, convId)).toBe(ref(BOT_MODEL));
      }
      expect(stderr.text()).toContain("moved 2 bot(s)");
    } finally {
      stderr.restore();
      await core.close();
      await harness.close(ctx);
    }
  });

  it("(b) leaves bots already on the bot model untouched and logs nothing", async () => {
    const { harness, models } = await openHarness();
    const convId = await seedBot(harness, BOT_MODEL);
    const before = await harness.snapshot(BotsRegistryDoc, ctx);
    const stderr = captureStderr();
    const core = makeCore(harness, models, BOT_MODEL);
    try {
      await core.start();

      expect(await storedModel(harness, convId)).toBe(ref(BOT_MODEL));
      expect(await conversationModel(harness, convId)).toBe(ref(BOT_MODEL));
      // Nothing was written at all: the registry record is exactly as seeded.
      expect(await harness.snapshot(BotsRegistryDoc, ctx)).toEqual(before);
      expect(stderr.text()).not.toContain("moved");
    } finally {
      stderr.restore();
      await core.close();
      await harness.close(ctx);
    }
  });

  it("(c) a second start after a move changes nothing and logs nothing", async () => {
    const { harness, models } = await openHarness();
    const convId = await seedBot(harness, HAIKU);

    const firstStart = captureStderr();
    const firstCore = makeCore(harness, models, BOT_MODEL);
    let afterFirstMove: unknown;
    try {
      await firstCore.start();
      expect(firstStart.text()).toContain("moved 1 bot(s)");
      afterFirstMove = await harness.snapshot(BotsRegistryDoc, ctx);
    } finally {
      firstStart.restore();
      await firstCore.close();
    }

    const secondStart = captureStderr();
    const secondCore = makeCore(harness, models, BOT_MODEL);
    try {
      await secondCore.start();

      expect(secondStart.text()).not.toContain("moved");
      expect(await storedModel(harness, convId)).toBe(ref(BOT_MODEL));
      expect(await conversationModel(harness, convId)).toBe(ref(BOT_MODEL));
      expect(await harness.snapshot(BotsRegistryDoc, ctx)).toEqual(afterFirstMove);
    } finally {
      secondStart.restore();
      await secondCore.close();
      await harness.close(ctx);
    }
  });

  it("(d) moves a bot from the old bot model to a new one at the next start (a future switch)", async () => {
    const { harness, models } = await openHarness();
    const convId = await seedBot(harness, BOT_MODEL, BOT_MODEL, "Sonnet Bot");
    const stderr = captureStderr();
    // As if BOT_MODEL had been changed to Opus between two daemon starts.
    const core = makeCore(harness, models, OPUS);
    try {
      await core.start();

      expect(await storedModel(harness, convId)).toBe(ref(OPUS));
      expect(await conversationModel(harness, convId)).toBe(ref(OPUS));
      expect(stderr.text()).toContain("moved 1 bot(s)");
    } finally {
      stderr.restore();
      await core.close();
      await harness.close(ctx);
    }
  });

  it("moves bots before routine recovery and before the scheduler resumes", async () => {
    const { models } = await createTestModels();
    const { extension, service } = createRoutinesExtension();
    const registry = createRegistry();
    registry.install(extension);
    const harness = await Harness.open(new MemoryStorage(), { models, registry }, ctx);
    service.setHarness(harness);

    const convId = await seedBot(harness, HAIKU);

    // What each phase saw: the order of calls, and the bot's stored model at the
    // moment routine recovery ran.
    const order: string[] = [];
    let modelAtRecovery: string | undefined;
    const realRecover = service.recover.bind(service);
    const recoverSpy = vi
      .spyOn(service, "recover")
      .mockImplementation(async (id: ConversationId) => {
        order.push("recover");
        modelAtRecovery = await storedModel(harness, convId);
        return realRecover(id);
      });
    const realResume = harness.resume.bind(harness);
    const resumeSpy = vi.spyOn(harness, "resume").mockImplementation(() => {
      order.push("resume");
      realResume();
    });

    const core = makeCore(harness, models, BOT_MODEL, service);
    try {
      await core.start();

      expect(order).toEqual(["recover", "resume"]);
      expect(modelAtRecovery).toBe(ref(BOT_MODEL));
    } finally {
      recoverSpy.mockRestore();
      resumeSpy.mockRestore();
      await core.close();
      service.stop();
      await harness.close(ctx);
    }
  });
});

// ─── Protocol: models.list and bots.create ───────────────────────────────────

describe("the single bot model over the protocol", () => {
  it("(e) bots.create accepts the bot model or no model, and refuses any other model", async () => {
    const { harness, models } = await openHarness();
    const core = makeCore(harness, models, BOT_MODEL);
    try {
      const refused = (await core.handleRequest({
        id: "c1",
        type: "bots.create",
        name: "Wrong Model Bot",
        model: "faux/faux-1",
      })) as { type: string; error?: { code: string; message: string } };
      expect(refused.type).toBe("error");
      expect(refused.error?.code).toBe("bad_request");
      expect(refused.error?.message).toContain(ref(BOT_MODEL));

      const explicit = (await core.handleRequest({
        id: "c2",
        type: "bots.create",
        name: "Explicit Bot",
        model: ref(BOT_MODEL),
      })) as { type: string; result?: BotInfoResult };
      expect(explicit.type).toBe("result");
      expect(explicit.result?.model).toBe(ref(BOT_MODEL));

      const implicit = (await core.handleRequest({
        id: "c3",
        type: "bots.create",
        name: "Implicit Bot",
      })) as { type: string; result?: BotInfoResult };
      expect(implicit.type).toBe("result");
      expect(implicit.result?.model).toBe(ref(BOT_MODEL));

      // Both were created on the bot model, in their conversation too.
      for (const bot of [explicit.result, implicit.result]) {
        expect(bot).toBeDefined();
        const convId = Number(bot!.id) as ConversationId;
        expect(await storedModel(harness, convId)).toBe(ref(BOT_MODEL));
        expect(await conversationModel(harness, convId)).toBe(ref(BOT_MODEL));
      }

      // The refused create left no bot behind.
      const list = (await core.handleRequest({ id: "l1", type: "bots.list" })) as {
        result: BotInfoResult[];
      };
      expect(list.result).toHaveLength(2);
    } finally {
      await core.close();
      await harness.close(ctx);
    }
  });

  it("(e) bots.create still rejects a malformed model reference", async () => {
    const { harness, models } = await openHarness();
    const core = makeCore(harness, models, BOT_MODEL);
    try {
      const res = (await core.handleRequest({
        id: "c1",
        type: "bots.create",
        name: "Bad Ref Bot",
        model: "claude-sonnet-5-5",
      })) as { type: string; error?: { code: string } };
      expect(res.type).toBe("error");
      expect(res.error?.code).toBe("bad_request");
    } finally {
      await core.close();
      await harness.close(ctx);
    }
  });

  it("(f) models.list returns exactly one model, marked default: the bot model", async () => {
    const { harness, models } = await openHarness();
    const core = makeCore(harness, models, TEST_BOT_MODEL);
    try {
      const res = (await core.handleRequest({ id: "m1", type: "models.list" })) as {
        result: { provider: string; modelId: string; name: string; default: boolean }[];
      };
      expect(res.result).toHaveLength(1);
      expect(res.result[0]).toEqual({
        provider: TEST_BOT_MODEL.provider,
        modelId: TEST_BOT_MODEL.modelId,
        // The faux collection knows this model, so its catalogue name is used.
        name: "Faux Model",
        default: true,
      });
    } finally {
      await core.close();
      await harness.close(ctx);
    }
  });

  it("(f) models.list falls back to the model id when the collection does not know it", async () => {
    const { harness, models } = await openHarness();
    // The faux collection holds no Anthropic model, so the production bot model
    // has no catalogue name here.
    const core = makeCore(harness, models, BOT_MODEL);
    try {
      const res = (await core.handleRequest({ id: "m1", type: "models.list" })) as {
        result: { provider: string; modelId: string; name: string; default: boolean }[];
      };
      expect(res.result).toEqual([
        {
          provider: BOT_MODEL.provider,
          modelId: BOT_MODEL.modelId,
          name: BOT_MODEL.modelId,
          default: true,
        },
      ]);
    } finally {
      await core.close();
      await harness.close(ctx);
    }
  });
});
