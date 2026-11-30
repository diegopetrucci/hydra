/**
 * kill-child.ts – a daemon-like process the kill/restart test SIGKILLs.
 *
 * Usage: node kill-child.mjs <dbPath> <mode>.  It opens a SQLite harness the way
 * the daemon does, sets up the scenario for `mode`, prints a marker line on
 * stdout when it reaches the point the parent should kill it at, then idles.
 *
 *   sleep      a future routine and a CI watch, both asleep (marker READY)
 *   dispatch   a routine whose input is submitted while its dispatch checkpoint is
 *              still current (DISPATCH)
 *   generation a routine run whose slow model reply has a non-empty partial stored
 *              (GENERATING)
 */

import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { Harness, createRegistry } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { FauxResponseFactory } from "@earendil-works/pi-ai/providers/faux";
import { SLOW_FAUX_TOKENS_PER_SECOND, TEST_BOT_MODEL, createTestModels } from "../../src/models.js";
import { DaemonCore } from "../../src/daemon-core.js";
import { CI_MARKER, createCiWatchExtension } from "../../src/ci-watch.js";
import { ROUTINE_MARKER } from "../../src/routines-prompt.js";
import { createRoutinesExtension } from "../../src/routines.js";
import { ciGh } from "./kill-gh.js";

const ctx = BACKGROUND_CONTEXT;
const [dbPath, mode] = process.argv.slice(2) as [string, string];
const say = (line: string): void => void process.stdout.write(`${line}\n`);
const never = (): Promise<never> =>
  new Promise<never>(() => {
    /* parked until killed */
  });

function textOf(message: { content: unknown }): string {
  const c = message.content;
  if (typeof c === "string") return c;
  if (!Array.isArray(c)) return "";
  return (c as Array<{ type: string; text?: string }>).map((b) => b.text ?? "").join("");
}

/** The slow reply of the generation case: long enough to be killed mid-stream. */
export const PARTIAL_TEXT = Array.from({ length: 40 }, (_, i) => `partial${i}`).join(" ");

const { models, faux } = await createTestModels(
  undefined,
  mode === "generation" ? { tokensPerSecond: SLOW_FAUX_TOKENS_PER_SECOND } : {},
);
const responder: FauxResponseFactory = async (context) => {
  const last = [...context.messages].reverse().find((m) => m.role !== "system");
  if (!last) return fauxAssistantMessage(fauxText("ok"));
  if (last.role === "toolResult") return fauxAssistantMessage(fauxText("Done."));
  const text = textOf(last as { content: unknown });
  if (text.startsWith(ROUTINE_MARKER) && mode === "generation") {
    return fauxAssistantMessage(fauxText(PARTIAL_TEXT));
  }
  if (text.startsWith(ROUTINE_MARKER) && mode === "dispatch") await never();
  if (text === "watch") {
    return fauxAssistantMessage(fauxToolCall("watch_ci", {}), { stopReason: "toolUse" });
  }
  if (text.startsWith(CI_MARKER)) return fauxAssistantMessage(fauxText("ci noted"));
  return fauxAssistantMessage(fauxText("noted"));
};
faux.setResponses(Array.from({ length: 100 }, () => responder));

const routines = createRoutinesExtension({
  minIntervalMinutes: 0.02,
  seams: {
    afterDispatchSubmit: async () => {
      if (mode !== "dispatch") return;
      say("DISPATCH");
      await never();
    },
  },
});
const ci = createCiWatchExtension({ pollMs: 60_000, runGh: ciGh });
const registry = createRegistry();
registry.install(routines.extension);
registry.install(ci.extension);
const storage = await openNodeSqliteStorage(dbPath);
const harness = await Harness.open(storage, { models, registry }, ctx);
routines.service.setHarness(harness);
ci.setHarness(harness);
const core = new DaemonCore(
  harness,
  models,
  () => undefined,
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

const created = await core.handleRequest({
  id: "create",
  type: "bots.create",
  name: "Kill Bot",
  instructions: "",
  model: "faux/faux-1",
});
const botId = (created as { result: { id: string } }).result.id;
const convId = Number(botId) as never;
say(`BOT ${botId}`);

if (mode === "sleep") {
  const routine = await routines.service.create(convId, {
    name: "Later",
    instruction: "Check later.",
    rule: { kind: "every", minutes: 60 },
  });
  if (!routine.ok) throw new Error("routine create failed");
  await core.handleRequest({
    id: "watch",
    type: "bots.send",
    botId,
    text: "watch",
    clientMessageId: "cm-watch",
  });
  // Let the watch baseline and go to sleep until its next poll.
  await new Promise<void>((r) => setTimeout(r, 2000));
  say("READY");
} else {
  if (mode === "generation") {
    // Kill only once a non-empty partial of the reply is in storage: a stored
    // commit is published after it is stored, never from a view of in-memory state.
    let said = false;
    harness.observeCommits({
      advance: (publication) => {
        if (said) return;
        for (const change of publication.changes) {
          if (change.type !== "document" || change.kind !== "change") continue;
          if (change.conversationId !== convId || change.record.kind !== "pi.live") continue;
          const generation = (change.value as { generation?: { message?: { content?: unknown } } })
            .generation;
          const content = generation?.message?.content;
          const text = Array.isArray(content)
            ? content.map((b: { type?: string; text?: unknown }) =>
                b?.type === "text" && typeof b.text === "string" ? b.text : "",
              )
            : [];
          if (text.join("").length === 0) continue;
          said = true;
          say("GENERATING");
          return;
        }
      },
      end: () => undefined,
    });
  }
  const routine = await routines.service.create(convId, {
    name: "Soon",
    instruction: "Check soon.",
    rule: { kind: "once", at: Date.now() + 1500 },
  });
  if (!routine.ok) throw new Error("routine create failed");
}
await never();
