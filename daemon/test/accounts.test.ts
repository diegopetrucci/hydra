/**
 * accounts.test.ts
 *
 * Two signed-in providers, the active one, and the live switch, over the
 * DaemonCore protocol. Two faux providers stand in for Claude and ChatGPT; the
 * login is a stub that returns a credential. No network, no fixed sleeps: every
 * wait is on an event or a state.
 */

import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { Harness, MemoryStorage, createRegistry } from "@earendil-works/pi-durable";
import type { ConversationId } from "@earendil-works/pi-durable";
import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";
import type { FauxProviderHandle } from "@earendil-works/pi-ai/providers/faux";
import type { Credential } from "@earendil-works/pi-ai";
import {
  createTestModels,
  TEST_BOT_MODEL,
  TEST_BOT_MODEL_2,
  TEST_BOT_MODELS,
} from "../src/models.js";
import type { BotModel } from "../src/models.js";
import { BotsRegistryDoc, metaToRecord } from "../src/docs.js";
import { ProviderStateStore } from "../src/active-provider.js";
import { DaemonCore } from "../src/daemon-core.js";
import type { LoginFn } from "../src/auth-manager.js";
import type { ProtocolEvent } from "../src/protocol.js";

const ctx = BACKGROUND_CONTEXT;
const A = TEST_BOT_MODEL.provider;
const B = TEST_BOT_MODEL_2.provider;
const SECRET = "SENTINEL_ACCESS_TOKEN_123";

type Result = { id: string; type: string; result?: any; error?: { code: string } };

interface Fixture {
  core: DaemonCore;
  harness: Harness;
  events: ProtocolEvent[];
  faux: FauxProviderHandle;
  faux2: FauxProviderHandle;
  credentials: InMemoryCredentialStore;
  req: (type: string, extra?: Record<string, unknown>) => Promise<Result>;
  signIn: (providerId: string) => Promise<void>;
  createBot: (name: string) => Promise<string>;
}

let dirs: string[] = [];
let toClose: Array<() => Promise<void>> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const close of toClose) await close();
  toClose = [];
  for (const d of dirs) await rm(d, { recursive: true, force: true });
  dirs = [];
});

async function tempDir(): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), "hydra-accounts-"));
  dirs.push(d);
  return d;
}

const testCredential = (): Credential => ({
  type: "oauth",
  access: SECRET,
  refresh: "SENTINEL_REFRESH_TOKEN",
  expires: Date.now() + 3_600_000,
});

const oauthCredential = (): Extract<Credential, { type: "oauth" }> => ({
  type: "oauth",
  access: SECRET,
  refresh: "SENTINEL_REFRESH_TOKEN",
  expires: Date.now() + 3_600_000,
});

const stubLogin: LoginFn = async (): Promise<Credential> => testCredential();

async function setup(
  options: {
    loginFn?: LoginFn;
    credentials?: InMemoryCredentialStore;
    stateDir?: string;
    stateStore?: ProviderStateStore;
    enableIntro?: boolean;
    harness?: Harness;
    models?: Awaited<ReturnType<typeof createTestModels>>;
    botModels?: readonly BotModel[];
    start?: boolean;
  } = {},
): Promise<Fixture> {
  const made = options.models ?? (await createTestModels(undefined, { secondProvider: true }));
  const harness =
    options.harness ??
    (await Harness.open(
      new MemoryStorage(),
      { models: made.models, registry: createRegistry() },
      ctx,
    ));
  const credentials = options.credentials ?? new InMemoryCredentialStore();
  const events: ProtocolEvent[] = [];
  const core = new DaemonCore(
    harness,
    made.models,
    (e) => events.push(e),
    ctx,
    credentials,
    options.loginFn ?? stubLogin,
    [],
    undefined,
    options.enableIntro ?? false,
    undefined,
    undefined,
    options.botModels ?? TEST_BOT_MODELS,
    undefined,
    false, // createPrimaryBot
    undefined,
    options.stateStore ?? new ProviderStateStore(options.stateDir),
  );
  toClose.push(async () => {
    await core.close();
    if (!options.harness) await harness.close(ctx);
  });
  if (options.start !== false) await core.start();
  let n = 0;
  const req: Fixture["req"] = async (type, extra = {}) =>
    (await core.handleRequest({ id: `r${++n}`, type, ...extra } as never)) as Result;
  const changed = (): number => events.filter((e) => e.event === "auth.changed").length;
  return {
    core,
    harness,
    events,
    faux: made.faux,
    faux2: made.faux2,
    credentials,
    req,
    async signIn(providerId) {
      const before = changed();
      const res = await req("auth.login", { providerId });
      expect(res.type).toBe("result");
      await vi.waitFor(() => expect(changed()).toBeGreaterThan(before));
    },
    async createBot(name) {
      const res = await req("bots.create", { name });
      return res.result.id as string;
    },
  };
}

/** The model and reasoning level a bot's conversation runs with. */
async function agentOf(harness: Harness, botId: string): Promise<string> {
  const conv = await harness.conversation(Number(botId) as ConversationId, ctx);
  const agent = await conv!.agent(ctx);
  return `${agent.model?.provider}/${agent.model?.modelId}@${agent.thinkingLevel ?? "off"}`;
}

async function recordOf(harness: Harness, botId: string): Promise<string> {
  const registry = await harness.snapshot(BotsRegistryDoc, ctx);
  const r = registry!.bots[botId]!;
  return `${r["provider"]}/${r["modelId"]}`;
}

const ON_A = `${A}/${TEST_BOT_MODEL.modelId}@off`;
const ON_B = `${B}/${TEST_BOT_MODEL_2.modelId}@medium`;

function captureStderr(): () => string {
  const chunks: string[] = [];
  vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
    chunks.push(String(chunk));
    return true;
  });
  return () => chunks.join("");
}

