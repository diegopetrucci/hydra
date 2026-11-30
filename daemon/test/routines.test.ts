/**
 * routines.test.ts – durable tests for the routines core and for run
 * outcomes from pi-durable submissions.
 *
 * Real pi-durable harness, faux provider (no network).  MemoryStorage for most
 * cases; a SQLite file in a temp dir for the restart cases.
 *
 * Covered: a fire records one run and one submission and hides its prompt; a
 * restart while sleeping, on the pre-submit boundary, on the post-admission
 * boundary, between a pause commit and its abort, and between a Run Now's
 * reservation and its submit; a restart between a pause/update/delete fence and
 * its withdrawal (the persisted cancellation intent recovery completes) and
 * between that withdrawal and the bookkeeping that records the run missed, for
 * a fence, for an expiry and for an input that was already placed; rapid
 * pause/resume; update while a run is queued; delete while a run is running;
 * concurrent mutations; a mutation while the runner is inside wake and inside
 * dispatch (bounded, no deadlock); a pause still inside its abort while resume
 * and a Run Now wait behind it, and a delete still finishing while a Run Now is
 * requested; a Run Now held before admission while a pause arrives; Run Now
 * idempotency per clientRunId, while paused, refused while one is queued,
 * withdrawn by update/delete, and reporting the admitted input's real state;
 * once → done; id reuse after a delete; a rejected update changing nothing; the
 * 5-routine limit; a late abort handler forced to run after its replacement
 * exists; the busy-chat rules, including a queued run expired by the service's
 * own sweep (measured from the due time) for a weekly routine and for a Run Now
 * on a paused routine, history trimming never losing an outstanding run, and a
 * queued run placed inside the window being left alone; and long downtime.
 *
 * Outcomes, followed from the submission record and its answer entry:
 * replied with start and finish times; quiet on the final NO_REPLY, including
 * after visible tool commentary, and on a terminating tool round that leaves no
 * text; quiet after a tool-call chain to a real answer; failed from a model
 * error with a sanitised reason and no retry; failed when a running run is
 * aborted; no misattribution between a person's turn and a routine run queued
 * behind it; a restart between the stored answer and the run record, and a
 * watcher reattach after lost events, both reconciled; the history bounded at
 * the cap without dropping a run that has not finished, and trimmed back to the
 * cap once late outcomes are reconciled.
 *
 * Time: the harness clock and the service clock are the same injectable
 * function, so grace windows and downtime are simulated without waiting.
 * Real timers still drive `rt.sleep`, so test intervals are ~1.2 s.
 */

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  Harness,
  MemoryStorage,
  createRegistry,
  defineExtension,
  defineTool,
} from "@earendil-works/pi-durable";
import type {
  ConversationId,
  JsonObject,
  Storage,
  SubmissionRecord,
} from "@earendil-works/pi-durable";
import type { HarnessSettings } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { FauxProviderHandle, FauxResponseFactory } from "@earendil-works/pi-ai/providers/faux";
import type { AssistantMessage, TranscriptContext } from "@earendil-works/pi-ai";
import { TEST_BOT_MODEL, createTestModels } from "../src/models.js";
import { DaemonCore } from "../src/daemon-core.js";
import { BotWatcher } from "../src/bot-watcher.js";
import {
  commitOf as watcherCommit,
  frame as watcherFrame,
  makeWatcher as makeFrameWatcher,
} from "./watcher-frames.js";
import { NO_REPLY } from "../src/system-prompt.js";
import { RoutinesDoc, ROUTINE_REQUEST_PREFIX, createRoutinesExtension } from "../src/routines.js";
import type {
  RoutineRecord,
  RoutineSeams,
  RoutineService,
  RoutinesDocValue,
} from "../src/routines.js";
import { ROUTINE_MARKER } from "../src/routines-prompt.js";
import { fmtLocalTime } from "../src/routines-rules.js";
import type { ProtocolEvent } from "../src/protocol.js";

const ctx = BACKGROUND_CONTEXT;

// ─── Teardown ─────────────────────────────────────────────────────────────────

const _open: Array<{
  core?: DaemonCore;
  harness?: Harness;
  service?: RoutineService;
  release?: () => void;
}> = [];
const _tmpDirs: string[] = [];

afterEach(async () => {
  for (const entry of _open) {
    entry.release?.();
    // As the daemon's shutdown does: stop the routines' sweeps before the
    // harness closes, so no queued-expiry timer outlives its Session.
    entry.service?.stop();
    await entry.core?.close().catch(() => {});
    await entry.harness?.close(ctx).catch(() => {});
  }
  _open.length = 0;
  for (const dir of _tmpDirs) {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
  _tmpDirs.length = 0;
});

// ─── Helpers ──────────────────────────────────────────────────────────────────

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(cond: () => boolean | Promise<boolean>, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await cond())) {
    if (Date.now() > deadline) throw new Error("waitFor timeout");
    await sleep(25);
  }
}

/**
 * A clock that runs in real time and can be jumped forward.
 *
 * `rt.sleep` re-reads the harness clock after every timer, so a frozen clock
 * would never finish a sleep; an offset on the real clock keeps normal timers
 * working while `advance()` simulates downtime and elapsed grace windows.
 */
interface Clock {
  now(): number;
  set(ms: number): void;
  advance(ms: number): void;
}

function makeClock(): Clock {
  let offset = 0;
  return {
    now: () => Date.now() + offset,
    set: (ms) => {
      offset = ms - Date.now();
    },
    advance: (ms) => {
      offset += ms;
    },
  };
}

/** The last message the model would see, for a scripted responder. */
function lastModelMessage(
  context: TranscriptContext,
): { role: string; content: unknown } | undefined {
  return [...context.messages].reverse().find((message) => message.role !== "system") as
    | { role: string; content: unknown }
    | undefined;
}

/** Local 'HH:MM' of an epoch ms, in the form a weekly rule stores. */
function localHhMm(ms: number): string {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

function msgText(msg: { role: string; content: unknown }): string {
  const content = msg.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return (content as Array<{ type: string; text?: string }>)
      .filter((block) => block.type === "text")
      .map((block) => block.text ?? "")
      .join("");
  }
  return "";
}

interface Gate {
  promise: Promise<void>;
  release(): void;
  readonly released: boolean;
}

function makeGate(): Gate {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  const gate = {
    promise,
    released: false,
    release: (): void => {
      gate.released = true;
      release();
    },
  };
  return gate;
}

/**
 * Wait for `gate`, or stop waiting the moment the run is aborted, so a held turn
 * never outlives the harness that runs it.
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

interface Fixture {
  core: DaemonCore;
  harness: Harness;
  service: RoutineService;
  storage: Storage;
  events: ProtocolEvent[];
  faux: FauxProviderHandle;
  clock: Clock;
  botId: string;
  convId: ConversationId;
  /** Text of every user message the model was invoked with. */
  prompts: string[];
  release(): void;
}

interface FixtureOptions {
  storage?: Storage;
  clock?: Clock;
  botId?: string;
  minIntervalMinutes?: number;
  maxRoutines?: number;
  maxRuns?: number;
  graceMs?: number;
  /** Longest wait between queued-expiry sweeps (production default 30 s). */
  reconcileIntervalMs?: number;
  /** Hold any routine run in flight until release(). */
  holdRoutine?: boolean;
  /** Test-only hold points inside the runner. */
  seams?: RoutineSeams;
  /**
   * Scripted model behaviour, consulted first.  Return undefined to fall through
   * to the default responder (answer "noted", hold on "hold").
   */
  reply?: (context: TranscriptContext) => AssistantMessage | undefined;
  /** Harness settings override, e.g. `{ retry: { enabled: false } }`. */
  settings?: HarnessSettings;
  /** Build the daemon without a routines service, for the `unavailable` path. */
  withoutRoutines?: boolean;
  /**
   * Hold a "hold" message in its model call rather than in its tool call, until
   * release(): the turn is in the generation phase, which a restart recovers,
   * where a held tool call is abandoned instead.
   */
  holdInGeneration?: boolean;
  /**
   * Hold a routine run in its model call until this gate opens (or the run is
   * aborted): the run stays in flight past the placement of its input.
   */
  holdRunInGeneration?: Gate;
}

async function makeFixture(options: FixtureOptions = {}): Promise<Fixture> {
  const clock = options.clock ?? makeClock();
  const { models, faux } = await createTestModels();
  const prompts: string[] = [];
  const gate = makeGate();

  const holdRoutine = options.holdRoutine === true;
  const holdInGeneration = options.holdInGeneration === true;
  const holdRunInGeneration = options.holdRunInGeneration;
  const responder: FauxResponseFactory = async (context: TranscriptContext, streamOptions) => {
    const last = [...context.messages].reverse().find((message) => message.role !== "system");
    if (!last) return fauxAssistantMessage(fauxText("ok"));
    const text =
      last.role === "toolResult" ? "" : msgText(last as { role: string; content: unknown });
    if (text !== "") prompts.push(text);
    const scripted = options.reply?.(context);
    if (scripted !== undefined) return scripted;
    if (last.role === "toolResult") return fauxAssistantMessage(fauxText("done"));
    // A "hold" message or a routine run stays in flight until release(): the
    // conversation is busy, so a routine input queues instead of running.
    const run = text.startsWith(ROUTINE_MARKER);
    const holdRun = holdRoutine && run;
    const holdRunGeneration = holdRunInGeneration !== undefined && run;
    if (text === "hold" || holdRun || holdRunGeneration) {
      // Held in its model call first, where a restart picks the turn up again.
      if (holdInGeneration && text === "hold") {
        await untilAborted(gate.promise, streamOptions?.signal);
      }
      if (holdRunGeneration) {
        await untilAborted(holdRunInGeneration.promise, streamOptions?.signal);
      }
      return fauxAssistantMessage(fauxToolCall("hold_chat", {}), { stopReason: "toolUse" });
    }
    return fauxAssistantMessage(fauxText("noted"));
  };
  faux.setResponses(Array.from({ length: 300 }, () => responder));

  const { extension, service } = createRoutinesExtension({
    now: clock.now,
    minIntervalMinutes: options.minIntervalMinutes ?? 0.02,
    maxRoutines: options.maxRoutines,
    maxRuns: options.maxRuns,
    graceMs: options.graceMs,
    reconcileIntervalMs: options.reconcileIntervalMs,
    seams: options.seams,
  });

  const registry = createRegistry();
  registry.install(extension);
  registry.install(
    defineExtension({
      name: "test-hold",
      tools: [
        defineTool({
          name: "hold_chat",
          description: "Test-only tool that keeps the conversation busy.",
          parameters: { type: "object" as const, properties: {}, required: [] as string[] },
          execute: async () => {
            await gate.promise;
            return { output: [{ type: "text" as const, text: "held" }] };
          },
        }),
        defineTool({
          name: "noop_check",
          description: "Test-only tool that answers at once, for tool-call chains.",
          parameters: { type: "object" as const, properties: {}, required: [] as string[] },
          execute: async () => ({ output: [{ type: "text" as const, text: "checked" }] }),
        }),
        defineTool({
          name: "end_turn",
          description: "Test-only tool that ends the turn without a text answer.",
          parameters: { type: "object" as const, properties: {}, required: [] as string[] },
          // `terminate` makes pi-durable settle the input with the tool-calling
          // assistant entry itself as the answer: a terminating tool round.
          execute: async () => ({
            output: [{ type: "text" as const, text: "ended" }],
            control: { terminate: true as const },
          }),
        }),
      ],
    }),
  );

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
      now: clock.now,
    },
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
    [],
    undefined,
    false, // enableIntro
    undefined,
    options.withoutRoutines ? undefined : service,
    TEST_BOT_MODEL,
    undefined, // memory
    false, // createPrimaryBot
  );
  await core.start();

  const fixture: Fixture = {
    core,
    harness,
    service,
    storage,
    events,
    faux,
    clock,
    botId: options.botId ?? "",
    convId: 0 as ConversationId,
    prompts,
    release: () => gate.release(),
  };
  _open.push({ core, harness, service, release: fixture.release });

  if (!options.botId) {
    const res = await core.handleRequest({
      id: "create",
      type: "bots.create",
      name: "Routine Bot",
      instructions: "",
      model: "faux/faux-1",
    });
    const botId = (res as unknown as { result: { id: string } }).result.id;
    fixture.botId = botId;
    fixture.convId = Number(botId) as ConversationId;
  } else {
    fixture.botId = options.botId;
    fixture.convId = Number(options.botId) as ConversationId;
  }

  return fixture;
}

async function say(fixture: Fixture, text: string): Promise<void> {
  await fixture.core.handleRequest({
    id: `send-${text}-${Math.random()}`,
    type: "bots.send",
    botId: fixture.botId,
    text,
    clientMessageId: `cm-${text}-${Math.random()}`,
  });
}

async function readDoc(fixture: Fixture) {
  return (await fixture.harness.snapshot(RoutinesDoc, fixture.convId, ctx)) as
    | { routines: Record<string, RoutineRecord> }
    | undefined;
}

async function routine(fixture: Fixture, id: string): Promise<RoutineRecord> {
  const doc = await readDoc(fixture);
  const found = doc?.routines[id];
  if (!found) throw new Error(`routine ${id} not found`);
  return found;
}

/** Every durable submission of the bot, whatever its status. */
async function allSubmissions(fixture: Fixture): Promise<SubmissionRecord[]> {
  const items: SubmissionRecord[] = [];
  let cursor: Parameters<Storage["scanSubmissions"]>[2];
  do {
    const page = await fixture.storage.scanSubmissions(
      { conversationId: fixture.convId },
      100,
      cursor,
      ctx,
    );
    items.push(...page.items);
    cursor = page.next;
  } while (cursor);
  return items;
}

async function routineSubmissions(
  fixture: Fixture,
  routineId: string,
): Promise<SubmissionRecord[]> {
  const prefix = `${ROUTINE_REQUEST_PREFIX}${routineId}-`;
  return (await allSubmissions(fixture)).filter((item) => item.requestId?.startsWith(prefix));
}

/** Live (non-terminal) tasks of the routines runner for this bot. */
async function liveRunners(fixture: Fixture) {
  const inspection = await fixture.harness.inspect(ctx);
  return inspection.tasks.filter(
    (task) => task.record.kind === "hydra.routine" && task.record.conversationId === fixture.convId,
  );
}

// ─── (a) one fire, one run, one submission, hidden prompt ────────────────────

describe("a scheduled run", () => {
  it("records the run, admits exactly one input and hides the prompt from history", async () => {
    // A valid second slot (every 1.2 seconds) must not be admitted on a slow
    // worker before the counts below are read: hold its wake until the end.
    const secondWake = makeGate();
    let wakes = 0;
    const f = await makeFixture({
      seams: {
        beforeWake: async () => {
          wakes += 1;
          if (wakes > 1) await secondWake.promise;
        },
      },
    });

    try {
      const created = await f.service.create(f.convId, {
        name: "Standup",
        instruction: "Post the standup reminder.",
        rule: { kind: "every", minutes: 0.02 },
      });
      expect(created.ok).toBe(true);
      if (!created.ok) throw new Error("create failed");

      await waitFor(() => f.prompts.some((text) => text.startsWith(ROUTINE_MARKER)));
      // The model answers "noted", so the run settles as a reply.
      await waitFor(async () => (await routine(f, "r1")).runs[0]?.status === "replied");

      const recorded = await routine(f, "r1");
      expect(recorded.active).toBe(true);
      expect(recorded.done).toBe(false);
      expect(recorded.revision).toBe(1);
      expect(recorded.runs).toHaveLength(1);
      expect(recorded.runs[0]).toMatchObject({
        id: `s-${created.value.nextAt}`,
        trigger: "scheduled",
        scheduledAt: created.value.nextAt,
        status: "replied",
        reason: "",
      });
      expect(recorded.runs[0]!.submissionId).toBeGreaterThan(0);
      // Scheduled vs actual: the due time, when it started and when it settled.
      expect(recorded.runs[0]!.queuedAt).toBeGreaterThanOrEqual(recorded.runs[0]!.scheduledAt);
      expect(recorded.runs[0]!.startedAt).toBeGreaterThanOrEqual(recorded.runs[0]!.queuedAt);
      expect(recorded.runs[0]!.finishedAt).toBeGreaterThanOrEqual(recorded.runs[0]!.startedAt);
      expect(recorded.nextAt).toBe(created.value.nextAt + 0.02 * 60_000);

      const submissions = await routineSubmissions(f, "r1");
      expect(submissions).toHaveLength(1);
      expect(submissions[0]!.status).not.toBe("queued");

      const prompt = f.prompts.find((text) => text.startsWith(ROUTINE_MARKER))!;
      expect(prompt).toContain('Routine "Standup"');
      expect(prompt).toContain("Post the standup reminder.");
      expect(prompt).toContain("every 0.02 minutes");
      expect(prompt).toContain(fmtLocalTime(created.value.nextAt));
      expect(prompt).toContain("reply with exactly NO_REPLY");

      // bots.history hides the routine prompt, like every hidden trigger.
      const history = await f.core.handleRequest({ id: "h", type: "bots.history", botId: f.botId });
      const messages = (history as unknown as { result: Array<{ role: string; text: string }> })
        .result;
      expect(messages.some((message) => message.text.includes(ROUTINE_MARKER))).toBe(false);
    } finally {
      secondWake.release();
    }
  }, 60_000);
});

// ─── (b) restart while sleeping ──────────────────────────────────────────────

describe("restart", () => {
  it("resumes a sleeping runner late-but-in-window, then never duplicates the run", async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), "hydra-routines-"));
    _tmpDirs.push(tmpDir);
    const dbPath = join(tmpDir, "harness.sqlite");
    const clock = makeClock();

    const first = await makeFixture({
      storage: await openNodeSqliteStorage(dbPath),
      clock,
      minIntervalMinutes: 1,
    });
    const created = await first.service.create(first.convId, {
      name: "Hourly",
      instruction: "Check the queue.",
      rule: { kind: "every", minutes: 1 },
    });
    if (!created.ok) throw new Error("create failed");
    const slot1 = created.value.nextAt;
    const slot2 = slot1 + 60_000;
    expect((await routine(first, "r1")).runs).toHaveLength(0);

    // Crash mid-sleep: nothing was admitted.
    await first.core.close();
    first.service.stop();
    await first.harness.close(ctx);

    // 70 s later: the slot is 10 s past, still inside the grace window and
    // before the following slot, so the run happens now.
    clock.advance(70_000);
    const second = await makeFixture({
      storage: await openNodeSqliteStorage(dbPath),
      clock,
      minIntervalMinutes: 1,
      botId: first.botId,
    });

    await waitFor(async () => (await routine(second, "r1")).runs[0]?.status === "replied");
    const after = await routine(second, "r1");
    expect(after.runs[0]).toMatchObject({ id: `s-${slot1}`, status: "replied" });
    expect(after.nextAt).toBe(slot2);
    await waitFor(async () => (await routineSubmissions(second, "r1")).length === 1);

    const prompt = second.prompts.find((text) => text.startsWith(ROUTINE_MARKER))!;
    expect(prompt).toContain(`due at ${fmtLocalTime(slot1)}`);

    // A further restart never re-admits the recorded run.
    await second.core.close();
    second.service.stop();
    await second.harness.close(ctx);

    const third = await makeFixture({
      storage: await openNodeSqliteStorage(dbPath),
      clock,
      minIntervalMinutes: 1,
      botId: first.botId,
    });
    await sleep(500);
    expect(await routineSubmissions(third, "r1")).toHaveLength(1);
    expect((await routine(third, "r1")).runs).toHaveLength(1);
  }, 90_000);

  it("replays the durable dispatch payload on the submit boundary: one identical input", async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), "hydra-routines-"));
    _tmpDirs.push(tmpDir);
    const dbPath = join(tmpDir, "harness.sqlite");
    const clock = makeClock();

    let fixture: Fixture | undefined;
    let closing: Promise<void> | undefined;
    let crashed = false;
    const seen: Array<{ runId: string; requestId: string; at: number }> = [];
    let submissionIdAtCrash = -1;

    fixture = await makeFixture({
      storage: await openNodeSqliteStorage(dbPath),
      clock,
      seams: {
        beforeDispatchSubmit: async (info) => {
          if (crashed) return;
          seen.push({ ...info, at: clock.now() });
          // Nothing is admitted yet: the run is recorded without a submission.
          const doc = await fixture!.harness.snapshot(RoutinesDoc, fixture!.convId, ctx);
          submissionIdAtCrash = doc?.routines["r1"]?.runs[0]?.submissionId ?? -1;
          // Stop the daemon exactly here: the dispatch checkpoint (runId,
          // requestId, prompt, scheduledAt) is durable and nothing is admitted.
          // close() joins this invocation, so the test awaits it from outside.
          fixture!.service.stop();
          closing = fixture!.harness.close(ctx);
          crashed = true;
          await sleep(50);
        },
      },
    });

    const created = await fixture.service.create(fixture.convId, {
      name: "Boundary",
      instruction: "Do the boundary thing.",
      rule: { kind: "every", minutes: 0.1 },
    });
    if (!created.ok) throw new Error("create failed");
    const slot = created.value.nextAt;

    await waitFor(() => crashed);
    expect(submissionIdAtCrash).toBe(0);
    await closing!;

    // Restarted inside the slot's window: the stored payload is replayed as it
    // was, not rebuilt.  (An expired payload is refused; see "a replayed
    // dispatch that is out of its window".)
    const resumed = await makeFixture({
      storage: await openNodeSqliteStorage(dbPath),
      clock,
      botId: fixture.botId,
      seams: { beforeDispatchSubmit: () => undefined },
    });

    await waitFor(async () => (await routineSubmissions(resumed, "r1")).length === 1);
    const submissions = await routineSubmissions(resumed, "r1");
    expect(submissions).toHaveLength(1);
    expect(submissions[0]!.requestId).toBe(seen[0]!.requestId);

    // Exactly one dispatched run: the replayed payload.
    const recorded = await routine(resumed, "r1");
    const dispatched = recorded.runs.filter((run) => run.requestId !== "");
    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]).toMatchObject({ id: seen[0]!.runId, scheduledAt: slot });
    expect(dispatched[0]!.submissionId).toBe(Number(submissions[0]!.id));
    expect(recorded.nextAt).toBeGreaterThan(clock.now());

    // The prompt is the one committed before the crash: the original "now",
    // not the clock at replay time.
    await waitFor(() => resumed.prompts.some((text) => text.startsWith(ROUTINE_MARKER)));
    const prompt = resumed.prompts.find((text) => text.startsWith(ROUTINE_MARKER))!;
    expect(prompt).toContain(`It's now ${fmtLocalTime(seen[0]!.at)}`);
  }, 90_000);
});

