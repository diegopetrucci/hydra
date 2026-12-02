/**
 * openai-login.test.ts
 *
 * The ChatGPT sign-in around pi-ai's flow: the login options, the throwaway
 * credential store, the models-list check, the error mapping, the OAuth-only
 * registration of OpenAI, and what a provider switch does to a conversation's
 * history when it is serialised for the other provider. No network: the flow is a
 * stub and every request goes to a fake fetch.
 */

import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import type {
  AssistantMessage,
  AuthInteraction,
  Context,
  Credential,
  LoginOptions,
  Model,
  MutableModels,
} from "@earendil-works/pi-ai";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { Harness, MemoryStorage, createRegistry } from "@earendil-works/pi-durable";
import {
  LOGIN_FAILURE_MESSAGES,
  PROVIDER_MODELS,
  classifyLoginError,
  createLoginFn,
  createModels,
  createTestModels,
  modelForProvider,
} from "../src/models.js";
import { DaemonCore } from "../src/daemon-core.js";
import type { LoginFn } from "../src/auth-manager.js";
import type { ProtocolEvent } from "../src/protocol.js";

const ctx = BACKGROUND_CONTEXT;
const ACCESS = "SENTINEL_OPENAI_ACCESS";
const URL_SECRET =
  "https://auth.example.test/authorize?state=SENTINEL_STATE&code_challenge=SENTINEL_CHALLENGE";

const credential = (): Credential => ({
  type: "oauth",
  access: ACCESS,
  refresh: "SENTINEL_OPENAI_REFRESH",
  expires: Date.now() + 3_600_000,
});

let dirs: string[] = [];
beforeEach(() => {
  dirs = [];
});
afterEach(async () => {
  vi.restoreAllMocks();
  for (const d of dirs) await rm(d, { recursive: true, force: true });
});
async function dataDir(): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), "hydra-openai-login-"));
  dirs.push(d);
  return d;
}

const interaction = (signal?: AbortSignal): AuthInteraction => ({
  signal,
  notify: () => {},
  prompt: async () => "",
});

/** A scratch Models whose login captures its options and returns `credential()`. */
function scratch(capture: { options?: LoginOptions } = {}): () => MutableModels {
  return () => {
    const models = createModels(new InMemoryCredentialStore());
    vi.spyOn(models, "login").mockImplementation(async (_p, _t, _i, options) => {
      capture.options = options;
      return credential();
    });
    return models;
  };
}

const catalog = (slugs: Array<{ slug: string; visibility?: string }>): typeof fetch =>
  (async () => new Response(JSON.stringify({ models: slugs }), { status: 200 })) as typeof fetch;