describe("which provider is active", () => {
  it("the most recent sign-in wins when nothing was picked", async () => {
    const fx = await setup();
    const bot = await fx.createBot("One");
    expect((await fx.req("auth.status")).result.activeProvider).toBeNull();

    await fx.signIn(A);
    expect((await fx.req("auth.status")).result.activeProvider).toBe(A);
    await fx.signIn(B);

    const status = (await fx.req("auth.status")).result;
    expect(status.activeProvider).toBe(B);
    expect(status.providers).toEqual([
      { providerId: A, type: "oauth", source: "stored" },
      { providerId: B, type: "oauth", source: "stored" },
    ]);
    expect(await agentOf(fx.harness, bot)).toBe(ON_B);
    expect(await recordOf(fx.harness, bot)).toBe(`${B}/${TEST_BOT_MODEL_2.modelId}`);
    // The app sees only the active model, so it never shows a picker.
    expect((await fx.req("models.list")).result).toEqual([
      { provider: B, modelId: TEST_BOT_MODEL_2.modelId, name: expect.any(String), default: true },
    ]);
  });

  it("a pick sticks across a later sign-in and across re-auth", async () => {
    const fx = await setup();
    const bot = await fx.createBot("One");
    await fx.signIn(A);
    await fx.signIn(B);

    const picked = await fx.req("auth.setActiveProvider", { providerId: A });
    expect(picked.result).toEqual({ activeProvider: A, moved: 1 });
    expect(await agentOf(fx.harness, bot)).toBe(ON_A);

    await fx.signIn(B); // re-auth of the other provider
    await fx.signIn(A); // re-auth of the picked one
    expect((await fx.req("auth.status")).result.activeProvider).toBe(A);
    expect(await agentOf(fx.harness, bot)).toBe(ON_A);
  });

  it("signing out of the active provider moves every bot to the other", async () => {
    const fx = await setup();
    const bots = [await fx.createBot("One"), await fx.createBot("Two")];
    await fx.signIn(A);
    await fx.signIn(B);
    await fx.req("auth.setActiveProvider", { providerId: B });
    fx.events.length = 0;

    const out = await fx.req("auth.logout", { providerId: B });
    expect(out.result).toEqual({ loggedOut: true, activeProvider: A });
    for (const bot of bots) {
      expect(await agentOf(fx.harness, bot)).toBe(ON_A);
      expect(await recordOf(fx.harness, bot)).toBe(`${A}/${TEST_BOT_MODEL.modelId}`);
    }
    // Every moved bot is announced, then the account state, in that order.
    const names = fx.events.map((e) => e.event);
    expect(names).toEqual(["bot.updated", "bot.updated", "auth.changed"]);
    expect(fx.events.at(-1)).toMatchObject({ event: "auth.changed", activeProvider: A });
  });

  it("signing out of the other provider changes nothing", async () => {
    const fx = await setup();
    const bot = await fx.createBot("One");
    await fx.signIn(A);
    await fx.signIn(B);
    const out = await fx.req("auth.logout", { providerId: A });
    expect(out.result).toEqual({ loggedOut: true, activeProvider: B });
    expect(await agentOf(fx.harness, bot)).toBe(ON_B);
  });

  it("signing out of the only provider leaves none active and the bots where they are", async () => {
    const fx = await setup();
    const bot = await fx.createBot("One");
    await fx.signIn(B);
    expect(await agentOf(fx.harness, bot)).toBe(ON_B);

    const out = await fx.req("auth.logout", { providerId: B });
    expect(out.result).toEqual({ loggedOut: true, activeProvider: null });
    expect(await agentOf(fx.harness, bot)).toBe(ON_B);
    // The model a new bot gets is the default provider's.
    expect((await fx.req("models.list")).result[0]).toMatchObject({ provider: A });
    const second = await fx.createBot("Two");
    expect(await agentOf(fx.harness, second)).toBe(ON_A);
    expect(fx.events.filter((e) => e.event === "auth.changed").at(-1)).toMatchObject({
      activeProvider: null,
    });
  });

  it("refuses a pick of a provider that is not signed in, and an unknown one", async () => {
    const fx = await setup();
    await fx.signIn(A);
    const notSignedIn = await fx.req("auth.setActiveProvider", { providerId: B });
    expect(notSignedIn.error?.code).toBe("not_signed_in");
    const unknown = await fx.req("auth.setActiveProvider", { providerId: "nope" });
    expect(unknown.error?.code).toBe("bad_request");
    const missing = await fx.req("auth.setActiveProvider", {});
    expect(missing.error?.code).toBe("bad_request");
    expect((await fx.req("auth.status")).result.activeProvider).toBe(A);
  });

  it("a second pick of the active provider moves nothing", async () => {
    const fx = await setup();
    await fx.createBot("One");
    await fx.signIn(A);
    await fx.signIn(B);
    fx.events.length = 0;
    expect((await fx.req("auth.setActiveProvider", { providerId: B })).result.moved).toBe(0);
    expect(fx.events.filter((e) => e.event === "bot.updated")).toHaveLength(0);
  });
});

