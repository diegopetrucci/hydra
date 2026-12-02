/**
 * The only place in the daemon that constructs pi-ai Models.
 *
 * createModels(credentials?)   → MutableModels (production; Anthropic and OpenAI)
 * createTestModels(credentials?, options?) → { models, faux } (tests; faux provider)
 *
 * The faux/fake model is never registered by createModels(); it is only
 * reachable through the exported createTestModels() helper, which must never
 * be called from production paths.
 *
 * Every bot runs on the active provider's model (PROVIDER_MODELS); the user never picks one.
 * Honours ANTHROPIC_API_KEY from the environment (pi-ai resolves it by default).
 * With a Claude OAuth token (sk-ant-oat...), pi-ai's Anthropic provider
 * (dist/api/anthropic-messages.js) sends a claude-cli user-agent, x-app: cli,
 * the claude-code-20250219 beta flag, a "You are Claude Code..." system prompt
 * line, and Claude Code tool names. API keys get none of this.
 */

import {
  createModels as piCreateModels,
  InMemoryCredentialStore,
  isModelType,
} from "@earendil-works/pi-ai";
import type {
  AuthInteraction,
  AuthType,
  Credential,
  CredentialStore,
  Model,
  ModelThinkingLevel,
  MutableModels,
  Provider,
} from "@earendil-works/pi-ai";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { loadOrCreateDeviceId } from "./device-id.js";
import { registerBunOAuthFlows } from "@earendil-works/pi-ai/bun-oauth";

export type { CredentialStore };

/** A pi-ai model reference: the provider id and the model id within it. */
export type BotModel = {
  readonly provider: string;
  readonly modelId: string;
  /**
   * The reasoning level every bot on this model runs at. Stored per conversation
   * (pi-durable has no host-wide default) and set together with the model;
   * absent means "off", which is today's Anthropic behaviour.
   */
  readonly thinkingLevel?: ModelThinkingLevel;
};

/**
 * The model each signed-in provider runs, one per provider, the default provider
 * first. Every bot runs on the active provider's model; the user never picks a
 * model. A newer model is a deliberate change made here (with an eval): the live
 * switch and the startup reconciliation move the bots to it. A bot's model is
 * stored twice (its registry record and its conversation's `pi.agent` document);
 * see DaemonCore's reconciliation.
 *
 * gpt-6.2-sol rejects "off" reasoning, so its level is pinned to medium.
 */
export const PROVIDER_MODELS: readonly BotModel[] = [
  { provider: "anthropic", modelId: "claude-sonnet-5-5" },
  { provider: "openai", modelId: "gpt-6.2-sol", thinkingLevel: "medium" },
];

export const DEFAULT_PROVIDER = "anthropic";

export function modelForProvider(
  providerId: string,
  models: readonly BotModel[] = PROVIDER_MODELS,
): BotModel | undefined {
  return models.find((m) => m.provider === providerId);
}

/** The model of a daemon with nobody signed in: the default provider's. */
export const BOT_MODEL: BotModel = modelForProvider(DEFAULT_PROVIDER)!;

/** Display names for messages that name a provider. */
const PROVIDER_NAMES: Readonly<Record<string, string>> = {
  anthropic: "Claude",
  openai: "ChatGPT",
};

export function providerName(providerId: string): string {
  return PROVIDER_NAMES[providerId] ?? providerId;
}

/**
 * Credential types a provider accepts. OpenAI is ChatGPT-OAuth only: it never
 * resolves an ambient OPENAI_API_KEY and refuses a stored API key.
 */
export function supportsCredentialType(providerId: string, type: "oauth" | "api_key"): boolean {
  return providerId === "openai" ? type === "oauth" : true;
}

/** True when the provider resolves from the environment without a stored credential. */
export function hasAmbientKey(providerId: string): boolean {
  return providerId === "anthropic" && Boolean(process.env["ANTHROPIC_API_KEY"]);
}

/**
 * Anthropic message threads are off for every Anthropic model: pi-ai turns them
 * on by default for api.anthropic.com requests that carry a session id, which
 * adds a thread beta and a request body Hydra does not use. An explicit `false`
 * wins over that default; the model's other compat fields are kept. This is
 * model-scoped, so it applies to API-key requests as well as OAuth ones.
 */
type AnthropicModel = Model<"anthropic-messages">;

function withoutMessageThreads(model: AnthropicModel): AnthropicModel {
  return { ...model, compat: { ...model.compat, supportsMessageThreads: false } };
}

/** The Anthropic provider with the threads override applied to its catalog. */
function anthropicProviderWithoutThreads(): Provider<"anthropic-messages"> {
  const base = anthropicProvider();
  const cache = new WeakMap<object, AnthropicModel>();
  const override = (model: AnthropicModel): AnthropicModel => {
    let overridden = cache.get(model);
    if (!overridden) {
      overridden = withoutMessageThreads(model);
      cache.set(model, overridden);
    }
    return overridden;
  };
  return {
    ...base,
    getModels: () => base.getModels().map(override),
    ...(base.getAllModels
      ? {
          getAllModels: () =>
            base.getAllModels!().map((model) =>
              isModelType(model, "chat") ? override(model) : model,
            ),
        }
      : {}),
  };
}