describe("createLoginFn", () => {
  it("passes the agent name and a stable UUID device id to the login", async () => {
    const dir = await dataDir();
    const first: { options?: LoginOptions } = {};
    const second: { options?: LoginOptions } = {};
    const fetchFn = catalog([{ slug: "gpt-6.2-sol" }]);
    await createLoginFn(dir, { fetch: fetchFn, scratchModels: scratch(first) })(
      "openai",
      "oauth",
      interaction(),
    );
    await createLoginFn(dir, { fetch: fetchFn, scratchModels: scratch(second) })(
      "openai",
      "oauth",
      interaction(),
    );
    expect(first.options?.agentName).toBe("Hydra");
    expect(first.options?.getDeviceId?.()).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
    expect(second.options?.getDeviceId?.()).toBe(first.options?.getDeviceId?.());
  });

  it("accepts a catalog that lists the model, whatever its visibility", async () => {
    const dir = await dataDir();
    const login = createLoginFn(dir, {
      fetch: catalog([{ slug: "other" }, { slug: "gpt-6.2-sol", visibility: "hide" }]),
      scratchModels: scratch(),
    });
    await expect(login("openai", "oauth", interaction())).resolves.toMatchObject({ type: "oauth" });
  });

  it("sends the bearer to the models list without following redirects", async () => {
    const dir = await dataDir();
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchFn: typeof fetch = async (input, init) => {
      calls.push({ url: String(input), init: init ?? {} });
      return new Response(JSON.stringify({ models: [{ slug: "gpt-6.2-sol" }] }));
    };
    await createLoginFn(dir, { fetch: fetchFn, scratchModels: scratch() })(
      "openai",
      "oauth",
      interaction(),
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://api.openai.com/v1/models");
    expect(calls[0]!.init.redirect).toBe("error");
    expect((calls[0]!.init.headers as Record<string, string>)["authorization"]).toBe(
      `Bearer ${ACCESS}`,
    );
  });

  it.each([
    ["a well-formed list without the model", catalog([{ slug: "other" }]), "model_unavailable"],
    [
      "a non-200 answer",
      (async () => new Response("SENTINEL_BODY", { status: 503 })) as typeof fetch,
      "catalog_unavailable",
    ],
    [
      "a malformed body",
      (async () => new Response("<html>SENTINEL_BODY</html>")) as typeof fetch,
      "catalog_unavailable",
    ],
    [
      "a body without a models list",
      (async () => new Response(JSON.stringify({ data: [] }))) as typeof fetch,
      "catalog_unavailable",
    ],
    [
      "an entry without a slug",
      (async () => new Response(JSON.stringify({ models: [{}] }))) as typeof fetch,
      "catalog_unavailable",
    ],
    [
      "a network error",
      (async () => {
        throw new Error("SENTINEL_NETWORK connect ECONNRESET");
      }) as typeof fetch,
      "catalog_unavailable",
    ],
  ])("%s fails the login as %s", async (_name, fetchFn, code) => {
    const dir = await dataDir();
    const login = createLoginFn(dir, { fetch: fetchFn, scratchModels: scratch() });
    const failure = await login("openai", "oauth", interaction()).catch((e: unknown) => e);
    expect(classifyLoginError(failure)).toBe(code);
    expect(String(failure)).not.toContain("SENTINEL");
  });

  it("a cancel during the check is a cancel, not a catalog failure", async () => {
    const dir = await dataDir();
    const abort = new AbortController();
    const fetchFn: typeof fetch = async (_input, init) => {
      abort.abort(new Error("Login cancelled"));
      init?.signal?.throwIfAborted();
      return new Response("{}");
    };
    const login = createLoginFn(dir, { fetch: fetchFn, scratchModels: scratch() });
    const failure = await login("openai", "oauth", interaction(abort.signal)).catch(
      (e: unknown) => e,
    );
    expect(classifyLoginError(failure)).not.toBe("catalog_unavailable");
  });

  it("does not create or use the device id for Claude", async () => {
    const dir = await dataDir();
    const capture: { options?: LoginOptions } = {};
    await createLoginFn(dir, { scratchModels: scratch(capture) })(
      "anthropic",
      "oauth",
      interaction(),
    );
    expect(capture.options?.getDeviceId).toBeUndefined();
    await expect(stat(join(dir, "device-id"))).rejects.toThrow();
  });

  it("does not check the catalog for Claude", async () => {
    const dir = await dataDir();
    const fetchFn = vi.fn();
    await createLoginFn(dir, { fetch: fetchFn as never, scratchModels: scratch() })(
      "anthropic",
      "oauth",
      interaction(),
    );
    expect(fetchFn).not.toHaveBeenCalled();
  });
});

describe("login errors", () => {
  it.each([
    ["ChatGPT authorization failed: subscription_sharing_user_not_eligible", "not_eligible"],
    ["OpenAI OAuth grant did not include chatgpt.tokens.use.direct", "plan_usage_declined"],
    ["Port 1455 is in use, probably by an unfinished login", "port_in_use"],
    ["Login cancelled", "cancelled"],
  ])("maps %j to %s", (message, code) => {
    expect(classifyLoginError(new Error(message))).toBe(code);
  });

  it("leaves other errors unclassified", () => {
    expect(classifyLoginError(new Error("anything else"))).toBeUndefined();
  });

  it("emits auth.failed with a code and a fixed message, never the raw error or the url", async () => {
    const stderr: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
      stderr.push(String(chunk));
      return true;
    });
    const events: ProtocolEvent[] = [];
    const failing: LoginFn = async (_p, _t, i) => {
      i.notify({ type: "auth_url", url: URL_SECRET });
      throw new Error(
        `ChatGPT authorization failed: subscription_sharing_user_not_eligible ${URL_SECRET}`,
      );
    };
    const { models } = await createTestModels();
    const harness = await Harness.open(
      new MemoryStorage(),
      { models, registry: createRegistry() },
      ctx,
    );
    const core = new DaemonCore(
      harness,
      models,
      (e) => events.push(e),
      ctx,
      new InMemoryCredentialStore(),
      failing,
    );
    await core.start();
    try {
      await core.handleRequest({ id: "1", type: "auth.login", providerId: "openai" });
      await vi.waitFor(() => expect(events.some((e) => e.event === "auth.failed")).toBe(true));
      expect(events.find((e) => e.event === "auth.failed")).toMatchObject({
        code: "not_eligible",
        message: LOGIN_FAILURE_MESSAGES.not_eligible,
      });
      // The authorization URL is in the auth.url frame and nowhere else.
      const others = events.filter((e) => e.event !== "auth.url");
      expect(JSON.stringify(others)).not.toContain("SENTINEL_STATE");
      expect(stderr.join("")).not.toContain("SENTINEL_STATE");
      expect(events.filter((e) => e.event === "auth.changed")).toHaveLength(0);
    } finally {
      await core.close();
      await harness.close(ctx);
    }
  });
});