describe("the live switch", () => {
  it("a reply in flight finishes on the old model; the next message runs on the new one", async () => {
    const fx = await setup();
    const bot = await fx.createBot("One");
    await fx.signIn(A);

    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    fx.faux.setResponses([
      async () => {
        await gate;
        return fauxAssistantMessage(fauxText("old model answer"));
      },
    ]);
    const sent = await fx.req("bots.send", { botId: bot, text: "hi", clientMessageId: "m1" });
    expect(sent.result).toEqual({ accepted: true });
    // The request is prepared and running on A.
    await vi.waitFor(() => expect(fx.faux.state.callCount).toBe(1));

    await fx.signIn(B);
    expect(await agentOf(fx.harness, bot)).toBe(ON_B);

    release();
    await vi.waitFor(() =>
      expect(fx.events.filter((e) => e.event === "message.completed")).toHaveLength(1),
    );
    expect(fx.events.some((e) => e.event === "bot.error")).toBe(false);
    expect(fx.faux2.state.callCount).toBe(0);

    fx.faux2.setResponses([fauxAssistantMessage(fauxText("new model answer"))]);
    await fx.req("bots.send", { botId: bot, text: "again", clientMessageId: "m2" });
    await vi.waitFor(() =>
      expect(fx.events.filter((e) => e.event === "message.completed")).toHaveLength(2),
    );
    expect(fx.faux2.state.callCount).toBe(1);
    expect(fx.faux.state.callCount).toBe(1);
  });

  it("a bot created while a switch is under way is on the new model", async () => {
    const fx = await setup();
    await fx.createBot("One");
    await fx.signIn(A);
    const [late] = await Promise.all([fx.createBot("Late"), fx.signIn(B)]);
    expect(await agentOf(fx.harness, late)).toBe(ON_B);
    const bots = (await fx.req("bots.list")).result as { model: string }[];
    expect(new Set(bots.map((b) => b.model))).toEqual(
      new Set([`${B}/${TEST_BOT_MODEL_2.modelId}`]),
    );
  });

  it("switching back clears the reasoning level", async () => {
    const fx = await setup();
    const bot = await fx.createBot("One");
    await fx.signIn(B);
    expect(await agentOf(fx.harness, bot)).toBe(ON_B);
    await fx.signIn(A);
    expect(await agentOf(fx.harness, bot)).toBe(ON_A);
  });

  it("a bot's preview and time written during the move survive it", async () => {
    const fx = await setup();
    const bot = await fx.createBot("One");
    await fx.signIn(A);
    const timeOf = async (): Promise<string> =>
      ((await fx.req("bots.list")).result as { lastMessageAt: string }[])[0]!.lastMessageAt;
    const before = await timeOf();
    // Hold the sweep's own commit: it has chosen the bots to move and read their
    // records, and has not yet written or merged anything.
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let entered!: () => void;
    const inSweep = new Promise<void>((r) => (entered = r));
    const commit = fx.harness.commit.bind(fx.harness);
    let first = true;
    vi.spyOn(fx.harness, "commit").mockImplementation(async (...args) => {
      if (first) {
        first = false;
        entered();
        await gate;
      }
      return commit(...args);
    });
    const switching = fx.signIn(B);
    await inSweep;
    fx.faux.setResponses([fauxAssistantMessage(fauxText("hello there"))]);
    await fx.req("bots.send", { botId: bot, text: "hi", clientMessageId: "m1" });
    await vi.waitFor(() =>
      expect(fx.events.filter((e) => e.event === "message.completed")).toHaveLength(1),
    );
    release();
    await switching;
    const info = ((await fx.req("bots.list")).result as { lastMessagePreview: string }[])[0]!;
    expect(info.lastMessagePreview).toContain("hello there");
    expect(await timeOf()).not.toBe(before);
    expect(await timeOf()).not.toBe("");
    expect(await agentOf(fx.harness, bot)).toBe(ON_B);
  });
});

describe("startup", () => {
  async function seed(harness: Harness, model: BotModel, name: string): Promise<string> {
    const conv = await harness.createConversation(
      {
        ownership: { kind: "ownerless" },
        agent: { model: { provider: model.provider, modelId: model.modelId } },
        init: async (tx, convId) => {
          (await tx.doc(BotsRegistryDoc)).bots[String(convId)] = metaToRecord({
            name,
            role: "",
            instructions: "",
            provider: model.provider,
            modelId: model.modelId,
            createdAt: new Date(0).toISOString(),
            lastMessagePreview: "",
            lastMessageAt: "",
          });
        },
      },
      ctx,
    );
    return String(conv.id);
  }

  it("moves bots to the stored active provider and remembers it across a restart", async () => {
    const stateDir = await tempDir();
    const made = await createTestModels(undefined, { secondProvider: true });
    const harness = await Harness.open(
      new MemoryStorage(),
      { models: made.models, registry: createRegistry() },
      ctx,
    );
    const credentials = new InMemoryCredentialStore();
    const first = await setup({ stateDir, harness, models: made, credentials });
    const bot = await first.createBot("One");
    await first.signIn(A);
    await first.signIn(B);
    await first.req("auth.setActiveProvider", { providerId: A });
    await first.core.close();
    toClose.pop();

    // A bot drifted back onto B while the daemon was down; the stored pick says A.
    const drifted = await seed(harness, TEST_BOT_MODEL_2, "Drifted");
    const second = await setup({ stateDir, harness, models: made, credentials });
    toClose.push(() => harness.close(ctx));
    expect((await second.req("auth.status")).result.activeProvider).toBe(A);
    expect(await agentOf(harness, bot)).toBe(ON_A);
    expect(await agentOf(harness, drifted)).toBe(ON_A);
    // No auth.changed at startup: the app reads auth.status.
    expect(second.events.some((e) => e.event === "auth.changed")).toBe(false);
    expect(JSON.parse(await readFile(join(stateDir, "provider-state.json"), "utf-8"))).toEqual({
      version: 1,
      active: A,
      explicit: true,
    });
  });

  it("repairs a stored provider that is no longer signed in", async () => {
    const stateDir = await tempDir();
    await new ProviderStateStore(stateDir).save({ version: 1, active: B, explicit: true });
    const credentials = new InMemoryCredentialStore();
    await credentials.modify(A, async () => testCredential());
    const made = await createTestModels(undefined, { secondProvider: true });
    const harness = await Harness.open(
      new MemoryStorage(),
      { models: made.models, registry: createRegistry() },
      ctx,
    );
    const bot = await seed(harness, TEST_BOT_MODEL_2, "Stranded");
    const fx = await setup({ stateDir, harness, models: made, credentials });
    toClose.push(() => harness.close(ctx));
    expect((await fx.req("auth.status")).result.activeProvider).toBe(A);
    expect(await agentOf(harness, bot)).toBe(ON_A);
  });

  it("signed out, leaves a bot on a pinned model alone and moves a stale one to the default", async () => {
    const made = await createTestModels(undefined, { secondProvider: true });
    const harness = await Harness.open(
      new MemoryStorage(),
      { models: made.models, registry: createRegistry() },
      ctx,
    );
    const pinned = await seed(harness, TEST_BOT_MODEL_2, "Pinned");
    const stale = await seed(
      harness,
      { provider: "anthropic", modelId: "claude-haiku-4-5" },
      "Stale",
    );
    const fx = await setup({ harness, models: made });
    toClose.push(() => harness.close(ctx));
    expect((await fx.req("auth.status")).result.activeProvider).toBeNull();
    // The reasoning level was never set on the fixture's agent, so only provider and model are pinned.
    expect(await agentOf(harness, pinned)).toMatch(
      new RegExp(`^${B}/${TEST_BOT_MODEL_2.modelId}@`),
    );
    expect(await agentOf(harness, stale)).toBe(ON_A);
  });

  it("a restart with nothing to move writes nothing", async () => {
    const stateDir = await tempDir();
    const made = await createTestModels(undefined, { secondProvider: true });
    const harness = await Harness.open(
      new MemoryStorage(),
      { models: made.models, registry: createRegistry() },
      ctx,
    );
    const credentials = new InMemoryCredentialStore();
    const first = await setup({ stateDir, harness, models: made, credentials });
    await first.createBot("One");
    await first.signIn(B);
    await first.core.close();
    toClose.pop();
    const commit = vi.spyOn(harness, "commit");
    await setup({ stateDir, harness, models: made, credentials });
    toClose.push(() => harness.close(ctx));
    expect(commit).not.toHaveBeenCalled();
  });
});

