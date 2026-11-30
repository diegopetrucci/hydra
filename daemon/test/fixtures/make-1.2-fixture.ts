/**
 * make-1.2-fixture.ts — builds the synthetic pi 1.2.0 data fixture.
 *
 * NOT a test (vitest only collects *.test.ts) and not part of the daemon build.
 * It runs the real daemon code on the installed pi-durable and writes a SQLite
 * data directory holding the durable state the upgrade must keep reading:
 *
 *   - a future routine          (its runner sleeps until a time far from now),
 *   - an overdue routine        (its due time passes seconds after creation),
 *   - a CI watch mid-poll       (baselined, with the PR state it reported),
 *   - a committed routine dispatch with its request id, nothing admitted yet,
 *   - a queued background submission behind a busy chat.
 *
 * Regenerate it ONLY on pi-durable 1.2.0 — the point is a 1.2.0-written file.
 * The generator imports the daemon's source, so the 1.2.0 dependencies alone are
 * not enough: it must run against the source of the last 1.2.0 commit (e268bc0).
 * From the repository root:
 *
 *   git worktree add ../hydra-1.2 e268bc0
 *   cp daemon/test/fixtures/make-1.2-fixture.ts ../hydra-1.2/daemon/test/fixtures/
 *   cd ../hydra-1.2/daemon && npm ci
 *   npx esbuild test/fixtures/make-1.2-fixture.ts --bundle --packages=external \
 *     --platform=node --format=esm --outfile=node_modules/.cache/make-1.2-fixture.mjs \
 *     && node node_modules/.cache/make-1.2-fixture.mjs
 *
 * It prints the pi-durable version it ran on and refuses another.  Copy the
 * resulting test/fixtures/pi-1.2/ back into this repository, then clean up from
 * the original checkout: the worktree holds untracked files (the copied generator,
 * node_modules, the generated fixture), which a plain remove refuses, so delete
 * the generated files first:
 *
 *   cd <original checkout>
 *   rm -rf ../hydra-1.2/daemon/test/fixtures/make-1.2-fixture.ts \
 *     ../hydra-1.2/daemon/test/fixtures/pi-1.2 ../hydra-1.2/daemon/node_modules
 *   git worktree remove ../hydra-1.2   # add --force only if untracked files remain
 *
 * The generator may need small
 * edits for the 1.2.0 source's signatures.  The CI task id and the persisted
 * deadlines (CI_DUE, DISPATCH_DUE) in fixture-1.2.test.ts are constants taken
 * from the committed fixture: update them from the new database when regenerating.
 *
 * Output: test/fixtures/pi-1.2/harness.sqlite (WAL checkpointed, journal mode
 * DELETE, so the one file is the whole database) and manifest.json (the ids the
 * fixture test expects).  An optional first argument overrides the output dir.
 *
 * Times are real: "future" is 20 years ahead and "overdue" was due a year ago (its
 * wake is held back until the daemon stops, so it never fires here).  The dispatch
 * is due seconds after it is created, and is the point the daemon is stopped at.
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, copyFileSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  Harness,
  createRegistry,
  defineExtension,
  defineTool,
  type ConversationId,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { FauxResponseFactory } from "@earendil-works/pi-ai/providers/faux";
import { DaemonCore } from "../../src/daemon-core.js";
import { CI_MARKER, createCiWatchExtension } from "../../src/ci-watch.js";
import type { RunGh } from "../../src/ci-watch.js";
import { TEST_BOT_MODEL, createTestModels } from "../../src/models.js";
import { createRoutinesExtension } from "../../src/routines.js";

const ctx = BACKGROUND_CONTEXT;
const EXPECTED_PI_DURABLE = "1.2.0";
const OVERDUE_ID = "r2";
const QUEUED_REQUEST_ID = "hydra-ci-fixture-queued";
const YEAR_MS = 365 * 24 * 60 * 60 * 1000;

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function waitFor(cond: () => boolean | Promise<boolean>, what: string): Promise<void> {
  const deadline = Date.now() + 30_000;
  while (!(await cond())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(25);
  }
}

function piDurableVersion(): string {
  const path = resolve("node_modules/@earendil-works/pi-durable/package.json");
  return (JSON.parse(readFileSync(path, "utf8")) as { version: string }).version;
}

/** gh answers one open PR with a failing check, so the CI watch baselines on it. */
const fakeGh: RunGh = async (args) => {
  if (args[0] === "auth") return { stdout: "ok" };
  const nodes = [
    {
      number: 7,
      title: "Fixture PR",
      url: "https://github.com/acme/api/pull/7",
      isDraft: false,
      repository: { nameWithOwner: "acme/api" },
      commits: {
        nodes: [
          {
            commit: {
              oid: "abc123",
              statusCheckRollup: {
                contexts: {
                  nodes: [
                    {
                      __typename: "CheckRun",
                      name: "unit",
                      conclusion: "FAILURE",
                      detailsUrl: "https://github.com/acme/api/actions/runs/1",
                      databaseId: 1,
                    },
                  ],
                },
              },
            },
          },
        ],
      },
    },
  ];
  return { stdout: JSON.stringify({ data: { search: { nodes } } }) };
};