describe("OpenAI registration", () => {
  it("is ChatGPT OAuth only: no ambient OPENAI_API_KEY is resolved", async () => {
    vi.stubEnv("OPENAI_API_KEY", "SENTINEL_ENV_KEY");
    try {
      const models = createModels(new InMemoryCredentialStore());
      expect(await models.getAuth("openai")).toBeUndefined();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("pins gpt-6.2-sol at medium reasoning, which its catalog supports", () => {
    const pinned = modelForProvider("openai", PROVIDER_MODELS)!;
    expect(pinned).toMatchObject({ modelId: "gpt-6.2-sol", thinkingLevel: "medium" });
    const model = createModels().getModel("openai", "gpt-6.2-sol");
    expect(model).toBeDefined();
    expect(model!.thinkingLevelMap?.["medium"]).toBe("medium");
    expect(modelForProvider("anthropic")?.thinkingLevel).toBeUndefined();
  });
});

// ─── History across a provider switch ────────────────────────────────────────

const usage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

/** The request body the real serialiser builds for `model` over `context`. */
async function bodyFor(model: Model<never>, context: Context, apiKey: string): Promise<string> {
  let body = "";
  const fakeFetch: typeof fetch = async (input, init) => {
    body = await new Request(input, init).text();
    return new Response(JSON.stringify({ error: { message: "stop", type: "api_error" } }), {
      status: 400,
      headers: { "content-type": "application/json" },
    });
  };
  // OpenAI is OAuth-only, so its request authenticates from a stored credential.
  const store = new InMemoryCredentialStore();
  if (model.provider === "openai") {
    await store.modify("openai", async () => ({ ...credential(), access: apiKey }) as Credential);
  }
  const result = await createModels(store).complete(model as never, context, {
    ...(model.provider === "openai" ? {} : { apiKey }),
    fetch: fakeFetch,
    maxRetries: 0,
  });
  expect(result.stopReason).toBe("error");
  return body;
}

function history(provider: string, api: string, model: string, toolId: string): Context {
  const assistant = (content: AssistantMessage["content"], stopReason: "toolUse" | "stop") =>
    ({
      role: "assistant",
      content,
      api,
      provider,
      model,
      usage,
      stopReason,
      timestamp: 2,
    }) as AssistantMessage;
  return {
    systemPrompt: "Be brief.",
    messages: [
      { role: "user", content: "look this up", timestamp: 1 },
      assistant(
        [
          { type: "thinking", thinking: "reasoning", thinkingSignature: "SENTINEL_SIGNATURE" },
          { type: "toolCall", id: toolId, name: "web_search", arguments: { q: "x" } },
        ],
        "toolUse",
      ),
      {
        role: "toolResult",
        toolCallId: toolId,
        toolName: "web_search",
        content: [{ type: "text", text: "found it" }],
        isError: false,
        timestamp: 3,
      },
      assistant([{ type: "text", text: "here you go" }], "stop"),
      { role: "user", content: "and now?", timestamp: 4 },
    ],
  };
}

describe("history serialised for the other provider", () => {
  it("Claude history reaches the Responses API without Claude's signed thinking", async () => {
    const model = createModels().getModel("openai", "gpt-6.2-sol")!;
    const body = await bodyFor(
      model as never,
      history("anthropic", "anthropic-messages", "claude-sonnet-5-5", "toolu_01ABC"),
      ACCESS,
    );
    expect(body).not.toContain("SENTINEL_SIGNATURE");
    const parsed = JSON.parse(body) as { input: Array<Record<string, unknown>> };
    const call = parsed.input.find((i) => i["type"] === "function_call");
    const output = parsed.input.find((i) => i["type"] === "function_call_output");
    expect(call).toBeDefined();
    expect(output?.["call_id"]).toBe(call?.["call_id"]);
  });

  it("ChatGPT history reaches Messages without its reasoning and with valid tool ids", async () => {
    const model = createModels().getModel("anthropic", "claude-sonnet-5-5")!;
    const body = await bodyFor(
      model as never,
      history("openai", "openai-responses", "gpt-6.2-sol", "call_abc|fc_123"),
      "sk-ant-api-test",
    );
    expect(body).not.toContain("SENTINEL_SIGNATURE");
    const parsed = JSON.parse(body) as {
      messages: Array<{ content: unknown }>;
    };
    const blocks = parsed.messages.flatMap((m) =>
      Array.isArray(m.content) ? m.content : [],
    ) as Array<Record<string, unknown>>;
    const use = blocks.find((b) => b["type"] === "tool_use");
    const result = blocks.find((b) => b["type"] === "tool_result");
    expect(use?.["id"]).toMatch(/^[a-zA-Z0-9_-]+$/);
    expect(result?.["tool_use_id"]).toBe(use?.["id"]);
  });
});