describe("login and credentials", () => {
  it("publishes only a login that is still current", async () => {
    let release!: (c: Credential) => void;
    let markStarted!: () => void;
    const started = new Promise<void>((r) => (markStarted = r));
    const slow: LoginFn = () =>
      new Promise<Credential>((resolve) => {
        release = resolve;
        markStarted();
      });
    const fx = await setup({ loginFn: slow });
    const res = await fx.req("auth.login", { providerId: B });
    await started;
    const loginId = res.result.loginId as string;
    expect((await fx.req("auth.cancel", { loginId })).result).toEqual({ cancelled: true });
    release(testCredential());
    // The login settles after the cancel; the credential is dropped.
    await fx.req("auth.status");
    expect(await fx.credentials.read(B)).toBeUndefined();
    expect((await fx.req("auth.status")).result.activeProvider).toBeNull();
    expect(fx.events.filter((e) => e.event === "auth.completed")).toHaveLength(0);
    expect(fx.events.filter((e) => e.event === "auth.changed")).toHaveLength(0);
  });

  it("emits auth.completed, then auth.changed with the status the app would read", async () => {
    const fx = await setup();
    await fx.signIn(B);
    const names = fx.events.map((e) => e.event);
    expect(names).toContain("auth.completed");
    expect(names).toContain("auth.changed");
    expect(names.indexOf("auth.completed")).toBeLessThan(names.indexOf("auth.changed"));
    const changed = fx.events.find((e) => e.event === "auth.changed");
    expect(changed).toMatchObject({ providers: expect.any(Array), activeProvider: B });
    expect({
      providers: (changed as Extract<ProtocolEvent, { event: "auth.changed" }>).providers,
      activeProvider: B,
    }).toEqual((await fx.req("auth.status")).result);
  });

  it("never writes a token to stderr or the protocol", async () => {
    const stderr = captureStderr();
    const fx = await setup();
    await fx.createBot("One");
    const replies = [
      await fx.req("auth.login", { providerId: A }),
      await fx.req("auth.login", { providerId: B }),
    ];
    await fx.signIn(A);
    await fx.signIn(B);
    replies.push(
      await fx.req("auth.setActiveProvider", { providerId: A }),
      await fx.req("auth.logout", { providerId: A }),
    );
    const everything =
      stderr() +
      JSON.stringify(fx.events) +
      JSON.stringify(replies) +
      JSON.stringify(await fx.req("auth.status"));
    expect(everything).not.toContain(SECRET);
    expect(everything).not.toContain("SENTINEL_REFRESH_TOKEN");
  });
});

describe("protocol edges", () => {
  it("lists every pinned provider; OpenAI is OAuth-only and unknown providers are refused", async () => {
    const fx = await setup({ botModels: undefined });
    // The default pinned models: Claude and ChatGPT.
    const credentials = new InMemoryCredentialStore();
    const bare = new DaemonCore(
      fx.harness,
      (await createTestModels()).models,
      () => {},
      ctx,
      credentials,
    );
    const status = (await bare.handleRequest({ id: "1", type: "auth.status" })) as Result;
    expect(status.result).toEqual({
      providers: [
        { providerId: "anthropic", type: null },
        { providerId: "openai", type: null },
      ],
      activeProvider: null,
    });
    const rpc = async (type: string, extra: Record<string, unknown>): Promise<Result> =>
      (await bare.handleRequest({ id: "2", type, ...extra } as never)) as Result;
    expect(
      (await rpc("auth.login", { providerId: "openai", loginType: "api_key" })).error?.code,
    ).toBe("bad_request");
    expect((await rpc("auth.setApiKey", { providerId: "openai", apiKey: "k" })).error?.code).toBe(
      "bad_request",
    );
    expect((await rpc("auth.login", { providerId: "nope" })).error?.code).toBe("bad_request");
    // A stored API key for OpenAI is not a sign-in.
    await credentials.modify("openai", async () => ({ type: "api_key", key: "k" }));
    expect(
      ((await rpc("auth.status", {})).result as { providers: unknown[] }).providers[1],
    ).toEqual({
      providerId: "openai",
      type: null,
    });
    await bare.close();
  });

  it("bots.create accepts the active model, ignores another pinned one and refuses the rest", async () => {
    const fx = await setup();
    await fx.signIn(B);
    const active = await fx.req("bots.create", {
      name: "A",
      model: `${B}/${TEST_BOT_MODEL_2.modelId}`,
    });
    expect(active.result.model).toBe(`${B}/${TEST_BOT_MODEL_2.modelId}`);
    const stale = await fx.req("bots.create", {
      name: "S",
      model: `${A}/${TEST_BOT_MODEL.modelId}`,
    });
    expect(stale.result.model).toBe(`${B}/${TEST_BOT_MODEL_2.modelId}`);
    const bad = await fx.req("bots.create", { name: "X", model: "nope/none" });
    expect(bad.error?.code).toBe("bad_request");
  });

  it("bots.send without credentials names the bot's provider", async () => {
    const fx = await setup();
    const bot = await fx.createBot("One");
    vi.spyOn(fx.core["piModels"], "getAuth").mockResolvedValue(undefined);
    const res = await fx.req("bots.send", { botId: bot, text: "hi", clientMessageId: "m1" });
    expect(res.result).toEqual({ accepted: false, code: "auth_required", providerId: A });
    // The rejection is the reply to the send: no bot.error event goes out.
    expect(fx.events.find((e) => e.event === "bot.error")).toBeUndefined();
  });
});

