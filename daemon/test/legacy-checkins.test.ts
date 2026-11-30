/**
 * legacy-checkins.test.ts – the daemon still starts on schedules-era data.
 *
 * Data written by the schedules build (an `hydra.checkin` task and a queued
 * check-in input) is opened by the routines build, which no longer registers the
 * check-in task definition.  Startup must retire both, and the new daemon must
 * answer messages and run routines on that same store.
 */

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  Harness,
  createRegistry,
  defineExtension,
  defineTask,
  defineTool,
} from "@earendil-works/pi-durable";
import type {
  ConversationId,
  Harness as HarnessType,
  Storage,
  TaskId,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { FauxResponseFactory } from "@earendil-works/pi-ai/providers/faux";
import type { TranscriptContext } from "@earendil-works/pi-ai";
import { TEST_BOT_MODEL, createTestModels } from "../src/models.js";
import { DaemonCore } from "../src/daemon-core.js";
import { ROUTINE_MARKER } from "../src/routines-prompt.js";
import { createRoutinesExtension } from "../src/routines.js";
import type { RoutineService } from "../src/routines.js";
import { LEGACY_CHECKIN_TASK_KIND, retireLegacyCheckins } from "../src/legacy-checkins.js";
import type { ProtocolEvent } from "../src/protocol.js";

const ctx = BACKGROUND_CONTEXT;

const _tmpDirs: string[] = [];

afterEach(async () => {
  for (const dir of _tmpDirs) {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
  _tmpDirs.length = 0;
});

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(cond: () => boolean | Promise<boolean>, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await cond())) {
    if (Date.now() > deadline) throw new Error("waitFor timeout");
    await sleep(25);
  }
}

function msgText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return (content as Array<{ type: string; text?: string }>)
      .filter((block) => block.type === "text")
      .map((block) => block.text ?? "")
      .join("");
  }
  return "";
}

// ─── The schedules-era build, reproduced ─────────────────────────────────────

/** `hydra.checkin` as the schedules build registered it: a sleeping loop. */
const LegacyCheckInTask = defineTask<
  { what: string; firstAt: number },
  { phase: "sleep" | "wake"; nextAt: number },
  void
>({
  name: LEGACY_CHECKIN_TASK_KIND,
  version: 1,
  initial: (input) => ({ phase: "sleep", nextAt: input.firstAt }),
  phases: {
    sleep: async (task, rt, phaseCtx) => {
      const { nextAt } = task.state.checkpoint;
      await rt.sleepUntil(nextAt, { phase: "wake", nextAt }, phaseCtx);
    },
    wake: async (_task, rt, phaseCtx) => {
      const nextAt = rt.now() + 60 * 60_000;
      await rt.sleepUntil(nextAt, { phase: "sleep", nextAt }, phaseCtx);
    },
  },
  abort: async (_task, rt, phaseCtx) => {
    await rt.commit(
      async () => ({
        status: "terminal" as const,
        outcome: { status: "aborted" as const, reason: "cancelled" },
      }),
      phaseCtx,
    );
  },
});

/** The one schedules tool the tests need: create a check-in task. */
function legacySchedulesExtension(): ReturnType<typeof defineExtension> {
  return defineExtension({
    name: "legacy-schedules",
    tools: [
      defineTool({
        name: "schedule_message",
        description: "Schedules-era check-in tool.",
        parameters: { type: "object" as const, properties: {}, required: [] as string[] },
        execute: async (_args, api) => {
          const id = await api.createTask(
            LegacyCheckInTask,
            { what: "stretch", firstAt: Date.now() + 60 * 60_000 },
            { ownership: { kind: "conversation" as const }, background: true },
            ctx,
          );
          return { output: [{ type: "text" as const, text: `scheduled #${String(id)}` }] };
        },
      }),
    ],
  });
}

// ─── Harness plumbing ───────────────────────────────────────────────────────

interface Opened {
  core: DaemonCore;
  harness: HarnessType;
  storage: Storage;
  service?: RoutineService;
  botId: string;
  convId: ConversationId;
  prompts: string[];
  close(): Promise<void>;
}