/** Build a production Models collection backed by the Anthropic provider. */
export function createModels(credentials?: CredentialStore): MutableModels {
  const store = credentials ?? new InMemoryCredentialStore();
  const models = piCreateModels({ credentials: store });
  // Register bundled OAuth flow handlers so that the Anthropic OAuth sign-in
  // works inside the esbuild bundle (dist/daemon.mjs). Without this call,
  // pi-ai's lazyOAuth tries to dynamic-import("./anthropic.ts") relative to
  // import.meta.url, which bundlers cannot follow, causing auth.failed
  // "Login failed." immediately. registerBunOAuthFlows() provides statically
  // imported flow loaders that work at bundle time.
  registerBunOAuthFlows();
  models.setProvider(anthropicProviderWithoutThreads());
  models.setProvider(openaiChatGPTProvider());
  return models;
}

/**
 * OpenAI through Sign in with ChatGPT only: the API-key method (which would
 * resolve an ambient OPENAI_API_KEY) is dropped, so nothing but a ChatGPT OAuth
 * credential makes the provider usable.
 */
function openaiChatGPTProvider(): ReturnType<typeof openaiProvider> {
  const base = openaiProvider();
  return { ...base, auth: { oauth: base.auth.oauth } };
}

// ─── Login ───────────────────────────────────────────────────────────────────

/** Stable failure classes of a login, mapped to `auth.failed` codes. */
export type LoginFailureCode =
  | "model_unavailable"
  | "catalog_unavailable"
  | "port_in_use"
  | "cancelled"
  | "not_eligible"
  | "plan_usage_declined"
  | "failed";

export class LoginFailure extends Error {
  constructor(readonly failureCode: LoginFailureCode) {
    super(failureCode);
    this.name = "LoginFailure";
  }
}

/** Class a thrown login error by substrings of its text; the text itself is never forwarded. */
export function classifyLoginError(err: unknown): LoginFailureCode | undefined {
  if (err instanceof LoginFailure) return err.failureCode;
  const text = err instanceof Error ? err.message : "";
  if (text.includes("subscription_sharing_user_not_eligible")) return "not_eligible";
  if (text.includes("chatgpt.tokens.use.direct")) return "plan_usage_declined";
  if (/Port \d+ is in use/.test(text)) return "port_in_use";
  if (text === "Login cancelled") return "cancelled";
  return undefined;
}

/** What each failure tells the user. */
export const LOGIN_FAILURE_MESSAGES: Readonly<Record<LoginFailureCode, string>> = {
  model_unavailable: "ChatGPT sign-in worked, but GPT-6.2 Sol isn't available for this account.",
  catalog_unavailable: "Couldn't check ChatGPT's model list. Try again.",
  port_in_use: "Port 1455 is in use. Finish or cancel the other sign-in and try again.",
  cancelled: "Login cancelled",
  not_eligible: "Your ChatGPT plan doesn't allow signing in from other apps.",
  plan_usage_declined: "ChatGPT sign-in needs permission to use your plan. Try again and allow it.",
  failed: "Login failed.",
};

const MODELS_URL = "https://api.openai.com/v1/models";
const CATALOG_TIMEOUT_MS = 10_000;

/**
 * Check that the account's model list contains the pinned model. A well-formed
 * list without it is `model_unavailable` (whatever the entry's visibility);
 * anything else that goes wrong is `catalog_unavailable`. Never forwards a body
 * or error text.
 */
async function verifyOpenAICatalog(
  credential: Credential,
  model: BotModel,
  signal: AbortSignal,
  fetchFn: typeof fetch,
): Promise<void> {
  if (credential.type !== "oauth") throw new LoginFailure("failed");
  let slugs: string[];
  try {
    const response = await fetchFn(MODELS_URL, {
      headers: { authorization: `Bearer ${credential.access}`, accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(CATALOG_TIMEOUT_MS)]),
    });
    if (!response.ok) throw new LoginFailure("catalog_unavailable");
    const body: unknown = await response.json();
    const list = (body as { models?: unknown } | null)?.models;
    if (!Array.isArray(list)) throw new LoginFailure("catalog_unavailable");
    slugs = list.map((entry: unknown) => {
      const slug = (entry as { slug?: unknown } | null)?.slug;
      if (typeof slug !== "string") throw new LoginFailure("catalog_unavailable");
      return slug;
    });
  } catch (e: unknown) {
    signal.throwIfAborted();
    throw e instanceof LoginFailure ? e : new LoginFailure("catalog_unavailable");
  }
  if (!slugs.includes(model.modelId)) throw new LoginFailure("model_unavailable");
}

