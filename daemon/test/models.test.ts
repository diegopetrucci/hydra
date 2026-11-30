import { describe, expect, it } from "vitest";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import type { Model } from "@earendil-works/pi-ai";
import { BOT_MODEL, createModels } from "../src/models.js";

const OAUTH_TOKEN = "sk-ant-oat-test-token";

type Captured = { headers: Headers; body: string };

/** Run one synthetic OAuth request with a session id and capture what it sends. */
async function capture(model: Model<"anthropic-messages">): Promise<Captured> {
  let captured: Captured | undefined;
  const fakeFetch: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    captured = { headers: request.headers, body: await request.text() };
    return new Response(
      JSON.stringify({ type: "error", error: { type: "api_error", message: "stop" } }),
      {
        status: 400,
        headers: { "content-type": "application/json" },
      },
    );
  };
  const models = createModels();
  const result = await models.complete(
    model,
    {
      systemPrompt: "Be brief.",
      messages: [{ role: "user", content: "hi", timestamp: Date.now() }],
    },
    { apiKey: OAUTH_TOKEN, sessionId: "session-1", fetch: fakeFetch, maxRetries: 0 },
  );
  expect(result.stopReason).toBe("error");
  if (!captured) throw new Error("no request captured");
  return captured;
}

describe("Anthropic message threads", () => {
  it("are switched off on the bot model, other compat fields preserved", () => {
    const model = createModels().getModel(BOT_MODEL.provider, BOT_MODEL.modelId);
    expect(model).toBeDefined();
    expect((model as Model<"anthropic-messages">).compat?.supportsMessageThreads).toBe(false);

    const original = anthropicProvider()
      .getModels()
      .find((m) => m.id === BOT_MODEL.modelId)!;
    expect(model).toMatchObject({
      id: original.id,
      baseUrl: original.baseUrl,
      compat: { ...original.compat, supportsMessageThreads: false },
    });
  });

  it("are off on every Anthropic model, in getModels and getAllModels", () => {
    const models = createModels();
    const all = models.getAllModels("anthropic");
    expect(all.length).toBeGreaterThan(0);
    for (const m of [...models.getModels("anthropic"), ...all]) {
      if ("compat" in m) {
        expect((m as Model<"anthropic-messages">).compat?.supportsMessageThreads).toBe(false);
      }
    }
  });

  it("send no thread beta or body with a session id, and keep the Claude Code identity", async () => {
    const model = createModels().getModel(
      BOT_MODEL.provider,
      BOT_MODEL.modelId,
    ) as Model<"anthropic-messages">;
    const { headers, body } = await capture(model);

    expect(headers.get("anthropic-beta") ?? "").not.toMatch(/thread/i);
    expect(JSON.parse(body)).not.toHaveProperty("thread");
    // Claude Code identity for an OAuth token survives the override.
    expect(headers.get("anthropic-beta")).toContain("claude-code-20250219");
    expect(headers.get("x-app")).toBe("cli");
    expect(headers.get("user-agent")).toMatch(/claude-cli/);
    expect(body).toContain("You are Claude Code");
  });

  it("would be sent without the override (the capture detects threads)", async () => {
    const stock = anthropicProvider()
      .getModels()
      .find((m) => m.id === BOT_MODEL.modelId)! as Model<"anthropic-messages">;
    const { headers, body } = await capture(stock);
    const threaded =
      /thread/i.test(headers.get("anthropic-beta") ?? "") || body.includes('"thread"');
    expect(threaded).toBe(true);
  });
});
