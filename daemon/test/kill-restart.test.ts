/**
 * kill-restart.test.ts – a real process death, then a reopen.
 *
 * A child process (helpers/kill-child.ts, bundled with esbuild) opens a SQLite
 * harness like the daemon, reaches a chosen point and is SIGKILLed there: no
 * close, no cleanup.  The test then reopens the same database the way the daemon
 * starts (recover, then resume) and checks that nothing runs twice: no early
 * fire, no duplicate dispatch, no repeated CI warning, and that a model turn cut
 * off mid-generation is redone rather than its partial being taken as the answer.
 * A close/reopen alone could not show any of this.
 */

import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { build } from "esbuild";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { Harness, createRegistry } from "@earendil-works/pi-durable";
import type { ConversationId, Storage } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { TEST_BOT_MODEL, createTestModels } from "../src/models.js";
import { DaemonCore } from "../src/daemon-core.js";
import type { ProtocolEvent } from "../src/protocol.js";
import { createCiWatchExtension } from "../src/ci-watch.js";
import type { RunGh } from "../src/ci-watch.js";
import { RoutinesDoc, createRoutinesExtension } from "../src/routines.js";
import type { RoutineService } from "../src/routines.js";
import { ciGh } from "./helpers/kill-gh.js";

const ctx = BACKGROUND_CONTEXT;
// A directory per suite run, so parallel runs never share or delete a bundle.
let CHILD_OUT = "";
let CHILD = "";

beforeAll(async () => {
  CHILD_OUT = await mkdtemp(join(import.meta.dirname, "..", "node_modules", ".hydra-kill-child-"));
  CHILD = join(CHILD_OUT, "kill-child.mjs");
  await build({
    entryPoints: [join(import.meta.dirname, "helpers", "kill-child.ts")],
    outfile: CHILD,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    packages: "external",
    logLevel: "silent",
  });
}, 60_000);

const dirs: string[] = [];
const closers: Array<() => Promise<void>> = [];
afterAll(async () => {
  for (const close of closers.splice(0)) await close().catch(() => undefined);
  for (const dir of dirs) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  await rm(CHILD_OUT, { recursive: true, force: true }).catch(() => undefined);
});

/** Run the child until it prints `marker`, then SIGKILL it. Returns the bot id. */
async function killAt(dbPath: string, mode: string, marker: string): Promise<ConversationId> {
  const child = spawn(process.execPath, [CHILD, dbPath, mode], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  let err = "";
  child.stderr.on("data", (chunk: Buffer) => (err += chunk.toString()));
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`child never reached ${marker}: ${err}`)),
        30_000,
      );
      child.stdout.on("data", (chunk: Buffer) => {
        out += chunk.toString();
        if (out.includes(`${marker}\n`)) {
          clearTimeout(timer);
          resolve();
        }
      });
      child.once("exit", () => reject(new Error(`child exited early: ${err}`)));
    });
  } finally {
    child.kill("SIGKILL");
    await exited;
  }
  const bot = /BOT (\d+)/.exec(out);
  if (!bot) throw new Error("child never reported its bot");
  return Number(bot[1]) as ConversationId;
}

interface Reopened {
  harness: Harness;
  storage: Storage;
  service: RoutineService;
  gh: { calls: number };
  events: ProtocolEvent[];
  core: DaemonCore;
  close: () => Promise<void>;
}

/** Open like the daemon: a `DaemonCore` start (recover, attach watchers, resume). */
async function reopen(dbPath: string, convId: ConversationId): Promise<Reopened> {
  const { models, faux } = await createTestModels();
  const { fauxAssistantMessage, fauxText } = await import("@earendil-works/pi-ai/providers/faux");
  faux.setResponses(
    Array.from({ length: 50 }, () => () => fauxAssistantMessage(fauxText("noted"))),
  );
  const gh = { calls: 0 };
  const countingGh: RunGh = async (args) => {
    if (args[0] !== "auth") gh.calls += 1;
    return ciGh(args);
  };
  const routines = createRoutinesExtension({ minIntervalMinutes: 0.02 });
  const ci = createCiWatchExtension({ pollMs: 60_000, runGh: countingGh });
  const registry = createRegistry();
  registry.install(routines.extension);
  registry.install(ci.extension);
  const storage = await openNodeSqliteStorage(dbPath);
  const harness = await Harness.open(storage, { models, registry }, ctx);
  routines.service.setHarness(harness);
  ci.setHarness(harness);
  const events: ProtocolEvent[] = [];
  const core = new DaemonCore(
    harness,
    models,
    (event) => events.push(event),
    ctx,
    undefined,
    undefined,
    ["watch_ci"],
    undefined,
    false,
    undefined,
    routines.service,
    TEST_BOT_MODEL,
    undefined,
    false,
  );
  await core.start();
  void convId;
  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    await core.close();
    routines.service.stop();
    await harness.close(ctx);
  };
  closers.push(close);
  return { harness, storage, service: routines.service, gh, events, core, close };
}

async function requestIds(r: Reopened, convId: ConversationId): Promise<string[]> {
  const page = await r.storage.scanSubmissions({ conversationId: convId }, 100, undefined, ctx);
  return page.items.map((item) => item.requestId ?? "");
}