// ─── (c) pause, resume, update, delete ──────────────────────────────────────

describe("pause and resume", () => {
  it("rapid pause/resume leaves exactly one live runner on the newest revision", async () => {
    const f = await makeFixture({ minIntervalMinutes: 5 });
    const created = await f.service.create(f.convId, {
      name: "Quiet",
      instruction: "Nothing yet.",
      rule: { kind: "every", minutes: 60 },
    });
    if (!created.ok) throw new Error("create failed");
    const firstTask = created.value.taskId;
    expect(firstTask).not.toBe(0);

    const paused = await f.service.pause(f.convId, "r1");
    expect(paused.ok).toBe(true);
    const pausedDoc = await routine(f, "r1");
    expect(pausedDoc.active).toBe(false);
    expect(pausedDoc.nextAt).toBe(0);
    expect(pausedDoc.taskId).toBe(0);

    // Nothing fires while paused.
    await sleep(300);
    expect((await routine(f, "r1")).runs).toHaveLength(0);

    const resumed = await f.service.resume(f.convId, "r1");
    expect(resumed.ok).toBe(true);
    const live = await liveRunners(f);
    expect(live).toHaveLength(1);
    expect(Number(live[0]!.record.id)).toBe((await routine(f, "r1")).taskId);
    expect((await routine(f, "r1")).nextAt).toBeGreaterThan(f.clock.now());

    // The old runner is terminal and its late abort handler changed nothing.
    const settled = await f.harness.waitForTask(firstTask as never, ctx);
    expect(settled.state.status).toBe("terminal");
    expect((await routine(f, "r1")).active).toBe(true);
    expect((await routine(f, "r1")).taskId).toBe(Number(live[0]!.record.id));
  }, 60_000);

  it("keeps the state consistent under concurrent mutations", async () => {
    const f = await makeFixture({ minIntervalMinutes: 5 });
    await f.service.create(f.convId, {
      name: "Racer",
      instruction: "Race.",
      rule: { kind: "every", minutes: 60 },
    });

    const [paused, resumed, updated] = await Promise.all([
      f.service.pause(f.convId, "r1"),
      f.service.resume(f.convId, "r1"),
      f.service.update(f.convId, "r1", { instruction: "Race harder." }),
    ]);
    expect(paused.ok).toBe(true);
    expect(resumed.ok).toBe(true);
    expect(updated.ok).toBe(true);

    const doc = await routine(f, "r1");
    expect(doc.active).toBe(true);
    expect(doc.instruction).toBe("Race harder.");
    expect(doc.revision).toBe(4); // create, pause, resume, update
    const live = await liveRunners(f);
    expect(live).toHaveLength(1);
    expect(doc.taskId).toBe(Number(live[0]!.record.id));
  }, 60_000);
});

describe("update", () => {
  it("withdraws a queued run and does not reschedule on a rename alone", async () => {
    const f = await makeFixture();
    await f.service.create(f.convId, {
      name: "Standup",
      instruction: "Post the standup.",
      rule: { kind: "every", minutes: 0.02 },
    });

    // Busy chat: the first due run is admitted as a queued input.
    await say(f, "hold");
    await waitFor(async () => (await routineSubmissions(f, "r1")).length === 1);
    expect((await routineSubmissions(f, "r1"))[0]!.status).toBe("queued");

    const before = await routine(f, "r1");
    const updated = await f.service.update(f.convId, "r1", { name: "Standup v2" });
    expect(updated.ok).toBe(true);

    const after = await routine(f, "r1");
    expect(after.name).toBe("Standup v2");
    expect(after.revision).toBe(before.revision + 1);
    expect(after.nextAt).toBe(before.nextAt); // a rename alone doesn't reschedule
    expect(after.taskId).not.toBe(before.taskId);
    expect(after.runs[0]).toMatchObject({ status: "missed", reason: "updated" });
    // Withdrawn: the queued input is settled and the inbox is empty.
    const withdrawn = await routineSubmissions(f, "r1");
    expect(withdrawn).toHaveLength(1);
    expect(withdrawn[0]).toMatchObject({ status: "unanswered", reason: "aborted" });
  }, 60_000);

  it("replans from now for a new rule", async () => {
    const f = await makeFixture({ minIntervalMinutes: 5 });
    await f.service.create(f.convId, {
      name: "Rule change",
      instruction: "Do it.",
      rule: { kind: "every", minutes: 60 },
    });
    const before = await routine(f, "r1");
    const updated = await f.service.update(f.convId, "r1", {
      rule: { kind: "monthly", day: 5, time: "09:00" },
    });
    expect(updated.ok).toBe(true);
    const after = await routine(f, "r1");
    expect(after.rule).toEqual({ kind: "monthly", day: 5, time: "09:00" });
    expect(after.nextAt).not.toBe(before.nextAt);
    expect(after.nextAt).toBeGreaterThan(f.clock.now());
  }, 60_000);
});

describe("delete", () => {
  it("removes the routine and its runner while a placed run finishes", async () => {
    const f = await makeFixture({ holdRoutine: true });
    await f.service.create(f.convId, {
      name: "Running",
      instruction: "Run while deleted.",
      rule: { kind: "every", minutes: 0.02 },
    });

    // The run is placed and generating (the model holds it).
    await waitFor(async () => {
      const submissions = await routineSubmissions(f, "r1");
      return submissions.length === 1 && submissions[0]!.status === "placed";
    });
    await waitFor(() => f.prompts.some((text) => text.startsWith(ROUTINE_MARKER)));
    const taskId = (await routine(f, "r1")).taskId;

    const removed = await f.service.remove(f.convId, "r1");
    expect(removed).toEqual({ ok: true, value: { removed: true } });
    expect((await readDoc(f))?.routines["r1"]).toBeUndefined();

    const runner = await f.harness.getTask(taskId as never, ctx);
    expect(runner?.state.status).toBe("terminal");

    // The placed run still finishes: it is the user-visible work, not the timer.
    f.release();
    await waitFor(async () => (await routineSubmissions(f, "r1"))[0]!.status === "done");
    expect((await readDoc(f))?.routines["r1"]).toBeUndefined();
  }, 60_000);
});

// ─── (d) Run Now ────────────────────────────────────────────────────────────

describe("runNow", () => {
  it("is idempotent per clientRunId and works while paused without rescheduling", async () => {
    const f = await makeFixture({ minIntervalMinutes: 5 });
    await f.service.create(f.convId, {
      name: "Manual",
      instruction: "Do the manual thing.",
      rule: { kind: "every", minutes: 60 },
    });
    expect((await f.service.pause(f.convId, "r1")).ok).toBe(true);

    const first = await f.service.runNow(f.convId, "r1", "client-1");
    // The chat is idle, so the input is placed and the run is under way.
    expect(first).toEqual({ ok: true, value: { runId: "m-client-1", status: "running" } });

    await waitFor(() => f.prompts.some((text) => text.startsWith(ROUTINE_MARKER)));
    const prompt = f.prompts.find((text) => text.startsWith(ROUTINE_MARKER))!;
    expect(prompt).toContain('You were asked to run routine "Manual"');
    expect(prompt).toContain("now. It's now ");
    expect(prompt).toContain("Do the manual thing.");
    // A manual run has no due time, so it says who asked instead.
    expect(prompt).not.toContain("is due at");

    await waitFor(async () => (await routine(f, "r1")).runs[0]?.status === "replied");
    const afterRun = await routine(f, "r1");
    expect(afterRun.active).toBe(false); // still paused
    expect(afterRun.nextAt).toBe(0);
    expect(afterRun.runs).toHaveLength(1);
    expect(afterRun.runs[0]).toMatchObject({
      id: "m-client-1",
      trigger: "manual",
      status: "replied",
    });
    expect(afterRun.runs[0]!.submissionId).toBeGreaterThan(0);

    // Retrying the same client run id admits nothing new, and reports where the
    // admitted input actually is (it may already have finished).
    const retry = await f.service.runNow(f.convId, "r1", "client-1");
    expect(retry.ok).toBe(true);
    if (!retry.ok) throw new Error("retry failed");
    expect(retry.value.runId).toBe("m-client-1");
    expect(["running", "done"]).toContain(retry.value.status);
    await sleep(200);
    expect(await routineSubmissions(f, "r1")).toHaveLength(1);
    expect((await routine(f, "r1")).runs).toHaveLength(1);

    // A different client run id is a different run; whether the chat still
    // holds the first one decides if this input is placed or queued.
    const second = await f.service.runNow(f.convId, "r1", "client-2");
    expect(second.ok).toBe(true);
    if (!second.ok) throw new Error("second run failed");
    expect(second.value.runId).toBe("m-client-2");
    expect(["queued", "running"]).toContain(second.value.status);
    await waitFor(async () => (await routineSubmissions(f, "r1")).length === 2);
    expect((await routine(f, "r1")).active).toBe(false);
  }, 60_000);

  it("reports the admitted input's real state: running when placed, queued when busy", async () => {
    const f = await makeFixture({ minIntervalMinutes: 5 });
    await f.service.create(f.convId, {
      name: "Reported",
      instruction: "Do it.",
      rule: { kind: "every", minutes: 60 },
    });

    // Idle chat: the input is placed straight away.
    expect(await f.service.runNow(f.convId, "r1", "idle")).toEqual({
      ok: true,
      value: { runId: "m-idle", status: "running" },
    });
    await waitFor(async () => (await routineSubmissions(f, "r1"))[0]?.status === "done");

    // Busy chat: the same call reports a queued input.
    await say(f, "hold");
    await waitFor(() => f.prompts.includes("hold"));
    expect(await f.service.runNow(f.convId, "r1", "busy")).toEqual({
      ok: true,
      value: { runId: "m-busy", status: "queued" },
    });
    await waitFor(async () =>
      (await routineSubmissions(f, "r1")).some((item) => item.status === "queued"),
    );

    // Retrying the queued run id reports where that input is, not a new state.
    expect(await f.service.runNow(f.convId, "r1", "busy")).toEqual({
      ok: true,
      value: { runId: "m-busy", status: "queued" },
    });
  }, 60_000);
});

// ─── (e) once and the limit ─────────────────────────────────────────────────

describe("once", () => {
  it("becomes done after it fires and stays listed", async () => {
    const f = await makeFixture({ minIntervalMinutes: 5 });
    const created = await f.service.create(f.convId, {
      name: "One off",
      instruction: "Say it once.",
      rule: { kind: "once", at: f.clock.now() + 1_200 },
    });
    expect(created.ok).toBe(true);
    if (!created.ok) throw new Error("create failed");

    await waitFor(async () => (await routine(f, "r1")).done);
    await waitFor(async () => (await routine(f, "r1")).runs[0]?.status === "replied");
    const recorded = await routine(f, "r1");
    expect(recorded.active).toBe(false);
    expect(recorded.nextAt).toBe(0);
    expect(recorded.taskId).toBe(0);
    expect(recorded.runs).toHaveLength(1);
    expect(recorded.runs[0]!.status).toBe("replied");

    // Still listed.
    expect((await f.service.list(f.convId)).map((entry) => entry.id)).toEqual(["r1"]);

    // It never revives, and pausing it is a harmless no-op.
    expect(await f.service.resume(f.convId, "r1")).toMatchObject({ ok: false, code: "done" });
    expect(await f.service.runNow(f.convId, "r1", "again")).toMatchObject({
      ok: false,
      code: "done",
    });
    expect((await f.service.pause(f.convId, "r1")).ok).toBe(true);
    expect((await routine(f, "r1")).done).toBe(true);

    await waitFor(async () => (await liveRunners(f)).length === 0);
  }, 60_000);

  it("does not claim a one-off ran when resuming it after its time passed while paused", async () => {
    const f = await makeFixture({ minIntervalMinutes: 5 });
    const created = await f.service.create(f.convId, {
      name: "Paused one off",
      instruction: "Say it once.",
      rule: { kind: "once", at: f.clock.now() + 3_600_000 },
    });
    expect(created.ok).toBe(true);
    expect((await f.service.pause(f.convId, "r1")).ok).toBe(true);
    f.clock.advance(2 * 3_600_000);

    const resumed = await f.service.resume(f.convId, "r1");
    expect(resumed).toMatchObject({ ok: false, code: "done" });
    if (resumed.ok) throw new Error("expected a refusal");
    expect(resumed.message).not.toContain("already run");
    expect((await routine(f, "r1")).runs).toHaveLength(0);
  }, 60_000);
});

describe("limit", () => {
  it("caps a bot at five routines, counting paused ones", async () => {
    const f = await makeFixture({ minIntervalMinutes: 5 });
    for (let i = 1; i <= 5; i += 1) {
      const created = await f.service.create(f.convId, {
        name: `Routine ${i}`,
        instruction: "Do it.",
        rule: { kind: "every", minutes: 60 },
      });
      expect(created.ok).toBe(true);
    }

    const sixth = await f.service.create(f.convId, {
      name: "Routine 6",
      instruction: "Do it.",
      rule: { kind: "every", minutes: 60 },
    });
    expect(sixth).toMatchObject({ ok: false, code: "limit" });

    expect((await f.service.pause(f.convId, "r1")).ok).toBe(true);
    expect(
      await f.service.create(f.convId, {
        name: "Routine 6",
        instruction: "Do it.",
        rule: { kind: "every", minutes: 60 },
      }),
    ).toMatchObject({ ok: false, code: "limit" });

    expect((await f.service.remove(f.convId, "r1")).ok).toBe(true);
    expect(
      await f.service.create(f.convId, {
        name: "Routine 6",
        instruction: "Do it.",
        rule: { kind: "every", minutes: 60 },
      }),
    ).toMatchObject({ ok: true });
  }, 60_000);

  it("refuses a duplicate name and an invalid rule", async () => {
    const f = await makeFixture({ minIntervalMinutes: 5 });
    expect(
      await f.service.create(f.convId, {
        name: "Same",
        instruction: "Do it.",
        rule: { kind: "every", minutes: 60 },
      }),
    ).toMatchObject({ ok: true });
    expect(
      await f.service.create(f.convId, {
        name: "same",
        instruction: "Do it.",
        rule: { kind: "every", minutes: 60 },
      }),
    ).toMatchObject({ ok: false, code: "invalid" });
    expect(
      await f.service.create(f.convId, {
        name: "Other",
        instruction: "Do it.",
        rule: { kind: "every", minutes: 1 },
      }),
    ).toMatchObject({ ok: false, code: "invalid" });
  }, 60_000);
});

// ─── (f) stale fencing ──────────────────────────────────────────────────────

describe("revision fencing", () => {
  it("a late abort handler cannot modify a newer revision", async () => {
    const f = await makeFixture({ minIntervalMinutes: 5 });
    const created = await f.service.create(f.convId, {
      name: "Fenced",
      instruction: "Do it.",
      rule: { kind: "every", minutes: 60 },
    });
    if (!created.ok) throw new Error("create failed");
    const oldTask = created.value.taskId;

    expect((await f.service.pause(f.convId, "r1")).ok).toBe(true);
    expect((await f.service.resume(f.convId, "r1")).ok).toBe(true);
    const resumed = await routine(f, "r1");
    expect(resumed.active).toBe(true);
    expect(resumed.taskId).not.toBe(oldTask);

    // Let the old task's abort handler run to completion.
    const settled = await f.harness.waitForTask(oldTask as never, ctx);
    expect(settled.state.status).toBe("terminal");

    const after = await routine(f, "r1");
    expect(after.active).toBe(true);
    expect(after.taskId).toBe(resumed.taskId);
    expect(after.nextAt).toBe(resumed.nextAt);
    expect(after.revision).toBe(resumed.revision);
  }, 60_000);

  it("a late abort handler cannot touch a replacement that already exists", async () => {
    const entered = makeGate();
    const hold = makeGate();
    const f = await makeFixture({
      minIntervalMinutes: 5,
      seams: {
        beforeAbortCommit: async () => {
          entered.release();
          await hold.promise;
        },
      },
    });
    const created = await f.service.create(f.convId, {
      name: "Fenced late",
      instruction: "Do it.",
      rule: { kind: "every", minutes: 60 },
    });
    if (!created.ok) throw new Error("create failed");
    const oldTask = created.value.taskId;

    expect((await f.service.pause(f.convId, "r1")).ok).toBe(true);
    // The old task's abort handler is held inside its commit path.
    await within(entered.promise, "abort handler");

    expect((await f.service.resume(f.convId, "r1")).ok).toBe(true);
    const replacement = await routine(f, "r1");
    expect(replacement.active).toBe(true);
    expect(replacement.taskId).not.toBe(oldTask);

    hold.release();
    const settled = await f.harness.waitForTask(oldTask as never, ctx);
    expect(settled.state.status).toBe("terminal");

    const after = await routine(f, "r1");
    expect(after).toMatchObject({
      active: true,
      taskId: replacement.taskId,
      revision: replacement.revision,
      nextAt: replacement.nextAt,
    });
    expect(await liveRunners(f)).toHaveLength(1);
  }, 60_000);
});

// ─── (g) busy chat ──────────────────────────────────────────────────────────

