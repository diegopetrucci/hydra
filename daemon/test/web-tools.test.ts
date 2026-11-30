/**
 * web-tools.test.ts
 *
 * Tests for the @diegopetrucci/pi-web-access adapter in web-tools.ts.
 *
 * Network-free: no real HTTP calls are made.
 *  – Tool registration and label tests do not execute any tool.
 *  – Budget-reset test uses a mock callback, no network path is entered.
 *  – globalThis.fetch is spied on in beforeAll to fail loudly if any code
 *    path unexpectedly reaches the network during the test suite.
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { webToolsExtension, WEB_TOOL_NAMES } from "../src/web-tools.js";
import { computeToolLabel, isTaskFailedAuthError } from "../src/bot-watcher.js";
import { assistantEntry, frame, makeWatcher } from "./watcher-frames.js";

// ─── Network guard ────────────────────────────────────────────────────────────

let savedFetch: typeof globalThis.fetch;

beforeAll(() => {
  savedFetch = globalThis.fetch;
  // Fail loudly if any test unexpectedly reaches the network.
  globalThis.fetch = ((): never => {
    throw new Error("Unexpected real network call in web-tools tests – stub the transport instead");
  }) as typeof globalThis.fetch;
});

afterAll(() => {
  globalThis.fetch = savedFetch;
});

// ─── Tool registration ────────────────────────────────────────────────────────

describe("web-tools extension registration", () => {
  it("registers exactly web_search, fetch_content, and get_search_content", () => {
    const names = webToolsExtension.tools?.map((t) => t.name) ?? [];
    expect(names).toEqual(["web_search", "fetch_content", "get_search_content"]);
  });

  it("exports WEB_TOOL_NAMES matching the extension tools", () => {
    expect([...WEB_TOOL_NAMES]).toEqual(["web_search", "fetch_content", "get_search_content"]);
  });

  it("extension is named 'web-tools'", () => {
    expect(webToolsExtension.name).toBe("web-tools");
  });

  it("extension includes a safety PromptSection", () => {
    expect(webToolsExtension.sections?.length).toBeGreaterThan(0);
    const section = webToolsExtension.sections?.[0];
    expect(section).toBeDefined();
    const rendered =
      typeof section?.render === "function" ? (section.render as () => string)() : undefined;
    expect(rendered).toMatch(/untrusted/i);
  });

  it("each tool has a description", () => {
    for (const tool of webToolsExtension.tools ?? []) {
      expect(typeof tool.description).toBe("string");
      expect(tool.description.length).toBeGreaterThan(0);
    }
  });
});

describe("tool result mapping (pi-durable 1.2.0)", () => {
  it("maps the captured tool's `content` to the durable result's `output`", async () => {
    const tool = webToolsExtension.tools?.find((t) => t.name === "get_search_content");
    expect(tool).toBeDefined();
    // Unknown responseId: returns an error-ish text result without any network call.
    const result = await tool!.execute(
      { responseId: "does-not-exist" },
      { callId: "c1" } as never,
      {} as never,
    );
    expect(result).not.toHaveProperty("content");
    const output = result.output as Array<{ type: string; text?: string }>;
    expect(Array.isArray(output)).toBe(true);
    expect(output[0]?.type).toBe("text");
    expect(typeof output[0]?.text).toBe("string");
  });
});

// ─── Activity labels ──────────────────────────────────────────────────────────

describe("computeToolLabel – activity label generation", () => {
  it("web_search → 'Searching the web'", () => {
    expect(computeToolLabel("web_search", {})).toBe("Searching the web");
  });

  it("web_search with query arg → 'Searching the web'", () => {
    expect(computeToolLabel("web_search", { query: "TypeScript generics" })).toBe(
      "Searching the web",
    );
  });

  it("fetch_content with a single url → 'Reading <host>'", () => {
    expect(computeToolLabel("fetch_content", { url: "https://example.com/some/path?q=1" })).toBe(
      "Reading example.com",
    );
  });

  it("fetch_content with a urls array of 1 → 'Reading <host>'", () => {
    expect(
      computeToolLabel("fetch_content", {
        urls: ["https://docs.anthropic.com/page"],
      }),
    ).toBe("Reading docs.anthropic.com");
  });

  it("fetch_content with multiple urls → 'Reading N pages'", () => {
    expect(
      computeToolLabel("fetch_content", {
        urls: ["https://a.com", "https://b.com", "https://c.com"],
      }),
    ).toBe("Reading 3 pages");
  });

  it("fetch_content with no urls → 'Fetching content'", () => {
    expect(computeToolLabel("fetch_content", {})).toBe("Fetching content");
  });

  it("get_search_content → 'Reading saved results'", () => {
    expect(computeToolLabel("get_search_content", { responseId: "abc123" })).toBe(
      "Reading saved results",
    );
  });

  it("unknown tool name → returns the tool name", () => {
    expect(computeToolLabel("bash_exec", {})).toBe("bash_exec");
  });

  it("fetch_content label does not contain a query string", () => {
    const label = computeToolLabel("fetch_content", {
      url: "https://search.example.com/?q=secret+query&page=2",
    });
    // Host only – no '?' and no query string
    expect(label).toBe("Reading search.example.com");
    expect(label).not.toContain("?");
    expect(label).not.toContain("secret");
  });
});

// ─── Budget reset (new run) ──────────────────────────────────────────────────

describe("budget reset per reply", () => {
  it("BotWatcher calls onRunStart exactly once for each new run", async () => {
    let runStartCallCount = 0;
    const { watcher, emitted } = makeWatcher({
      onRunStart: () => {
        runStartCallCount++;
      },
    });
    await watcher.seedFrame(frame());

    // Run 1 (with a folded steer and a tool round), its end, then run 2: the
    // view observer is what resets the budget, synchronously, per run.
    watcher.observe(frame({ run: { inputs: [1] } }));
    watcher.observe(frame({ run: { inputs: [1, 2] } }));
    watcher.observe(
      frame({
        run: { inputs: [1, 2] },
        tools: [{ callId: "c1", name: "web_search", status: "running" }],
      }),
    );
    expect(runStartCallCount).toBe(1);
    watcher.observe(frame({}));
    watcher.observe(frame({ run: { inputs: [3] } }));
    expect(runStartCallCount).toBe(2);

    // A successor starting in the same commit as its predecessor's end is a new run too.
    watcher.observe(frame({ run: { inputs: [4] } }));
    expect(runStartCallCount).toBe(3);

    // Replaying frames through the reducer never resets it, and thinking is announced.
    await watcher.view(frame({ run: { inputs: [4] } }));
    expect(runStartCallCount).toBe(3);
    expect(
      emitted.filter((e) => e.event === "bot.activity" && e.activity === "thinking"),
    ).toHaveLength(1);
  });

  it("does not reset the budget at attach, for an answered run draining, or for a tool round", async () => {
    let runStartCallCount = 0;
    const { watcher } = makeWatcher({ onRunStart: () => void runStartCallCount++ });
    // Attached mid-run: that run began before this watcher existed.
    await watcher.seedFrame(frame({ run: { inputs: [1] } }));
    watcher.observe(frame({ run: { inputs: [1] } }));
    watcher.observe(frame({ run: { inputs: [] } }));
    watcher.observe(
      frame({ run: { inputs: [1] }, tools: [{ callId: "c", name: "ping", status: "running" }] }),
    );
    expect(runStartCallCount).toBe(0);
  });

  it("contains an onRunStart that throws", async () => {
    const { watcher } = makeWatcher({
      onRunStart: () => {
        throw new Error("budget boom");
      },
    });
    await watcher.seedFrame(frame());
    expect(() => watcher.observe(frame({ run: { inputs: [1] } }))).not.toThrow();
  });
});

// ─── Tool-call activity event routing ────────────────────────────────────────

describe("tool slot activity event", () => {
  it("emits bot.activity with activity:'tool', correct tool name and label", async () => {
    const { watcher, emitted } = makeWatcher();
    await watcher.seedFrame(frame());

    // The model's call, with its arguments, then its running slot.
    await watcher.view(
      frame({
        run: { inputs: [1] },
        entries: [
          assistantEntry(10, "", {
            toolCalls: [{ id: "c1", name: "web_search", args: { query: "TypeScript" } }],
          }),
        ],
        tools: [{ callId: "c1", name: "web_search", status: "running" }],
      }),
    );

    const activityEvent = emitted.find((e) => e.event === "bot.activity" && e.activity === "tool");
    expect(activityEvent).toMatchObject({
      event: "bot.activity",
      activity: "tool",
      tool: "web_search",
      label: "Searching the web",
    });
    // The query is never part of a label.
    expect(JSON.stringify(emitted)).not.toContain("TypeScript");
  });

  it("emits 'Reading <host>' label for fetch_content with a single URL", async () => {
    const { watcher, emitted } = makeWatcher();
    await watcher.seedFrame(frame());
    await watcher.view(
      frame({
        run: { inputs: [1] },
        entries: [
          assistantEntry(10, "", {
            toolCalls: [
              { id: "c2", name: "fetch_content", args: { url: "https://nodejs.org/en/docs" } },
            ],
          }),
        ],
        tools: [{ callId: "c2", name: "fetch_content", status: "running" }],
      }),
    );

    expect(emitted.find((e) => e.event === "bot.activity" && e.activity === "tool")).toMatchObject({
      label: "Reading nodejs.org",
    });
  });

  it("falls back to a safe label when the call's arguments were never seen", async () => {
    const { watcher, emitted } = makeWatcher();
    await watcher.seedFrame(frame({ run: { inputs: [1] } }));
    await watcher.view(
      frame({
        run: { inputs: [1] },
        tools: [{ callId: "unseen", name: "fetch_content", status: "running" }],
      }),
    );
    expect(emitted.find((e) => e.event === "bot.activity" && e.activity === "tool")).toMatchObject({
      label: "Fetching content",
    });
  });
});

//

describe("run failure auth classification", () => {
  const failed = (detail: string) => ({ taskId: 1, inputs: [1], reason: "model_error", detail });

  it("auth error detail is classified as auth_required; bot.activity idle is emitted", async () => {
    const { watcher, emitted } = makeWatcher();
    await watcher.seedFrame(frame({ run: { inputs: [1] } }));
    await watcher.view(frame({ failure: failed("API key auth failed for provider anthropic") }));

    const errorEvent = emitted.find((e) => e.event === "bot.error");
    expect(errorEvent).toMatchObject({
      code: "auth_required",
      message: "Anthropic API key is missing or invalid.",
    });
    // bot.activity idle must be emitted after the error.
    expect(emitted.at(-1)).toMatchObject({ event: "bot.activity", activity: "idle" });
  });

  it("oauth error detail is classified as auth_required", async () => {
    const { watcher, emitted } = makeWatcher();
    await watcher.seedFrame(frame({ run: { inputs: [1] } }));
    await watcher.view(frame({ failure: failed("OAuth refresh failed for anthropic") }));
    expect(emitted.find((e) => e.event === "bot.error")).toMatchObject({ code: "auth_required" });
  });

  it("generic error detail is classified as generation_failed; idle is still emitted", async () => {
    const { watcher, emitted } = makeWatcher();
    await watcher.seedFrame(frame({ run: { inputs: [1] } }));
    await watcher.view(frame({ failure: failed("Context window exceeded") }));

    expect(emitted.find((e) => e.event === "bot.error")).toMatchObject({
      code: "generation_failed",
      message: "Generation failed.",
    });
    // No raw upstream message.
    expect(JSON.stringify(emitted)).not.toContain("Context window exceeded");
    expect(emitted.at(-1)).toMatchObject({ event: "bot.activity", activity: "idle" });
  });

  it("raw upstream detail does not appear in any bot.error event", async () => {
    const SENTINEL = "SENTINEL_RAW_ERROR_sk_live_abc123";
    const { watcher, emitted } = makeWatcher();
    await watcher.seedFrame(frame({ run: { inputs: [1] } }));
    await watcher.view(frame({ failure: failed(`HTTP error 503: ${SENTINEL}`) }));
    expect(JSON.stringify(emitted)).not.toContain(SENTINEL);
  });
});

//

describe("isTaskFailedAuthError classification", () => {
  it.each([
    ["API key auth failed for provider anthropic", true],
    ["OAuth refresh failed for anthropic", true],
    ["Credential store read failed for anthropic", true],
    ["OAuth auth derivation failed for anthropic", true],
    ["HTTP 401 Unauthorized", true],
    ["status=403 Forbidden", true],
    ["Unauthorized", true],
    ["Unauthenticated", true],
    ["Context window exceeded", false],
    ["Model response ended with stop reason error", false],
    ["Rate limit reached", false],
    ["Timeout after 30 seconds", false],
    // re-review (b): 'auth' must be matched as a whole word; 'author' must not match.
    ["Error written by the file author", false],
    ["Invalid authority header", false],
    ["Authorization granted", false],
    // re-review (b) correction: 401/403 must be whole numbers; longer tokens must not match.
    ["used 4012 tokens", false],
    ["error 14030", false],
    ["rate limit 429", false],
    // Anthropic error type strings embedded in message.
    ['401 {"type":"error","error":{"type":"authentication_error"}}', true],
    ["authentication_error", true],
    ["permission_error", true],
  ])("%s → %s", (message, expected) => {
    expect(isTaskFailedAuthError(message)).toBe(expected);
  });

  it("structured detail with authentication_error classifies as auth (overrides message)", () => {
    expect(
      isTaskFailedAuthError("Generation failed", {
        error: { type: "authentication_error", message: "Invalid API key" },
      }),
    ).toBe(true);
  });

  it("structured detail with permission_error classifies as auth", () => {
    expect(
      isTaskFailedAuthError("Generation failed", { error: { type: "permission_error" } }),
    ).toBe(true);
  });

  it("structured detail with HTTP 401 status classifies as auth", () => {
    expect(isTaskFailedAuthError("Generation failed", { status: 401 })).toBe(true);
  });

  it("structured detail with non-auth status falls back to message (not auth)", () => {
    expect(isTaskFailedAuthError("Context window exceeded", { status: 429 })).toBe(false);
  });
});