async function open(options: {
  storage: Storage;
  botId?: string;
  legacy: boolean;
  /** The old daemon's `hold_chat` never settles; after the upgrade it returns. */
  holdForever?: boolean;
  minIntervalMinutes?: number;
}): Promise<Opened> {
  const { models, faux } = await createTestModels();
  const prompts: string[] = [];
  const responder: FauxResponseFactory = (context: TranscriptContext) => {
    const last = [...context.messages].reverse().find((message) => message.role !== "system");
    if (!last) return fauxAssistantMessage(fauxText("ok"));
    if (last.role === "toolResult") return fauxAssistantMessage(fauxText("done"));
    const text = msgText((last as { content: unknown }).content);
    prompts.push(text);
    if (text.includes("schedules-era")) {
      return fauxAssistantMessage(fauxToolCall("schedule_message", {}), { stopReason: "toolUse" });
    }
    if (text === "hold") {
      return fauxAssistantMessage(fauxToolCall("hold_chat", {}), { stopReason: "toolUse" });
    }
    return fauxAssistantMessage(fauxText("noted"));
  };
  faux.setResponses(Array.from({ length: 200 }, () => responder));

  const registry = createRegistry();
  let service: RoutineService | undefined;
  if (options.legacy) {
    registry.install(legacySchedulesExtension());
  } else {
    const routines = createRoutinesExtension({
      minIntervalMinutes: options.minIntervalMinutes ?? 0.02,
    });
    registry.install(routines.extension);
    service = routines.service;
  }
  registry.install(
    defineExtension({
      name: "test-hold",
      tools: [
        defineTool({
          name: "hold_chat",
          description: "Test-only tool that keeps the conversation busy.",
          parameters: { type: "object" as const, properties: {}, required: [] as string[] },
          execute: async () => {
            if (options.holdForever) {
              await new Promise(() => {
                /* never settles: the turn stays in flight */
              });
            }
            return { output: [{ type: "text" as const, text: "held" }] };
          },
        }),
      ],
    }),
  );

  const harness = await Harness.open(options.storage, { models, registry }, ctx);
  service?.setHarness(harness);

  const events: ProtocolEvent[] = [];
  const core = new DaemonCore(
    harness,
    models,
    (event: ProtocolEvent) => events.push(event),
    ctx,
    undefined,
    undefined,
    [],
    undefined,
    false, // enableIntro
    undefined,
    service,
    TEST_BOT_MODEL,
    undefined, // memory
    false, // createPrimaryBot
  );
  await core.start();

  let botId = options.botId ?? "";
  let convId = Number(botId) as ConversationId;
  if (!botId) {
    const res = await core.handleRequest({
      id: "create",
      type: "bots.create",
      name: "Legacy Bot",
      instructions: "",
      model: "faux/faux-1",
    });
    botId = (res as unknown as { result: { id: string } }).result.id;
    convId = Number(botId) as ConversationId;
  }

  return {
    core,
    harness,
    storage: options.storage,
    service,
    botId,
    convId,
    prompts,
    close: async () => {
      // Stop the routines' non-durable sweeps before the harness closes, as the
      // daemon's own shutdown does.
      service?.stop();
      await core.close().catch(() => {});
      await harness.close(ctx).catch(() => {});
    },
  };
}

async function createLegacyCheckIn(old: Opened): Promise<TaskId<void>> {
  await old.core.handleRequest({
    id: "legacy",
    type: "bots.send",
    botId: old.botId,
    text: "make a schedules-era check-in",
    clientMessageId: "cm-legacy",
  });
  let taskId: TaskId<void> | undefined;
  await waitFor(async () => {
    const inspection = await old.harness.inspect(ctx);
    const found = inspection.tasks.find((task) => task.record.kind === LEGACY_CHECKIN_TASK_KIND);
    taskId = found?.record.id as TaskId<void> | undefined;
    return taskId !== undefined;
  });
  return taskId!;
}

// ─── Test ───────────────────────────────────────────────────────────────────