/** The routine runs, after bringing their records up to date with their submissions
 * (the daemon's bot watcher does this live; this test has no watcher). */
async function runs(r: Reopened, convId: ConversationId): Promise<string[]> {
  await r.service.reconcile(convId);
  const doc = await r.harness.snapshot(RoutinesDoc, convId, ctx);
  return Object.values(doc?.routines ?? {}).flatMap((routine) =>
    routine.runs.map((run) => `${routine.id}/${run.id}:${run.status}`),
  );
}

async function waitFor(cond: () => Promise<boolean>, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await cond())) {
    if (Date.now() > deadline) throw new Error("waitFor timeout");
    await new Promise<void>((r) => setTimeout(r, 50));
  }
}

async function newDb(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "hydra-kill-"));
  dirs.push(dir);
  return join(dir, "harness.sqlite");
}

const isCiWarning = (id: string): boolean => /^hydra-ci-\d+-\d+$/.test(id);

describe("a process killed and reopened", () => {
  it("mid-sleep: neither the routine nor the CI watch fires early or twice", async () => {
    const dbPath = await newDb();
    const convId = await killAt(dbPath, "sleep", "READY");

    const first = await reopen(dbPath, convId);
    await new Promise<void>((r) => setTimeout(r, 1500));
    expect(await runs(first, convId)).toEqual([]);
    expect(first.gh.calls).toBe(0);
    const ids = await requestIds(first, convId);
    // The baseline warning the child already sent is the only one: `-1`, once.
    expect(ids.filter(isCiWarning)).toHaveLength(1);
    expect(ids.filter((id) => id.startsWith("hydra-routine-"))).toEqual([]);
    await first.close();

    const second = await reopen(dbPath, convId);
    await new Promise<void>((r) => setTimeout(r, 1000));
    expect(await runs(second, convId)).toEqual([]);
    expect(second.gh.calls).toBe(0);
    expect((await requestIds(second, convId)).filter(isCiWarning)).toHaveLength(1);
  }, 60_000);

  /** The bot's `message.completed` events, as their JSON text. */
  const completions = (r: Reopened, convId: ConversationId): string[] =>
    r.events
      .filter((e) => e.event === "message.completed" && e.botId === String(convId))
      .map((e) => JSON.stringify(e));

  /** The durable assistant entries' text, and the text `bots.history` returns. */
  async function durableVersusHistory(r: Reopened, convId: ConversationId) {
    const entries: string[] = [];
    let cursor: unknown;
    do {
      const page = await r.storage.scanEntries(
        { conversationId: convId },
        100,
        cursor as never,
        ctx,
      );
      for (const entry of page.items) {
        if (entry.kind === "pi.assistant") entries.push(JSON.stringify(entry));
      }
      cursor = page.next;
    } while (cursor !== undefined);
    const history = await r.core.handleRequest({
      id: "h",
      type: "bots.history",
      botId: String(convId),
    });
    return { entries, history: JSON.stringify(history) };
  }

  async function settles(r: Reopened, convId: ConversationId): Promise<void> {
    await waitFor(async () => (await runs(r, convId)).some((x) => x.endsWith(":replied")));
    // The reply is announced by the watcher, not by the reconcile that polled the run.
    await waitFor(async () => completions(r, convId).length > 0);
  }

  for (const mode of ["dispatch", "generation"] as const) {
    it(`killed ${mode === "dispatch" ? "after the dispatch submit" : "mid-generation with a stored partial"}: one input, one final answer, no repeat`, async () => {
      const dbPath = await newDb();
      const convId = await killAt(dbPath, mode, mode === "dispatch" ? "DISPATCH" : "GENERATING");

      const first = await reopen(dbPath, convId);
      await settles(first, convId);
      const routineInputs = (await requestIds(first, convId)).filter((id) =>
        id.startsWith("hydra-routine-r1-"),
      );
      expect(routineInputs).toHaveLength(1);
      expect(await runs(first, convId)).toHaveLength(1);
      // One final answer for the input; the killed partial is never completed.
      const done = completions(first, convId);
      expect(done).toHaveLength(1);
      expect(done[0]).toContain("noted");
      for (const text of done) expect(text).not.toContain("partial");
      if (mode === "generation") {
        // The kill came after the partial was stored: recovery kept it as an
        // aborted durable entry, which neither history nor an event shows.
        const { entries, history } = await durableVersusHistory(first, convId);
        const aborted = entries
          .map((entry) => JSON.parse(entry) as { model?: Array<{ stopReason?: string }> })
          .filter((entry) => JSON.stringify(entry).includes("partial0"));
        expect(aborted).toHaveLength(1);
        expect(aborted[0]?.model?.[0]?.stopReason).toBe("aborted");
        expect(entries.some((entry) => entry.includes("noted"))).toBe(true);
        expect(history).not.toContain("partial0");
        expect(history).toContain("noted");
      }
      await first.close();

      const second = await reopen(dbPath, convId);
      await new Promise<void>((r) => setTimeout(r, 1000));
      expect(
        (await requestIds(second, convId)).filter((id) => id.startsWith("hydra-routine-r1-")),
      ).toEqual(routineInputs);
      expect(await runs(second, convId)).toHaveLength(1);
      expect(completions(second, convId)).toEqual([]);
    }, 60_000);
  }
});
