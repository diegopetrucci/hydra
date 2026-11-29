/**
 * fixture-1.2.test.ts — the committed pi 1.2.0 data fixture still opens and reads.
 *
 * `test/fixtures/pi-1.2/harness.sqlite` was written by pi-durable 1.2.0 (see
 * make-1.2-fixture.ts, which says how to regenerate it).  The test copies it to a
 * temp dir, opens it without resuming scheduling — so nothing fires — and checks
 * that the durable state the daemon depends on is visible.  It is the first half
 * of the upgrade check: it passes on 1.2.0 now and is extended on 1.7.0.
 */

import { copyFileSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { Harness, createRegistry } from "@earendil-works/pi-durable";
import type { ConversationId, Storage } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { CiWatchDoc, createCiWatchExtension } from "../src/ci-watch.js";
import type { RunGh } from "../src/ci-watch.js";
import { createTestModels } from "../src/models.js";
import { ROUTINE_TASK_KIND, RoutinesDoc, createRoutinesExtension } from "../src/routines.js";
import type { RoutineService } from "../src/routines.js";

const ctx = BACKGROUND_CONTEXT;
const FIXTURE_DIR = join(import.meta.dirname, "fixtures", "pi-1.2");

interface Manifest {
  piDurable: string;
  botId: string;
  routines: {
    future: { id: string; name: string; nextAt: number };
    overdue: { id: string; name: string; nextAt: number };
    dispatch: { id: string; name: string; runId: string; requestId: string };
  };
  ciWatch: { includeLogs: boolean };
  queuedSubmission: { requestId: string };
}

const manifest = JSON.parse(readFileSync(join(FIXTURE_DIR, "manifest.json"), "utf8")) as Manifest;
const convId = Number(manifest.botId) as ConversationId;

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn().catch(() => undefined);
});

/** A copy of the fixture in a temp dir, opened but never resumed. */
async function openCopy(): Promise<{ harness: Harness; storage: Storage }> {
  const dir = await mkdtemp(join(tmpdir(), "hydra-fixture-1.2-"));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const dbPath = join(dir, "harness.sqlite");
  copyFileSync(join(FIXTURE_DIR, "harness.sqlite"), dbPath);

  const { models } = await createTestModels();
  const registry = createRegistry();
  registry.install(createRoutinesExtension().extension);
  registry.install(createCiWatchExtension().extension);
  const storage = await openNodeSqliteStorage(dbPath);
  const harness = await Harness.open(storage, { models, registry }, ctx);
  cleanup.push(() => harness.close(ctx));
  return { harness, storage };
}