describe("old schedules data", () => {
  it("retires the check-in task and its queued input, then answers and runs routines", async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), "hydra-legacy-"));
    _tmpDirs.push(tmpDir);
    const dbPath = join(tmpDir, "harness.sqlite");

    // ── The old daemon writes a check-in task and a queued check-in input ──
    const old = await open({
      storage: await openNodeSqliteStorage(dbPath),
      legacy: true,
      holdForever: true,
    });
    let oldClosed = false;
    let fresh: Opened | undefined;
    try {
      old.harness.resume();
      const checkIn = await createLegacyCheckIn(old);

      // A busy chat with a check-in queued behind the running turn.
      await old.core.handleRequest({
        id: "hold",
        type: "bots.send",
        botId: old.botId,
        text: "hold",
        clientMessageId: "cm-hold",
      });
      const conversation = await old.harness.conversation(old.convId, ctx);
      if (!conversation) throw new Error("conversation missing");
      const queued = await conversation.submit(
        {
          type: "input",
          content: "[Hydra check-in] Schedule #1 is due.",
          requestId: "hydra-checkin-1-1",
          whenBusy: "followUp",
        },
        ctx,
      );
      expect((await queued.status(ctx)).status).toBe("queued");

      await old.close();
      oldClosed = true;

      // ── The routines build opens the same store ────────────────────────────
      fresh = await open({
        storage: await openNodeSqliteStorage(dbPath),
        botId: old.botId,
        legacy: false,
      });
      const opened = fresh;

      // The check-in task was aborted instead of resuming as a missing definition.
      const settled = await opened.harness.getTask(checkIn, ctx);
      expect(settled?.state.status).toBe("terminal");
      // Settled as an orphan (its definition is gone), not run to a result.
      expect(settled?.state).toMatchObject({
        outcome: { status: "orphaned", reason: "missing_task" },
      });

      // The queued check-in input was withdrawn, never placed.
      const all = await opened.storage.scanSubmissions(
        { conversationId: opened.convId },
        100,
        undefined,
        ctx,
      );
      const checkInInputs = all.items.filter((item) =>
        item.requestId?.startsWith("hydra-checkin-"),
      );
      expect(checkInInputs).toHaveLength(1);
      expect(checkInInputs[0]).toMatchObject({ status: "unanswered", reason: "aborted" });

      // The daemon works on the migrated store: messages are answered…
      await opened.core.handleRequest({
        id: "hello",
        type: "bots.send",
        botId: opened.botId,
        text: "still there?",
        clientMessageId: "cm-hello",
      });
      await waitFor(async () => {
        const submissions = await opened.storage.scanSubmissions(
          { conversationId: opened.convId },
          100,
          undefined,
          ctx,
        );
        return submissions.items.some(
          (item) => item.requestId === "cm-hello" && item.status === "done",
        );
      });
      expect(opened.prompts).toContain("still there?");
      expect(opened.prompts.some((text) => text.includes("[Hydra check-in]"))).toBe(false);

      // …and routines run.
      const created = await opened.service!.create(opened.convId, {
        name: "After upgrade",
        instruction: "Do it.",
        rule: { kind: "every", minutes: 0.02 },
      });
      expect(created.ok).toBe(true);
      await waitFor(() => opened.prompts.some((text) => text.startsWith(ROUTINE_MARKER)));
    } finally {
      // Every opened fixture is closed on every exit path, before the directory goes.
      if (!oldClosed) await old.close();
      await fresh?.close();
    }
  }, 90_000);
});

describe("retireLegacyCheckins failures", () => {
  const queuedInput = {
    id: "s1",
    conversationId: 1,
    type: "input",
    status: "queued",
    requestId: "hydra-checkin-1-1",
  };

  it("retries a failed inspection and reports success once it works", async () => {
    let calls = 0;
    const harness = {
      inspect: async () => {
        calls += 1;
        if (calls === 1) throw new Error("db busy");
        return { submissions: [queuedInput], tasks: [] };
      },
      abortSubmission: async () => "aborted",
    } as unknown as HarnessType;
    const result = await retireLegacyCheckins(harness, ctx, 0);
    expect(calls).toBe(2);
    expect(result).toEqual({ tasksAborted: 0, submissionsWithdrawn: 1, incomplete: false });
  });

  it("reports incomplete, without throwing, when inspection or a withdrawal keeps failing", async () => {
    const inspectFails = {
      inspect: async () => {
        throw new Error("db gone");
      },
    } as unknown as HarnessType;
    expect((await retireLegacyCheckins(inspectFails, ctx, 0)).incomplete).toBe(true);

    let aborts = 0;
    const abortFails = {
      inspect: async () => ({ submissions: [queuedInput], tasks: [] }),
      abortSubmission: async () => {
        aborts += 1;
        throw new Error("nope");
      },
    } as unknown as HarnessType;
    const result = await retireLegacyCheckins(abortFails, ctx, 0);
    expect(result.incomplete).toBe(true);
    expect(aborts).toBe(3);
  });
});