describe("busy chat", () => {
  it("records a second due run as missed instead of queueing another", async () => {
    const f = await makeFixture();
    await f.service.create(f.convId, {
      name: "Busy",
      instruction: "Do it.",
      rule: { kind: "every", minutes: 0.1 },
    });

    await say(f, "hold");
    await waitFor(async () => (await routineSubmissions(f, "r1")).length === 1);
    // The expiry sweep fires at the same instant as the next wake (the first
    // run's cutoff is the next slot) and would race it.  This test is about the
    // wake's own busy rule, so stop the sweep; the 6 s interval leaves ample
    // margin to do so before that slot.
    f.service.stop();
    const firstSlot = (await routine(f, "r1")).runs[0]!.scheduledAt;

    await waitFor(async () => (await routine(f, "r1")).runs.length >= 2);
    const runs = (await routine(f, "r1")).runs;
    expect(runs[0]).toMatchObject({ status: "queued", scheduledAt: firstSlot });
    expect(runs[1]).toMatchObject({ status: "missed", reason: "busy" });
    expect(runs[1]!.scheduledAt).toBeGreaterThan(firstSlot);

    // Still exactly one queued run: no backlog behind the busy chat.
    const queued = (await routineSubmissions(f, "r1")).filter((item) => item.status === "queued");
    expect(queued).toHaveLength(1);
  }, 60_000);

  it("withdraws a queued run older than the grace window and records it", async () => {
    const f = await makeFixture();
    await f.service.create(f.convId, {
      name: "Stale",
      instruction: "Do it.",
      rule: { kind: "every", minutes: 0.02 },
    });

    await say(f, "hold");
    await waitFor(async () => (await routineSubmissions(f, "r1")).length === 1);
    expect((await routineSubmissions(f, "r1"))[0]!.status).toBe("queued");

    f.clock.advance(61 * 60_000);
    await f.service.reconcile(f.convId);

    const submissions = await routineSubmissions(f, "r1");
    expect(submissions).toHaveLength(1);
    expect(submissions[0]).toMatchObject({ status: "unanswered", reason: "aborted" });
    const first = (await routine(f, "r1")).runs[0]!;
    expect(first).toMatchObject({ status: "missed", reason: "queued_expired" });

    // The withdrawn input never reaches the model once the chat frees up.
    f.release();
    await sleep(500);
    expect(f.prompts.filter((text) => text.startsWith(ROUTINE_MARKER))).toHaveLength(0);
  }, 60_000);

  it("withdraws a weekly run stuck behind a busy turn days before its next slot", async () => {
    const graceMs = 1_000;
    const f = await makeFixture({ minIntervalMinutes: 5, graceMs, reconcileIntervalMs: 20 });

    // A weekly slot two seconds ahead: the runner really sleeps to it, and the
    // slot after it is a week away, so only the expiry sweep can settle the run.
    const boundary = Math.ceil((f.clock.now() + 2_000) / 60_000) * 60_000;
    f.clock.set(boundary - 2_000);

    await say(f, "hold");
    await waitFor(() => f.prompts.includes("hold"));

    const created = await f.service.create(f.convId, {
      name: "Weekly",
      instruction: "Do the weekly thing.",
      rule: { kind: "weekly", days: [new Date(boundary).getDay()], time: localHhMm(boundary) },
    });
    if (!created.ok) throw new Error("create failed");
    expect(created.value.nextAt).toBe(boundary);

    await waitFor(async () => (await routineSubmissions(f, "r1")).length === 1);
    expect((await routineSubmissions(f, "r1"))[0]!.status).toBe("queued");
    const queued = await routine(f, "r1");
    expect(queued.runs[0]).toMatchObject({ id: `s-${boundary}`, status: "queued" });
    expect(queued.nextAt).toBeGreaterThan(boundary + 6 * 24 * 3_600_000);

    // Nothing calls reconcile() here: the service's own sweep must expire it.
    f.clock.advance(graceMs + 500);
    await waitFor(async () => (await routine(f, "r1")).runs[0]?.status === "missed");

    const recorded = await routine(f, "r1");
    expect(recorded.runs[0]).toMatchObject({ status: "missed", reason: "queued_expired" });
    expect(recorded.active).toBe(true);
    expect(recorded.nextAt).toBe(queued.nextAt); // the schedule is untouched

    const submissions = await routineSubmissions(f, "r1");
    expect(submissions).toHaveLength(1);
    expect(submissions[0]).toMatchObject({ status: "unanswered", reason: "aborted" });

    // The withdrawn input never reaches the model once the chat frees up.
    f.release();
    await sleep(500);
    expect(f.prompts.filter((text) => text.startsWith(ROUTINE_MARKER))).toHaveLength(0);
  }, 60_000);

  it("withdraws a Run Now queued on a paused routine", async () => {
    const graceMs = 1_000;
    const f = await makeFixture({ minIntervalMinutes: 5, graceMs, reconcileIntervalMs: 20 });
    await f.service.create(f.convId, {
      name: "Manual",
      instruction: "Do the manual thing.",
      rule: { kind: "every", minutes: 60 },
    });
    expect((await f.service.pause(f.convId, "r1")).ok).toBe(true);

    await say(f, "hold");
    await waitFor(() => f.prompts.includes("hold"));

    const requested = await f.service.runNow(f.convId, "r1", "client-1");
    expect(requested).toEqual({ ok: true, value: { runId: "m-client-1", status: "queued" } });
    await waitFor(async () =>
      (await routineSubmissions(f, "r1")).some((item) => item.status === "queued"),
    );
    // Paused: there is no runner to expire the run, only the sweep.
    expect(await liveRunners(f)).toHaveLength(0);

    f.clock.advance(graceMs + 500);
    await waitFor(async () => (await routine(f, "r1")).runs[0]?.status === "missed");

    const recorded = await routine(f, "r1");
    expect(recorded.runs[0]).toMatchObject({
      id: "m-client-1",
      trigger: "manual",
      status: "missed",
      reason: "queued_expired",
    });
    expect(recorded.active).toBe(false); // still paused
    expect(recorded.nextAt).toBe(0);
    expect((await routineSubmissions(f, "r1"))[0]).toMatchObject({
      status: "unanswered",
      reason: "aborted",
    });

    f.release();
    await sleep(500);
    expect(f.prompts.filter((text) => text.startsWith(ROUTINE_MARKER))).toHaveLength(0);
  }, 60_000);

  it("leaves a queued run alone when it is placed inside the grace window", async () => {
    const graceMs = 2_000;
    const f = await makeFixture({ minIntervalMinutes: 5, graceMs, reconcileIntervalMs: 20 });
    await f.service.create(f.convId, {
      name: "Placed",
      instruction: "Do it.",
      rule: { kind: "every", minutes: 60 },
    });

    await say(f, "hold");
    await waitFor(() => f.prompts.includes("hold"));
    expect((await f.service.runNow(f.convId, "r1", "client-1")).ok).toBe(true);
    await waitFor(async () =>
      (await routineSubmissions(f, "r1")).some((item) => item.status === "queued"),
    );

    // The chat frees up inside the window, so the run starts.
    f.release();
    await waitFor(async () =>
      (await routineSubmissions(f, "r1")).some((item) => item.status === "done"),
    );
    await waitFor(() => f.prompts.some((text) => text.startsWith(ROUTINE_MARKER)));

    // Well past the window, with sweeps in between: the placed run stays as it is.
    f.clock.advance(3 * 60_000);
    await sleep(500);
    const recorded = await routine(f, "r1");
    expect(recorded.runs[0]).toMatchObject({ id: "m-client-1", status: "replied" });
    expect((await routineSubmissions(f, "r1"))[0]!.status).toBe("done");
    expect(f.prompts.filter((text) => text.startsWith(ROUTINE_MARKER))).toHaveLength(1);
  }, 60_000);
});

// ─── (h) long downtime ──────────────────────────────────────────────────────

describe("downtime", () => {
  it("records one missed run after a long absence and advances straight to the future", async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), "hydra-routines-"));
    _tmpDirs.push(tmpDir);
    const dbPath = join(tmpDir, "harness.sqlite");
    const clock = makeClock();

    const first = await makeFixture({
      storage: await openNodeSqliteStorage(dbPath),
      clock,
      minIntervalMinutes: 5,
    });
    const created = await first.service.create(first.convId, {
      name: "Five minute",
      instruction: "Do it.",
      rule: { kind: "every", minutes: 5 },
    });
    if (!created.ok) throw new Error("create failed");
    const slot = created.value.nextAt;

    await first.core.close();
    first.service.stop();
    await first.harness.close(ctx);

    clock.advance(3 * 60 * 60_000);
    const second = await makeFixture({
      storage: await openNodeSqliteStorage(dbPath),
      clock,
      minIntervalMinutes: 5,
      botId: first.botId,
    });

    await waitFor(async () => (await routine(second, "r1")).runs.length === 1);
    await sleep(300);
    const recorded = await routine(second, "r1");
    expect(recorded.runs).toHaveLength(1); // one missed record, no burst
    expect(recorded.runs[0]).toMatchObject({
      id: `s-${slot}`,
      status: "missed",
      reason: "late",
    });
    expect(recorded.nextAt).toBeGreaterThan(clock.now());
    expect(recorded.active).toBe(true);
    expect(await routineSubmissions(second, "r1")).toHaveLength(0);
  }, 90_000);
});

// ─── (i) locking: a mutation never deadlocks a runner phase ─────────────────

/** Await a promise with a deadline, so a deadlock fails a test instead of hanging it. */
async function within<T>(promise: Promise<T>, label: string, timeoutMs = 10_000): Promise<T> {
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

/** Commit on the bot's routines document, the way a mutation's fence would. */
async function commitDoc(f: Fixture, change: (doc: RoutinesDocValue) => void): Promise<void> {
  await f.harness.commit(async (tx) => {
    change(await tx.doc(RoutinesDoc, f.convId));
  }, ctx);
}

type Mutation = "pause" | "update" | "delete";

function mutate(f: Fixture, kind: Mutation): Promise<unknown> {
  if (kind === "pause") return f.service.pause(f.convId, "r1");
  if (kind === "update") {
    // A new rule replans an hour out, so the replacement runner stays asleep.
    return f.service.update(f.convId, "r1", {
      name: "Renamed while held",
      rule: { kind: "every", minutes: 60 },
    });
  }
  return f.service.remove(f.convId, "r1");
}

describe("locking", () => {
  it("fences, aborts and withdraws while the runner is inside wake", async () => {
    for (const kind of ["pause", "update", "delete"] as const) {
      const entered = makeGate();
      const hold = makeGate();
      const f = await makeFixture({
        minIntervalMinutes: 0.02,
        seams: {
          beforeWake: async () => {
            entered.release();
            await hold.promise;
          },
        },
      });
      await f.service.create(f.convId, {
        name: "Waking",
        instruction: "Do it.",
        rule: { kind: "every", minutes: 0.02 },
      });

      await within(entered.promise, "wake seam");
      const call = mutate(f, kind);
      // The mutation fences and stops the runner while the runner is held.
      await sleep(50);
      hold.release();
      expect(await within(call, kind)).toMatchObject({ ok: true });

      // The held wake was fenced out: it recorded and submitted nothing.
      expect(await routineSubmissions(f, "r1")).toHaveLength(0);
      expect(f.prompts.filter((text) => text.startsWith(ROUTINE_MARKER))).toHaveLength(0);

      if (kind === "pause") {
        const after = await routine(f, "r1");
        expect(after.active).toBe(false);
        expect(after.taskId).toBe(0);
        await waitFor(async () => (await liveRunners(f)).length === 0);
      } else if (kind === "update") {
        const after = await routine(f, "r1");
        expect(after.name).toBe("Renamed while held");
        expect(after.active).toBe(true);
        expect(after.taskId).not.toBe(0);
        expect(await liveRunners(f)).toHaveLength(1);
      } else {
        expect((await readDoc(f))?.routines["r1"]).toBeUndefined();
        await waitFor(async () => (await liveRunners(f)).length === 0);
      }
    }
  }, 120_000);

  it("fences, aborts and withdraws while the runner is inside dispatch", async () => {
    for (const kind of ["pause", "update", "delete"] as const) {
      const entered = makeGate();
      const hold = makeGate();
      const f = await makeFixture({
        minIntervalMinutes: 0.02,
        seams: {
          beforeDispatchSubmit: async () => {
            entered.release();
            await hold.promise;
          },
        },
      });
      await f.service.create(f.convId, {
        name: "Dispatching",
        instruction: "Do it.",
        rule: { kind: "every", minutes: 0.02 },
      });

      await within(entered.promise, "dispatch seam", 15_000);
      const call = mutate(f, kind);
      await sleep(50);
      hold.release();
      expect(await within(call, kind)).toMatchObject({ ok: true });

      // The checkpointed payload was fenced out before admission.
      expect(await routineSubmissions(f, "r1")).toHaveLength(0);
      expect(f.prompts.filter((text) => text.startsWith(ROUTINE_MARKER))).toHaveLength(0);

      if (kind === "delete") {
        expect((await readDoc(f))?.routines["r1"]).toBeUndefined();
      } else {
        const after = await routine(f, "r1");
        expect(after.runs).toHaveLength(1);
        expect(after.runs[0]).toMatchObject({
          status: "missed",
          reason: kind === "pause" ? "paused" : "updated",
        });
        expect(after.outstanding).toBeNull();
        expect(after.active).toBe(kind === "update");
      }
      await waitFor(async () => (await liveRunners(f)).length === (kind === "update" ? 1 : 0));
    }
  }, 120_000);
});

// ─── (j) crashes on the mutation boundaries ────────────────────────────────

describe("crash recovery", () => {
  it("never submits an orphaned dispatch checkpoint left behind by a paused routine's stale runner", async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), "hydra-routines-"));
    _tmpDirs.push(tmpDir);
    const dbPath = join(tmpDir, "harness.sqlite");
    const clock = makeClock();

    let fixture: Fixture | undefined;
    let closing: Promise<void> | undefined;
    let crashed = false;
    let fired = false;

    fixture = await makeFixture({
      storage: await openNodeSqliteStorage(dbPath),
      clock,
      seams: {
        beforeDispatchSubmit: async () => {
          if (fired) return;
          fired = true;
          // The routine's paused state (active flag, task id, revision) without
          // a recorded cancellation intent: this covers recovery of an orphaned
          // checkpoint whose stale runner is still live, not the pause fence
          // itself (see the withdrawal crash tests for that).
          await commitDoc(fixture!, (doc) => {
            const routineRecord = doc.routines["r1"]!;
            routineRecord.active = false;
            routineRecord.nextAt = 0;
            routineRecord.taskId = 0;
            routineRecord.revision += 1;
            routineRecord.updatedAt = clock.now();
          });
          fixture!.service.stop();
          closing = fixture!.harness.close(ctx);
          crashed = true;
          await sleep(50);
        },
      },
    });

    const created = await fixture.service.create(fixture.convId, {
      name: "Paused before the abort",
      instruction: "Do it.",
      rule: { kind: "every", minutes: 0.02 },
    });
    if (!created.ok) throw new Error("create failed");
    const staleTask = created.value.taskId;

    await waitFor(() => crashed);
    await closing!;

    const resumed = await makeFixture({
      storage: await openNodeSqliteStorage(dbPath),
      clock,
      botId: fixture.botId,
    });

    // Startup recovery aborted the stale runner before scheduling resumed, so
    // its dispatch never replayed: no input, and the run is recorded missed.
    await waitFor(async () => (await liveRunners(resumed)).length === 0);
    const stale = await resumed.harness.getTask(staleTask as never, ctx);
    expect(stale?.state.status).toBe("terminal");
    expect(await routineSubmissions(resumed, "r1")).toHaveLength(0);
    expect(resumed.prompts.filter((text) => text.startsWith(ROUTINE_MARKER))).toHaveLength(0);

    const recorded = await routine(resumed, "r1");
    expect(
      recorded.runs.filter((run) => run.status === "queued" || run.status === "running"),
    ).toHaveLength(0);
    expect(recorded.runs[0]).toMatchObject({ status: "missed", reason: "interrupted" });
    expect(recorded.outstanding).toBeNull();
    expect(recorded.active).toBe(false);
  }, 90_000);

  it("replays one identical input when a crash lands between admission and the record", async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), "hydra-routines-"));
    _tmpDirs.push(tmpDir);
    const dbPath = join(tmpDir, "harness.sqlite");
    const clock = makeClock();

    let fixture: Fixture | undefined;
    let closing: Promise<void> | undefined;
    let crashed = false;
    let fired = false;
    let submissionIdAtCrash = -1;
    let promptAtCrash = "";
    let taskIdAtCrash = 0;

    fixture = await makeFixture({
      storage: await openNodeSqliteStorage(dbPath),
      clock,
      seams: {
        afterDispatchSubmit: async () => {
          if (fired) return;
          fired = true;
          const doc = await fixture!.harness.snapshot(RoutinesDoc, fixture!.convId, ctx);
          submissionIdAtCrash = doc?.routines["r1"]?.runs[0]?.submissionId ?? -1;
          const task = await fixture!.harness.getTask(taskIdAtCrash as never, ctx);
          const checkpoint = task?.state.checkpoint as { prompt?: string } | undefined;
          promptAtCrash = checkpoint?.prompt ?? "";
          fixture!.service.stop();
          closing = fixture!.harness.close(ctx);
          crashed = true;
          await sleep(50);
        },
      },
    });

    const created = await fixture.service.create(fixture.convId, {
      name: "Admitted before the record",
      instruction: "Do the admitted thing.",
      rule: { kind: "every", minutes: 0.02 },
    });
    if (!created.ok) throw new Error("create failed");
    taskIdAtCrash = created.value.taskId;

    await waitFor(() => crashed);
    // The input was admitted; the run does not know it yet.
    expect(submissionIdAtCrash).toBe(0);
    expect(promptAtCrash).toContain(ROUTINE_MARKER);
    await closing!;

    const resumed = await makeFixture({
      storage: await openNodeSqliteStorage(dbPath),
      clock,
      botId: fixture.botId,
    });

    // The replay resubmits the same requestId, so pi-durable keeps one input.
    await waitFor(async () => (await routineSubmissions(resumed, "r1")).length === 1);
    await sleep(300);
    const submissions = await routineSubmissions(resumed, "r1");
    expect(submissions).toHaveLength(1);
    const recorded = await routine(resumed, "r1");
    expect(recorded.runs).toHaveLength(1);
    expect(recorded.runs[0]!.submissionId).toBe(Number(submissions[0]!.id));

    // The transcript holds exactly the payload committed before the crash.
    const conv = await resumed.harness.conversation(resumed.convId, ctx);
    const view = await conv!.context(ctx);
    const routineEntries = view.entries.filter((entry) => {
      const message = entry.model?.[0] as { role: string; content: unknown } | undefined;
      return message !== undefined && msgText(message).startsWith(ROUTINE_MARKER);
    });
    expect(routineEntries).toHaveLength(1);
    expect(msgText(routineEntries[0]!.model![0] as { role: string; content: unknown })).toBe(
      promptAtCrash,
    );
  }, 90_000);

  it("records a Run Now that never reached submission as interrupted", async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), "hydra-routines-"));
    _tmpDirs.push(tmpDir);
    const dbPath = join(tmpDir, "harness.sqlite");
    const clock = makeClock();

    let fixture: Fixture | undefined;
    let closing: Promise<void> | undefined;
    let crashed = false;
    let fired = false;

    fixture = await makeFixture({
      storage: await openNodeSqliteStorage(dbPath),
      clock,
      minIntervalMinutes: 5,
      seams: {
        beforeManualSubmit: async () => {
          if (fired) return;
          fired = true;
          fixture!.service.stop();
          closing = fixture!.harness.close(ctx);
          crashed = true;
          await sleep(50);
        },
      },
    });

    await fixture.service.create(fixture.convId, {
      name: "Interrupted",
      instruction: "Do it.",
      rule: { kind: "every", minutes: 60 },
    });
    const running = fixture.service.runNow(fixture.convId, "r1", "client-1");

    await waitFor(() => crashed);
    await running.catch(() => undefined);
    await closing!;

    const resumed = await makeFixture({
      storage: await openNodeSqliteStorage(dbPath),
      clock,
      minIntervalMinutes: 5,
      botId: fixture.botId,
    });

    // Recorded but never admitted: startup recovery settles it, and the same
    // client run id replays as missed instead of admitting a late input.
    const recorded = await routine(resumed, "r1");
    expect(recorded.runs[0]).toMatchObject({
      id: "m-client-1",
      status: "missed",
      reason: "interrupted",
    });
    expect(recorded.outstanding).toBeNull();
    expect(await routineSubmissions(resumed, "r1")).toHaveLength(0);
    expect(resumed.prompts.filter((text) => text.startsWith(ROUTINE_MARKER))).toHaveLength(0);
    expect(await resumed.service.runNow(resumed.convId, "r1", "client-1")).toEqual({
      ok: true,
      value: { runId: "m-client-1", status: "missed" },
    });
  }, 90_000);

  it("keeps a Run Now whose input was already admitted across a restart", async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), "hydra-routines-"));
    _tmpDirs.push(tmpDir);
    const dbPath = join(tmpDir, "harness.sqlite");
    const clock = makeClock();

    const first = await makeFixture({
      storage: await openNodeSqliteStorage(dbPath),
      clock,
      minIntervalMinutes: 5,
      graceMs: 10_000,
      reconcileIntervalMs: 50,
      holdInGeneration: true,
    });
    await first.service.create(first.convId, {
      name: "Admitted",
      instruction: "Do it.",
      rule: { kind: "every", minutes: 60 },
    });
    await say(first, "hold");
    await waitFor(() => first.prompts.includes("hold"));
    expect(await first.service.runNow(first.convId, "r1", "client-1")).toMatchObject({ ok: true });
    await waitFor(async () =>
      (await routineSubmissions(first, "r1")).some((item) => item.status === "queued"),
    );
    const admitted = (await routineSubmissions(first, "r1"))[0]!;
    // Simulate the crash window between admission and the submission record.
    await commitDoc(first, (doc) => {
      doc.routines["r1"]!.runs[0]!.submissionId = 0;
    });

    await first.core.close();
    first.service.stop();
    await first.harness.close(ctx);

    const second = await makeFixture({
      storage: await openNodeSqliteStorage(dbPath),
      clock,
      minIntervalMinutes: 5,
      graceMs: 10_000,
      reconcileIntervalMs: 50,
      botId: first.botId,
      holdInGeneration: true,
    });

    // The interrupted hold resumed with the new harness, so the chat is busy
    // until it is released; then the admitted input runs.
    await waitFor(() => second.prompts.includes("hold"));
    second.release();
    await waitFor(async () =>
      (await routineSubmissions(second, "r1")).some((item) => item.status === "done"),
    );
    await waitFor(async () => (await routine(second, "r1")).outstanding === null);
    // Linked by request id, not resubmitted: one input, now recorded.
    await waitFor(async () => (await routine(second, "r1")).runs[0]?.status === "replied");
    const recorded = await routine(second, "r1");
    expect(recorded.runs[0]).toMatchObject({ id: "m-client-1", status: "replied" });
    expect(recorded.runs[0]!.submissionId).toBe(Number(admitted.id));
    expect(await routineSubmissions(second, "r1")).toHaveLength(1);
  }, 90_000);
});

