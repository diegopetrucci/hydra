import { describe, expect, it } from "vitest";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { EntryRecord, ToolExecutionApi } from "@earendil-works/pi-durable";
import {
  latestHumanTurn,
  latestTurn,
  latestUserInputIsHuman,
  modelMessagesAreHuman,
} from "../src/user-input.js";

const user = (content: string | { type: "text"; text: string }[]) => ({
  role: "user",
  content,
  timestamp: 0,
});

describe("modelMessagesAreHuman", () => {
  it("fails closed on empty or missing model", () => {
    expect(modelMessagesAreHuman([])).toBe(false);
    expect(modelMessagesAreHuman(undefined)).toBe(false);
  });
  it("accepts a plain user message, string or text blocks", () => {
    expect(modelMessagesAreHuman([user("hello")])).toBe(true);
    expect(modelMessagesAreHuman([user([{ type: "text", text: "hi" }])])).toBe(true);
  });
  it("rejects marker-prefixed input", () => {
    expect(modelMessagesAreHuman([user("[Hydra routine] go")])).toBe(false);
  });
  it("inspects the LAST message, not the first", () => {
    expect(modelMessagesAreHuman([user("hello"), user("[Hydra CI] x")])).toBe(false);
    expect(modelMessagesAreHuman([user("[Hydra intro]"), user("real")])).toBe(true);
  });
  it("rejects a non-user last message or empty text", () => {
    expect(modelMessagesAreHuman([user("hello"), { role: "assistant", content: [] }])).toBe(false);
    expect(modelMessagesAreHuman([user("")])).toBe(false);
    expect(modelMessagesAreHuman([user([])])).toBe(false);
  });
});

// ─── The scan: which entry starts this turn ─────────────────────────────────
//
// The scan must pick the input of THIS turn and never fall back to an older
// person's message, or a bot-started turn would be handed to the consent guards
// as if the person had started it.

describe("the turn's starting entry", () => {
  function apiWith(items: unknown[]): ToolExecutionApi {
    return {
      conversationId: 1,
      commit: async (fn: (tx: unknown) => unknown) =>
        fn({ scanEntries: async () => ({ items, next: undefined }) }),
    } as unknown as ToolExecutionApi;
  }
  const user = (content: string) => ({ role: "user", content, timestamp: 0 });
  const human = (text: string, id = 1): unknown => ({ id, kind: "pi.user", model: [user(text)] });
  const other = (kind: string, model: unknown[] | undefined, id = 2): unknown => ({
    id,
    kind,
    model,
  });

  it("stops at a custom-kind input and never falls back to an older person's message", async () => {
    // Newest first: the custom input, then the person's real message before it.
    const api = apiWith([other("test.custom", [user("ask Carol to help")]), human("hello there")]);

    expect(await latestUserInputIsHuman(api, BACKGROUND_CONTEXT)).toBe(false);
    expect(await latestHumanTurn(api, BACKGROUND_CONTEXT)).toBeUndefined();
    const turn = await latestTurn(api, BACKGROUND_CONTEXT);
    expect(turn.origin).toBe("background");
    // The driver is the custom entry itself: nothing may read the older text.
    expect(turn.entry?.kind).toBe("test.custom");
  });

  it("skips pi-durable's own bookkeeping entries, so a compaction keeps the turn the person's", async () => {
    // pi.compaction and pi.reset carry a user-role message of their own; they are
    // not inputs, so a compaction written after the person's input must not make
    // a person's turn look background.
    const api = apiWith([
      other("pi.compaction", [user("Summary of the conversation so far.")], 3),
      other("pi.assistant", [{ role: "assistant", content: [] }], 4),
      other("pi.tool-result", [{ role: "toolResult", content: [] }], 5),
      other("pi.reset", [user("handoff text")], 6),
      human("please check the deploy", 7),
      human("an older message", 1),
    ]);

    expect(await latestUserInputIsHuman(api, BACKGROUND_CONTEXT)).toBe(true);
    expect((await latestHumanTurn(api, BACKGROUND_CONTEXT))?.id).toBe(7);
  });

  it("skips a custom entry that carries no user message, which starts no turn", async () => {
    const api = apiWith([
      other("test.bookkeeping", [{ role: "assistant", content: [] }], 3),
      other("test.no-model", undefined, 4),
      human("hello there", 7),
    ]);

    expect(await latestUserInputIsHuman(api, BACKGROUND_CONTEXT)).toBe(true);
    expect((await latestHumanTurn(api, BACKGROUND_CONTEXT))?.id).toBe(7);
  });

  it("reports the newest input entry itself for a person's turn", async () => {
    const turn = await latestTurn(apiWith([human("hello there", 42)]), BACKGROUND_CONTEXT);
    expect(turn.origin).toBe("person");
    expect((turn.entry as EntryRecord).id).toBe(42);
  });
});