export interface LoginDeps {
  readonly fetch?: typeof fetch;
  /** A throwaway Models the login runs against (tests substitute their own). */
  readonly scratchModels?: () => MutableModels;
  readonly models?: readonly BotModel[];
}

/**
 * The production login function: runs the provider's login against a throwaway
 * in-memory credential store and returns the candidate credential, verified for
 * providers that need it. Nothing reaches the real credential store here; the
 * daemon publishes the credential only once the login is still current.
 */
export function createLoginFn(
  dataDir: string,
  deps: LoginDeps = {},
): (providerId: string, type: AuthType, interaction: AuthInteraction) => Promise<Credential> {
  const fetchFn = deps.fetch ?? fetch;
  const scratch = deps.scratchModels ?? (() => createModels(new InMemoryCredentialStore()));
  return async (providerId, type, interaction) => {
    // Only the ChatGPT sign-in needs the installation id: no other login depends on its file.
    const deviceId = providerId === "openai" ? await loadOrCreateDeviceId(dataDir) : undefined;
    const models = scratch();
    // Known limitation: pi-ai always starts this sign-in with a freshly registered
    // dynamic_agent_client and has no option to pass back the client id OpenAI
    // issued earlier, which OpenAI's guidance asks apps to reuse. Only token
    // refresh reuses it, so each interactive sign-in registers a new agent in the
    // user's ChatGPT account. Accepted: refresh tokens renew, so re-sign-in is rare.
    const credential = await models.login(providerId, type, interaction, {
      agentName: "Hydra",
      ...(deviceId === undefined ? {} : { getDeviceId: () => deviceId }),
    });
    const model = modelForProvider(providerId, deps.models);
    if (providerId === "openai" && model) {
      await verifyOpenAICatalog(
        credential,
        model,
        interaction.signal ?? new AbortController().signal,
        fetchFn,
      );
    }
    return credential;
  };
}

/**
 * The bot model of a test daemon: the pi-ai faux provider's default model, which
 * createTestModels() below registers. Tests pass it to DaemonCore so that bots
 * run on a model the test Models collection can serve. Never used in production.
 */
export const TEST_BOT_MODEL: BotModel = { provider: "faux", modelId: "faux-1" };

/** The second test provider, which has a reasoning level like gpt-6.2-sol. */
export const TEST_BOT_MODEL_2: BotModel = {
  provider: "faux2",
  modelId: "faux-2",
  thinkingLevel: "medium",
};

/** Both test models, for a daemon with two providers. */
export const TEST_BOT_MODELS: readonly BotModel[] = [TEST_BOT_MODEL, TEST_BOT_MODEL_2];

/**
 * Options for createTestModels().
 */
export interface TestModelsOptions {
  /**
   * Faux streaming rate in tokens a second.  Defaults to 0 (the fast rate).
   */
  tokensPerSecond?: number;
  /** Also register the second faux provider (TEST_BOT_MODEL_2), reachable as `faux2`. */
  secondProvider?: boolean;
}

/**
 * The faux streaming rate that keeps a response in flight long enough for real
 * partials: see TestModelsOptions.tokensPerSecond.
 */
export const SLOW_FAUX_TOKENS_PER_SECOND = 3;

/**
 * Build a test Models collection backed only by the pi-ai faux provider.
 * Must never be called from production code paths.
 */
export async function createTestModels(
  credentials?: CredentialStore,
  options: TestModelsOptions = {},
): Promise<{
  models: MutableModels;
  faux: import("@earendil-works/pi-ai/providers/faux").FauxProviderHandle;
  faux2: import("@earendil-works/pi-ai/providers/faux").FauxProviderHandle;
}> {
  const { fauxProvider } = await import("@earendil-works/pi-ai/providers/faux");
  const store = credentials ?? new InMemoryCredentialStore();
  const models = piCreateModels({ credentials: store });
  // tokensPerSecond defaults to 0: the faux provider then paces its chunks with
  // queueMicrotask and no timers, so a test's turns finish as fast as the
  // harness can observe them.  Opt into SLOW_FAUX_TOKENS_PER_SECOND (3) only in
  // a test that needs the response to stay in flight in real time — the
  // setTimeout delays then let pi-durable's progress committer commit partial
  // answers and emit message_update / text_delta agent events mid-response.
  // tokenSize:{min:1,max:1} streams one character per token for max granularity.
  const faux = fauxProvider({
    tokensPerSecond: options.tokensPerSecond ?? 0,
    tokenSize: { min: 1, max: 1 },
  });
  models.setProvider(faux.provider);
  const faux2 = fauxProvider({
    provider: TEST_BOT_MODEL_2.provider,
    models: [{ id: TEST_BOT_MODEL_2.modelId, reasoning: true }],
    tokensPerSecond: options.tokensPerSecond ?? 0,
    tokenSize: { min: 1, max: 1 },
  });
  if (options.secondProvider) models.setProvider(faux2.provider);
  return { models, faux, faux2 };
}