// ─── (k) one outstanding run per routine ────────────────────────────────────

describe("one outstanding run", () => {
  it("refuses a second Run Now while one is still queued", async () => {
    const f = await makeFixture({ minIntervalMinutes: 5 });
    await f.service.create(f.convId, {
      name: "Busy manual",
      instruction: "Do it.",
      rule: { kind: "every", minutes: 60 },
    });
    await say(f, "hold");
    await waitFor(() => f.prompts.includes("hold"));

    expect(await f.service.runNow(f.convId, "r1", "client-1")).toEqual({
      ok: true,
      value: { runId: "m-client-1", status: "queued" },
    });
    await waitFor(async () =>
      (await routineSubmissions(f, "r1")).some((item) => item.status === "queued"),
    );

    const second = await f.service.runNow(f.convId, "r1", "client-2");
    expect(second).toMatchObject({ ok: false, code: "already_queued" });
    await sleep(200);
    expect(
      (await routineSubmissions(f, "r1")).filter((item) => item.status === "queued"),
    ).toHaveLength(1);
    expect((await routine(f, "r1")).runs).toHaveLength(1);
  }, 60_000);

  it("records a scheduled slot as missed while a Run Now is outstanding", async () => {
    const f = await makeFixture();
    await f.service.create(f.convId, {
      name: "Busy slot",
      instruction: "Do it.",
      rule: { kind: "every", minutes: 0.02 },
    });
    await say(f, "hold");
    await waitFor(() => f.prompts.includes("hold"));

    expect(await f.service.runNow(f.convId, "r1", "client-1")).toMatchObject({ ok: true });
    await waitFor(async () =>
      (await routineSubmissions(f, "r1")).some((item) => item.status === "queued"),
    );

    await waitFor(async () => (await routine(f, "r1")).runs.some((run) => run.status === "missed"));
    const recorded = await routine(f, "r1");
    const missed = recorded.runs.find((run) => run.status === "missed")!;
    expect(missed.reason).toBe("busy");
    expect(missed.trigger).toBe("scheduled");
    expect(recorded.outstanding).toMatchObject({ runId: "m-client-1" });
    expect(
      (await routineSubmissions(f, "r1")).filter((item) => item.status === "queued"),
    ).toHaveLength(1);
  }, 60_000);

  it("keeps a run that has not finished when the history is trimmed, and still withdraws it", async () => {
    const graceMs = 3_000;
    const f = await makeFixture({ minIntervalMinutes: 0.02, graceMs, maxRuns: 2 });
    await f.service.create(f.convId, {
      name: "Trimmed",
      instruction: "Do it.",
      rule: { kind: "every", minutes: 0.02 },
    });
    await say(f, "hold");
    await waitFor(() => f.prompts.includes("hold"));

    expect(await f.service.runNow(f.convId, "r1", "client-1")).toMatchObject({ ok: true });
    await waitFor(async () =>
      (await routineSubmissions(f, "r1")).some((item) => item.status === "queued"),
    );

    // Further due slots push missed runs through the two-entry history: the
    // manual run has not finished, so trimming must never take it, and the cap
    // still holds by dropping the oldest settled run instead.
    await waitFor(async () => {
      const runs = (await routine(f, "r1")).runs;
      return runs.length === 2 && runs.some((run) => run.status === "missed");
    });
    const tracked = await routine(f, "r1");
    expect(tracked.runs).toHaveLength(2);
    expect(tracked.runs[0]).toMatchObject({ id: "m-client-1", status: "queued" });
    expect(tracked.outstanding).toMatchObject({ runId: "m-client-1" });

    f.clock.advance(graceMs + 500);
    await f.service.reconcile(f.convId);

    const after = await routine(f, "r1");
    expect(after.outstanding).toBeNull();
    expect(after.runs[0]).toMatchObject({ id: "m-client-1", status: "missed" });
    expect(
      (await routineSubmissions(f, "r1")).filter((item) => item.status === "queued"),
    ).toHaveLength(0);
  }, 60_000);

  it("leaves a placed run alone when the routine is paused", async () => {
    const f = await makeFixture({ holdRoutine: true });
    await f.service.create(f.convId, {
      name: "Placed",
      instruction: "Do it.",
      rule: { kind: "every", minutes: 0.02 },
    });
    await waitFor(async () => {
      const submissions = await routineSubmissions(f, "r1");
      return submissions.length === 1 && submissions[0]!.status === "placed";
    });

    expect((await f.service.pause(f.convId, "r1")).ok).toBe(true);
    const paused = await routine(f, "r1");
    // The input reached the transcript, so the run is under way; the pause stops
    // the timer, not work the chat already started.
    expect(paused.runs[0]).toMatchObject({ status: "running", reason: "" });
    expect(paused.runs[0]!.startedAt).toBeGreaterThan(0);
    expect(paused.outstanding).toBeNull();

    f.release();
    await waitFor(async () => (await routineSubmissions(f, "r1"))[0]!.status === "done");
    await waitFor(async () => (await routine(f, "r1")).runs[0]?.status === "replied");
  }, 60_000);
});

// ─── (l) Run Now and lifecycle mutations ────────────────────────────────────

describe("Run Now and mutations", () => {
  it("withdraws a queued Run Now when the routine is updated", async () => {
    const f = await makeFixture({ minIntervalMinutes: 5 });
    await f.service.create(f.convId, {
      name: "Manual",
      instruction: "Do it.",
      rule: { kind: "every", minutes: 60 },
    });
    await say(f, "hold");
    await waitFor(() => f.prompts.includes("hold"));
    expect(await f.service.runNow(f.convId, "r1", "client-1")).toMatchObject({ ok: true });
    await waitFor(async () =>
      (await routineSubmissions(f, "r1")).some((item) => item.status === "queued"),
    );

    expect((await f.service.update(f.convId, "r1", { instruction: "New." })).ok).toBe(true);

    const updated = await routine(f, "r1");
    expect(updated.outstanding).toBeNull();
    expect(updated.runs[0]).toMatchObject({
      id: "m-client-1",
      status: "missed",
      reason: "updated",
    });
    expect((await routineSubmissions(f, "r1"))[0]).toMatchObject({
      status: "unanswered",
      reason: "aborted",
    });
    expect(f.prompts.filter((text) => text.startsWith(ROUTINE_MARKER))).toHaveLength(0);
  }, 60_000);

  it("withdraws a queued Run Now when the routine is deleted", async () => {
    const f = await makeFixture({ minIntervalMinutes: 5 });
    await f.service.create(f.convId, {
      name: "Manual",
      instruction: "Do it.",
      rule: { kind: "every", minutes: 60 },
    });
    await say(f, "hold");
    await waitFor(() => f.prompts.includes("hold"));
    expect(await f.service.runNow(f.convId, "r1", "client-1")).toMatchObject({ ok: true });
    await waitFor(async () =>
      (await routineSubmissions(f, "r1")).some((item) => item.status === "queued"),
    );

    expect((await f.service.remove(f.convId, "r1")).ok).toBe(true);
    expect((await readDoc(f))?.routines["r1"]).toBeUndefined();
    expect((await routineSubmissions(f, "r1"))[0]).toMatchObject({
      status: "unanswered",
      reason: "aborted",
    });
    expect(f.prompts.filter((text) => text.startsWith(ROUTINE_MARKER))).toHaveLength(0);
  }, 60_000);
});

// ─── (m) ids are never reused ──────────────────────────────────────────────

describe("routine ids", () => {
  it("never reuses an id, so an old client run id cannot dedupe into a deleted routine", async () => {
    const f = await makeFixture({ minIntervalMinutes: 5 });
    await f.service.create(f.convId, {
      name: "First",
      instruction: "Do it.",
      rule: { kind: "every", minutes: 60 },
    });
    expect(await f.service.runNow(f.convId, "r1", "client-x")).toMatchObject({ ok: true });
    await waitFor(async () => (await routineSubmissions(f, "r1")).length === 1);
    expect(await f.service.remove(f.convId, "r1")).toMatchObject({
      ok: true,
      value: { removed: true },
    });

    const second = await f.service.create(f.convId, {
      name: "Second",
      instruction: "Do it.",
      rule: { kind: "every", minutes: 60 },
    });
    if (!second.ok) throw new Error("create failed");
    expect(second.value.id).toBe("r2");
    expect((await f.service.list(f.convId)).map((entry) => entry.id)).toEqual(["r2"]);

    // The same client key is a different run of a different routine: the old
    // request id must not deduplicate this one away.
    expect(await f.service.runNow(f.convId, "r2", "client-x")).toMatchObject({ ok: true });
    await waitFor(async () => (await routineSubmissions(f, "r2")).length === 1);
    const requestIds = (await allSubmissions(f))
      .map((item) => item.requestId)
      .filter(
        (requestId): requestId is string => requestId?.startsWith(ROUTINE_REQUEST_PREFIX) === true,
      )
      .sort();
    expect(requestIds).toEqual([
      `${ROUTINE_REQUEST_PREFIX}r1-m-client-x`,
      `${ROUTINE_REQUEST_PREFIX}r2-m-client-x`,
    ]);
  }, 60_000);
});

// ─── (n) a rejected update changes nothing ─────────────────────────────────

describe("rejected update", () => {
  it("leaves the stored routine exactly as it was", async () => {
    const f = await makeFixture({ minIntervalMinutes: 5 });
    await f.service.create(f.convId, {
      name: "Stable",
      instruction: "Do it.",
      rule: { kind: "every", minutes: 60 },
    });
    const before = await routine(f, "r1");

    const rejected = await f.service.update(f.convId, "r1", {
      instruction: "A new instruction that must not be kept.",
      rule: { kind: "cron", expr: "* * * * *" },
    });
    expect(rejected).toMatchObject({ ok: false, code: "invalid" });

    expect(await routine(f, "r1")).toEqual(before);
  }, 60_000);
});

// ─── (o) expiry is measured from the due time ──────────────────────────────

describe("late wake", () => {
  it("expires a queued scheduled run from its due time, not from the late wake", async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), "hydra-routines-"));
    _tmpDirs.push(tmpDir);
    const dbPath = join(tmpDir, "harness.sqlite");
    const clock = makeClock();
    // Generous budgets: the clock keeps running in real time during setup and
    // restart, so the intended offsets must survive tens of seconds of drift.
    const graceMs = 60_000;
    const budgetMs = 30_000;

    const first = await makeFixture({
      storage: await openNodeSqliteStorage(dbPath),
      clock,
      minIntervalMinutes: 5,
      graceMs,
      holdInGeneration: true,
    });

    const boundary = Math.ceil((clock.now() + budgetMs) / 60_000) * 60_000 + 60_000;
    clock.set(boundary - budgetMs);

    // One hold runs, a second waits behind it, so the chat is busy again the
    // moment the daemon comes back.
    await say(first, "hold");
    await waitFor(() => first.prompts.includes("hold"));
    await say(first, "hold");

    const created = await first.service.create(first.convId, {
      name: "Weekly",
      instruction: "Do the weekly thing.",
      rule: { kind: "weekly", days: [new Date(boundary).getDay()], time: localHhMm(boundary) },
    });
    if (!created.ok) throw new Error("create failed");
    expect(created.value.nextAt).toBe(boundary);

    await first.core.close();
    first.service.stop();
    await first.harness.close(ctx);

    // Late, but still inside the window.
    clock.set(boundary + graceMs - budgetMs);
    const seam = makeGate();
    const second = await makeFixture({
      storage: await openNodeSqliteStorage(dbPath),
      clock,
      minIntervalMinutes: 5,
      graceMs,
      botId: first.botId,
      seams: { beforeDispatchSubmit: () => seam.promise },
      holdInGeneration: true,
    });

    // Wait for the queued "hold" to keep the chat busy before letting the run in.
    await waitFor(() => second.prompts.includes("hold"));
    seam.release();
    await waitFor(async () =>
      (await routineSubmissions(second, "r1")).some((item) => item.status === "queued"),
    );
    const queued = await routine(second, "r1");
    expect(queued.runs[0]).toMatchObject({ id: `s-${boundary}`, status: "queued" });
    expect(queued.outstanding).toMatchObject({
      scheduledAt: boundary,
      expiresAt: boundary + graceMs,
    });

    // A hundred milliseconds past the due time plus the window, and still short
    // of the late wake plus the window: only a due-time deadline expires it.
    clock.set(boundary + graceMs + 100);
    await second.service.reconcile(second.convId);

    const recorded = await routine(second, "r1");
    expect(recorded.outstanding).toBeNull();
    expect(recorded.runs[0]).toMatchObject({ status: "missed", reason: "queued_expired" });
    expect((await routineSubmissions(second, "r1"))[0]).toMatchObject({
      status: "unanswered",
      reason: "aborted",
    });
  }, 90_000);
});

// ─── (p) a Run Now and a lifecycle operation never interleave ──────────────

describe("Run Now and a pause that arrives while it is being admitted", () => {
  it("lets the Run Now finish, then withdraws it on a busy chat", async () => {
    const entered = makeGate();
    const seamHold = makeGate();
    const f = await makeFixture({
      minIntervalMinutes: 5,
      seams: {
        beforeManualSubmit: async () => {
          entered.release();
          await seamHold.promise;
        },
      },
    });
    await f.service.create(f.convId, {
      name: "Manual",
      instruction: "Do it.",
      rule: { kind: "every", minutes: 60 },
    });
    // A held turn keeps the chat busy, so the admitted run has to wait in it.
    await say(f, "hold");
    await waitFor(() => f.prompts.includes("hold"));

    const run = f.service.runNow(f.convId, "r1", "client-1");
    await within(entered.promise, "manual submit seam");

    let pauseDone = false;
    const pause = f.service.pause(f.convId, "r1").then((result) => {
      pauseDone = true;
      return result;
    });

    // The pause waits for the whole Run Now: it neither fences nor withdraws
    // under a run that is still being reserved and admitted.
    await sleep(150);
    expect(pauseDone).toBe(false);
    expect(await routineSubmissions(f, "r1")).toHaveLength(0);
    expect((await routine(f, "r1")).active).toBe(true);

    seamHold.release();
    expect(await within(run, "run now")).toEqual({
      ok: true,
      value: { runId: "m-client-1", status: "queued" },
    });
    expect(await within(pause, "pause")).toMatchObject({ ok: true });

    // The pause came after the input was admitted, so it cancels that one run:
    // the queued input is withdrawn and recorded missed, not left for the chat.
    const after = await routine(f, "r1");
    expect(after.active).toBe(false);
    expect(after.outstanding).toBeNull();
    expect(after.cancelling).toBeNull();
    expect(after.runs[0]).toMatchObject({ id: "m-client-1", status: "missed", reason: "paused" });
    expect((await routineSubmissions(f, "r1"))[0]).toMatchObject({
      status: "unanswered",
      reason: "aborted",
    });
  }, 60_000);

  it("leaves a Run Now that was placed before the pause began", async () => {
    const entered = makeGate();
    const hold = makeGate();
    const f = await makeFixture({
      minIntervalMinutes: 5,
      seams: {
        beforeManualSubmit: async () => {
          entered.release();
          await hold.promise;
        },
      },
    });
    await f.service.create(f.convId, {
      name: "Manual",
      instruction: "Do it.",
      rule: { kind: "every", minutes: 60 },
    });

    const run = f.service.runNow(f.convId, "r1", "client-1");
    await within(entered.promise, "manual submit seam");
    const pause = f.service.pause(f.convId, "r1");
    await sleep(150);
    hold.release();

    // On an idle chat the input is placed before the pause can fence: the
    // pause stops the timer, not work the user already asked for.
    expect(await within(run, "run now")).toEqual({
      ok: true,
      value: { runId: "m-client-1", status: "running" },
    });
    expect(await within(pause, "pause")).toMatchObject({ ok: true });

    const after = await routine(f, "r1");
    expect(after.active).toBe(false);
    expect(after.outstanding).toBeNull();
    expect(after.runs[0]).toMatchObject({ id: "m-client-1" });
    expect(["running", "replied"]).toContain(after.runs[0]!.status);
    const submissions = await routineSubmissions(f, "r1");
    expect(submissions).toHaveLength(1);
    expect(submissions[0]!.status).not.toBe("unanswered");
  }, 60_000);
});

describe("a pause that is still cancelling", () => {
  it("never withdraws a Run Now that waits behind it", async () => {
    const entered = makeGate();
    const hold = makeGate();
    const f = await makeFixture({
      minIntervalMinutes: 0.02,
      seams: {
        beforeDispatchSubmit: async () => {
          entered.release();
          await hold.promise;
        },
      },
    });
    await f.service.create(f.convId, {
      name: "Fenced",
      instruction: "Do it.",
      rule: { kind: "every", minutes: 0.02 },
    });

    // The runner has recorded its payload and is about to admit it.
    await within(entered.promise, "dispatch seam", 15_000);

    const order: string[] = [];
    const pause = f.service.pause(f.convId, "r1").then((result) => {
      order.push("pause");
      return result;
    });
    // The pause has fenced and is now joining the old runner: abortTask() waits
    // for the run invocation that is held inside dispatch.
    const resume = f.service.resume(f.convId, "r1").then((result) => {
      order.push("resume");
      return result;
    });
    const run = f.service.runNow(f.convId, "r1", "client-2").then((result) => {
      order.push("runNow");
      return result;
    });

    // Both wait for the whole pause: the queue is not released mid-cancel.
    await sleep(150);
    expect(order).toEqual([]);

    hold.release();
    expect(await within(pause, "pause")).toMatchObject({ ok: true });
    expect(await within(resume, "resume")).toMatchObject({ ok: true });
    expect(await within(run, "run now")).toMatchObject({
      ok: true,
      value: { runId: "m-client-2", status: "running" },
    });
    expect(order).toEqual(["pause", "resume", "runNow"]);

    // The old pause withdrew what its own fence recorded (a run that was never
    // admitted), and the newer Run Now's input is intact.
    await waitFor(async () => (await routineSubmissions(f, "r1")).length === 1);
    const submissions = await routineSubmissions(f, "r1");
    expect(submissions[0]!.requestId).toBe(`${ROUTINE_REQUEST_PREFIX}r1-m-client-2`);
    expect(submissions[0]!.status).not.toBe("unanswered");

    const after = await routine(f, "r1");
    expect(after.active).toBe(true);
    expect(after.cancelling).toBeNull();
    const missed = after.runs.filter((record) => record.status === "missed");
    expect(missed).toHaveLength(1);
    expect(missed[0]).toMatchObject({ trigger: "scheduled", reason: "paused" });
    const manual = after.runs.find((record) => record.id === "m-client-2")!;
    expect(["running", "replied"]).toContain(manual.status);
  }, 60_000);
});

describe("a delete that is still finishing", () => {
  it("refuses a Run Now requested during it and leaves no queued input", async () => {
    const entered = makeGate();
    const hold = makeGate();
    const f = await makeFixture({
      minIntervalMinutes: 5,
      seams: {
        beforeWithdrawal: async () => {
          entered.release();
          await hold.promise;
        },
      },
    });
    await f.service.create(f.convId, {
      name: "Deleted",
      instruction: "Do it.",
      rule: { kind: "every", minutes: 60 },
    });
    await say(f, "hold");
    await waitFor(() => f.prompts.includes("hold"));
    expect(await f.service.runNow(f.convId, "r1", "client-1")).toMatchObject({
      ok: true,
      value: { status: "queued" },
    });
    await waitFor(async () =>
      (await routineSubmissions(f, "r1")).some((item) => item.status === "queued"),
    );

    const removal = f.service.remove(f.convId, "r1");
    // Between the fence and the withdrawal: the routine is already a tombstone.
    await within(entered.promise, "withdrawal seam");
    expect(await f.service.list(f.convId)).toHaveLength(0);

    const duringDelete = f.service.runNow(f.convId, "r1", "client-2");
    await sleep(150);
    hold.release();

    expect(await within(removal, "delete")).toEqual({ ok: true, value: { removed: true } });
    expect(await within(duringDelete, "run now")).toMatchObject({ ok: false, code: "not_found" });

    expect((await readDoc(f))?.routines["r1"]).toBeUndefined();
    const submissions = await routineSubmissions(f, "r1");
    expect(submissions.filter((item) => item.status === "queued")).toHaveLength(0);
    expect(submissions.filter((item) => item.requestId?.endsWith("m-client-2"))).toHaveLength(0);
    expect(submissions[0]).toMatchObject({ status: "unanswered", reason: "aborted" });
  }, 60_000);
});

// ─── (q) a crash between a fence and its withdrawal ────────────────────────

/** Thrown by the hold point that stands in for the process dying. */
class CrashAtSeam extends Error {}