beforeEach(() => {
  dirs = [];
});

// ─── Pending logins, failures and interleaving ───────────────────────────────

/** A login function whose every call waits for the test to settle it. */
function gatedLogin(): {
  loginFn: LoginFn;
  started: () => number;
  settle: (n: number, token: string) => void;
  nextStart: () => Promise<void>;
} {
  const pending: Array<(c: Credential) => void> = [];
  const waiters: Array<() => void> = [];
  return {
    loginFn: () =>
      new Promise<Credential>((resolve) => {
        pending.push(resolve);
        waiters.shift()?.();
      }),
    started: () => pending.length,
    settle: (n, token) => pending[n]!({ ...oauthCredential(), access: token }),
    nextStart: () => new Promise<void>((r) => waiters.push(r)),
  };
}

/** Wrap the sweep that moves bots, to gate or fail it. */
function wrapSweep(core: DaemonCore, wrapper: (original: SweepFn) => SweepFn): void {
  const original: SweepFn = core["moveBots"].bind(core);
  core["moveBots"] = wrapper(original);
}

type SweepFn = DaemonCore["moveBots"];

const names = (events: ProtocolEvent[]): string[] => events.map((e) => e.event);

describe("pending logins", () => {
  it("a sign-out cancels a login still waiting, so it cannot sign the user back in", async () => {
    const gate = gatedLogin();
    const fx = await setup({ loginFn: gate.loginFn });
    const started = gate.nextStart();
    const res = await fx.req("auth.login", { providerId: B });
    await started;
    await fx.req("auth.logout", { providerId: B });
    expect(fx.events.find((e) => e.event === "auth.failed")).toMatchObject({
      loginId: res.result.loginId,
      code: "cancelled",
    });
    gate.settle(0, SECRET);
    await fx.req("auth.status"); // the queue has drained
    expect(await fx.credentials.read(B)).toBeUndefined();
    expect(names(fx.events)).not.toContain("auth.completed");
    expect((await fx.req("auth.status")).result.activeProvider).toBeNull();
  });

  it("a newer login of the provider replaces an older one, which cannot overwrite it", async () => {
    const gate = gatedLogin();
    const fx = await setup({ loginFn: gate.loginFn });
    let started = gate.nextStart();
    const first = await fx.req("auth.login", { providerId: B });
    await started;
    started = gate.nextStart();
    const second = await fx.req("auth.login", { providerId: B });
    await started;
    expect(fx.events.find((e) => e.event === "auth.failed")).toMatchObject({
      loginId: first.result.loginId,
      code: "cancelled",
    });
    gate.settle(1, "SECOND_TOKEN");
    await vi.waitFor(() => expect(names(fx.events)).toContain("auth.changed"));
    gate.settle(0, "FIRST_TOKEN");
    await fx.req("auth.status");
    const stored = await fx.credentials.read(B);
    expect(stored).toMatchObject({ access: "SECOND_TOKEN" });
    const completed = fx.events.filter((e) => e.event === "auth.completed");
    expect(completed).toEqual([expect.objectContaining({ loginId: second.result.loginId })]);
  });

  it("a cancel while the login waits for the account queue stores nothing", async () => {
    const gate = gatedLogin();
    const fx = await setup({ loginFn: gate.loginFn });
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    // Hold the account queue, as a running transition would.
    const holder = fx.core["accounts"].exclusive(() => held);
    const started = gate.nextStart();
    const res = await fx.req("auth.login", { providerId: B });
    await started;
    gate.settle(0, SECRET); // the login finishes and waits for the queue
    await Promise.resolve();
    expect((await fx.req("auth.cancel", { loginId: res.result.loginId })).result).toEqual({
      cancelled: true,
    });
    release();
    await holder;
    await fx.req("auth.status");
    expect(await fx.credentials.read(B)).toBeUndefined();
    expect(names(fx.events)).not.toContain("auth.completed");
  });

  it("cannot start a login without a login function", async () => {
    const made = await createTestModels(undefined, { secondProvider: true });
    const login = vi.spyOn(made.models, "login");
    const harness = await Harness.open(
      new MemoryStorage(),
      { models: made.models, registry: createRegistry() },
      ctx,
    );
    const core = new DaemonCore(
      harness,
      made.models,
      () => {},
      ctx,
      undefined,
      undefined,
      [],
      undefined,
      false,
      undefined,
      undefined,
      TEST_BOT_MODELS,
      undefined,
      false,
    );
    await core.start();
    try {
      const res = (await core.handleRequest({
        id: "1",
        type: "auth.login",
        providerId: A,
      })) as Result;
      expect(res.error?.code).toBe("unavailable");
      expect(login).not.toHaveBeenCalled();
    } finally {
      await core.close();
      await harness.close(ctx);
    }
  });
});