describe("the pi 1.2.0 fixture", () => {
  it("was written by pi-durable 1.2.0", () => {
    expect(manifest.piDurable).toBe("1.2.0");
  });

  it("holds a future routine, an overdue one and a committed dispatch", async () => {
    const { harness, storage } = await openCopy();
    const doc = await harness.snapshot(RoutinesDoc, convId, ctx);
    const routines = Object.values(doc?.routines ?? {});
    expect(routines.map((r) => r.name).sort()).toEqual(
      [
        manifest.routines.future.name,
        manifest.routines.overdue.name,
        manifest.routines.dispatch.name,
      ].sort(),
    );

    const future = doc!.routines[manifest.routines.future.id]!;
    expect(future.active).toBe(true);
    expect(future.nextAt).toBe(manifest.routines.future.nextAt);
    expect(future.nextAt).toBeGreaterThan(Date.now());

    const overdue = doc!.routines[manifest.routines.overdue.id]!;
    expect(overdue.active).toBe(true);
    expect(overdue.nextAt).toBe(manifest.routines.overdue.nextAt);
    expect(overdue.nextAt).toBeLessThan(Date.now());
    expect(overdue.runs).toEqual([]);

    // Each routine still has its live runner task.
    const tasks = await storage.scanTasks({ kind: ROUTINE_TASK_KIND }, 10, undefined, ctx);
    const live = tasks.items.filter((t) => t.state.status !== "terminal").map((t) => Number(t.id));
    expect(live.sort()).toEqual(routines.map((r) => r.taskId).sort());

    // The dispatch is committed with its request id, and nothing was admitted.
    const dispatching = doc!.routines[manifest.routines.dispatch.id]!;
    const run = dispatching.runs.find((r) => r.id === manifest.routines.dispatch.runId);
    expect(run).toBeDefined();
    expect(run!.requestId).toBe(manifest.routines.dispatch.requestId);
  });

  it("holds a CI watch that has baselined", async () => {
    const { harness, storage } = await openCopy();
    const doc = await harness.snapshot(CiWatchDoc, convId, ctx);
    const watches = Object.values(doc?.watches ?? {});
    expect(watches).toHaveLength(1);
    expect(watches[0]).toMatchObject({ includeLogs: manifest.ciWatch.includeLogs });

    const tasks = await storage.scanTasks({ kind: "hydra.ciwatch" }, 10, undefined, ctx);
    expect(tasks.items).toHaveLength(1);
    const checkpoint = tasks.items[0]!.state.checkpoint as {
      phase: string;
      baselined: boolean;
      sent: number;
      prs: Record<string, { sha: string; reported: string[] }>;
    };
    expect(checkpoint).toMatchObject({ phase: "poll", baselined: true, sent: 1 });
    expect(Object.values(checkpoint.prs)).toEqual([{ sha: "abc123", reported: ["unit"] }]);
  });

  it("holds a queued background submission and the dispatch's request id", async () => {
    const { storage } = await openCopy();
    const page = await storage.scanSubmissions({ conversationId: convId }, 100, undefined, ctx);
    const queued = page.items.find((s) => s.requestId === manifest.queuedSubmission.requestId);
    expect(queued?.status).toBe("queued");
    // The routine dispatch was stopped before admission: no submission carries its id.
    expect(page.items.some((s) => s.requestId === manifest.routines.dispatch.requestId)).toBe(
      false,
    );
  });
});

// ─── Opened and resumed on 1.7.0 ─────────────────────────────────────────────

/** The fixture's one failing PR, as the fixture's gh answered when it baselined. */
const sameGh = (calls: { graphql: number }): RunGh => {
  return async (args) => {
    if (args[0] === "auth") return { stdout: "ok" };
    calls.graphql += 1;
    const check = {
      __typename: "CheckRun",
      name: "unit",
      conclusion: "FAILURE",
      detailsUrl: "https://github.com/acme/api/actions/runs/1",
      databaseId: 1,
    };
    const nodes = [
      {
        number: 7,
        title: "Fixture PR",
        url: "https://github.com/acme/api/pull/7",
        isDraft: false,
        repository: { nameWithOwner: "acme/api" },
        commits: {
          nodes: [
            { commit: { oid: "abc123", statusCheckRollup: { contexts: { nodes: [check] } } } },
          ],
        },
      },
    ];
    return { stdout: JSON.stringify({ data: { search: { nodes } } }) };
  };
};

interface Resumed {
  harness: Harness;
  storage: Storage;
  service: RoutineService;
  calls: { graphql: number };
  close: () => Promise<void>;
}

/** Open the db at `dbPath` like the daemon does: recover, then resume. */
async function openResumed(dbPath: string): Promise<Resumed> {
  const { models } = await createTestModels();
  const registry = createRegistry();
  const routines = createRoutinesExtension({ minIntervalMinutes: 0.02 });
  const calls = { graphql: 0 };
  const ci = createCiWatchExtension({ pollMs: 60_000, runGh: sameGh(calls) });
  registry.install(routines.extension);
  registry.install(ci.extension);
  const storage = await openNodeSqliteStorage(dbPath);
  const harness = await Harness.open(storage, { models, registry }, ctx);
  routines.service.setHarness(harness);
  ci.setHarness(harness);
  await routines.service.recover(convId);
  harness.resume();
  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    routines.service.stop();
    await harness.close(ctx);
  };
  cleanup.push(close);
  return { harness, storage, service: routines.service, calls, close };
}