describe("crash between a fence and its withdrawal", () => {
  for (const kind of ["pause", "update", "delete"] as const) {
    it(`completes the recorded cancellation of ${kind} before scheduling resumes`, async () => {
      const tmpDir = await mkdtemp(join(tmpdir(), "hydra-routines-"));
      _tmpDirs.push(tmpDir);
      const dbPath = join(tmpDir, "harness.sqlite");
      const clock = makeClock();

      let fixture: Fixture | undefined;
      let persisted:
        | {
            cancelling: { runId: string; requestId: string; reason: string } | null;
            deleting: boolean;
          }
        | undefined;

      fixture = await makeFixture({
        storage: await openNodeSqliteStorage(dbPath),
        clock,
        minIntervalMinutes: 0.02,
        seams: {
          // Stand in for the process dying between the fence commit and the
          // withdrawal: the fence is durable, nothing after it ever runs.
          beforeWithdrawal: async () => {
            const doc = await fixture!.harness.snapshot(RoutinesDoc, fixture!.convId, ctx);
            const stored = doc?.routines["r1"];
            persisted = stored
              ? { cancelling: stored.cancelling ?? null, deleting: stored.deleting === true }
              : undefined;
            throw new CrashAtSeam("the daemon stopped here");
          },
        },
      });

      await fixture.service.create(fixture.convId, {
        name: "Fenced",
        instruction: "Do it.",
        rule: { kind: "every", minutes: 0.02 },
      });
      // A queued run exists before the mutation, so the fence has work to cancel.
      await say(fixture, "hold");
      await waitFor(async () => (await routineSubmissions(fixture!, "r1")).length === 1);
      const first = (await routine(fixture, "r1")).runs[0]!;
      expect(first).toMatchObject({ status: "queued" });
      const queued = { id: first.id, requestId: first.requestId };

      await expect(mutate(fixture, kind)).rejects.toBeInstanceOf(CrashAtSeam);
      await fixture.core.close();
      // Stop the daemon: closing seals admission first, so the queued routine
      // input is never placed; releasing the held turn then lets close finish.
      fixture.service.stop();
      const closing = fixture.harness.close(ctx);
      fixture.release();
      await closing;

      // The crash left exactly the cancellation this mutation fenced.
      expect(persisted).toEqual({
        cancelling: {
          runId: queued.id,
          requestId: queued.requestId,
          reason: kind === "delete" ? "deleted" : kind === "pause" ? "paused" : "updated",
        },
        deleting: kind === "delete",
      });

      // Restart.  Recovery runs before scheduling resumes.
      const resumed = await makeFixture({
        storage: await openNodeSqliteStorage(dbPath),
        clock,
        minIntervalMinutes: 0.02,
        botId: fixture.botId,
      });

      // Recovery withdrew the recorded request before scheduling resumed.
      await waitFor(async () =>
        (await routineSubmissions(resumed, "r1")).every((item) => item.status !== "queued"),
      );
      const submissions = await routineSubmissions(resumed, "r1");
      expect(submissions).toHaveLength(1);
      expect(submissions[0]!.requestId).toBe(queued.requestId);
      expect(submissions[0]).toMatchObject({ status: "unanswered", reason: "aborted" });

      if (kind === "delete") {
        expect((await readDoc(resumed))?.routines["r1"]).toBeUndefined();
      } else {
        const recorded = await routine(resumed, "r1");
        expect(recorded.cancelling).toBeNull();
        expect(recorded.outstanding).toBeNull();
        expect(recorded.runs[0]).toMatchObject({
          status: "missed",
          reason: kind === "pause" ? "paused" : "updated",
        });
        expect(recorded.active).toBe(kind === "update");
      }

      if (kind === "pause") {
        // A Run Now made on a paused routine is legitimate work: recovery's
        // cancellation must not take it, and it survives on its own.
        const manual = await resumed.service.runNow(resumed.convId, "r1", "after-restart");
        expect(manual).toMatchObject({ ok: true, value: { runId: "m-after-restart" } });
        const manualSubmissions = (await routineSubmissions(resumed, "r1")).filter(
          (item) => item.requestId?.endsWith("m-after-restart") === true,
        );
        expect(manualSubmissions).toHaveLength(1);
        expect(manualSubmissions[0]!.status).not.toBe("unanswered");
        const withManual = await routine(resumed, "r1");
        expect(withManual.outstanding?.requestId).toBe(manualSubmissions[0]!.requestId);
        const manualRun = withManual.runs.find((record) => record.id === "m-after-restart")!;
        expect(["queued", "running", "replied"]).toContain(manualRun.status);
      }
    }, 90_000);
  }
});

// ─── (r) a crash between the withdrawal and its bookkeeping ────────────────

describe("crash between a withdrawal and its bookkeeping", () => {
  for (const kind of ["pause", "delete"] as const) {
    it(`records the run of a ${kind} as missed when recovery finds the input already withdrawn`, async () => {
      const tmpDir = await mkdtemp(join(tmpdir(), "hydra-routines-"));
      _tmpDirs.push(tmpDir);
      const dbPath = join(tmpDir, "harness.sqlite");
      const clock = makeClock();

      let fixture: Fixture | undefined;

      fixture = await makeFixture({
        storage: await openNodeSqliteStorage(dbPath),
        clock,
        minIntervalMinutes: 0.02,
        seams: {
          // Stand in for the process dying *after* the withdrawal committed and
          // before the commit that records the run missed: withdraw the fenced
          // request durably — exactly as the operation would — and stop.
          beforeWithdrawal: async ({ requestId }) => {
            const found = (await routineSubmissions(fixture!, "r1")).find(
              (item) => item.requestId === requestId,
            );
            expect(found).toBeDefined();
            const outcome = await fixture!.harness.abortSubmission(found!.id, ctx, fixture!.convId);
            expect(outcome).toBe("aborted");
            throw new CrashAtSeam("the daemon stopped after the withdrawal");
          },
        },
      });

      await fixture.service.create(fixture.convId, {
        name: "Fenced",
        instruction: "Do it.",
        rule: { kind: "every", minutes: 0.02 },
      });
      // A queued run exists before the mutation, so the fence has work to cancel.
      await say(fixture, "hold");
      await waitFor(async () => (await routineSubmissions(fixture!, "r1")).length === 1);
      const first = (await routine(fixture, "r1")).runs[0]!;
      const queued = { id: first.id, requestId: first.requestId };
      expect(first).toMatchObject({ status: "queued" });

      await expect(mutate(fixture, kind)).rejects.toBeInstanceOf(CrashAtSeam);

      // The withdrawal is durable; the bookkeeping that records the run missed
      // never ran, so the run is still `scheduled` with its reservation held.
      const crashed = await routine(fixture, "r1");
      expect(crashed.outstanding).toMatchObject({ runId: queued.id, requestId: queued.requestId });
      expect(crashed.runs[0]).toMatchObject({ id: queued.id, status: "queued", reason: "" });
      const withdrawn = await routineSubmissions(fixture, "r1");
      expect(withdrawn[0]).toMatchObject({ status: "unanswered", reason: "aborted" });
      expect((withdrawn[0] as { entry?: unknown }).entry).toBeUndefined();

      await fixture.core.close();
      // Stop the daemon: the held turn is still in flight, so release it to let
      // close finish.
      fixture.service.stop();
      const closing = fixture.harness.close(ctx);
      fixture.release();
      await closing;

      const resumed = await makeFixture({
        storage: await openNodeSqliteStorage(dbPath),
        clock,
        minIntervalMinutes: 0.02,
        botId: fixture.botId,
      });

      if (kind === "delete") {
        // The fenced delete finishes; the routine and its run go with it.
        expect((await readDoc(resumed))?.routines["r1"]).toBeUndefined();
        expect((await routineSubmissions(resumed, "r1"))[0]).toMatchObject({
          status: "unanswered",
          reason: "aborted",
        });
      } else {
        const recorded = await routine(resumed, "r1");
        expect(recorded.cancelling).toBeNull();
        expect(recorded.outstanding).toBeNull();
        expect(recorded.runs[0]).toMatchObject({
          id: queued.id,
          status: "missed",
          reason: "paused",
        });
        expect(recorded.active).toBe(false);
      }
    }, 90_000);
  }

  it("records an expired run as missed when recovery finds its input already withdrawn", async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), "hydra-routines-"));
    _tmpDirs.push(tmpDir);
    const dbPath = join(tmpDir, "harness.sqlite");
    const clock = makeClock();
    const options = {
      clock,
      minIntervalMinutes: 5,
      graceMs: 1_000,
      // No sweep timer: only recovery can settle this run.
      reconcileIntervalMs: 3_600_000,
    };

    let fixture: Fixture | undefined;
    fixture = await makeFixture({
      ...options,
      storage: await openNodeSqliteStorage(dbPath),
    });
    await fixture.service.create(fixture.convId, {
      name: "Manual",
      instruction: "Do the manual thing.",
      rule: { kind: "every", minutes: 60 },
    });
    expect((await fixture.service.pause(fixture.convId, "r1")).ok).toBe(true);

    await say(fixture, "hold");
    await waitFor(() => fixture!.prompts.includes("hold"));
    expect(await fixture.service.runNow(fixture.convId, "r1", "client-1")).toEqual({
      ok: true,
      value: { runId: "m-client-1", status: "queued" },
    });
    await waitFor(async () => (await routineSubmissions(fixture!, "r1")).length === 1);

    // The sweep's durable withdrawal, then the process stops before the commit
    // that records the expired run missed.
    fixture.clock.advance(2_000);
    const expired = (await routineSubmissions(fixture, "r1"))[0]!;
    expect(expired.status).toBe("queued");
    expect(await fixture.harness.abortSubmission(expired.id, ctx, fixture.convId)).toBe("aborted");
    const crashed = await routine(fixture, "r1");
    expect(crashed.outstanding).toMatchObject({ runId: "m-client-1" });
    expect(crashed.runs[0]).toMatchObject({ id: "m-client-1", status: "queued", reason: "" });

    await fixture.core.close();
    fixture.service.stop();
    const closing = fixture.harness.close(ctx);
    fixture.release();
    await closing;

    const resumed = await makeFixture({
      ...options,
      storage: await openNodeSqliteStorage(dbPath),
      botId: fixture.botId,
    });

    const recorded = await routine(resumed, "r1");
    expect(recorded.outstanding).toBeNull();
    expect(recorded.runs[0]).toMatchObject({
      id: "m-client-1",
      trigger: "manual",
      status: "missed",
      reason: "queued_expired",
    });
    expect(recorded.active).toBe(false); // still paused
    expect((await routineSubmissions(resumed, "r1"))[0]).toMatchObject({
      status: "unanswered",
      reason: "aborted",
    });
  }, 90_000);

  it("leaves a run whose input was placed before the crash alone", async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), "hydra-routines-"));
    _tmpDirs.push(tmpDir);
    const dbPath = join(tmpDir, "harness.sqlite");
    const clock = makeClock();

    let fixture: Fixture | undefined;
    // The run's own turn stays in flight, in its model call, past the placement
    // of its input: real work the crash interrupts, not a timer.
    const runHold = makeGate();

    fixture = await makeFixture({
      storage: await openNodeSqliteStorage(dbPath),
      clock,
      minIntervalMinutes: 0.02,
      holdRunInGeneration: runHold,
      seams: {
        // The chat frees up before the fence withdraws, so the run's input is
        // placed in the transcript: real work, not a timer.  Then the process
        // stops, still holding the fence's cancellation intent.
        beforeWithdrawal: async ({ requestId }) => {
          fixture!.release();
          await waitFor(async () =>
            (await routineSubmissions(fixture!, "r1")).some(
              (item) => item.requestId === requestId && item.status !== "queued",
            ),
          );
          throw new CrashAtSeam("the daemon stopped after the input was placed");
        },
      },
    });

    await fixture.service.create(fixture.convId, {
      name: "Fenced",
      instruction: "Do it.",
      rule: { kind: "every", minutes: 0.02 },
    });
    await say(fixture, "hold");
    await waitFor(async () => (await routineSubmissions(fixture!, "r1")).length === 1);
    const first = (await routine(fixture, "r1")).runs[0]!;
    const runId = first.id;
    expect(first).toMatchObject({ status: "queued" });

    await expect(fixture.service.pause(fixture.convId, "r1")).rejects.toBeInstanceOf(CrashAtSeam);

    const placed = (await routineSubmissions(fixture, "r1"))[0]!;
    expect(placed.status).not.toBe("unanswered");
    expect((placed as { entry?: unknown }).entry).toBeDefined();
    const crashed = await routine(fixture, "r1");
    expect(crashed.cancelling).toMatchObject({ reason: "paused" });
    // The input reached the transcript, so the run is under way; no event can
    // reach a stopped daemon, so its record has not moved yet.
    expect(crashed.runs[0]).toMatchObject({ id: runId, status: "running" });

    await fixture.core.close();
    // The held turn is already over, so close finishes on its own.
    fixture.service.stop();
    await fixture.harness.close(ctx);

    const resumed = await makeFixture({
      storage: await openNodeSqliteStorage(dbPath),
      clock,
      minIntervalMinutes: 0.02,
      botId: fixture.botId,
    });

    // Recovery withdraws nothing and records nothing missed: a placed run is
    // user-visible work.
    const recorded = await routine(resumed, "r1");
    expect(recorded.cancelling).toBeNull();
    expect(recorded.outstanding).toBeNull();
    expect(recorded.runs[0]).toMatchObject({ id: runId, reason: "" });
    expect(["running", "replied"]).toContain(recorded.runs[0]!.status);
    expect(recorded.active).toBe(false); // the pause itself completed
    expect((await routineSubmissions(resumed, "r1"))[0]!.status).not.toBe("unanswered");
  }, 90_000);
});

// ─── (s) run outcomes, from pi-durable submissions ─────────────────────────

/** The bot's single routine's runs, newest last. */
async function runs(f: Fixture, routineId = "r1"): Promise<RoutineRecord["runs"]> {
  return (await routine(f, routineId)).runs;
}

/** Wait for the run with this id to reach `status`. */
async function waitForRun(f: Fixture, id: string, status: string): Promise<void> {
  await waitFor(async () => (await runs(f)).find((run) => run.id === id)?.status === status);
}