describe("a failed sweep", () => {
  it("rolls a failed login back: no credential, same pick, no completed or changed", async () => {
    const fx = await setup();
    await fx.createBot("One");
    await fx.signIn(A);
    wrapSweep(fx.core, () => async () => {
      throw new Error("sweep failed");
    });
    fx.events.length = 0;
    const res = await fx.req("auth.login", { providerId: B });
    expect(res.type).toBe("result");
    await vi.waitFor(() => expect(names(fx.events)).toContain("auth.failed"));
    expect(await fx.credentials.read(B)).toBeUndefined();
    expect(await fx.credentials.read(A)).toBeDefined();
    expect(names(fx.events)).not.toContain("auth.completed");
    expect(names(fx.events)).not.toContain("auth.changed");
    const status = (await fx.req("auth.status")).result;
    expect(status.activeProvider).toBe(A);
    expect(status.providers[1]).toEqual({ providerId: B, type: null });
  });

  it("restores the previous credential of a provider when its re-auth fails", async () => {
    const gate = gatedLogin();
    const fx = await setup({ loginFn: gate.loginFn });
    let started = gate.nextStart();
    await fx.req("auth.login", { providerId: A });
    await started;
    gate.settle(0, "OLD_TOKEN");
    await vi.waitFor(() => expect(names(fx.events)).toContain("auth.changed"));
    wrapSweep(fx.core, () => async () => {
      throw new Error("sweep failed");
    });
    started = gate.nextStart();
    await fx.req("auth.login", { providerId: A });
    await started;
    gate.settle(1, "NEW_TOKEN");
    await vi.waitFor(() => expect(names(fx.events)).toContain("auth.failed"));
    expect(await fx.credentials.read(A)).toMatchObject({ access: "OLD_TOKEN" });
  });

  it("keeps an explicit pick whose sweep failed, then converges when it is retried", async () => {
    const dir = await tempDir();
    const fx = await setup({ stateDir: dir });
    const bot = await fx.createBot("One");
    await fx.signIn(A);
    await fx.signIn(B);
    await fx.req("auth.setActiveProvider", { providerId: A });
    fx.events.length = 0;
    let fail = true;
    wrapSweep(fx.core, (original) => async (...args) => {
      if (fail) throw new Error("sweep failed");
      return original(...args);
    });
    const failed = await fx.req("auth.setActiveProvider", { providerId: B });
    expect(failed.error?.code).toBe("internal_error");
    // The pick was saved before the sweep failed.
    expect(await savedState(dir)).toMatchObject({ active: B, explicit: true });
    expect(names(fx.events)).not.toContain("auth.changed");
    expect(await agentOf(fx.harness, bot)).toBe(ON_A);

    fail = false;
    const retried = await fx.req("auth.setActiveProvider", { providerId: B });
    expect(retried.result).toEqual({ activeProvider: B, moved: 1 });
    expect(await agentOf(fx.harness, bot)).toBe(ON_B);
    expect(names(fx.events)).toEqual(["bot.updated", "auth.changed"]);
  });
});

describe("interleaving", () => {
  it("a login that moves a bot emits bot.updated, auth.completed, auth.changed in that order", async () => {
    const fx = await setup();
    await fx.createBot("One");
    await fx.signIn(A);
    fx.events.length = 0;
    await fx.signIn(B);
    expect(names(fx.events)).toEqual(["bot.updated", "auth.completed", "auth.changed"]);
  });

  it("a command that arrives during a sweep waits, and each result matches its own transition", async () => {
    const fx = await setup();
    await fx.createBot("One");
    await fx.signIn(A);
    await fx.signIn(B);
    await fx.req("auth.setActiveProvider", { providerId: A });
    fx.events.length = 0;

    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let entered!: () => void;
    const inSweep = new Promise<void>((r) => (entered = r));
    let first = true;
    wrapSweep(fx.core, (original) => async (...args) => {
      if (first) {
        first = false;
        entered();
        await gate;
      }
      return original(...args);
    });
    const toB = fx.req("auth.setActiveProvider", { providerId: B });
    await inSweep;
    const toA = fx.req("auth.setActiveProvider", { providerId: A });
    const status = fx.req("auth.status");
    release();
    expect((await toB).result).toEqual({ activeProvider: B, moved: 1 });
    expect((await toA).result).toEqual({ activeProvider: A, moved: 1 });
    // The status read waited its turn and saw the state of one whole transition.
    expect((await status).result.activeProvider).toBe(A);
    const changed = fx.events.filter((e) => e.event === "auth.changed");
    expect(changed.map((e) => (e as { activeProvider: string }).activeProvider)).toEqual([B, A]);
    expect(names(fx.events)).toEqual([
      "bot.updated",
      "auth.changed",
      "bot.updated",
      "auth.changed",
    ]);
  });

  it("refuses an API key for an unknown provider before changing anything", async () => {
    const fx = await setup();
    await fx.signIn(A);
    fx.events.length = 0;
    const res = await fx.req("auth.setApiKey", { providerId: "nope", apiKey: "k" });
    expect(res.error?.code).toBe("bad_request");
    expect(await fx.credentials.read("nope")).toBeUndefined();
    expect((await fx.req("auth.status")).result.activeProvider).toBe(A);
    expect(names(fx.events)).toEqual([]);
  });

  it("a bot created while a switch happens is announced and returned on the new model", async () => {
    const fx = await setup();
    await fx.signIn(A);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let entered!: () => void;
    const attaching = new Promise<void>((r) => (entered = r));
    const attach = fx.core["attachWatcher"].bind(fx.core);
    fx.core["attachWatcher"] = async (convId) => {
      entered();
      await gate;
      return attach(convId);
    };
    const creating = fx.req("bots.create", { name: "Late" });
    await attaching;
    await fx.signIn(B); // sweeps the new bot and announces it on B
    release();
    const created = await creating;
    expect(created.result.model).toBe(`${B}/${TEST_BOT_MODEL_2.modelId}`);
    const updates = fx.events.filter((e) => e.event === "bot.updated");
    expect((updates.at(-1) as { bot: { model: string } }).bot.model).toBe(
      `${B}/${TEST_BOT_MODEL_2.modelId}`,
    );
  });

  it("a send during a sign-out's sweep waits for it and is accepted on the fallback provider", async () => {
    const fx = await setup();
    await fx.signIn(B);
    await fx.signIn(A);
    const bot = await fx.createBot("One");
    expect(await agentOf(fx.harness, bot)).toBe(ON_A);

    // The sign-out has deleted A's credential and is sweeping the bots to B.
    let signedOutOfA = false;
    const models = fx.core["piModels"];
    const original = models.getAuth.bind(models);
    let checked!: () => void;
    const checkedOldProvider = new Promise<void>((r) => (checked = r));
    vi.spyOn(models, "getAuth").mockImplementation(async (target) => {
      if (typeof target === "string" && target === A && signedOutOfA) {
        checked();
        return undefined;
      }
      return original(target);
    });
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let entered!: () => void;
    const inSweep = new Promise<void>((r) => (entered = r));
    wrapSweep(fx.core, (sweep) => async (...args) => {
      signedOutOfA = true;
      entered();
      await gate;
      return sweep(...args);
    });
    const loggingOut = fx.req("auth.logout", { providerId: A });
    await inSweep;
    const sending = fx.req("bots.send", { botId: bot, text: "hi", clientMessageId: "m1" });
    await checkedOldProvider; // the send found A signed out and is now waiting
    release();
    expect((await loggingOut).result).toMatchObject({ activeProvider: B });
    expect((await sending).result).toEqual({ accepted: true });
    expect(fx.events.some((e) => e.event === "bot.error")).toBe(false);
  });
});

