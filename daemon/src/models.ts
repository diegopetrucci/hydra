/**
 * The only place in the daemon that constructs pi-ai Models.
 *
 * createModels(credentials?)   → MutableModels (production; Anthropic only)
 * createTestModels(credentials?, options?) → { models, faux } (tests; faux provider)
 *
 * The faux/fake model is never registered by createModels(); it is only
 * reachable through the exported createTestModels() helper, which must never
 * be called from production paths.
 *
 * Every bot runs on BOT_MODEL, the single model below; the user never picks one.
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
import type { CredentialStore, Model, MutableModels, Provider } from "@earendil-works/pi-ai";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { registerBunOAuthFlows } from "@earendil-works/pi-ai/bun-oauth";

export type { CredentialStore };

/** A pi-ai model reference: the provider id and the model id within it. */
export type BotModel = {
  readonly provider: string;
  readonly modelId: string;
};

/**
 * The one model every bot runs on — the only model change to make to move every
 * bot to another one. A bot's model is stored twice (its registry record and its
 * conversation's `pi.agent` document), so changing this value moves every bot to
 * it on the next daemon start; see DaemonCore's startup reconciliation. Nothing
 * else needs to change: `models.list`, `bots.create` and the startup move all use
 * this constant.
 */
export const BOT_MODEL: BotModel = { provider: "anthropic", modelId: "claude-sonnet-5-5" };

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
  return models;
}

/**
 * The bot model of a test daemon: the pi-ai faux provider's default model, which
 * createTestModels() below registers. Tests pass it to DaemonCore so that bots
 * run on a model the test Models collection can serve. Never used in production.
 */
export const TEST_BOT_MODEL: BotModel = { provider: "faux", modelId: "faux-1" };

/**
 * Options for createTestModels().
 */
export interface TestModelsOptions {
  /**
   * Faux streaming rate in tokens a second.  Defaults to 0 (the fast rate).
   */
  tokensPerSecond?: number;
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
  return { models, faux };
}