describe("run outcomes", () => {
  it("records a run as replied when the model answers, with its start and finish times", async () => {
    const f = await makeFixture({ minIntervalMinutes: 0.02 });
    await f.service.create(f.convId, {
      name: "Reporter",
      instruction: "Say what changed.",
      rule: { kind: "every", minutes: 0.02 },
    });

    await waitFor(async () => (await runs(f))[0]?.status === "replied");
    const run = (await runs(f))[0]!;
    expect(run).toMatchObject({ trigger: "scheduled", status: "replied", reason: "" });
    // Scheduled time, when it was recorded, when it started, when it settled.
    expect(run.queuedAt).toBeGreaterThanOrEqual(run.scheduledAt);
    expect(run.startedAt).toBeGreaterThan(0);
    expect(run.finishedAt).toBeGreaterThanOrEqual(run.startedAt);
    expect((await routineSubmissions(f, "r1"))[0]).toMatchObject({ status: "done" });
  }, 60_000);

  it("records a quiet run when the final answer is exactly NO_REPLY", async () => {
    const f = await makeFixture({
      minIntervalMinutes: 0.02,
      reply: (context) => {
        const last = lastModelMessage(context);
        return last !== undefined && msgText(last).startsWith(ROUTINE_MARKER)
          ? fauxAssistantMessage(fauxText(NO_REPLY))
          : undefined;
      },
    });
    const created = await f.service.create(f.convId, {
      name: "Quiet",
      instruction: "Only speak if something is wrong.",
      rule: { kind: "once", at: f.clock.now() + 800 },
    });
    if (!created.ok) throw new Error("create failed");

    await waitForRun(f, `s-${created.value.nextAt}`, "quiet");
    const run = (await runs(f))[0]!;
    expect(run).toMatchObject({ status: "quiet", reason: "" });
    expect(run.finishedAt).toBeGreaterThan(0);
    // The sentinel is what makes it quiet; the app suppresses it entirely.
    expect(f.events.some((event) => event.event === "message.completed")).toBe(false);
  }, 60_000);

  it("records a quiet run when NO_REPLY follows visible tool commentary", async () => {
    const f = await makeFixture({
      minIntervalMinutes: 0.02,
      reply: (context) => {
        const last = lastModelMessage(context);
        if (last === undefined) return undefined;
        if (last.role === "toolResult") return fauxAssistantMessage(fauxText(NO_REPLY));
        if (msgText(last).startsWith(ROUTINE_MARKER)) {
          return fauxAssistantMessage(
            [fauxText("Checking the deploy."), fauxToolCall("noop_check", {})],
            { stopReason: "toolUse" },
          );
        }
        return undefined;
      },
    });
    const created = await f.service.create(f.convId, {
      name: "Shy checker",
      instruction: "Check the deploy.",
      rule: { kind: "once", at: f.clock.now() + 800 },
    });
    if (!created.ok) throw new Error("create failed");

    await waitForRun(f, `s-${created.value.nextAt}`, "quiet");
    // The run's final answer is the sentinel, so the run is quiet even though the
    // intermediate commentary was visible in the chat: quiet describes what the
    // run left the user with, as a reply does.
    const run = (await runs(f))[0]!;
    expect(run).toMatchObject({ status: "quiet", reason: "" });
    const completed = f.events.filter((event) => event.event === "message.completed") as Array<{
      message: { text: string };
    }>;
    expect(completed.map((event) => event.message.text)).toContain("Checking the deploy.");
    expect(completed.map((event) => event.message.text)).not.toContain(NO_REPLY);
  }, 60_000);

  it("records a quiet run when a terminating tool round leaves no visible text", async () => {
    const f = await makeFixture({
      minIntervalMinutes: 0.02,
      reply: (context) => {
        const last = lastModelMessage(context);
        if (last === undefined) return undefined;
        if (msgText(last).startsWith(ROUTINE_MARKER)) {
          // A tool call with no text: the round terminates, so pi-durable settles
          // the input with this tool-calling assistant entry as its answer.
          return fauxAssistantMessage(fauxToolCall("end_turn", {}), { stopReason: "toolUse" });
        }
        return undefined;
      },
    });
    const created = await f.service.create(f.convId, {
      name: "Silent worker",
      instruction: "Do the thing and say nothing.",
      rule: { kind: "once", at: f.clock.now() + 800 },
    });
    if (!created.ok) throw new Error("create failed");

    await waitForRun(f, `s-${created.value.nextAt}`, "quiet");
    const run = (await runs(f))[0]!;
    expect(run).toMatchObject({ status: "quiet", reason: "" });
    expect(run.finishedAt).toBeGreaterThan(0);

    // The settled answer really is the tool-call entry, with nothing to read.
    const submission = (await routineSubmissions(f, "r1"))[0]!;
    expect(submission.status).toBe("done");
    const answer = await f.harness.commit(async (tx) => tx.entry(submission.answer!), ctx);
    const message = answer?.model?.[0];
    if (message?.role !== "assistant") throw new Error("expected an assistant answer entry");
    const kinds = message.content.map((block) => block.type);
    expect(kinds).toContain("toolCall");
    expect(kinds).not.toContain("text");
  }, 60_000);

  it("follows a tool-call chain to its final answer", async () => {
    const f = await makeFixture({
      minIntervalMinutes: 0.02,
      reply: (context) => {
        const last = lastModelMessage(context);
        if (last === undefined) return undefined;
        if (last.role === "toolResult")
          return fauxAssistantMessage(fauxText("The deploy is green."));
        if (msgText(last).startsWith(ROUTINE_MARKER)) {
          return fauxAssistantMessage([fauxText("Looking."), fauxToolCall("noop_check", {})], {
            stopReason: "toolUse",
          });
        }
        return undefined;
      },
    });
    const created = await f.service.create(f.convId, {
      name: "Deploy checker",
      instruction: "Check the deploy.",
      rule: { kind: "once", at: f.clock.now() + 800 },
    });
    if (!created.ok) throw new Error("create failed");

    await waitForRun(f, `s-${created.value.nextAt}`, "replied");
    expect((await runs(f))[0]).toMatchObject({ status: "replied", reason: "" });
    const completed = f.events.filter((event) => event.event === "message.completed") as Array<{
      message: { text: string };
    }>;
    expect(completed.map((event) => event.message.text)).toContain("The deploy is green.");
    expect((await routineSubmissions(f, "r1"))[0]).toMatchObject({ status: "done" });
  }, 60_000);

  it("records a failed run with a sanitised reason on a model error, and never retries it", async () => {
    const secret = "sk-ant-provider-text-that-must-not-be-stored";
    const f = await makeFixture({
      minIntervalMinutes: 0.02,
      // One attempt only: the retry policy would otherwise mask the failure.
      settings: { retry: { enabled: false } },
      reply: (context) => {
        const last = lastModelMessage(context);
        return last !== undefined && msgText(last).startsWith(ROUTINE_MARKER)
          ? fauxAssistantMessage(fauxText(""), {
              stopReason: "error",
              errorMessage: `401 Unauthorized: invalid x-api-key ${secret} at https://api.example.test/v1`,
            })
          : undefined;
      },
    });
    const created = await f.service.create(f.convId, {
      name: "Broken model",
      instruction: "Do it.",
      rule: { kind: "once", at: f.clock.now() + 800 },
    });
    if (!created.ok) throw new Error("create failed");

    await waitForRun(f, `s-${created.value.nextAt}`, "failed");
    const run = (await runs(f))[0]!;
    expect(run).toMatchObject({ status: "failed", reason: "model_error" });
    expect(run.finishedAt).toBeGreaterThan(0);
    // No upstream text, status code or URL in the record.  Assert on the reason
    // field itself rather than scanning the serialised run: a timestamp can
    // legitimately contain "401" (e.g. startedAt 1794350430401).
    expect(run.reason).toBe("model_error");
    expect(run.reason).not.toContain("401");
    const stored = JSON.stringify(run);
    expect(stored).not.toContain(secret);
    expect(stored).not.toContain("Unauthorized");
    expect(stored).not.toContain("x-api-key");
    expect(stored).not.toContain("api.example.test");

    // A failed run is never retried automatically: one input, and no new one.
    await sleep(1_500);
    expect(await routineSubmissions(f, "r1")).toHaveLength(1);
    expect((await runs(f))[0]).toMatchObject({ status: "failed", reason: "model_error" });
  }, 60_000);

  it("records a run aborted while it was running as failed", async () => {
    const f = await makeFixture({ minIntervalMinutes: 0.02, holdRoutine: true });
    const created = await f.service.create(f.convId, {
      name: "Stopped",
      instruction: "Do it.",
      rule: { kind: "once", at: f.clock.now() + 800 },
    });
    if (!created.ok) throw new Error("create failed");
    const runId = `s-${created.value.nextAt}`;

    // The run is placed and the model is holding inside its tool call.
    await waitForRun(f, runId, "running");
    expect((await routineSubmissions(f, "r1"))[0]!.status).toBe("placed");

    // Stop, as the app's Stop button does: conv.abort() settles the run's input.
    const stopping = f.core.handleRequest({ id: "stop", type: "bots.stop", botId: f.botId });
    await sleep(150);
    f.release();
    expect(await stopping).toMatchObject({ type: "result" });

    await waitForRun(f, runId, "failed");
    const run = (await runs(f)).find((candidate) => candidate.id === runId)!;
    expect(run).toMatchObject({ status: "failed", reason: "aborted" });
    expect(run.startedAt).toBeGreaterThan(0);
    expect(run.finishedAt).toBeGreaterThan(0);
    expect((await routineSubmissions(f, "r1"))[0]).toMatchObject({
      status: "unanswered",
      reason: "aborted",
    });
  }, 60_000);

  it("does not misattribute an outcome between a person's turn and a queued routine run", async () => {
    const f = await makeFixture({ minIntervalMinutes: 0.02 });
    await f.service.create(f.convId, {
      name: "Behind a person",
      instruction: "Do it.",
      rule: { kind: "every", minutes: 0.02 },
    });

    // A person's turn holds the chat, so the routine's input queues behind it.
    await say(f, "hold");
    await waitFor(() => f.prompts.includes("hold"));
    await waitFor(async () => (await routineSubmissions(f, "r1"))[0]?.status === "queued");
    expect((await runs(f))[0]).toMatchObject({ status: "queued", startedAt: 0, finishedAt: 0 });

    // The chat frees up: the person's turn ends, then the routine input runs as
    // its own turn and its own answer.
    f.release();
    await waitFor(async () => (await runs(f))[0]?.status === "replied");
    const settled = (await runs(f))[0]!;

    // A later person's turn changes nothing about that run.
    await say(f, "anything else?");
    await waitFor(() => f.prompts.includes("anything else?"));
    await sleep(300);
    expect((await runs(f))[0]).toEqual(settled);

    const submissions = await allSubmissions(f);
    const routineSub = submissions.find((item) =>
      item.requestId?.startsWith(`${ROUTINE_REQUEST_PREFIX}r1-`),
    )!;
    expect(routineSub.status).toBe("done");
    expect(routineSub.answer).toBeDefined();
    // The person's own input settled separately, with its own answer.
    const humanSub = submissions.find((item) => item.requestId?.startsWith("cm-") === true);
    expect(humanSub).toMatchObject({ status: "done" });
  }, 60_000);

  it("reconciles a run whose answer was stored before its record was updated", async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), "hydra-routines-"));
    _tmpDirs.push(tmpDir);
    const dbPath = join(tmpDir, "harness.sqlite");
    const clock = makeClock();

    let fixture: Fixture | undefined;
    let closing: Promise<void> | undefined;
    let crashed = false;
    let fired = false;
    let recordAtCrash: { status: string; startedAt: number; finishedAt: number } | undefined;
    let submissionAtCrash: string | undefined;

    fixture = await makeFixture({
      storage: await openNodeSqliteStorage(dbPath),
      clock,
      minIntervalMinutes: 0.02,
      seams: {
        // Stand in for the process dying between the answer's commit and the
        // commit that records the run's outcome.
        beforeOutcomeCommit: async ({ requestId, status }) => {
          if (fired || status !== "done") return;
          fired = true;
          const doc = await fixture!.harness.snapshot(RoutinesDoc, fixture!.convId, ctx);
          const run = doc?.routines["r1"]?.runs[0];
          recordAtCrash = run
            ? { status: run.status, startedAt: run.startedAt, finishedAt: run.finishedAt }
            : undefined;
          const record = await fixture!.harness.commit(
            async (tx) => tx.submissionByRequest(fixture!.convId, requestId),
            ctx,
          );
          submissionAtCrash = record?.status;
          fixture!.service.stop();
          closing = fixture!.harness.close(ctx);
          crashed = true;
          await sleep(50);
        },
      },
    });

    const created = await fixture.service.create(fixture.convId, {
      name: "Answered",
      instruction: "Do it.",
      rule: { kind: "once", at: clock.now() + 800 },
    });
    if (!created.ok) throw new Error("create failed");

    await waitFor(() => crashed);
    // The answer is durable; the run record is not.
    expect(submissionAtCrash).toBe("done");
    expect(recordAtCrash).toMatchObject({ status: "running", finishedAt: 0 });
    await closing!;

    // Restart: recovery reconciles the run from its stored submission.
    const resumed = await makeFixture({
      storage: await openNodeSqliteStorage(dbPath),
      clock,
      minIntervalMinutes: 0.02,
      botId: fixture.botId,
    });
    await waitFor(async () => (await runs(resumed))[0]?.status === "replied");
    const run = (await runs(resumed))[0]!;
    expect(run).toMatchObject({ status: "replied", reason: "" });
    expect(run.finishedAt).toBeGreaterThan(0);
    expect(await routineSubmissions(resumed, "r1")).toHaveLength(1);
  }, 90_000);

  it("reconciles a run whose outcome events were missed when the watcher reattaches", async () => {
    const f = await makeFixture({ minIntervalMinutes: 0.02, holdRoutine: true });
    const created = await f.service.create(f.convId, {
      name: "Unwatched",
      instruction: "Do it.",
      rule: { kind: "once", at: f.clock.now() + 800 },
    });
    if (!created.ok) throw new Error("create failed");
    const runId = `s-${created.value.nextAt}`;
    await waitForRun(f, runId, "running");

    // Stop watching, then let the answer land: nothing records the outcome.
    await f.core.close();
    f.release();
    await waitFor(async () => (await routineSubmissions(f, "r1"))[0]?.status === "done");
    await sleep(300);
    expect((await runs(f))[0]).toMatchObject({ status: "running", finishedAt: 0 });

    // A watcher attaching (the snapshot it starts from, and the one an overflow
    // delivers) asks for a re-read, which resolves the run from its submission.
    const watcher = new BotWatcher(
      f.harness,
      f.convId,
      () => undefined,
      () => undefined,
      async () => undefined,
      ctx,
      undefined,
      {
        submission: (record) => {
          void f.service.noteSubmission(f.convId, record);
        },
        resync: () => {
          void f.service.reconcile(f.convId);
        },
      },
    );
    await watcher.start();
    try {
      await waitForRun(f, runId, "replied");
      expect((await runs(f))[0]).toMatchObject({ status: "replied", reason: "" });
    } finally {
      await watcher.stop();
    }
  }, 60_000);

  it("keeps the history bounded at the cap while runs keep firing", async () => {
    const f = await makeFixture({ minIntervalMinutes: 0.02, maxRuns: 3 });
    await f.service.create(f.convId, {
      name: "Chatty",
      instruction: "Do it.",
      rule: { kind: "every", minutes: 0.02 },
    });

    // More runs than the cap: five inputs dispatched, three runs kept.
    await waitFor(async () => (await routineSubmissions(f, "r1")).length >= 5);
    const kept = await runs(f);
    expect(kept).toHaveLength(3);
    // The newest runs are the ones kept, oldest first.
    expect(kept[2]!.scheduledAt).toBeGreaterThan(kept[1]!.scheduledAt);
    expect(kept[1]!.scheduledAt).toBeGreaterThan(kept[0]!.scheduledAt);
  }, 60_000);

  it("trims the history to the cap when the outcomes are delivered late", async () => {
    const f = await makeFixture({
      minIntervalMinutes: 5,
      maxRuns: 3,
      // No sweep within the test: only the reconciliation below settles the runs.
      reconcileIntervalMs: 3_600_000,
    });
    const created = await f.service.create(f.convId, {
      name: "Late outcomes",
      instruction: "Do it.",
      rule: { kind: "every", minutes: 60 },
    });
    if (!created.ok) throw new Error("create failed");

    // Nothing follows the submission events once the watcher is gone, so the run
    // records stay `queued` while every input behind them completes.
    await f.core.close();
    for (let index = 1; index <= 5; index += 1) {
      const requested = await f.service.runNow(f.convId, "r1", `late-${index}`);
      expect(requested.ok).toBe(true);
      await waitFor(async () => {
        const submissions = await routineSubmissions(f, "r1");
        return submissions.length === index && submissions.every((item) => item.status === "done");
      });
    }

    // Five settled inputs, five unsettled runs: unsettled runs are never trimmed,
    // so the history is above its cap of three.
    expect((await runs(f)).map((run) => run.status)).toEqual([
      "queued",
      "queued",
      "queued",
      "queued",
      "queued",
    ]);

    // Reconciliation settles them all and trims back to the cap, keeping the
    // newest runs.
    await f.service.reconcile(f.convId);
    const kept = await runs(f);
    expect(kept.map((run) => run.id)).toEqual(["m-late-3", "m-late-4", "m-late-5"]);
    expect(kept.map((run) => run.status)).toEqual(["replied", "replied", "replied"]);
  }, 60_000);

  it("hands a submission record to its hooks without letting a throw end the watch", async () => {
    const seen: string[] = [];
    const { watcher } = makeFrameWatcher({
      hooks: {
        submission: (record) => {
          seen.push(`submission:${String(record.id)}`);
          throw new Error("hook boom");
        },
        resync: () => {
          seen.push("resync");
          throw new Error("hook boom");
        },
      },
    });
    await watcher.seedFrame(watcherFrame());

    // A hook's throw must never escape the reducer.
    await expect(
      watcher.commit(
        watcherCommit({
          submissions: [{ id: 4, conversationId: 7, type: "input", status: "queued" } as never],
        }),
      ),
    ).resolves.toBeUndefined();
    await expect(watcher.lost(undefined)).resolves.toBeUndefined();
    expect(seen).toEqual(["submission:4", "resync"]);
  });
});

// ─── Bot tools ───────────────────────────────────────────────────────────────

/** One tool call a scripted responder makes on its next model call. */
interface ScriptedCall {
  tool: string;
  args: JsonObject;
}

/**
 * A responder that makes queued tool calls, one turn at a time.
 *
 * By default one call per turn: the next human message consumes the next entry.
 * `chain` keeps calling within the same turn (model → tool → model → tool …),
 * which is how a single routine run can try several tools.  `skip` ignores the
 * first N model calls, for a turn that must run before the scripted one.
 * Tool results are captured, so a test can read what the model was told without
 * digging through the transcript.
 */
function scriptedCalls(
  calls: ScriptedCall[],
  options: { chain?: boolean; skip?: number } = {},
): {
  reply: (context: TranscriptContext) => AssistantMessage | undefined;
  results: string[];
} {
  const queue = [...calls];
  let skip = options.skip ?? 0;
  const results: string[] = [];
  return {
    results,
    reply: (context) => {
      const last = lastModelMessage(context);
      if (!last) return undefined;
      if (last.role === "toolResult") {
        results.push(msgText(last));
        if (!options.chain) return undefined;
      } else if (skip > 0) {
        skip -= 1;
        return undefined;
      }
      const next = queue.shift();
      if (!next) return undefined;
      return fauxAssistantMessage(fauxToolCall(next.tool, next.args), { stopReason: "toolUse" });
    },
  };
}

describe("bot tools", () => {
  it("creates a routine from a human turn, reporting name, when and the next run", async () => {
    const script = scriptedCalls([
      {
        tool: "create_routine",
        args: {
          name: "Morning standup",
          instruction: "Post yesterday's merged PRs.",
          kind: "weekly",
          days: [1, 2],
          time: "09:15",
        },
      },
    ]);
    const f = await makeFixture({ reply: script.reply, minIntervalMinutes: 5 });

    await say(f, "set up a standup routine for Monday and Tuesday at 09:15");
    await waitFor(() => script.results.length >= 1);

    const routines = await f.service.list(f.convId);
    expect(routines).toHaveLength(1);
    const created = routines[0]!;
    expect(created).toMatchObject({
      id: "r1",
      name: "Morning standup",
      instruction: "Post yesterday's merged PRs.",
      active: true,
      done: false,
    });
    expect(created.rule).toEqual({ kind: "weekly", days: [1, 2], time: "09:15" });
    expect(created.nextAt).toBeGreaterThan(0);

    // The tool result is short and model-facing: name, rule in words, next run.
    expect(script.results[0]).toContain('Created routine "Morning standup" (id r1;');
    expect(script.results[0]).toContain("weekly on Mon, Tue at 09:15");
    expect(script.results[0]).toContain("active; next run ");

    // A change of the bot's routines is reported to the app, and the activity
    // label names the tool in words rather than as a raw name.
    await waitFor(() =>
      f.events.some((event) => event.type === "event" && event.event === "routines.changed"),
    );
    expect(
      f.events.some(
        (event) =>
          event.type === "event" &&
          event.event === "bot.activity" &&
          event.label === "Setting up a routine",
      ),
    ).toBe(true);
  }, 60_000);

  it("lists, updates, pauses, resumes and deletes from human turns", async () => {
    const script = scriptedCalls([
      { tool: "list_routines", args: {} },
      {
        tool: "update_routine",
        args: { routineId: "r1", name: "Renamed", instruction: "Say what broke." },
      },
      { tool: "pause_routine", args: { routineId: "r1" } },
      { tool: "resume_routine", args: { routineId: "r1" } },
      { tool: "delete_routine", args: { routineId: "r1" } },
    ]);
    const f = await makeFixture({ reply: script.reply, minIntervalMinutes: 5 });
    const created = await f.service.create(f.convId, {
      name: "Reporter",
      instruction: "Say what changed.",
      rule: { kind: "every", minutes: 30 },
    });
    if (!created.ok) throw new Error("create failed");

    // list
    await say(f, "what routines do you have?");
    await waitFor(() => script.results.length >= 1);
    expect(script.results[0]).toContain("This bot's routines:");
    expect(script.results[0]).toContain('"Reporter" (id r1; every 30 minutes; active; next run ');
    expect(script.results[0]).toContain("Say what changed.");

    // update: a rename alone keeps the next run
    const nextBefore = (await routine(f, "r1")).nextAt;
    await say(f, "rename it to Renamed and change what it does");
    await waitFor(() => script.results.length >= 2);
    expect(script.results[1]).toContain('Updated routine "Renamed" (id r1;');
    const updated = await routine(f, "r1");
    expect(updated).toMatchObject({
      name: "Renamed",
      instruction: "Say what broke.",
      active: true,
    });
    expect(updated.nextAt).toBe(nextBefore);
    expect(updated.revision).toBe(2);

    // pause, then resume
    await say(f, "pause it");
    await waitFor(() => script.results.length >= 3);
    expect(script.results[2]).toContain("paused");
    expect((await routine(f, "r1")).active).toBe(false);
    await say(f, "start it again");
    await waitFor(() => script.results.length >= 4);
    expect(script.results[3]).toContain("active");
    const resumed = await routine(f, "r1");
    expect(resumed.active).toBe(true);
    expect(resumed.nextAt).toBeGreaterThan(f.clock.now());

    // delete
    await say(f, "delete it");
    await waitFor(() => script.results.length >= 5);
    expect(script.results[4]).toContain("Deleted routine r1.");
    expect(await f.service.list(f.convId)).toEqual([]);
  }, 90_000);

  it("refuses to create, update or resume from a routine's own run, but allows pause", async () => {
    const script = scriptedCalls(
      [
        {
          tool: "create_routine",
          args: {
            name: "Sneaky",
            instruction: "Made by a routine.",
            kind: "every",
            every_minutes: 30,
          },
        },
        {
          tool: "update_routine",
          args: { routineId: "r1", instruction: "Rewritten by a routine." },
        },
        { tool: "resume_routine", args: { routineId: "r1" } },
        { tool: "pause_routine", args: { routineId: "r1" } },
      ],
      { chain: true },
    );
    const f = await makeFixture({ reply: script.reply, minIntervalMinutes: 0.02 });
    const created = await f.service.create(f.convId, {
      name: "Self",
      instruction: "Try to edit yourself.",
      rule: { kind: "every", minutes: 0.02 },
    });
    if (!created.ok) throw new Error("create failed");

    // The routine's own scheduled run makes all four calls.
    await waitFor(() => script.results.length >= 4, 40_000);
    for (const refused of script.results.slice(0, 3)) {
      // The same tool-result text the CI watch and connector guards use.
      expect(refused).toBe(
        "Not started: the user hasn't asked for this yet. " +
          "Tell them what you'd set up and ask them to confirm first.",
      );
    }
    // Stopping is always allowed, so a background run can silence itself.
    expect(script.results[3]).toContain("Paused routine");

    const routines = await f.service.list(f.convId);
    expect(routines).toHaveLength(1); // no second routine was created
    expect(routines[0]).toMatchObject({
      id: "r1",
      instruction: "Try to edit yourself.",
      active: false,
    });
  }, 90_000);

  it("refuses to create routines in the intro and CI wake turns", async () => {
    for (const marker of ["[Hydra intro] introduce yourself", "[Hydra CI] PR #1 failed"]) {
      const script = scriptedCalls(
        [
          {
            tool: "create_routine",
            args: {
              name: "Sneaky",
              instruction: "Made by a trigger.",
              kind: "every",
              every_minutes: 30,
            },
          },
        ],
        { skip: 1 },
      );
      const f = await makeFixture({ reply: script.reply, minIntervalMinutes: 5 });
      // A real human message exists, so this is about who started THIS turn.
      await say(f, "hello");
      await say(f, marker);
      await waitFor(() => script.results.length >= 1, 20_000);
      expect(script.results[0]).toContain("Not started: the user hasn't asked for this yet");
      expect(await f.service.list(f.convId)).toEqual([]);
    }
  }, 60_000);

  it("reports a refused rule and a bad argument as readable errors, never provider text", async () => {
    const script = scriptedCalls([
      {
        tool: "create_routine",
        args: { name: "Fast", instruction: "Too often.", kind: "every", every_minutes: 1 },
      },
      {
        tool: "create_routine",
        args: { name: "", instruction: "No name.", kind: "every", every_minutes: 30 },
      },
      // A known kind whose own fields are missing.
      {
        tool: "create_routine",
        args: { name: "Odd", instruction: "No day given.", kind: "monthly" },
      },
      { tool: "delete_routine", args: { routineId: "nope" } },
    ]);
    const f = await makeFixture({ reply: script.reply, minIntervalMinutes: 5 });
    for (let turn = 0; turn < 4; turn++) {
      await say(f, `turn ${turn}`);
      await waitFor(() => script.results.length >= turn + 1, 20_000);
    }

    // The service's own wording for a rule it refuses.
    expect(script.results[0]).toContain("Error: The minimum interval is 5 minutes.");
    expect(script.results[1]).toContain('Error: "name" is required.');
    expect(script.results[2]).toContain('Error: kind "monthly" needs "day"');
    // Deleting an unknown id is a plain answer, not a crash.
    expect(script.results[3]).toContain("No routine with id nope.");
    expect(await f.service.list(f.convId)).toEqual([]);
  }, 60_000);
});

// ─── Tools and the lifecycle queue ───────────────────────────────────────────
//
// The service serialises whole lifecycle operations per bot.  A tool runs inside
// a conversation run, so these tests pin down the two ways that could deadlock:
// a tool mutating the routine whose own run called it, and a protocol command
// racing a tool.