/** A credential store whose next `modify` waits, before running its callback, for the test. */
class GatedCredentialStore extends InMemoryCredentialStore {
  private held: { entered: () => void; gate: Promise<void> } | undefined;
  /** Arm the gate; resolves once a `modify` is waiting on it, and `release` lets it go. */
  hold(): { waiting: Promise<void>; release: () => void } {
    let entered!: () => void;
    let release!: () => void;
    const waiting = new Promise<void>((r) => (entered = r));
    const gate = new Promise<void>((r) => (release = r));
    this.held = { entered, gate };
    return { waiting, release };
  }
  override async modify(
    providerId: string,
    fn: Parameters<InMemoryCredentialStore["modify"]>[1],
  ): ReturnType<InMemoryCredentialStore["modify"]> {
    const held = this.held;
    if (held) {
      this.held = undefined;
      held.entered();
      await held.gate;
    }
    return super.modify(providerId, fn);
  }
}

/** A credential store that cannot delete. */
class UndeletableCredentialStore extends InMemoryCredentialStore {
  override async delete(): Promise<void> {
    throw new Error("delete failed");
  }
}

/** A state store whose next save lands on disk and then reports failure. */
class HalfFailingStateStore extends ProviderStateStore {
  failNext = false;
  override async save(state: Parameters<ProviderStateStore["save"]>[0]): Promise<void> {
    await super.save(state);
    if (this.failNext) {
      this.failNext = false;
      throw new Error("save reported failure");
    }
  }
}

async function savedState(dir: string): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(join(dir, "provider-state.json"), "utf-8"));
}

/** Start a login of `providerId` on a gated login function and hold it until the test settles it. */
async function startLogin(
  fx: Fixture,
  gate: ReturnType<typeof gatedLogin>,
  providerId: string,
): Promise<{ loginId: string; settle: (token: string) => void }> {
  const n = gate.started();
  const started = gate.nextStart();
  const res = await fx.req("auth.login", { providerId });
  await started;
  return { loginId: res.result.loginId as string, settle: (token) => gate.settle(n, token) };
}

describe("the credential store's lock", () => {
  it("a login cancelled while the store is locked writes nothing and completes nothing", async () => {
    const gate = gatedLogin();
    const credentials = new GatedCredentialStore();
    const fx = await setup({ loginFn: gate.loginFn, credentials });
    const held = credentials.hold();
    const login = await startLogin(fx, gate, B);
    login.settle(SECRET); // the login finishes and waits inside the store's lock
    await held.waiting;
    expect((await fx.req("auth.cancel", { loginId: login.loginId })).result).toEqual({
      cancelled: true,
    });
    held.release();
    await fx.req("auth.status"); // after the transition
    expect(await credentials.read(B)).toBeUndefined();
    expect(names(fx.events)).not.toContain("auth.completed");
    expect(names(fx.events)).not.toContain("auth.changed");
    expect((await fx.req("auth.status")).result.activeProvider).toBeNull();
  });

  it("a failed sweep restores the credential that was replaced, not the one read before the lock", async () => {
    const gate = gatedLogin();
    const credentials = new GatedCredentialStore();
    const fx = await setup({ loginFn: gate.loginFn, credentials });
    await fx.createBot("One");
    const first = await startLogin(fx, gate, A);
    first.settle("OLD_TOKEN");
    await vi.waitFor(() => expect(names(fx.events)).toContain("auth.changed"));
    wrapSweep(fx.core, () => async () => {
      throw new Error("sweep failed");
    });
    const held = credentials.hold();
    const second = await startLogin(fx, gate, A);
    second.settle("NEW_TOKEN");
    await held.waiting;
    // The stored credential is rotated (a token refresh) while the login waits.
    await InMemoryCredentialStore.prototype.modify.call(credentials, A, async () => ({
      ...oauthCredential(),
      access: "ROTATED_TOKEN",
    }));
    held.release();
    await vi.waitFor(() => expect(names(fx.events)).toContain("auth.failed"));
    expect(await credentials.read(A)).toMatchObject({ access: "ROTATED_TOKEN" });
  });
});

describe("a failed save or restore", () => {
  it("a save that half-succeeded is written back: the file and the status keep the old pick", async () => {
    const dir = await tempDir();
    const stateStore = new HalfFailingStateStore(dir);
    const fx = await setup({ stateStore });
    await fx.createBot("One");
    await fx.signIn(A);
    expect(await savedState(dir)).toMatchObject({ active: A });
    fx.events.length = 0;
    stateStore.failNext = true; // B's sign-in puts B on disk, then reports failure
    await fx.req("auth.login", { providerId: B });
    await vi.waitFor(() => expect(names(fx.events)).toContain("auth.failed"));
    expect(await savedState(dir)).toMatchObject({ active: A });
    expect((await fx.req("auth.status")).result.activeProvider).toBe(A);
    expect(await fx.credentials.read(B)).toBeUndefined();
    expect(names(fx.events)).not.toContain("auth.completed");
  });

  it("restores the state when the credential cannot be restored, and says so without a token", async () => {
    const dir = await tempDir();
    const credentials = new UndeletableCredentialStore();
    const fx = await setup({ stateDir: dir, credentials });
    await fx.createBot("One");
    await fx.signIn(A);
    wrapSweep(fx.core, () => async () => {
      throw new Error("sweep failed");
    });
    const stderr = captureStderr();
    fx.events.length = 0;
    await fx.req("auth.login", { providerId: B });
    await vi.waitFor(() => expect(names(fx.events)).toContain("auth.failed"));
    expect(await savedState(dir)).toMatchObject({ active: A });
    expect((await fx.req("auth.status")).result.activeProvider).toBe(A);
    expect(stderr()).toContain("rollback incomplete");
    expect(stderr()).not.toContain(SECRET);
    expect(JSON.stringify(fx.events)).not.toContain(SECRET);
  });
});