function userText(context: { messages: Array<{ role: string; content: unknown }> }): {
  text: string;
  role: string;
} {
  const last = [...context.messages].reverse().find((m) => m.role !== "system");
  if (!last) return { text: "", role: "" };
  const c = last.content;
  const text =
    typeof c === "string"
      ? c
      : Array.isArray(c)
        ? (c as Array<{ type: string; text?: string }>).map((b) => b.text ?? "").join("")
        : "";
  return { text, role: last.role };
}

async function main(): Promise<void> {
  const version = piDurableVersion();
  if (version !== EXPECTED_PI_DURABLE) {
    throw new Error(
      `pi-durable is ${version}; this fixture must be made on ${EXPECTED_PI_DURABLE}`,
    );
  }
  const outDir = resolve(process.argv[2] ?? "test/fixtures/pi-1.2");
  const work = mkdtempSync(join(tmpdir(), "hydra-fixture-"));
  const dbPath = join(work, "harness.sqlite");

  let offsetMs = 0;
  const now = (): number => Date.now() + offsetMs;

  let release!: () => void;
  const held = new Promise<void>((resolveHeld) => {
    release = resolveHeld;
  });
  let wakes = 0;

  const { models, faux } = await createTestModels();
  const responder: FauxResponseFactory = (context) => {
    const { text, role } = userText(context as never);
    if (role === "toolResult") return fauxAssistantMessage(fauxText("Done."));
    if (text.startsWith(CI_MARKER)) {
      wakes += 1;
      return fauxAssistantMessage(fauxText("Noted."));
    }
    if (text === "watch") {
      return fauxAssistantMessage(fauxToolCall("watch_ci", {}), { stopReason: "toolUse" });
    }
    if (text === "hold") {
      return fauxAssistantMessage(fauxToolCall("hold_chat", {}), { stopReason: "toolUse" });
    }
    return fauxAssistantMessage(fauxText("Noted."));
  };
  faux.setResponses(Array.from({ length: 100 }, () => responder));

  let dispatched:
    | ((info: { routineId: string; runId: string; requestId: string }) => void)
    | undefined;
  const dispatchSeen = new Promise<{ routineId: string; runId: string; requestId: string }>((r) => {
    dispatched = r;
  });
  let harness: Harness | undefined;
  let closing: Promise<void> | undefined;
  const routines = createRoutinesExtension({
    now,
    minIntervalMinutes: 0.02,
    seams: {
      // The overdue routine's runner wakes at once (its slot is a year old); hold
      // that wake until the daemon is stopping, so the fixture keeps it overdue.
      beforeWake: async (info) => {
        if (info.routineId !== OVERDUE_ID) return;
        while (closing === undefined) await sleep(20);
      },
      // The dispatch payload (run id, request id, prompt) is committed and nothing
      // is admitted yet: stop the daemon exactly here, as a crash would.
      beforeDispatchSubmit: async (info) => {
        if (closing) return;
        dispatched?.(info);
        routines.service.stop();
        closing = harness!.close(ctx);
        release(); // the held turn must end for the close to join it
        await sleep(50);
      },
    },
  });
  const ci = createCiWatchExtension({ pollMs: 60_000, runGh: fakeGh });

  const registry = createRegistry();
  registry.install(routines.extension);
  registry.install(ci.extension);
  registry.install(
    defineExtension({
      name: "fixture-hold",
      tools: [
        defineTool({
          name: "hold_chat",
          description: "Keep the chat busy until the generator releases it.",
          parameters: { type: "object" as const, properties: {}, required: [] as string[] },
          execute: async () => {
            await held;
            return { output: [{ type: "text" as const, text: "held" }] };
          },
        }),
      ],
    }),
  );

  const storage = await openNodeSqliteStorage(dbPath);
  harness = await Harness.open(
    storage,
    { models, registry, settings: { progress: { partialIntervalMs: 100, outputIntervalMs: 100 } } },
    ctx,
  );
  routines.service.setHarness(harness);
  ci.setHarness(harness);

  const events: Array<{ event?: string; botId?: string; activity?: string; tool?: string }> = [];
  const core = new DaemonCore(
    harness,
    models,
    (event) => events.push(event as never),
    ctx,
    undefined,
    undefined,
    [],
    undefined,
    false, // enableIntro: no intro turn in the fixture
    undefined,
    routines.service,
    TEST_BOT_MODEL,
    undefined,
    false, // createPrimaryBot
  );
  await core.start();

  const created = await core.handleRequest({
    id: "create",
    type: "bots.create",
    name: "Fixture Bot",
    instructions: "A bot whose durable state the upgrade tests read.",
    model: "faux/faux-1",
  });
  if (created.type !== "result") throw new Error("bots.create failed");
  const botId = (created.result as { id: string }).id;
  const convId = Number(botId) as ConversationId;
  let seq = 0;
  const say = async (text: string): Promise<void> => {
    await core.handleRequest({
      id: `m${++seq}`,
      type: "bots.send",
      botId,
      text,
      clientMessageId: `6F0C2A1B-4E1D-4E0A-9B3E-1C7A5C2D9F0${seq}`,
    });
  };
  const idle = (): boolean => {
    const last = [...events].reverse().find((e) => e.event === "bot.activity" && e.botId === botId);
    return last?.activity === "idle";
  };

  // 1. A CI watch, left sleeping after its baseline poll (and the wake it sent).
  await say("watch");
  await waitFor(() => wakes >= 1, "the CI baseline wake");
  await sleep(300);
  await waitFor(idle, "the chat to go idle");

  // 2. A future routine: its due time is 20 years out.
  offsetMs = 20 * YEAR_MS;
  const future = await routines.service.create(convId, {
    name: "Future routine",
    instruction: "Summarise the week.",
    rule: { kind: "every", minutes: 60 },
  });
  if (!future.ok) throw new Error(`future routine: ${future.message}`);

  // 3. An overdue routine: created a year ago, so its first slot is long past.
  offsetMs = -YEAR_MS;
  const overdue = await routines.service.create(convId, {
    name: "Overdue routine",
    instruction: "Check the queue.",
    rule: { kind: "every", minutes: 60 },
  });
  if (!overdue.ok) throw new Error(`overdue routine: ${overdue.message}`);
  if (overdue.value.id !== OVERDUE_ID) throw new Error(`overdue routine is ${overdue.value.id}`);
  offsetMs = 0;

  // 4. A busy chat, and a background input queued behind it.
  await say("hold");
  await waitFor(
    () => events.some((e) => e.event === "bot.activity" && e.tool === "hold_chat"),
    "the held turn",
  );
  const conv = await harness.conversation(convId, ctx);
  if (!conv) throw new Error("conversation missing");
  await conv.submit(
    {
      type: "input",
      content: `${CI_MARKER} A queued background input.`,
      requestId: QUEUED_REQUEST_ID,
      whenBusy: "followUp",
    },
    ctx,
  );
  const queued = await storage.scanSubmissions({ conversationId: convId }, 100, undefined, ctx);
  const queuedRecord = queued.items.find((s) => s.requestId === QUEUED_REQUEST_ID);
  if (queuedRecord?.status !== "queued") {
    throw new Error(`queued submission is ${queuedRecord?.status ?? "missing"}, not queued`);
  }

  // 5. A routine whose dispatch is committed and then stopped before admission.
  const dispatch = await routines.service.create(convId, {
    name: "Dispatching routine",
    instruction: "Post the stand-up reminder.",
    rule: { kind: "every", minutes: 0.02 },
  });
  if (!dispatch.ok) throw new Error(`dispatching routine: ${dispatch.message}`);
  const seen = await dispatchSeen;
  await closing;
  await core.close().catch(() => undefined);

  // The queued input must still be queued: the close sealed admission first.
  const reread = await openNodeSqliteStorage(dbPath);
  const after = await reread.scanSubmissions({ conversationId: convId }, 100, undefined, ctx);
  const stillQueued = after.items.find((s) => s.requestId === QUEUED_REQUEST_ID);
  await reread.close(ctx);
  if (stillQueued?.status !== "queued") {
    throw new Error(`queued submission ended ${stillQueued?.status ?? "missing"}, not queued`);
  }

  // One self-contained file: fold the WAL in and leave the rollback journal mode.
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  db.exec("PRAGMA journal_mode = DELETE");
  const check = db.prepare("PRAGMA integrity_check").get() as { integrity_check: string };
  db.close();
  if (check.integrity_check !== "ok") throw new Error(`integrity_check: ${check.integrity_check}`);

  mkdirSync(outDir, { recursive: true });
  copyFileSync(dbPath, join(outDir, "harness.sqlite"));
  const manifest = {
    piDurable: version,
    botId,
    routines: {
      future: { id: future.value.id, name: future.value.name, nextAt: future.value.nextAt },
      overdue: { id: overdue.value.id, name: overdue.value.name, nextAt: overdue.value.nextAt },
      dispatch: {
        id: seen.routineId,
        name: dispatch.value.name,
        runId: seen.runId,
        requestId: seen.requestId,
      },
    },
    ciWatch: { includeLogs: false, failingPr: "acme/api#7", failingCheck: "unit" },
    queuedSubmission: { requestId: QUEUED_REQUEST_ID },
  };
  writeFileSync(join(outDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  rmSync(work, { recursive: true, force: true });
  process.stderr.write(
    `wrote ${outDir}/harness.sqlite and manifest.json (pi-durable ${version})\n`,
  );
}

main().then(
  () => process.exit(0),
  (error: unknown) => {
    process.stderr.write(
      `${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
    );
    process.exit(1);
  },
);