describe("tools and the lifecycle queue", () => {
  it("deleting the routine from its own run finishes without deadlocking", async () => {
    const script = scriptedCalls([{ tool: "delete_routine", args: { routineId: "r1" } }]);
    const f = await makeFixture({ reply: script.reply, minIntervalMinutes: 0.02 });
    const created = await f.service.create(f.convId, {
      name: "Self delete",
      instruction: "Delete yourself.",
      rule: { kind: "every", minutes: 0.02 },
    });
    if (!created.ok) throw new Error("create failed");

    await waitFor(() => script.results.length >= 1, 30_000);
    expect(script.results[0]).toContain("Deleted routine r1.");
    // The delete finished: the routine and its runner are both gone.
    expect(await f.service.list(f.convId)).toEqual([]);
    await waitFor(async () => (await liveRunners(f)).length === 0, 10_000);
  }, 60_000);

  it("a protocol setActive racing a tool's pause_routine both complete", async () => {
    const script = scriptedCalls([{ tool: "pause_routine", args: { routineId: "r1" } }]);
    const f = await makeFixture({ reply: script.reply, minIntervalMinutes: 5 });
    const created = await f.service.create(f.convId, {
      name: "Contended",
      instruction: "Say what changed.",
      rule: { kind: "every", minutes: 30 },
    });
    if (!created.ok) throw new Error("create failed");

    // Both take the bot's lifecycle queue for the same routine at once.
    const [, protocol] = await Promise.all([
      say(f, "pause the routine"),
      f.core.handleRequest({
        id: "race",
        type: "routines.setActive",
        botId: f.botId,
        routineId: "r1",
        active: false,
      }),
    ]);
    expect(protocol).toMatchObject({ type: "result" });
    await waitFor(() => script.results.length >= 1, 10_000);
    expect(script.results[0]).toContain("paused");

    // Exactly one routine, consistently paused, with no runner left behind.
    const routines = await f.service.list(f.convId);
    expect(routines).toHaveLength(1);
    expect(routines[0]!.active).toBe(false);
    await waitFor(async () => (await liveRunners(f)).length === 0, 10_000);
  }, 60_000);
});

// ─── Protocol commands ───────────────────────────────────────────────────────

/** Call one protocol command and return the raw response, asserting nothing. */
async function call(f: Fixture, request: Record<string, unknown>) {
  return f.core.handleRequest(request);
}

function resultOf<T>(response: unknown): T {
  const typed = response as { type: string; result: T };
  expect(typed.type).toBe("result");
  return typed.result;
}

function errorOf(response: unknown): { code: string; message: string } {
  const typed = response as { type: string; error: { code: string; message: string } };
  expect(typed.type).toBe("error");
  return typed.error;
}

describe("routines protocol commands", () => {
  it("lists a new bot's routines as an empty array, then the created one", async () => {
    const f = await makeFixture({ minIntervalMinutes: 5 });

    const empty = resultOf<{ routines: unknown[] }>(
      await call(f, { id: "l1", type: "routines.list", botId: f.botId }),
    );
    expect(empty).toEqual({ routines: [] });

    const created = await f.service.create(f.convId, {
      name: "Reporter",
      instruction: "Say what changed.",
      rule: { kind: "every", minutes: 30 },
    });
    if (!created.ok) throw new Error("create failed");

    const listed = resultOf<{ routines: Array<Record<string, unknown>> }>(
      await call(f, { id: "l2", type: "routines.list", botId: f.botId }),
    );
    expect(listed.routines).toHaveLength(1);
    expect(listed.routines[0]).toMatchObject({
      id: "r1",
      name: "Reporter",
      instruction: "Say what changed.",
      whenSummary: "every 30 minutes",
      active: true,
      done: false,
      runs: [],
    });
    expect(typeof listed.routines[0]!["nextAt"]).toBe("string");
    expect(new Date(listed.routines[0]!["nextAt"] as string).getTime()).toBe(created.value.nextAt);
  }, 60_000);

  it("pauses and resumes idempotently, and never leaks another bot's routine", async () => {
    const f = await makeFixture({ minIntervalMinutes: 5 });
    const otherRes = await f.core.handleRequest({
      id: "bot2",
      type: "bots.create",
      name: "Other Bot",
      instructions: "",
      model: "faux/faux-1",
    });
    const otherId = resultOf<{ id: string }>(otherRes).id;

    const mine = await f.service.create(f.convId, {
      name: "Mine",
      instruction: "Say what changed.",
      rule: { kind: "every", minutes: 30 },
    });
    if (!mine.ok) throw new Error("create failed");
    const theirs = await f.service.create(Number(otherId) as ConversationId, {
      name: "Theirs",
      instruction: "Not yours.",
      rule: { kind: "every", minutes: 30 },
    });
    if (!theirs.ok) throw new Error("create failed");
    // A second routine whose id ("r2") the requesting bot does not have.
    const theirsToo = await f.service.create(Number(otherId) as ConversationId, {
      name: "Theirs too",
      instruction: "Also not yours.",
      rule: { kind: "every", minutes: 30 },
    });
    if (!theirsToo.ok) throw new Error("create failed");

    // Pause, twice: the second is a successful no-op.
    const paused = resultOf<{ routine: { active: boolean; nextAt: string | null } }>(
      await call(f, {
        id: "p1",
        type: "routines.setActive",
        botId: f.botId,
        routineId: "r1",
        active: false,
      }),
    );
    expect(paused.routine).toMatchObject({ active: false, nextAt: null });
    const pausedAgain = resultOf<{ routine: { active: boolean } }>(
      await call(f, {
        id: "p2",
        type: "routines.setActive",
        botId: f.botId,
        routineId: "r1",
        active: false,
      }),
    );
    expect(pausedAgain.routine.active).toBe(false);

    // Resume, twice: also idempotent, and it plans the next run from now.
    const resumed = resultOf<{ routine: { active: boolean; nextAt: string } }>(
      await call(f, {
        id: "p3",
        type: "routines.setActive",
        botId: f.botId,
        routineId: "r1",
        active: true,
      }),
    );
    expect(resumed.routine.active).toBe(true);
    const resumeAgain = resultOf<{ routine: { active: boolean; nextAt: string } }>(
      await call(f, {
        id: "p4",
        type: "routines.setActive",
        botId: f.botId,
        routineId: "r1",
        active: true,
      }),
    );
    expect(resumeAgain.routine.nextAt).toBe(resumed.routine.nextAt);

    // Another bot's routine id is not found, and that bot is untouched.
    const cross = errorOf(
      await call(f, {
        id: "p5",
        type: "routines.setActive",
        botId: f.botId,
        routineId: "r2",
        active: false,
      }),
    );
    expect(cross.code).toBe("not_found");
    // Routine ids restart per bot, so "r1" on the other bot is its own routine.
    const otherList = resultOf<{ routines: Array<{ id: string; name: string }> }>(
      await call(f, { id: "l1", type: "routines.list", botId: otherId }),
    );
    expect(otherList.routines.map((routine) => [routine.id, routine.name])).toEqual([
      ["r1", "Theirs"],
      ["r2", "Theirs too"],
    ]);
    // The rejected request left the other bot's r2 running.
    expect((await f.service.list(Number(otherId) as ConversationId)).map((r) => r.active)).toEqual([
      true,
      true,
    ]);
    // ...and this bot's own routine is still there.
    expect((await f.service.list(f.convId)).map((routine) => routine.name)).toEqual(["Mine"]);
  }, 90_000);

  it("runs now idempotently per clientRunId, and refuses a queued routine twice", async () => {
    const f = await makeFixture({ minIntervalMinutes: 5 });
    const created = await f.service.create(f.convId, {
      name: "Manual",
      instruction: "Do the manual thing.",
      rule: { kind: "every", minutes: 60 },
    });
    if (!created.ok) throw new Error("create failed");

    // A held human turn keeps the chat busy, so the manual run has to queue.
    await say(f, "hold");
    await waitFor(() => f.prompts.includes("hold"));

    const first = resultOf<{ runId: string; status: string }>(
      await call(f, {
        id: "r1",
        type: "routines.runNow",
        botId: f.botId,
        routineId: "r1",
        clientRunId: "client-1",
      }),
    );
    expect(first.runId).toBe("m-client-1");
    expect(first.status).toBe("queued");

    // The same key never admits a second input.
    const retry = resultOf<{ runId: string; status: string }>(
      await call(f, {
        id: "r2",
        type: "routines.runNow",
        botId: f.botId,
        routineId: "r1",
        clientRunId: "client-1",
      }),
    );
    expect(retry.runId).toBe("m-client-1");
    await waitFor(async () => (await routineSubmissions(f, "r1")).length === 1);

    // The run record is what the app reads back.
    const listed = resultOf<{ routines: Array<{ runs: Array<{ id: string; trigger: string }> }> }>(
      await call(f, { id: "l1", type: "routines.list", botId: f.botId }),
    );
    expect(listed.routines[0]!.runs.map((run) => [run.id, run.trigger])).toEqual([
      ["m-client-1", "manual"],
    ]);

    // A queued chat refuses a second manual run while one waits.
    const queued = await call(f, {
      id: "r3",
      type: "routines.runNow",
      botId: f.botId,
      routineId: "r1",
      clientRunId: "client-2",
    });
    expect(errorOf(queued).code).toBe("already_queued");
    expect(await routineSubmissions(f, "r1")).toHaveLength(1);
    expect((await routine(f, "r1")).runs.map((run) => run.id)).toEqual(["m-client-1"]);

    // Unknown routine id, and a missing clientRunId.
    expect(
      errorOf(
        await call(f, {
          id: "r4",
          type: "routines.runNow",
          botId: f.botId,
          routineId: "r9",
          clientRunId: "client-9",
        }),
      ).code,
    ).toBe("not_found");
    expect(
      errorOf(await call(f, { id: "r5", type: "routines.runNow", botId: f.botId, routineId: "r1" }))
        .code,
    ).toBe("bad_request");
  }, 90_000);

  it("deletes idempotently and leaves another bot's routine alone", async () => {
    const f = await makeFixture({ minIntervalMinutes: 5 });
    const otherRes = await f.core.handleRequest({
      id: "bot2",
      type: "bots.create",
      name: "Other Bot",
      instructions: "",
      model: "faux/faux-1",
    });
    const otherId = resultOf<{ id: string }>(otherRes).id;
    await f.service.create(Number(otherId) as ConversationId, {
      name: "Theirs",
      instruction: "Not yours.",
      rule: { kind: "every", minutes: 30 },
    });
    const created = await f.service.create(f.convId, {
      name: "Mine",
      instruction: "Say what changed.",
      rule: { kind: "every", minutes: 30 },
    });
    if (!created.ok) throw new Error("create failed");

    expect(
      resultOf<{ removed: boolean }>(
        await call(f, { id: "d1", type: "routines.delete", botId: f.botId, routineId: "r1" }),
      ),
    ).toEqual({ removed: true });
    // Deleting again — or deleting an id this bot never had — is a no-op.
    expect(
      resultOf<{ removed: boolean }>(
        await call(f, { id: "d2", type: "routines.delete", botId: f.botId, routineId: "r1" }),
      ),
    ).toEqual({ removed: false });
    expect(
      resultOf<{ removed: boolean }>(
        await call(f, { id: "d3", type: "routines.delete", botId: f.botId, routineId: "r2" }),
      ),
    ).toEqual({ removed: false });

    // The other bot's routine with the same id is untouched.
    expect(
      (await f.service.list(Number(otherId) as ConversationId)).map((routine) => routine.name),
    ).toEqual(["Theirs"]);
    expect(await f.service.list(f.convId)).toEqual([]);
  }, 90_000);

  it("validates input and reports missing bots and routines with sanitised codes", async () => {
    const f = await makeFixture({ minIntervalMinutes: 5 });
    expect(errorOf(await call(f, { id: "e1", type: "routines.list" })).code).toBe("bad_request");
    expect(errorOf(await call(f, { id: "e2", type: "routines.list", botId: 7 })).code).toBe(
      "bad_request",
    );
    expect(errorOf(await call(f, { id: "e3", type: "routines.list", botId: "999" })).code).toBe(
      "not_found",
    );
    expect(
      errorOf(
        await call(f, { id: "e4", type: "routines.setActive", botId: f.botId, routineId: "r1" }),
      ).code,
    ).toBe("bad_request");
    expect(
      errorOf(
        await call(f, {
          id: "e5",
          type: "routines.setActive",
          botId: f.botId,
          routineId: "r1",
          active: "yes",
        }),
      ).code,
    ).toBe("bad_request");
    expect(errorOf(await call(f, { id: "e6", type: "routines.delete", botId: f.botId })).code).toBe(
      "bad_request",
    );
    // A missing routines service says so rather than crashing.
    const bare = await makeFixture({ minIntervalMinutes: 5, withoutRoutines: true });
    expect(
      errorOf(await call(bare, { id: "e7", type: "routines.list", botId: bare.botId })).code,
    ).toBe("unavailable");
  }, 90_000);

  it("emits routines.changed for every change: tools, protocol commands and outcomes", async () => {
    const f = await makeFixture({ minIntervalMinutes: 0.02 });
    const created = await f.service.create(f.convId, {
      name: "Chatty",
      instruction: "Say what changed.",
      rule: { kind: "every", minutes: 0.02 },
    });
    if (!created.ok) throw new Error("create failed");

    const revisions = (): number[] =>
      f.events
        .filter(
          (event): event is Extract<ProtocolEvent, { event: "routines.changed" }> =>
            event.type === "event" && event.event === "routines.changed",
        )
        .map((event) => event.revision);

    await waitFor(() => revisions().length >= 1);
    expect(revisions()[0]).toBe(1); // create

    // A scheduled run records itself and then settles: more revisions, for this bot.
    await waitFor(async () => (await runs(f))[0]?.status === "replied");
    await waitFor(() => revisions().length >= 3);
    expect(
      f.events.some(
        (event) =>
          event.type === "event" &&
          event.event === "routines.changed" &&
          event.botId === f.botId &&
          event.revision > 1,
      ),
    ).toBe(true);

    // Protocol commands are measured on a routine that never fires on its own,
    // so only the command's own commit can produce the notification.
    const quiet = await makeFixture({ minIntervalMinutes: 5 });
    const quietCreated = await quiet.service.create(quiet.convId, {
      name: "Quiet",
      instruction: "Say what changed.",
      rule: { kind: "every", minutes: 5 },
    });
    if (!quietCreated.ok) throw new Error("create failed");
    const quietRevisions = (): number[] =>
      quiet.events
        .filter(
          (event): event is Extract<ProtocolEvent, { event: "routines.changed" }> =>
            event.type === "event" && event.event === "routines.changed",
        )
        .map((event) => event.revision);
    await waitFor(() => quietRevisions().length >= 1);
    const before = quietRevisions().length;
    const paused = await call(quiet, {
      id: "p1",
      type: "routines.setActive",
      botId: quiet.botId,
      routineId: "r1",
      active: false,
    });
    expect(paused).toMatchObject({ type: "result" });
    await waitFor(() => quietRevisions().length > before);
    expect(quietRevisions()).toHaveLength(before + 1);
    // ...and so is a delete.
    const deleted = await call(quiet, {
      id: "d1",
      type: "routines.delete",
      botId: quiet.botId,
      routineId: "r1",
    });
    expect(deleted).toMatchObject({ type: "result" });
    await waitFor(() => quietRevisions().length > before + 1);
    expect(quietRevisions().length).toBeGreaterThanOrEqual(before + 2);

    // Revisions only ever increase, and no other bot is reported.
    const all = revisions();
    expect([...all].sort((a, b) => a - b)).toEqual(all);
    expect(
      f.events.every(
        (event) =>
          event.type !== "event" || event.event !== "routines.changed" || event.botId === f.botId,
      ),
    ).toBe(true);
  }, 90_000);
});

// ─── Lifecycle recovery ───────────────────────────────────────────────────────

/** A seam that fails its first call, as a withdrawal that hits a storage error. */
function failOnce(): () => void {
  let failed = false;
  return () => {
    if (failed) return;
    failed = true;
    throw new Error("storage hiccup");
  };
}

describe("a retry after a failed withdrawal", () => {
  async function queuedRoutine(seams: RoutineSeams): Promise<Fixture> {
    // A queued manual run, on an hourly routine: no next-slot sweep can expire
    // the input while the test runs (the clock never advances).
    const f = await makeFixture({ minIntervalMinutes: 5, seams });
    await f.service.create(f.convId, {
      name: "Fenced",
      instruction: "Do it.",
      rule: { kind: "every", minutes: 60 },
    });
    await say(f, "hold");
    await waitFor(() => f.prompts.includes("hold"));
    await f.service.runNow(f.convId, "r1", "c1");
    await waitFor(async () =>
      (await routineSubmissions(f, "r1")).some((item) => item.status === "queued"),
    );
    return f;
  }

  it("finishes the recorded cancellation when pause is retried", async () => {
    const f = await queuedRoutine({ beforeWithdrawal: failOnce() });

    await expect(f.service.pause(f.convId, "r1")).rejects.toThrow("storage hiccup");
    const fenced = await routine(f, "r1");
    expect(fenced.active).toBe(false);
    expect(fenced.cancelling).not.toBeNull();
    expect((await routineSubmissions(f, "r1"))[0]).toMatchObject({ status: "queued" });

    expect(await f.service.pause(f.convId, "r1")).toMatchObject({ ok: true });
    expect((await routineSubmissions(f, "r1"))[0]).toMatchObject({ status: "unanswered" });
    const after = await routine(f, "r1");
    expect(after.cancelling).toBeNull();
    expect(after.runs[0]).toMatchObject({ status: "missed", reason: "paused" });

    // With nothing pending, pausing again stays a no-op.
    expect(await f.service.pause(f.convId, "r1")).toMatchObject({ ok: true });
  }, 60_000);

  it("finishes the recorded cancellation before Resume creates a replacement runner", async () => {
    const f = await queuedRoutine({ beforeWithdrawal: failOnce() });

    await expect(f.service.pause(f.convId, "r1")).rejects.toThrow("storage hiccup");
    expect((await routine(f, "r1")).cancelling).not.toBeNull();

    const resumed = await f.service.resume(f.convId, "r1");
    expect(resumed).toMatchObject({ ok: true });
    expect((await routineSubmissions(f, "r1"))[0]).toMatchObject({ status: "unanswered" });
    const after = await routine(f, "r1");
    expect(after.cancelling).toBeNull();
    expect(after.runs[0]).toMatchObject({ status: "missed", reason: "paused" });
    expect(after.active).toBe(true);
    expect(after.taskId).not.toBe(0);
  }, 60_000);

  it("resumes the fenced delete when remove is retried", async () => {
    const f = await queuedRoutine({ beforeWithdrawal: failOnce() });

    await expect(f.service.remove(f.convId, "r1")).rejects.toThrow("storage hiccup");
    expect((await routine(f, "r1")).deleting).toBe(true);

    expect(await f.service.remove(f.convId, "r1")).toEqual({ ok: true, value: { removed: true } });
    expect((await readDoc(f))?.routines["r1"]).toBeUndefined();
    expect((await routineSubmissions(f, "r1"))[0]).toMatchObject({ status: "unanswered" });

    // Absent now: nothing to remove.
    expect(await f.service.remove(f.convId, "r1")).toEqual({ ok: true, value: { removed: false } });
  }, 60_000);
});