describe("shutdown", () => {
  it("close waits for a sign-in already publishing, and nothing is announced after it began", async () => {
    const gate = gatedLogin();
    const fx = await setup({ loginFn: gate.loginFn });
    await fx.createBot("One");
    const first = await startLogin(fx, gate, A);
    first.settle("A_TOKEN");
    await vi.waitFor(() => expect(names(fx.events)).toContain("auth.changed"));
    let release!: () => void;
    const gateSweep = new Promise<void>((r) => (release = r));
    let entered!: () => void;
    const inSweep = new Promise<void>((r) => (entered = r));
    wrapSweep(fx.core, (sweep) => async (...args) => {
      entered();
      await gateSweep;
      return sweep(...args);
    });
    const second = await startLogin(fx, gate, B);
    second.settle("B_TOKEN");
    await inSweep;
    fx.events.length = 0;

    // close() signals when it reaches its join of tracked work; if the join were
    // gone, close would settle instead, and the order check below fails.
    let joining!: () => void;
    const inJoin = new Promise<void>((r) => (joining = r));
    const settleHooks = fx.core["settleHooks"].bind(fx.core);
    fx.core["settleHooks"] = async (...args: Parameters<typeof settleHooks>) => {
      joining();
      return settleHooks(...args);
    };
    const order: string[] = [];
    const closing = fx.core.close().then(() => order.push("closed"));
    await Promise.race([inJoin, closing]);
    expect(order).toEqual([]); // close is waiting for the sign-in
    order.push("released");
    release();
    await closing;
    expect(order).toEqual(["released", "closed"]);
    expect(names(fx.events)).not.toContain("auth.completed");
    expect(names(fx.events)).not.toContain("auth.changed");
  });

  it("a login queued behind another transition when close begins stores nothing", async () => {
    const gate = gatedLogin();
    const fx = await setup({ loginFn: gate.loginFn });
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const holder = fx.core["accounts"].exclusive(() => held);
    let queued!: () => void;
    const inQueue = new Promise<void>((r) => (queued = r));
    const accounts = fx.core["accounts"];
    const publish = accounts.publishCredential.bind(accounts);
    accounts.publishCredential = (...args: Parameters<typeof publish>) => {
      queued();
      return publish(...args);
    };
    const login = await startLogin(fx, gate, B);
    login.settle(SECRET); // publishing, queued behind the held transition
    await inQueue;
    const closing = fx.core.close();
    release();
    await holder;
    await closing;
    expect(await fx.credentials.read(B)).toBeUndefined();
    expect(names(fx.events)).not.toContain("auth.completed");
  });
});

describe("bots.create", () => {
  it("answers with the model the bot is on after the intro, even if a switch happened meanwhile", async () => {
    const fx = await setup({ enableIntro: true });
    await fx.signIn(A);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let entered!: () => void;
    const inIntro = new Promise<void>((r) => (entered = r));
    fx.core["submitIntro"] = async () => {
      entered();
      await gate;
    };
    const creating = fx.req("bots.create", { name: "Late" });
    await inIntro;
    await fx.signIn(B);
    release();
    expect((await creating).result.model).toBe(`${B}/${TEST_BOT_MODEL_2.modelId}`);
  });
});

describe("review regressions", () => {
  it("a snapshot that cannot be read rolls the sign-in back before auth.completed", async () => {
    const fx = await setup();
    const bot = await fx.createBot("One");
    const before = await agentOf(fx.harness, bot);
    fx.core["accounts"]["snapshotNow"] = async () => {
      throw new Error("store read failed");
    };
    fx.events.length = 0;
    await fx.req("auth.login", { providerId: B });
    await vi.waitFor(() => expect(names(fx.events)).toContain("auth.failed"));
    expect(names(fx.events)).not.toContain("auth.completed");
    expect(names(fx.events)).not.toContain("auth.changed");
    expect(await fx.credentials.read(B)).toBeUndefined();
    expect(await agentOf(fx.harness, bot)).toBe(before);
  });

  it("a sign-out whose save fails restores the credential and the state", async () => {
    const dir = await tempDir();
    const stateStore = new HalfFailingStateStore(dir);
    const fx = await setup({ stateStore });
    const bot = await fx.createBot("One");
    await fx.signIn(A);
    await fx.signIn(B);
    expect(await agentOf(fx.harness, bot)).toBe(ON_B);
    stateStore.failNext = true; // the fallback state reaches disk, then the save reports failure
    const res = await fx.req("auth.logout", { providerId: B });
    expect(res.type).toBe("error");
    expect(await fx.credentials.read(B)).toBeDefined();
    expect(await savedState(dir)).toMatchObject({ active: B });
    expect((await fx.req("auth.status")).result.activeProvider).toBe(B);
    expect(await agentOf(fx.harness, bot)).toBe(ON_B);
  });

  it("a send that waited out a sign-in to its own provider checks credentials again", async () => {
    const gate = gatedLogin();
    const fx = await setup({ loginFn: gate.loginFn });
    const bot = await fx.createBot("One");
    let stored = false;
    const models = fx.core["piModels"];
    const original = models.getAuth.bind(models);
    let checked!: () => void;
    const checkedOnce = new Promise<void>((r) => (checked = r));
    vi.spyOn(models, "getAuth").mockImplementation(async (target) => {
      if (typeof target === "string" && target === A && !stored) {
        checked();
        return undefined;
      }
      return original(target);
    });
    let release!: () => void;
    const hold = new Promise<void>((r) => (release = r));
    let entered!: () => void;
    const inSweep = new Promise<void>((r) => (entered = r));
    wrapSweep(fx.core, (sweep) => async (...args) => {
      entered();
      await hold;
      return sweep(...args);
    });
    const login = await startLogin(fx, gate, A);
    login.settle("tok");
    await inSweep;
    const sending = fx.req("bots.send", { botId: bot, text: "hi", clientMessageId: "m1" });
    await checkedOnce; // rejected on the first look; now waiting for the transition
    stored = true; // the sign-in finishes without moving the bot
    release();
    expect((await sending).result).toEqual({ accepted: true });
    expect(names(fx.events)).not.toContain("bot.error");
  });
});