async function snapshotRuns(opened: Resumed): Promise<{
  runs: Record<string, string[]>;
  requestIds: string[];
}> {
  const doc = await opened.harness.snapshot(RoutinesDoc, convId, ctx);
  const runs: Record<string, string[]> = {};
  for (const r of Object.values(doc!.routines))
    runs[r.id] = r.runs.map((run) => `${run.id}:${run.status}`);
  const page = await opened.storage.scanSubmissions(
    { conversationId: convId },
    100,
    undefined,
    ctx,
  );
  return { runs, requestIds: page.items.map((i) => i.requestId ?? "") };
}

describe("the pi 1.2.0 fixture, opened and resumed on 1.7.0", () => {
  it("does not fire early or dispatch twice, across two reopenings", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hydra-fixture-1.7-"));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    const dbPath = join(dir, "harness.sqlite");
    copyFileSync(join(FIXTURE_DIR, "harness.sqlite"), dbPath);

    const first = await openResumed(dbPath);
    await new Promise<void>((r) => setTimeout(r, 1500));
    const afterFirst = await snapshotRuns(first);
    const futureId = manifest.routines.future.id;
    const overdueId = manifest.routines.overdue.id;
    const dispatchId = manifest.routines.dispatch.id;

    // The future routine never fires early.
    expect(afterFirst.runs[futureId]).toEqual([]);
    // The overdue routine's year-old slot is recorded once, as missed.
    const overdueSlot = `s-${manifest.routines.overdue.nextAt}`;
    expect(afterFirst.runs[overdueId]).toEqual([`${overdueSlot}:missed`]);
    // The committed dispatch is decided once: at most one input carries its request id.
    const dispatchInputs = afterFirst.requestIds.filter(
      (id) => id === manifest.routines.dispatch.requestId,
    );
    expect(dispatchInputs.length).toBeLessThanOrEqual(1);
    expect(
      afterFirst.runs[dispatchId]!.filter((r) => r.startsWith(manifest.routines.dispatch.runId)),
    ).toHaveLength(1);
    // The CI watch polled at most once (its slot was due) and sent no new warning.
    expect(first.calls.graphql).toBeLessThanOrEqual(1);
    // (the warning the 1.2.0 watch already sent is `-1`; a repeat would be `-2`.)
    expect(afterFirst.requestIds.filter((id) => /^hydra-ci-\d+-2$/.test(id))).toHaveLength(0);
    await first.close();

    const second = await openResumed(dbPath);
    await new Promise<void>((r) => setTimeout(r, 1000));
    const afterSecond = await snapshotRuns(second);
    // Reopening neither re-fires nor duplicates: the future and overdue routines are
    // unchanged, the committed dispatch's run is still decided exactly once, and its
    // request id is still carried by at most one input.  (The dispatching routine's
    // own rule keeps scheduling new slots, so only its old run is compared.)
    expect(afterSecond.runs[futureId]).toEqual(afterFirst.runs[futureId]);
    expect(afterSecond.runs[overdueId]).toEqual(afterFirst.runs[overdueId]);
    const oldRun = (runs: string[]): string[] =>
      runs.filter((r) => r.startsWith(manifest.routines.dispatch.runId));
    expect(oldRun(afterSecond.runs[dispatchId]!)).toEqual(oldRun(afterFirst.runs[dispatchId]!));
    for (const runs of Object.values(afterSecond.runs)) {
      const ids = runs.map((r) => r.slice(0, r.lastIndexOf(":")));
      expect(new Set(ids).size).toBe(ids.length);
    }
    expect(
      afterSecond.requestIds.filter((id) => id === manifest.routines.dispatch.requestId).length,
    ).toBeLessThanOrEqual(1);
    expect(afterSecond.requestIds.filter((id) => /^hydra-ci-\d+-2$/.test(id))).toHaveLength(0);
    expect(second.calls.graphql).toBeLessThanOrEqual(1);
  });
});