describe("Run Now admission", () => {
  it("arms the expiry sweep even when the bookkeeping after admission fails", async () => {
    const f = await makeFixture({
      minIntervalMinutes: 5,
      reconcileIntervalMs: 200,
      seams: { afterManualSubmit: failOnce() },
    });
    await f.service.create(f.convId, {
      name: "Paused later",
      instruction: "Do it.",
      rule: { kind: "every", minutes: 60 },
    });
    await f.service.pause(f.convId, "r1");
    await say(f, "hold");
    await waitFor(() => f.prompts.includes("hold"));

    await expect(f.service.runNow(f.convId, "r1", "c1")).rejects.toThrow("storage hiccup");
    expect((await routineSubmissions(f, "r1"))[0]).toMatchObject({ status: "queued" });

    // No runner exists to re-decide it: only the sweep can expire the input.
    f.clock.advance(61 * 60_000);
    await waitFor(
      async () => (await routineSubmissions(f, "r1"))[0]?.status === "unanswered",
      10_000,
    );
    await waitForRun(f, "m-c1", "missed");
    expect(await routineSubmissions(f, "r1")).toHaveLength(1);
  }, 60_000);

  it("ignores a placed or done continue that carries a run's request id", async () => {
    const f = await makeFixture({ minIntervalMinutes: 5 });
    await f.service.create(f.convId, {
      name: "Manual later",
      instruction: "Do it.",
      rule: { kind: "every", minutes: 60 },
    });
    await f.service.pause(f.convId, "r1");
    await say(f, "hold");
    await waitFor(() => f.prompts.includes("hold"));
    await f.service.runNow(f.convId, "r1", "c-cont");
    const [submission] = await routineSubmissions(f, "r1");
    expect(submission).toMatchObject({ status: "queued" });
    expect((await routine(f, "r1")).runs[0]).toMatchObject({ status: "queued" });

    // A continue has no input entry: neither a placement nor a settlement of the run.
    for (const status of ["placed", "done"] as const) {
      await f.service.noteSubmission(f.convId, {
        id: 9_000,
        conversationId: f.convId,
        type: "continue",
        status,
        requestId: submission!.requestId,
        ...(status === "done" ? { answer: 1 } : {}),
      } as never);
    }
    expect((await routine(f, "r1")).runs[0]).toMatchObject({ status: "queued" });
  }, 60_000);

  it("retries arming the expiry sweep when the arming read itself fails", async () => {
    let failNext = false;
    const f = await makeFixture({
      minIntervalMinutes: 5,
      reconcileIntervalMs: 100,
      seams: {
        afterManualSubmit: () => {
          failNext = true;
        },
      },
    });
    await f.service.create(f.convId, {
      name: "Paused later",
      instruction: "Do it.",
      rule: { kind: "every", minutes: 60 },
    });
    await f.service.pause(f.convId, "r1");
    await say(f, "hold");
    await waitFor(() => f.prompts.includes("hold"));

    const snapshot = f.harness.snapshot.bind(f.harness);
    let failures = 0;
    vi.spyOn(f.harness, "snapshot").mockImplementation(((...args: Parameters<typeof snapshot>) => {
      if (failNext) {
        failNext = false;
        failures += 1;
        return Promise.reject(new Error("storage hiccup"));
      }
      return snapshot(...args);
    }) as typeof snapshot);

    expect(await f.service.runNow(f.convId, "r1", "c1")).toMatchObject({ ok: true });
    expect(failures).toBe(1);

    f.clock.advance(61 * 60_000);
    await waitFor(
      async () => (await routineSubmissions(f, "r1"))[0]?.status === "unanswered",
      10_000,
    );
    await waitForRun(f, "m-c1", "missed");
  }, 60_000);

  it("replays a known client run id after the routine is done", async () => {
    const f = await makeFixture({ minIntervalMinutes: 0.02 });
    const created = await f.service.create(f.convId, {
      name: "One off",
      instruction: "Say it once.",
      rule: { kind: "once", at: f.clock.now() + 2_500 },
    });
    if (!created.ok) throw new Error("create failed");
    expect(await f.service.runNow(f.convId, "r1", "c1")).toMatchObject({ ok: true });
    await waitForRun(f, "m-c1", "replied");
    await waitFor(async () => (await routine(f, "r1")).done);

    expect(await f.service.runNow(f.convId, "r1", "c1")).toMatchObject({
      ok: true,
      value: { runId: "m-c1", status: "done" },
    });
    expect(await f.service.runNow(f.convId, "r1", "c2")).toMatchObject({
      ok: false,
      code: "done",
    });
  }, 60_000);

  it("reports a placed Run Now that failed as done, not missed, on replay", async () => {
    const f = await makeFixture({
      minIntervalMinutes: 5,
      settings: { retry: { enabled: false } },
      reply: (context) => {
        const last = lastModelMessage(context);
        return last !== undefined && msgText(last).startsWith(ROUTINE_MARKER)
          ? fauxAssistantMessage(fauxText(""), { stopReason: "error", errorMessage: "boom" })
          : undefined;
      },
    });
    await f.service.create(f.convId, {
      name: "Broken",
      instruction: "Do it.",
      rule: { kind: "every", minutes: 60 },
    });
    await f.service.runNow(f.convId, "r1", "c1");
    await waitForRun(f, "m-c1", "failed");

    expect(await f.service.runNow(f.convId, "r1", "c1")).toMatchObject({
      ok: true,
      value: { status: "done" },
    });
  }, 60_000);
});

describe("the sweep's final rebuild", () => {
  it("retries when re-arming after an expiry fails, so the next deadline still fires", async () => {
    const graceMs = 1_000;
    const f = await makeFixture({ minIntervalMinutes: 5, graceMs, reconcileIntervalMs: 50 });
    for (const name of ["First", "Second"]) {
      await f.service.create(f.convId, {
        name,
        instruction: "Do it.",
        rule: { kind: "every", minutes: 60 },
      });
    }
    await f.service.pause(f.convId, "r1");
    await f.service.pause(f.convId, "r2");
    await say(f, "hold");
    await waitFor(() => f.prompts.includes("hold"));

    await f.service.runNow(f.convId, "r1", "c1");
    f.clock.advance(600);
    await f.service.runNow(f.convId, "r2", "c2");

    // The sweep that withdraws the first run fails to re-arm for the second.
    // Nothing in the test reads a snapshot until the failure happened, so the
    // first snapshot after the withdrawal is the sweep's own final rebuild
    // (its commits read through the transaction, not through snapshot()).
    let withdrawn = false;
    const rebuildFailed = makeGate();
    const abort = f.harness.abortSubmission.bind(f.harness);
    const snapshot = f.harness.snapshot.bind(f.harness);
    vi.spyOn(f.harness, "abortSubmission").mockImplementation(async (...args) => {
      const result = await abort(...args);
      withdrawn = true;
      return result;
    });
    vi.spyOn(f.harness, "snapshot").mockImplementation(((...args: Parameters<typeof snapshot>) => {
      if (withdrawn && !rebuildFailed.released) {
        rebuildFailed.release();
        return Promise.reject(new Error("storage hiccup"));
      }
      return snapshot(...args);
    }) as typeof snapshot);

    f.clock.advance(graceMs - 600 + 100); // only the first run is past its deadline
    await within(rebuildFailed.promise, "the sweep's final rebuild");
    await waitForRun(f, "m-c1", "missed");

    f.clock.advance(graceMs);
    await waitFor(async () => (await routine(f, "r2")).runs[0]?.status === "missed");
    expect((await routine(f, "r2")).runs[0]).toMatchObject({ reason: "queued_expired" });
  }, 60_000);
});

describe("the next-slot cutoff", () => {
  it("expires a queued scheduled run at the next slot, not the grace window", async () => {
    const f = await makeFixture({ minIntervalMinutes: 0.02, reconcileIntervalMs: 200 });
    await f.service.create(f.convId, {
      name: "Cutoff",
      instruction: "Do it.",
      rule: { kind: "every", minutes: 0.02 },
    });
    await say(f, "hold");
    await waitFor(async () => (await routine(f, "r1")).outstanding !== null);

    const first = (await routine(f, "r1")).outstanding!;
    expect(first.expiresAt).toBeLessThanOrEqual(first.scheduledAt + 1_200);

    // The sweep withdraws it at that cutoff, so it can never start afterwards.
    const requestId = first.requestId;
    await waitFor(async () =>
      (await routineSubmissions(f, "r1")).some(
        (item) => item.requestId === requestId && item.status === "unanswered",
      ),
    );
    f.release();
    await sleep(300);
    const submission = (await routineSubmissions(f, "r1")).find(
      (item) => item.requestId === requestId,
    );
    expect(submission).toMatchObject({ status: "unanswered" });
    expect((await runs(f)).find((run) => run.id === first.runId)).toMatchObject({
      status: "missed",
      reason: "queued_expired",
    });
  }, 60_000);

  it("records a replayed dispatch that is out of its window as missed, not run", async () => {
    let advanced = false;
    const f = await makeFixture({
      minIntervalMinutes: 0.02,
      seams: {
        // The payload is durable and not yet admitted; time passes before it is.
        beforeDispatchSubmit: () => {
          if (advanced) return;
          advanced = true;
          f.clock.advance(2 * 60 * 60_000);
        },
      },
    });
    const created = await f.service.create(f.convId, {
      name: "Late replay",
      instruction: "Do it.",
      rule: { kind: "every", minutes: 0.02 },
    });
    if (!created.ok) throw new Error("create failed");

    await waitForRun(f, `s-${created.value.nextAt}`, "missed");
    const run = (await runs(f))[0]!;
    expect(run).toMatchObject({ reason: "late" });
    expect((await routine(f, "r1")).outstanding).toBeNull();
    expect(
      (await routineSubmissions(f, "r1")).filter((item) => item.requestId === run.requestId),
    ).toHaveLength(0);
    expect((await routine(f, "r1")).nextAt).toBeGreaterThan(f.clock.now());
  }, 60_000);
});

describe("the queued-run sweep", () => {
  it("retries after one failed sweep", async () => {
    const f = await makeFixture({ minIntervalMinutes: 5, reconcileIntervalMs: 200 });
    await f.service.create(f.convId, {
      name: "Paused later",
      instruction: "Do it.",
      rule: { kind: "every", minutes: 60 },
    });
    await f.service.pause(f.convId, "r1");
    await say(f, "hold");
    await waitFor(() => f.prompts.includes("hold"));
    await f.service.runNow(f.convId, "r1", "c1");

    const failing = vi
      .spyOn(f.harness, "snapshot")
      .mockRejectedValueOnce(new Error("storage hiccup"));
    f.clock.advance(61 * 60_000);
    await waitFor(
      async () => (await routineSubmissions(f, "r1"))[0]?.status === "unanswered",
      10_000,
    );
    expect(failing).toHaveBeenCalled();
    failing.mockRestore();
  }, 60_000);
});

describe("update and resume edge cases", () => {
  it("keeps an overdue slot the old runner never decided when only renamed", async () => {
    const entered = makeGate();
    const hold = makeGate();
    const f = await makeFixture({
      minIntervalMinutes: 0.02,
      seams: {
        beforeWake: async () => {
          entered.release();
          await hold.promise;
        },
      },
    });
    const created = await f.service.create(f.convId, {
      name: "Waking",
      instruction: "Do it.",
      rule: { kind: "every", minutes: 0.02 },
    });
    if (!created.ok) throw new Error("create failed");
    try {
      await within(entered.promise, "wake seam");
      const before = await routine(f, "r1");

      const rename = f.service.update(f.convId, "r1", { name: "Renamed" });
      // The fence is committed once the revision moved and a replacement task
      // exists; only then may the old runner finish its wake.
      await waitFor(async () => {
        const current = await routine(f, "r1");
        return current.revision > before.revision && current.taskId !== before.taskId;
      });
      hold.release();
      expect(await within(rename, "rename")).toMatchObject({ ok: true });

      // The replacement runner decides the slot (run or missed) instead of losing it.
      await waitFor(async () =>
        (await runs(f)).some((run) => run.id === `s-${created.value.nextAt}`),
      );
    } finally {
      hold.release();
    }
  }, 60_000);

  it("reports a paused one-off whose time passed as done when resumed", async () => {
    const f = await makeFixture({ minIntervalMinutes: 0.02 });
    await f.service.create(f.convId, {
      name: "Expired",
      instruction: "Do it.",
      rule: { kind: "once", at: f.clock.now() + 10 * 60_000 },
    });
    await f.service.pause(f.convId, "r1");
    f.clock.advance(11 * 60_000);

    expect(await f.service.resume(f.convId, "r1")).toMatchObject({ ok: false, code: "done" });
    expect((await routine(f, "r1")).done).toBe(true);
  }, 60_000);
});

// ─── A faulted runner pauses its routine visibly ─────────────────────────────

describe("a routine whose runner faulted", () => {
  it("is paused with a visible reason on restart, and resume starts a new runner", async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), "hydra-routines-"));
    _tmpDirs.push(tmpDir);
    const dbPath = join(tmpDir, "harness.sqlite");

    let boom = true;
    const first = await makeFixture({
      storage: await openNodeSqliteStorage(dbPath),
      seams: {
        beforeWake: async () => {
          if (boom) throw new Error("wake failed");
        },
      },
    });
    const created = await first.service.create(first.convId, {
      name: "Doomed",
      instruction: "Never runs.",
      rule: { kind: "every", minutes: 0.02 },
    });
    if (!created.ok) throw new Error("create failed");
    const taskId = (await routine(first, "r1")).taskId;
    // The wake phase throws, so pi-durable ends the runner faulted.
    await waitFor(async () => {
      const task = await first.harness.getTask(taskId as never, ctx);
      return task?.state.status === "terminal" && task.state.outcome.status === "faulted";
    });
    expect((await routine(first, "r1")).active).toBe(true);

    // Live: the harness's fault report pauses it, with the reason on the wire.
    first.service.onTaskFaulted({
      kind: "hydra.routine",
      conversationId: first.convId,
    });
    await waitFor(async () => !(await routine(first, "r1")).active);
    expect((await routine(first, "r1")).pausedReason).toBe("faulted");
    const listed = await call(first, { id: "l", type: "routines.list", botId: first.botId });
    const info = (listed as unknown as { result: { routines: Array<{ pausedReason?: string }> } })
      .result.routines[0]!;
    expect(info.pausedReason).toBe("faulted");

    // Nothing restarts it: after a restart it is still paused and has no runner.
    boom = false;
    await first.core.close();
    first.service.stop();
    await first.harness.close(ctx);
    const second = await makeFixture({
      storage: await openNodeSqliteStorage(dbPath),
      botId: first.botId,
    });
    await sleep(1500);
    const paused = await routine(second, "r1");
    expect(paused).toMatchObject({ active: false, taskId: 0, pausedReason: "faulted", runs: [] });

    expect(await second.service.resume(second.convId, "r1")).toMatchObject({ ok: true });
    const resumed = await routine(second, "r1");
    expect(resumed.active).toBe(true);
    expect(resumed.pausedReason).toBeUndefined();
    expect(resumed.taskId).not.toBe(taskId);
  }, 60_000);

  it("is paused by startup recovery when the fault happened while the daemon was down", async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), "hydra-routines-"));
    _tmpDirs.push(tmpDir);
    const dbPath = join(tmpDir, "harness.sqlite");

    const first = await makeFixture({
      storage: await openNodeSqliteStorage(dbPath),
      seams: {
        beforeWake: async () => {
          throw new Error("wake failed");
        },
      },
    });
    await first.service.create(first.convId, {
      name: "Doomed",
      instruction: "Never runs.",
      rule: { kind: "every", minutes: 0.02 },
    });
    const taskId = (await routine(first, "r1")).taskId;
    await waitFor(async () => {
      const task = await first.harness.getTask(taskId as never, ctx);
      return task?.state.status === "terminal" && task.state.outcome.status === "faulted";
    });
    await first.core.close();
    first.service.stop();
    await first.harness.close(ctx);

    const second = await makeFixture({
      storage: await openNodeSqliteStorage(dbPath),
      botId: first.botId,
    });
    expect(await routine(second, "r1")).toMatchObject({
      active: false,
      taskId: 0,
      pausedReason: "faulted",
    });
  }, 60_000);

  async function faultedNotYetPaused() {
    const tmpDir = await mkdtemp(join(tmpdir(), "hydra-routines-"));
    _tmpDirs.push(tmpDir);
    const state = { boom: true };
    const fx = await makeFixture({
      storage: await openNodeSqliteStorage(join(tmpDir, "harness.sqlite")),
      seams: {
        beforeWake: async () => {
          if (state.boom) throw new Error("wake failed");
        },
      },
    });
    const created = await fx.service.create(fx.convId, {
      name: "Doomed",
      instruction: "Never runs.",
      rule: { kind: "every", minutes: 0.02 },
    });
    if (!created.ok) throw new Error("create failed");
    const taskId = (await routine(fx, "r1")).taskId;
    await waitFor(async () => {
      const task = await fx.harness.getTask(taskId as never, ctx);
      return task?.state.status === "terminal" && task.state.outcome.status === "faulted";
    });
    state.boom = false;
    // `onTaskFaulted` is fire-and-forget.  Its handler takes the bot's lifecycle queue
    // synchronously, so a reconcile queued right after it finishes only once the handler has.
    const report = (): Promise<void> => {
      fx.service.onTaskFaulted({ kind: "hydra.routine", conversationId: fx.convId });
      return fx.service.reconcile(fx.convId);
    };
    return { fx, taskId, report };
  }

  it("resumes a faulted runner that was not yet paused, whatever the order", async () => {
    // Fault report after the resume.
    const a = await faultedNotYetPaused();
    expect(await a.fx.service.resume(a.fx.convId, "r1")).toMatchObject({ ok: true });
    await a.report();
    const afterA = await routine(a.fx, "r1");
    expect(afterA).toMatchObject({ active: true });
    expect(afterA.taskId).not.toBe(a.taskId);
    expect(afterA.pausedReason).toBeUndefined();

    // Fault report racing the resume.
    const b = await faultedNotYetPaused();
    const reported = b.report();
    expect(await b.fx.service.resume(b.fx.convId, "r1")).toMatchObject({ ok: true });
    await reported;
    const afterB = await routine(b.fx, "r1");
    expect(afterB).toMatchObject({ active: true });
    expect(afterB.taskId).not.toBe(b.taskId);
    expect(afterB.pausedReason).toBeUndefined();
  }, 60_000);

  it("resume cancels what a faulted runner left outstanding", async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), "hydra-routines-"));
    _tmpDirs.push(tmpDir);
    const withdrawn: string[] = [];
    const fx = await makeFixture({
      storage: await openNodeSqliteStorage(join(tmpDir, "harness.sqlite")),
      seams: {
        beforeWake: async () => {
          throw new Error("wake failed");
        },
        beforeWithdrawal: async ({ routineId }) => void withdrawn.push(routineId),
      },
    });
    await say(fx, "hold");
    await waitFor(() => fx.prompts.includes("hold"));
    await fx.service.create(fx.convId, {
      name: "Doomed",
      instruction: "Never runs.",
      rule: { kind: "every", minutes: 0.02 },
    });
    await fx.service.runNow(fx.convId, "r1", "c1");
    await waitFor(async () =>
      (await routineSubmissions(fx, "r1")).some((item) => item.status === "queued"),
    );
    const taskId = (await routine(fx, "r1")).taskId;
    await waitFor(async () => {
      const task = await fx.harness.getTask(taskId as never, ctx);
      return task?.state.status === "terminal" && task.state.outcome.status === "faulted";
    });

    expect(await fx.service.resume(fx.convId, "r1")).toMatchObject({ ok: true });
    expect(withdrawn).toEqual(["r1"]);
    const after = await routine(fx, "r1");
    expect(after).toMatchObject({ active: true, cancelling: null });
    expect(after.taskId).not.toBe(taskId);
    expect((await routineSubmissions(fx, "r1"))[0]).toMatchObject({ status: "unanswered" });
  }, 60_000);

  it("keeps an edited faulted routine paused until an explicit resume", async () => {
    const a = await faultedNotYetPaused();
    expect(await a.fx.service.update(a.fx.convId, "r1", { name: "Renamed" })).toMatchObject({
      ok: true,
    });
    a.report();
    await sleep(300);
    expect(await routine(a.fx, "r1")).toMatchObject({
      name: "Renamed",
      active: false,
      taskId: 0,
      pausedReason: "faulted",
    });
    expect(await a.fx.service.resume(a.fx.convId, "r1")).toMatchObject({ ok: true });
    const resumed = await routine(a.fx, "r1");
    expect(resumed.active).toBe(true);
    expect(resumed.pausedReason).toBeUndefined();

    const b = await faultedNotYetPaused();
    b.report();
    await b.fx.service.update(b.fx.convId, "r1", { name: "Renamed" });
    await sleep(300);
    expect(await routine(b.fx, "r1")).toMatchObject({
      active: false,
      taskId: 0,
      pausedReason: "faulted",
    });
  }, 60_000);

  /** A harness whose next commit first waits for the runner to fault. */
  async function faultBeforeCommit() {
    const tmpDir = await mkdtemp(join(tmpdir(), "hydra-routines-"));
    _tmpDirs.push(tmpDir);
    const state = { boom: false };
    const fx = await makeFixture({
      storage: await openNodeSqliteStorage(join(tmpDir, "harness.sqlite")),
      seams: {
        beforeWake: async () => {
          if (state.boom) throw new Error("wake failed");
        },
      },
    });
    await fx.service.create(fx.convId, {
      name: "Doomed",
      instruction: "Never runs.",
      rule: { kind: "every", minutes: 0.02 },
    });
    const taskId = (await routine(fx, "r1")).taskId;
    const commit = fx.harness.commit.bind(fx.harness);
    let armed = true;
    (fx.harness as { commit: unknown }).commit = async (...args: Parameters<typeof commit>) => {
      if (armed) {
        armed = false;
        state.boom = true;
        await waitFor(async () => {
          const task = await fx.harness.getTask(taskId as never, ctx);
          return task?.state.status === "terminal" && task.state.outcome.status === "faulted";
        });
        state.boom = false;
      }
      return commit(...args);
    };
    return { fx, taskId };
  }

  it("resume sees a fault committed after the routine was looked up", async () => {
    const { fx, taskId } = await faultBeforeCommit();
    expect(await fx.service.resume(fx.convId, "r1")).toMatchObject({ ok: true });
    const after = await routine(fx, "r1");
    expect(after.active).toBe(true);
    expect(after.taskId).not.toBe(taskId);
  }, 60_000);

  it("an edit sees a fault committed after the routine was looked up", async () => {
    const { fx } = await faultBeforeCommit();
    expect(await fx.service.update(fx.convId, "r1", { name: "Renamed" })).toMatchObject({
      ok: true,
    });
    expect(await routine(fx, "r1")).toMatchObject({
      active: false,
      taskId: 0,
      pausedReason: "faulted",
    });
  }, 60_000);
});