// ─── Opened on a controlled clock ────────────────────────────────────────────

/** The persisted CI poll deadline and the legacy dispatch's due time. */
const CI_DUE = 1795971540802;
const DISPATCH_DUE = 1795971482362;

/**
 * A clock that reads `target - leadMs` now and then runs in real time, so a
 * deadline persisted in the fixture falls due `leadMs` after the daemon opens.
 */
function clockBefore(target: number, leadMs: number): () => number {
  const base = target - leadMs;
  const started = Date.now();
  return () => base + (Date.now() - started);
}

const pause = (ms: number): Promise<void> => new Promise<void>((r) => setTimeout(r, ms));

/** Like `openResumed`, with the Harness and the routine service on `now`. */
async function openClocked(dbPath: string, now: () => number): Promise<Resumed> {
  const { models } = await createTestModels();
  const registry = createRegistry();
  const routines = createRoutinesExtension({ minIntervalMinutes: 0.02, now });
  const calls = { graphql: 0 };
  const ci = createCiWatchExtension({ pollMs: 60_000, runGh: sameGh(calls) });
  registry.install(routines.extension);
  registry.install(ci.extension);
  const storage = await openNodeSqliteStorage(dbPath);
  const harness = await Harness.open(storage, { models, registry, now }, ctx);
  routines.service.setHarness(harness);
  ci.setHarness(harness);
  await routines.service.recover(convId);
  harness.resume();
  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    routines.service.stop();
    await harness.close(ctx);
  };
  cleanup.push(close);
  return { harness, storage, service: routines.service, calls, close };
}

async function copyToTemp(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "hydra-fixture-clock-"));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const dbPath = join(dir, "harness.sqlite");
  copyFileSync(join(FIXTURE_DIR, "harness.sqlite"), dbPath);
  return dbPath;
}

const ciRequests = (ids: string[]): string[] => ids.filter((id) => /^hydra-ci-\d+-\d+$/.test(id));

describe("the pi 1.2.0 fixture, on a controlled clock", () => {
  it("decides the committed dispatch once, with its request id, across a reopen", async () => {
    const dbPath = await copyToTemp();
    const first = await openClocked(dbPath, clockBefore(DISPATCH_DUE, -300));
    await pause(600);
    const a = await snapshotRuns(first);
    const dispatch = manifest.routines.dispatch;
    // Admitted exactly once, under the id the 1.2.0 checkpoint committed.
    expect(a.requestIds.filter((id) => id === dispatch.requestId)).toHaveLength(1);
    expect(a.runs[dispatch.id]!.filter((r) => r.startsWith(`${dispatch.runId}:`))).toHaveLength(1);
    const outcome = a.runs[dispatch.id]!.find((r) => r.startsWith(`${dispatch.runId}:`));
    // Inside its slot the chat is busy (a fixture tool never finishes): queued.
    expect(outcome).toBe(`${dispatch.runId}:queued`);
    // The CI watch is not due for another minute of this clock.
    expect(first.calls.graphql).toBe(0);
    await first.close();

    const second = await openClocked(dbPath, clockBefore(DISPATCH_DUE, -300));
    await pause(600);
    const b = await snapshotRuns(second);
    expect(b.requestIds.filter((id) => id === dispatch.requestId)).toHaveLength(1);
    expect(b.runs[dispatch.id]!.find((r) => r.startsWith(`${dispatch.runId}:`))).toBe(outcome);
    expect(second.calls.graphql).toBe(0);
  });

  it("polls the CI watch once at its persisted deadline, not before, and not on reopen", async () => {
    const dbPath = await copyToTemp();
    const first = await openClocked(dbPath, clockBefore(CI_DUE, 1200));
    await pause(500);
    expect(first.calls.graphql).toBe(0);
    await pause(2000);
    expect(first.calls.graphql).toBe(1);
    // Nothing new to report: the failing check was already reported.
    expect(ciRequests((await snapshotRuns(first)).requestIds)).toEqual(["hydra-ci-16-1"]);
    await first.close();

    // Reopened on the clock as it stood: the next poll is a minute away.
    const second = await openClocked(dbPath, clockBefore(CI_DUE, -2500));
    await pause(1000);
    expect(second.calls.graphql).toBe(0);
  });

  it("runs the future routine once at its persisted deadline, not before, not again", async () => {
    const dbPath = await copyToTemp();
    const { id, nextAt } = manifest.routines.future;
    const first = await openClocked(dbPath, clockBefore(nextAt, 1200));
    await pause(500);
    expect((await snapshotRuns(first)).runs[id]).toEqual([]);
    await pause(2000);
    const due = await snapshotRuns(first);
    expect(due.runs[id]!.filter((r) => r.startsWith(`s-${nextAt}:`))).toHaveLength(1);
    expect(
      due.requestIds.filter((r) => r.startsWith(`hydra-routine-${id}-s-${nextAt}`)),
    ).toHaveLength(1);
    await first.close();

    const second = await openClocked(dbPath, clockBefore(nextAt, -3500));
    await pause(1000);
    const again = await snapshotRuns(second);
    expect(again.runs[id]!.filter((r) => r.startsWith(`s-${nextAt}:`))).toEqual(
      due.runs[id]!.filter((r) => r.startsWith(`s-${nextAt}:`)),
    );
    expect(
      again.requestIds.filter((r) => r.startsWith(`hydra-routine-${id}-s-${nextAt}`)),
    ).toHaveLength(1);
  });

  it("sends a legacy CI 'send' checkpoint once, with its original content and id", async () => {
    const dbPath = await copyToTemp();
    // The fixture holds no CI 'send' checkpoint and can only be regenerated on
    // 1.2.0, so the same state is written by hand: the CI task's stored
    // checkpoint becomes a pending message, as 1.2.0 wrote it between 'poll' and 'send'.
    const legacy = { content: "[Hydra CI] legacy failing check", requestId: "hydra-ci-16-2" };
    const db = new DatabaseSync(dbPath);
    const row = db.prepare("SELECT record FROM tasks WHERE kind = ?").get('"hydra.ciwatch"') as {
      record: string;
    };
    const record = JSON.parse(row.record) as { state: { checkpoint: Record<string, unknown> } };
    record.state.checkpoint = {
      ...record.state.checkpoint,
      phase: "send",
      sent: 2,
      pending: legacy,
    };
    db.prepare("UPDATE tasks SET record = ? WHERE kind = ?").run(
      JSON.stringify(record),
      '"hydra.ciwatch"',
    );
    db.close();

    const first = await openClocked(dbPath, clockBefore(CI_DUE, 20_000));
    await pause(1500);
    const sent = async (r: Resumed): Promise<string[]> => {
      const page = await r.storage.scanSubmissions({ conversationId: convId }, 100, undefined, ctx);
      return page.items.filter((i) => i.requestId === legacy.requestId).map((i) => String(i.id));
    };
    // The queued input's content is stored in the document revisions.
    const storedCopies = (): number => {
      const raw = new DatabaseSync(dbPath, { readOnly: true });
      try {
        const row = raw
          .prepare("SELECT count(*) AS n FROM document_revisions WHERE content LIKE ?")
          .get(`%${legacy.content}%`) as { n: number };
        return row.n;
      } finally {
        raw.close();
      }
    };
    const once = await sent(first);
    expect(once).toHaveLength(1);
    expect(first.calls.graphql).toBe(0);
    await first.close();
    expect(storedCopies()).toBeGreaterThan(0);
    const copies = storedCopies();

    const second = await openClocked(dbPath, clockBefore(CI_DUE, 18_000));
    await pause(800);
    expect(await sent(second)).toEqual(once);
    await second.close();
    expect(storedCopies()).toBe(copies);
    expect(second.calls.graphql).toBe(0);
  });
});
