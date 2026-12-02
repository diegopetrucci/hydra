/**
 * daemon-core.ts
 *
 * Testable core of the Hydra daemon.  Accepts an already-open Harness and
 * Models collection and handles protocol commands.  Stdin/stdout wiring and
 * lock-file management live in main.ts.
 */

import type { Context } from "@earendil-works/chord/context";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { AssistantEntry, Harness, UserEntry, configure } from "@earendil-works/pi-durable";
import type {
  Conversation,
  ConversationId,
  Cursor,
  EntryRecord,
  Extension,
} from "@earendil-works/pi-durable";
import type { AssistantMessage, UserMessage, TextContent, Models } from "@earendil-works/pi-ai";
import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import type { CredentialStore } from "@earendil-works/pi-ai";
import { BotsRegistryDoc, metaToRecord, metaToBotInfo, recordToMeta } from "./docs.js";
import type { BotRole, StoredBotMeta } from "./docs.js";
import { PROVIDER_MODELS, supportsCredentialType } from "./models.js";
import type { BotModel } from "./models.js";
import { Accounts, NotSignedInError } from "./accounts.js";
import type { ProviderStateStore } from "./active-provider.js";
import { NO_REPLY, INTRO_MARKER, introPrompt } from "./system-prompt.js";
import { BOSSMAN_NAME } from "./bossman.js";
import type { BossmanExtension, BossmanHost } from "./bossman.js";
import type { BotDiscoveryExtension, BotRosterHost, RosterBot } from "./bot-discovery.js";
import type { BotMessagingExtension, ExchangeService } from "./bot-messages.js";
import { looksLikeBotMessageText } from "./bot-messages.js";
import { INTRO_REQUEST_ID, HYDRA_MARKER_PREFIX } from "./markers.js";
import { describeError } from "./describe-error.js";
import { lastUserText } from "./user-input.js";
import {
  DAEMON_VERSION,
  PROTOCOL_VERSION,
  err,
  formatModelRef,
  ok,
  parseModelRef,
} from "./protocol.js";
import type {
  AboutYouClearRequest,
  AboutYouInfo,
  AuthCancelRequest,
  AuthLoginRequest,
  AuthLogoutRequest,
  AuthSetActiveProviderRequest,
  AuthRespondRequest,
  AuthSetApiKeyRequest,
  BotInfo,
  BotsCreateRequest,
  BotsHistoryRequest,
  BotsSendRequest,
  BotsStopRequest,
  BotMessageInfo,
  ConnectorsSignInRequest,
  ConnectorsSignOutRequest,
  ErrResponse,
  HelloRequest,
  HistoryItem,
  MemoryEntryInfo,
  MemoryForgetRequest,
  MemoryListRequest,
  MessageInfo,
  Request as ProtocolRequest,
  ModelInfo,
  OkResponse,
  ProtocolEvent,
  RoutineInfo,
  RoutineRunInfo,
  RoutinesDeleteRequest,
  RoutinesListRequest,
  RoutinesRunNowRequest,
  RoutinesSetActiveRequest,
} from "./protocol.js";
import { BotWatcher } from "./bot-watcher.js";
import { CommitRouter } from "./commit-router.js";
import type { BotEventHooks, GetBotFn, UpdateLastMessageFn } from "./bot-watcher.js";
import { AuthManager } from "./auth-manager.js";
import type { LoginFn } from "./auth-manager.js";
import { ConnectorError } from "./connectors.js";
import type { ConnectorManager } from "./connectors.js";
import { retireLegacyCheckins } from "./legacy-checkins.js";
import { routineWhenSummary } from "./routines.js";
import type { RoutineRecord, RoutineRunRecord, RoutineService } from "./routines.js";
import { MEMORY_ENTRY_KINDS, noEntryText } from "./memory.js";
import type { AboutYouDocValue, AboutYouField, MemoryEntry, MemoryService } from "./memory.js";

/**
 * The durable deduplication key of every bot's intro turn is INTRO_REQUEST_ID
 * (markers.ts): pi-durable scopes it to the conversation, so each bot is admitted
 * its intro at most once — a known request id returns the existing submission and
 * writes nothing.  Every daemon request id lives in markers.ts, so the origin a
 * run reports and the id it was admitted under are one vocabulary.
 */

/** Longest `close()` waits for in-flight core work before giving up on it. */
const CLOSE_JOIN_MS = 3_000;

export type EmitFn = (event: ProtocolEvent) => void;

export class DaemonCore {
  private readonly watchers = new Map<ConversationId, BotWatcher>();
  /** One stored-commit observer for every bot watcher; installed before the first bot exists. */
  private commitRouter?: CommitRouter;
  /** Set when `close()` begins: nothing is emitted afterwards. */
  private closing = false;
  /** Fire-and-forget hook work, so `close()` can let it settle before the Harness closes. */
  private readonly pendingHooks = new Set<Promise<unknown>>();
  /** In-memory cache: convId → typed metadata. */
  private botsCache: Map<string, StoredBotMeta> = new Map();
  private readonly credentials: CredentialStore;
  private readonly authManager: AuthManager;
  private readonly loginFn: LoginFn | undefined;
  /** Sign-in state, the active provider and the serial queue that guards both. */
  private readonly accounts: Accounts;
  /** Unsubscribes the `routines.changed` listener registered in `start()`. */
  private stopRoutineEvents: (() => void) | undefined;
  /** Unsubscribes the `memory.changed` / `aboutYou.changed` listener from `start()`. */
  private stopMemoryEvents: (() => void) | undefined;
  /**
   * BOSSMAN's extension, once main.ts wires it in (see `useBossman`): selected for
   * BOSSMAN's conversation and for no other bot's.
   */
  private primaryBotExtension: Extension | undefined;

  constructor(
    private readonly harness: Harness,
    private readonly piModels: Models,
    private readonly emitFn: EmitFn,
    private readonly ctx: Context = BACKGROUND_CONTEXT,
    credentials?: CredentialStore,
    loginFn?: LoginFn,
    /** Tool names listed in the hello response; typically from the installed extension. */
    private readonly toolNames: readonly string[] = [],
    /**
     * Called once per reply (on run_start) to reset per-reply budgets.
     * Passed through to each BotWatcher.
     */
    private readonly onRunStart?: () => void,
    /**
     * When true (the default), the daemon submits a bot's intro turn when — and
     * only when — the provider has usable credentials: after `bots.create`, and
     * for BOSSMAN on the first sign-in.  Set to false in tests whose faux
     * response queues would otherwise be consumed by the intro.
     */
    private readonly enableIntro: boolean = true,
    /** MCP connectors; when absent the connectors.* commands report "unavailable". */
    private readonly connectors?: ConnectorManager,
    /** Routines lifecycle service; when absent no routine reconciliation runs at startup. */
    private readonly routines?: RoutineService,
    /**
     * The pinned model of each provider, the default provider's first (default:
     * PROVIDER_MODELS). Every bot runs on the active provider's. Injected so tests
     * can run bots on faux providers; production always takes the default. A single
     * model is a daemon with one provider.
     */
    botModels: BotModel | readonly BotModel[] = PROVIDER_MODELS,
    /**
     * Bot memory and the shared about-you fields; when absent the memory.* and
     * aboutYou.* commands report "unavailable" and no memory events are emitted.
     */
    private readonly memory?: MemoryService,
    /**
     * When true (the default), start() creates BOSSMAN — the primary bot — when no
     * stored bot has role "primary".  Set to false in tests that are not about
     * BOSSMAN so their bot list and faux response queues stay as they were;
     * production always creates it.
     */
    private readonly createPrimaryBot: boolean = true,
    /**
     * Bot-to-bot messaging: the exchange ledger, recovered at startup so a
     * delivery a crash left reserved is admitted.  When absent, nothing is
     * recovered; the tool itself is bound with `useBotMessaging()`.
     */
    private readonly botMessages?: ExchangeService,
    /** Where the active provider is remembered; in memory when absent. */
    providerStateStore?: ProviderStateStore,
  ) {
    this.credentials = credentials ?? new InMemoryCredentialStore();
    this.accounts = new Accounts(
      this.credentials,
      Array.isArray(botModels) ? (botModels as readonly BotModel[]) : [botModels as BotModel],
      providerStateStore,
    );
    this.accounts.useHost({
      moveBots: (model, options) => this.moveBots(model, options),
      changed: (snapshot) => {
        if (!this.closing) this.emitFn({ type: "event", event: "auth.changed", ...snapshot });
      },
    });
    // Without a login function (tests that never sign in) a login cannot start: the
    // daemon never signs in through the live Models store, which would bypass the
    // verification and the claim at the credential mutation.
    this.loginFn = loginFn;
    this.authManager = new AuthManager(
      (p, t, i) => this.loginFn!(p, t, i),
      emitFn,
      () => {
        // A sign-in completed (the bots moved and auth.changed went out inside its
        // transition): BOSSMAN, created before the user signed in, introduces itself.
        void this.ensurePrimaryBotIntro();
      },
      async (providerId, credential, hooks) => {
        try {
          // Tracked by close()'s bounded join (the browser and catalog work before it
          // is not), and never started or completed once shutdown has begun.
          const published = await this.trackHook(() =>
            this.accounts.publishCredential(providerId, credential, {
              claim: () => !this.closing && hooks.claim(),
              completed: () => {
                if (!this.closing) hooks.completed();
              },
            }),
          );
          return published === true;
        } catch (e: unknown) {
          process.stderr.write(`[hydra-daemon] sign-in could not be saved (${describeError(e)})\n`);
          throw e;
        }
      },
    );
  }

  /**
   * Wire BOSSMAN's extension into this daemon: its tool gets the operations only
   * the daemon can run, and its section and tool are selected for BOSSMAN's
   * conversation alone — in `createBot` when BOSSMAN is created, and in
   * `start()` for a BOSSMAN that already exists.
   *
   * Call after construction and before `start()`, like `routines.setHarness()`:
   * the extension is built before this core exists, so the binding cannot be a
   * constructor argument.
   */
  useBossman(bossman: BossmanExtension): void {
    this.primaryBotExtension = bossman.extension;
    bossman.setHost({ ...this.rosterHost(), ...this.creationHost() });
  }

  /**
   * Wire the shared discovery extension into this daemon: `list_bots` and
   * `describe_bot` get the read-only roster.
   *
   * Nothing is selected here.  The extension is installed like any other, so the
   * default selection gives it to every bot — the ones created later and a
   * BOSSMAN stored before it existed included, because pi-durable resolves that
   * selection at every request.
   */
  useBotDiscovery(discovery: BotDiscoveryExtension): void {
    discovery.setHost(this.rosterHost());
  }

  /**
   * Wire the bot-to-bot messaging extension into this daemon: `message_bot`
   * resolves names against the same roster `describe_bot` reads, and a send that
   * lands re-reads the sending chat's items so the app hears about it at once.
   *
   * Nothing is selected here either: the extension is installed like any other,
   * so the default selection gives `message_bot` to every bot.
   */
  useBotMessaging(messaging: BotMessagingExtension): void {
    messaging.setHost({
      bots: () => this.rosterHost().bots(),
      // A send is durable, so its `sent` item is already anchored to the entry the
      // call was made in: emitting it now means a client never has to move it
      //.  Handed off, never awaited — this runs inside the tool call.
      sent: (info) => {
        const convId = Number(info.botId) as ConversationId;
        void this.trackHook(() =>
          this.emitBotMessages(
            convId,
            (item) => item.botMessage.exchangeId === info.exchangeId,
          ).catch((error: unknown) => {
            process.stderr.write(
              `[hydra-daemon] bot messages: emitting the sent item for bot ${info.botId} failed ` +
                `(${describeError(error)})\n`,
            );
          }),
        );
      },
    });
  }

  /**
   * The roster every bot may read: which bots exist, and what each of them does
   * on a schedule.  Shared by the discovery tools and BOSSMAN's `create_bot`.
   */
  private rosterHost(): BotRosterHost {
    const bot = ({ id, name, primary, instructions }: BotInfo): RosterBot => ({
      id,
      name,
      primary,
      instructions,
    });
    return {
      bots: () => this.getAllBotInfos().map(bot),
      routines: async (botId) => {
        // No service (tests, and a daemon built without one) is an empty list,
        // not a failure: the bot simply has no routines anyone could read.
        const service = this.routines;
        if (!service) return [];
        const convId = Number(botId) as ConversationId;
        const routines = await service.list(convId);
        return routines.map((routine) => ({
          name: routine.name,
          when: routineWhenSummary(routine),
          // Done is checked first: a fired one-off is also inactive.
          state: routine.done ? "done" : routine.active ? "active" : "paused",
          instruction: routine.instruction,
        }));
      },
    };
  }

  /**
   * What only BOSSMAN may do on top of the roster: check that it is BOSSMAN
   * asking, and create a bot.
   */
  private creationHost(): Pick<BossmanHost, "isPrimary" | "createBot"> {
    return {
      isPrimary: (convId) => this.botsCache.get(String(convId))?.role === "primary",
      createBot: async ({ name, instructions }) => {
        const { conv, bot: created } = await this.createBot({ name, instructions });
        // The same intro `bots.create` gives a bot, and only when signed in.
        await this.submitIntro(conv, created.name);
        return { id: created.id, name: created.name };
      },
    };
  }

  /**
   * Load existing bots, move them onto the bot model, create BOSSMAN if it is
   * missing, retire old check-ins, recover routines, attach event watchers, then
   * start the task scheduler and let BOSSMAN say hello.
   */
  async start(): Promise<void> {
    // The stored-commit source of every watcher exists before any bot does:
    // creating the primary bot attaches a watcher, and routine recovery and
    // `resume()` come later still.
    this.commitRouter = new CommitRouter(this.harness);
    this.commitRouter.install();

    // Follow routine changes for the app: every commit that changes a bot's
    // routines document — a bot tool, a protocol command, a runner phase or an
    // outcome transition — reports its new revision here.
    this.stopRoutineEvents = this.routines?.onChanged(({ convId, revision }) => {
      this.emitFn({
        type: "event",
        event: "routines.changed",
        botId: String(convId),
        revision,
      });
    });

    // Same for memory: every commit that changes a bot's memory — a bot tool or
    // the app's memory.forget — reports that bot and its new revision, and every
    // commit that changes the shared fields reports the about-you revision.
    this.stopMemoryEvents = this.memory?.onChanged((change) => {
      if (change.kind === "memory") {
        this.emitFn({
          type: "event",
          event: "memory.changed",
          botId: String(change.convId),
          revision: change.revision,
        });
      } else {
        this.emitFn({ type: "event", event: "aboutYou.changed", revision: change.revision });
      }
    });

    // Retire the schedules era before the scheduler can run anything: its task
    // definition is gone (pi-durable leaves those tasks blocked as missing_task)
    // and its queued inputs must never be placed.
    const legacy = await retireLegacyCheckins(this.harness, this.ctx);
    if (legacy.tasksAborted > 0 || legacy.submissionsWithdrawn > 0) {
      process.stderr.write(
        `[hydra-daemon] retired ${legacy.tasksAborted} old check-in task(s) ` +
          `and ${legacy.submissionsWithdrawn} queued check-in input(s)\n`,
      );
    }

    const registry = await this.harness.snapshot(BotsRegistryDoc, this.ctx);
    if (registry) {
      for (const [convIdStr, rec] of Object.entries(registry.bots)) {
        this.botsCache.set(convIdStr, recordToMeta(rec));
      }
    }

    // Repair the active provider against who is signed in, and move every bot onto
    // its model before anything reads it: routines, chat and the scheduler all run
    // on it from here on.
    await this.accounts.start();

    // Every user has BOSSMAN.  It is created here, before routines recover and
    // watchers attach, so it is an ordinary bot from the first moment on.
    await this.ensurePrimaryBot();

    // BOSSMAN's own extension, for a BOSSMAN that existed before it: selected
    // here so its section and tools are in the agent before any turn it runs,
    // the intro included.
    await this.selectPrimaryBotExtension();

    // Recover routines before scheduling resumes: runners a crash left behind
    // are aborted and runs recorded without an input are settled, so nothing
    // stale can be submitted when the scheduler starts.
    if (this.routines) {
      for (const convIdStr of this.botsCache.keys()) {
        await this.routines.recover(Number(convIdStr) as ConversationId).catch((e: unknown) => {
          process.stderr.write(
            `[hydra-daemon] routine recovery failed for bot ${convIdStr} (${describeError(e)})\n`,
          );
        });
      }
    }

    // Attach the watchers before scheduling resumes: a routine run whose input
    // settles the moment the scheduler starts (or an intro that finishes first)
    // would otherwise move on unseen, and each watcher's attach resync is what
    // re-reads durable state that changed before it existed.
    for (const convIdStr of this.botsCache.keys()) {
      const convId = Number(convIdStr) as ConversationId;
      await this.attachWatcher(convId);
    }

    this.harness.resume();
    await this.connectors?.start();

    // Admit every delivery a crash left reserved, now that the watchers are
    // attached: a reservation whose input was never admitted would otherwise be
    // a message the sender believes it sent and the recipient never sees.
    // Submitting asks pi-durable for progress, which is why this runs after
    // `resume()`.  A failure is logged and retried on the next start.
    if (this.botMessages) {
      await this.botMessages.recover().catch((e: unknown) => {
        process.stderr.write(`[hydra-daemon] bot message recovery failed (${describeError(e)})\n`);
      });
    }

    // BOSSMAN introduces itself once, on the first sign-in.  Starting with
    // credentials already in place (and no intro behind it) is that first
    // sign-in as far as this run is concerned.
    await this.ensurePrimaryBotIntro();
  }

  /**
   * Move every stored bot onto `model` (the active provider's pinned model).
   *
   * A bot's model lives in two places: its record in BotsRegistryDoc and its
   * conversation's `pi.agent` model, together with its reasoning level. All must
   * name `model`, whatever they named before (Haiku, another provider, nothing at
   * all): the bots that differ are configured and their records rewritten in ONE
   * commit. A bot already on `model` is left alone, so a pass with nothing to
   * move writes nothing. This is how a change in PROVIDER_MODELS (models.ts)
   * reaches the bots that already exist, and how a sign-in or a pick in Settings
   * moves every bot at once. With `onlyUnpinned`, only bots on a model that is
   * none of the pinned ones move (a signed-out daemon leaves the rest alone).
   *
   * At startup it runs before routine recovery, watcher attach and
   * `harness.resume()`, so nothing runs on the old model. It logs the number
   * moved and nothing else; `announce` also emits `bot.updated` for each moved bot.
   *
   * A reply in flight is never interrupted: pi-durable fixes a request's model
   * and reasoning level when the request is prepared (harness/generation.js reads
   * them from the generation task's checkpoint, not from `pi.agent`), and this
   * move touches neither the checkpoint nor the task. That request finishes on
   * the previous model; every request prepared after the move — the next step of
   * a tool turn, the next message, routines, bot exchanges — uses `model`. If the
   * previous provider is signed out by then, that one request may fail with
   * `auth_required`.
   */
  private async moveBots(
    model: BotModel,
    options: { announce: boolean; onlyUnpinned?: boolean },
  ): Promise<number> {
    const { provider, modelId } = model;
    const level = model.thinkingLevel ?? "off";
    const pinned = (p: string | undefined, m: string | undefined): boolean =>
      this.accounts.botModels.some((b) => b.provider === p && b.modelId === m);
    const moves: string[] = [];
    for (const [convIdStr, meta] of this.botsCache) {
      const conv = await this.harness.conversation(Number(convIdStr) as ConversationId, this.ctx);
      // A registry record whose conversation is gone cannot be moved; leave it
      // for bots.list/bots.send to report as missing.
      if (!conv) continue;
      const agent = await conv.agent(this.ctx);
      const agentModel = agent.model;
      const onModel =
        meta.provider === provider &&
        meta.modelId === modelId &&
        agentModel?.provider === provider &&
        agentModel.modelId === modelId &&
        (agent.thinkingLevel ?? "off") === level;
      if (onModel) continue;
      if (
        options.onlyUnpinned &&
        pinned(meta.provider, meta.modelId) &&
        pinned(agentModel?.provider, agentModel?.modelId)
      ) {
        continue;
      }
      moves.push(convIdStr);
    }
    if (moves.length === 0) return 0;

    await this.harness.commit(async (tx) => {
      const registry = await tx.doc(BotsRegistryDoc);
      for (const convIdStr of moves) {
        await configure(tx, Number(convIdStr) as ConversationId, {
          model: { provider, modelId },
          thinkingLevel: model.thinkingLevel ?? null,
        });
        const record = registry.bots[convIdStr];
        if (record) {
          record["provider"] = provider;
          record["modelId"] = modelId;
        }
      }
    }, this.ctx);

    for (const convIdStr of moves) {
      // Merge into the latest record: the watcher may have updated the preview and
      // time while the sweep was running.
      const latest = this.botsCache.get(convIdStr);
      if (!latest) continue;
      const moved = { ...latest, provider, modelId };
      this.botsCache.set(convIdStr, moved);
      if (options.announce && !this.closing) {
        this.emitFn({ type: "event", event: "bot.updated", bot: metaToBotInfo(convIdStr, moved) });
      }
    }
    process.stderr.write(`[hydra-daemon] moved ${moves.length} bot(s) to the bot model\n`);
    return moves.length;
  }

  /** Gracefully tear down all watchers. */
  async close(): Promise<void> {
    this.closing = true;
    // Nothing may sweep once the harness is going away: the messaging service's
    // timer reads submissions, and a pass that was already due would find a
    // closed Session.
    this.botMessages?.stop();
    // Cancel all in-flight OAuth login sessions first. This aborts each
    // session's AbortController, which causes pi-ai's OAuth callback HTTP
    // server to close and release its event-loop reference.  Without this,
    // a login started before shutdown keeps the process alive indefinitely.
    this.authManager.cancelAll();
    this.stopRoutineEvents?.();
    this.stopRoutineEvents = undefined;
    this.stopMemoryEvents?.();
    this.stopMemoryEvents = undefined;

    // Every watcher is invalidated (its synchronous part of `stop()`) and the
    // router detached before the first await, so nothing queues behind a close.
    const stopping = [...this.watchers.values()].map((watcher) => watcher.stop());
    this.commitRouter?.detach();
    // One deadline covers the watcher join and the hook join together: work stuck on
    // a session that can no longer answer never settles, and a hung join would hang
    // shutdown. Everything new is already fenced off.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<"expired">((resolve) => {
      timer = setTimeout(() => resolve("expired"), CLOSE_JOIN_MS);
      timer.unref();
    });
    try {
      const watchers = await Promise.race([Promise.all(stopping), expired]);
      this.watchers.clear();
      if (watchers === "expired") return;
      await this.settleHooks(expired);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Join every piece of tracked core work: nothing may touch storage once the Harness closes. */
  private async settleHooks(expired: Promise<"expired">): Promise<void> {
    while (this.pendingHooks.size > 0) {
      const outcome = await Promise.race([Promise.allSettled(this.pendingHooks), expired]);
      if (outcome === "expired") return;
    }
  }

  /**
   * Run core work started by a hook or a host callback, tracked so `close()` joins it.
   * Once closing, the work is never started: its first storage read would be too late.
   */
  private trackHook<T>(work: () => Promise<T>): Promise<T | undefined> {
    if (this.closing) return Promise.resolve(undefined);
    const running = work();
    this.pendingHooks.add(running);
    const done = (): void => void this.pendingHooks.delete(running);
    running.then(done, done);
    return running;
  }

  /** Dispatch one incoming parsed-JSON value to the appropriate command handler. */
  async handleRequest(raw: unknown): Promise<OkResponse<unknown> | ErrResponse> {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return err(null, "bad_request", "Request must be a JSON object");
    }
    // The envelope is checked below; each handler validates its own payload fields.
    const request = raw as ProtocolRequest;
    const id = typeof request.id === "string" ? request.id : null;
    const type: unknown = request.type;

    if (typeof type !== "string") {
      return err(id, "bad_request", "Missing or non-string 'type' field");
    }

    // id must be a string before dispatching; malformed requests get id:null error.
    if (id === null) {
      return err(null, "bad_request", "Request 'id' must be a non-empty string");
    }

    try {
      switch (request.type) {
        case "hello":
          // Synchronous – no await needed.
          return this.cmdHello(id, request);
        case "models.list":
          // Synchronous – no await needed.
          return this.cmdModelsList(id);
        case "bots.list":
          return await this.cmdBotsList(id);
        case "bots.create":
          return await this.cmdBotsCreate(id, request);
        case "bots.history":
          return await this.cmdBotsHistory(id, request);
        case "bots.send":
          return await this.cmdBotsSend(id, request);
        case "bots.stop":
          return await this.cmdBotsStop(id, request);
        case "auth.status":
          return await this.cmdAuthStatus(id);
        case "auth.login":
          // Synchronous – no await needed.
          return this.cmdAuthLogin(id, request);
        case "auth.respond":
          // Synchronous – no await needed.
          return this.cmdAuthRespond(id, request);
        case "auth.cancel":
          // Synchronous – no await needed.
          return this.cmdAuthCancel(id, request);
        case "auth.setApiKey":
          return await this.cmdAuthSetApiKey(id, request);
        case "auth.logout":
          return await this.cmdAuthLogout(id, request);
        case "auth.setActiveProvider":
          return await this.cmdAuthSetActiveProvider(id, request);
        case "connectors.list":
          return this.cmdConnectorsList(id);
        case "connectors.signIn":
          return await this.cmdConnectorsSignIn(id, request);
        case "connectors.signOut":
          return await this.cmdConnectorsSignOut(id, request);
        case "routines.list":
          return await this.cmdRoutinesList(id, request);
        case "routines.setActive":
          return await this.cmdRoutinesSetActive(id, request);
        case "routines.runNow":
          return await this.cmdRoutinesRunNow(id, request);
        case "routines.delete":
          return await this.cmdRoutinesDelete(id, request);
        case "memory.list":
          return await this.cmdMemoryList(id, request);
        case "memory.forget":
          return await this.cmdMemoryForget(id, request);
        case "aboutYou.clear":
          return await this.cmdAboutYouClear(id, request);
        default:
          return err(id, "unknown_command", `Unknown command type: ${type}`);
      }
    } catch (e: unknown) {
      // Log only the error class (never the raw message, which may contain
      // secrets or upstream HTTP response bodies).
      const errClass = e instanceof Error ? e.constructor.name : "UnknownError";
      process.stderr.write(`[hydra-daemon] Internal error (id=${id}): ${errClass}\n`);
      return err(id, "internal_error", "An unexpected error occurred.");
    }
  }

  // ─── Command handlers ─────────────────────────────────────────────────────

  private cmdHello(id: string, _req: HelloRequest): OkResponse<unknown> {
    return ok(id, {
      protocolVersion: PROTOCOL_VERSION,
      daemonVersion: DAEMON_VERSION,
      tools: [...this.toolNames],
    });
  }

  /**
   * The one model every bot runs on (the active provider's), so every bot's model
   * is the same and the app never shows a picker (it shows one only when several
   * are listed).
   */
  private cmdModelsList(id: string): OkResponse<unknown> {
    const { provider, modelId } = this.accounts.effectiveModel();
    // The catalogue name is a display label; fall back to the model id when the
    // collection does not know the bot model (for example before a sign-in).
    const known = this.piModels
      .getModels()
      .find((m) => m.provider === provider && m.id === modelId);
    const result: ModelInfo[] = [
      { provider, modelId, name: known?.name ?? modelId, default: true },
    ];
    return ok(id, result);
  }

  private async cmdBotsList(id: string): Promise<OkResponse<unknown>> {
    return ok(id, this.getAllBotInfos());
  }

  private async cmdBotsCreate(
    id: string,
    req: BotsCreateRequest,
  ): Promise<OkResponse<unknown> | ErrResponse> {
    const { name, instructions = "" } = req;
    if (!name || typeof name !== "string") {
      return err(id, "bad_request", "name is required");
    }

    const { provider, modelId } = this.accounts.effectiveModel();

    // Every bot runs on the active model. A model the app sends must be that one —
    // the app sends back what models.list gave it — or another pinned model (a
    // stale app mid-switch), which is ignored; anything else is refused.
    if (req.model) {
      const ref = parseModelRef(req.model);
      if (!ref) {
        return err(
          id,
          "bad_request",
          `Invalid model reference: "${req.model}". Use "provider/modelId".`,
        );
      }
      const pinned = this.accounts.botModels.some(
        (m) => m.provider === ref.provider && m.modelId === ref.modelId,
      );
      if (!pinned) {
        return err(
          id,
          "bad_request",
          `Model "${req.model}" is not available. Every bot runs on ${formatModelRef(provider, modelId)}.`,
        );
      }
    }

    const { conv, bot } = await this.createBot({ name, instructions });

    // Intro turn: if signed in, submit the intro prompt (fire-and-forget generation).
    // Await admission only; generation runs asynchronously via BotWatcher.
    await this.submitIntro(conv, name);

    // A switch during the intro admission may have moved the bot: answer from the
    // latest record, as the announcements do.
    const latest = this.botsCache.get(bot.id);
    return ok(id, latest ? metaToBotInfo(bot.id, latest) : bot);
  }

  /**
   * Create one bot: a fresh conversation on the bot model with its registry
   * record, its watcher, and the `bot.updated` announcement.
   *
   * The one place a bot comes into being — `bots.create`, the startup creation of
   * BOSSMAN, and BOSSMAN's `create_bot` tool all come through here.  The intro
   * turn is not part of creation: see `submitIntro`.
   */
  private async createBot({
    name,
    instructions,
    role = "",
  }: {
    name: string;
    instructions: string;
    role?: BotRole;
  }): Promise<{ conv: Conversation; bot: BotInfo }> {
    // Created in the same queue as the sweep that moves bots on a provider switch,
    // on the model that is active when the creation commits, so a bot created
    // during a switch is never missed by it.
    const { conv, meta } = await this.accounts.exclusive(async () => {
      const model = this.accounts.effectiveModel();
      const { provider, modelId } = model;
      const meta: StoredBotMeta = {
        name,
        role,
        instructions,
        provider,
        modelId,
        createdAt: new Date().toISOString(),
        lastMessagePreview: "",
        lastMessageAt: "",
      };
      const record = metaToRecord(meta);

      const conv = await this.harness.createConversation(
        {
          ownership: { kind: "ownerless" },
          agent: {
            model: { provider, modelId },
            ...(model.thinkingLevel ? { thinkingLevel: model.thinkingLevel } : {}),
            instructions,
            // BOSSMAN's own extension is the one thing the daemon's default
            // selection leaves out; the discovery extension and every other one
            // come from it.  Select BOSSMAN's in the creating commit, so the
            // conversation's first request already renders <bossman> and offers
            // create_bot — and nothing else ever selects it.
            ...(role === "primary" && this.primaryBotExtension
              ? { extensions: { add: [this.primaryBotExtension] } }
              : {}),
          },
          init: async (tx, convId) => {
            const doc = await tx.doc(BotsRegistryDoc);
            doc.bots[String(convId)] = record;
          },
        },
        this.ctx,
      );

      this.botsCache.set(String(conv.id), meta);
      return { conv, meta };
    });
    // The bot as of now: a switch may have moved it (and announced it) while the
    // watcher attached, so the event and the response read the latest record.
    const current = (): BotInfo =>
      metaToBotInfo(String(conv.id), this.botsCache.get(String(conv.id)) ?? meta);
    // A creation that resumes after close began is committed and nothing more: no
    // watcher, no observer and no announcement start once the core is closing.
    if (this.closing) return { conv, bot: current() };
    await this.attachWatcher(conv.id);
    const bot = current();
    if (this.closing) return { conv, bot };
    this.emitFn({ type: "event", event: "bot.updated", bot });
    return { conv, bot };
  }

  /**
   * Submit a bot's intro turn, at most once per bot and only when the provider
   * has usable credentials.
   *
   * Await admission only; generation runs asynchronously via BotWatcher.  Without
   * credentials the intro is skipped silently — no bot.error, no submission — so
   * a bot created before the user signed in has no intro (BOSSMAN is the one
   * exception: it gets its intro on the first sign-in instead).
   */
  private async submitIntro(conv: Conversation, name: string): Promise<void> {
    if (!this.enableIntro || this.closing) return;
    // Optional work after the bot is committed: a failed lookup must not turn
    // bots.create into an error (a retry would create a second bot).
    try {
      if (await this.introSubmitted(conv)) return;
    } catch (e: unknown) {
      process.stderr.write(
        `[hydra-daemon] intro lookup failed (${describeError(e)}), skipping intro\n`,
      );
      return;
    }

    const provider =
      this.botsCache.get(String(conv.id))?.provider || this.accounts.effectiveModel().provider;
    const auth = await this.piModels.getAuth(provider).catch(() => undefined);
    if (!auth) return;
    if (this.closing) return;

    try {
      await conv.submit(
        {
          type: "input",
          content: introPrompt(name),
          requestId: INTRO_REQUEST_ID,
          whenBusy: "followUp",
        },
        this.ctx,
      );
    } catch (e: unknown) {
      process.stderr.write(
        `[hydra-daemon] intro submit failed (${describeError(e)}), continuing\n`,
      );
    }
  }

  /**
   * Whether this bot has already had its intro, from durable state.
   *
   * The intro's hidden trigger entry is the first thing ever written to a new
   * bot's conversation, so the oldest entry answers it: a user entry carrying the
   * intro marker means the intro was admitted.  The request id is the hard
   * guarantee behind that read — pi-durable admits a request id once per
   * conversation and returns the existing submission for any later one, across
   * restarts — so even a wrong answer here cannot submit a second intro.
   */
  private async introSubmitted(conv: Conversation): Promise<boolean> {
    const page = await conv.entries({ order: "ascending" }, 1, undefined, this.ctx);
    const first = page.items[0];
    if (!first || !UserEntry.is(first) || !first.model || first.model.length === 0) return false;
    return extractUserText(first.model[0] as UserMessage).startsWith(INTRO_MARKER);
  }

  /**
   * Create BOSSMAN when no stored bot has role "primary".
   *
   * Its instructions are empty: what it is for comes from the BOSSMAN extension
   *, not from a per-bot instruction text.  Primary is a registry role,
   * so this runs once per data directory — a restart finds the stored bot and
   * creates nothing — and a data directory from before roles gets BOSSMAN next to
   * the bots already in it.
   */
  private async ensurePrimaryBot(): Promise<void> {
    if (!this.createPrimaryBot) return;
    for (const meta of this.botsCache.values()) {
      if (meta.role === "primary") return;
    }
    await this.createBot({ name: BOSSMAN_NAME, instructions: "", role: "primary" });
    process.stderr.write(`[hydra-daemon] created ${BOSSMAN_NAME}, the primary bot\n`);
  }

  /**
   * Select BOSSMAN's extension for a BOSSMAN that already exists.
   *
   * A bot created from now on selects it in its creating commit (see
   * `createBot`), but one stored by an earlier daemon has no selection at all,
   * and the default every bot gets leaves this extension out — so it is added
   * here, once.  The stored value is `{ add: ["bossman"] }`, which every later
   * start finds already in effect and leaves alone, so this writes nothing
   * after the first run.  It runs before watchers attach and before the intro's
   * turn, so BOSSMAN's first request already has its section and tools.
   */
  private async selectPrimaryBotExtension(): Promise<void> {
    const extension = this.primaryBotExtension;
    if (!extension) return;
    const primary = [...this.botsCache.entries()].find(([, meta]) => meta.role === "primary");
    if (!primary) return;

    const conv = await this.harness.conversation(Number(primary[0]) as ConversationId, this.ctx);
    if (!conv) return;
    const selected = (await conv.agent(this.ctx)).extensions.some((e) => e.name === extension.name);
    if (selected) return;
    await conv.configure({ extensions: { add: [extension] } }, this.ctx);
  }

  /**
   * Give BOSSMAN its intro if it has credentials and has never had one.
   *
   * Called at start and after every successful sign-in (`auth.setApiKey`, and
   * `auth.completed` from the login flow): BOSSMAN is normally created before the
   * user has signed in, so the first sign-in is when it can introduce itself.
   * Failing to do so is logged and otherwise ignored — the next start or sign-in
   * tries again, and the intro may never fail the work around it.
   */
  private async ensurePrimaryBotIntro(): Promise<void> {
    const primary = [...this.botsCache.entries()].find(([, meta]) => meta.role === "primary");
    if (!primary) return;
    const [botId, meta] = primary;
    try {
      const conv = await this.harness.conversation(Number(botId) as ConversationId, this.ctx);
      if (!conv) return;
      await this.submitIntro(conv, meta.name);
    } catch (e: unknown) {
      process.stderr.write(`[hydra-daemon] ${BOSSMAN_NAME} intro skipped (${describeError(e)})\n`);
    }
  }

  private async cmdBotsHistory(
    id: string,
    req: BotsHistoryRequest,
  ): Promise<OkResponse<unknown> | ErrResponse> {
    const { botId } = req;
    const convId = Number(botId) as ConversationId;

    if (!this.botsCache.has(botId)) {
      return err(id, "not_found", `Bot not found: ${botId}`);
    }

    const conv = await this.harness.conversation(convId, this.ctx);
    if (!conv) {
      return err(id, "not_found", `Conversation not found for bot: ${botId}`);
    }

    const entries = await this.allEntries(conv);
    entries.reverse(); // oldest-first

    // Bot-to-bot items are built from the exchange ledger and matched to the
    // transcript by submission, never by text: the entry that carries this bot's
    // delivery or report is the only thing that becomes one, so a person's message
    // stays a person's message whatever it says.  A send is the one that is matched
    // to the entry its own `message_bot` call was made in instead.
    const botMessages = await this.botMessageItems(convId);
    // One entry can carry more than one item — a reply and the status of the relay it
    // never got, or two sends made in one response — so each entry keeps its items in
    // ledger order, after anything the entry itself says.
    const itemsByEntry = new Map<string, BotMessageInfo[]>();
    const standalone: BotMessageInfo[] = [];
    for (const item of botMessages) {
      const entryId = item.botMessage.entryId;
      if (entryId === undefined) {
        standalone.push(item);
        continue;
      }
      const list = itemsByEntry.get(entryId);
      if (list === undefined) itemsByEntry.set(entryId, [item]);
      else list.push(item);
    }

    const messages: HistoryItem[] = [];
    for (const entry of entries) {
      // The entry's own message first, when it shows one: a send is anchored to the
      // assistant entry whose tool call made it, so it belongs after the text that
      // entry holds and before whatever the bot said in a later one.  An input a
      // request or a reply renders is a marked trigger, which `historyItemOf` omits,
      // so nothing that used to be hidden becomes visible.
      const own = historyItemOf(entry);
      if (own !== undefined) messages.push(own);
      const botItems = itemsByEntry.get(String(entry.id));
      if (botItems !== undefined) messages.push(...botItems);
    }

    // A status whose input never reached the transcript (a relay withdrawn before
    // it ran) has no entry to sit at, so it goes where its time says it happened.
    for (const item of standalone) insertByTime(messages, item);

    return ok(id, messages);
  }

  private async cmdBotsSend(
    id: string,
    req: BotsSendRequest,
  ): Promise<OkResponse<unknown> | ErrResponse> {
    const { botId, text, clientMessageId } = req;
    const convId = Number(botId) as ConversationId;

    if (!this.botsCache.has(botId)) {
      return err(id, "not_found", `Bot not found: ${botId}`);
    }

    const conv = await this.harness.conversation(convId, this.ctx);
    if (!conv) {
      return err(id, "not_found", `Conversation not found for bot: ${botId}`);
    }

    // Check credentials before submitting – fail fast with a typed event rather
    // than relying on substring matching of task_failed messages.
    // The bot's provider can change while the credential is checked (a switch moves
    // it); a send that fails on the old provider is checked again on the new one
    // before it is rejected. The account queue is not held across getAuth.
    const providerOf = (): string | undefined => {
      const meta = this.botsCache.get(botId);
      return meta ? meta.provider || this.accounts.effectiveModel().provider : undefined;
    };
    let provider = providerOf();
    if (provider !== undefined) {
      let auth = await this.piModels.getAuth(provider).catch(() => undefined);
      // Before rejecting, wait for the account transition in progress (a sign-out
      // deletes the credential before its sweep moves the bots) and look again.
      // getAuth itself runs outside the queue.
      for (let waited = false; !auth;) {
        let next = providerOf();
        if (next === provider && !waited) {
          await this.accounts.exclusive(async () => {});
          waited = true;
          next = providerOf();
          // The transition may have stored the credential without moving the bot.
          if (next === provider) {
            auth = await this.piModels.getAuth(provider).catch(() => undefined);
            continue;
          }
        }
        if (next === undefined || next === provider) break;
        provider = next;
        waited = false;
        auth = await this.piModels.getAuth(provider).catch(() => undefined);
      }
      if (!auth) {
        // Answered on the request itself (no bot.error): the send fails, nothing else.
        return ok(id, { accepted: false, code: "auth_required", providerId: provider });
      }
    }

    // requestId provides dedup: same clientMessageId → same submission, no double-send.
    await conv.submit(
      { type: "input", content: text, requestId: clientMessageId, whenBusy: "followUp" },
      this.ctx,
    );

    return ok(id, { accepted: true });
  }

  private async cmdBotsStop(
    id: string,
    req: BotsStopRequest,
  ): Promise<OkResponse<unknown> | ErrResponse> {
    const { botId } = req;
    const convId = Number(botId) as ConversationId;

    if (!this.botsCache.has(botId)) {
      return err(id, "not_found", `Bot not found: ${botId}`);
    }

    const conv = await this.harness.conversation(convId, this.ctx);
    if (!conv) {
      return err(id, "not_found", `Conversation not found for bot: ${botId}`);
    }

    // What the stop means is recorded before it does anything: the abort settles
    // this bot's queued inputs and its active run, and the watcher events that
    // produces arrive first and cannot tell a stop from a chat reset.  A durable
    // intent lets every reconciliation path attribute those endings to the stop —
    // and makes a relay admission for a stopped sender refuse.
    await this.botMessages?.noteStopIntent(convId).catch((error: unknown) => {
      process.stderr.write(
        `[hydra-daemon] bot messages: recording bot ${botId}'s stop failed ` +
          `(${describeError(error)})\n`,
      );
    });
    await conv.abort(this.ctx);
    // The abort withdrew this bot's queued inputs and ended its active work, so
    // every exchange it was answering (as recipient) or relaying (as sender) has
    // a new durable answer: settle them now, before anything can resubmit a relay
    // the stop was meant to end.  Stopping one bot never cancels the other's work.
    await this.botMessages?.noteStop(convId).catch((error: unknown) => {
      process.stderr.write(
        `[hydra-daemon] bot messages: settling bot ${botId} after stop failed ` +
          `(${describeError(error)})\n`,
      );
    });
    // A stop can settle this bot's own side of an exchange — a relay that never ran
    // leaves a reply and its status in this chat, with no watcher event to carry
    // them — so the chat's items are read again rather than left stale.
    await this.emitBotMessages(convId).catch((error: unknown) => {
      process.stderr.write(
        `[hydra-daemon] bot messages: re-sending bot ${botId}'s items after a stop ` +
          `failed (${describeError(error)})\n`,
      );
    });
    return ok(id, { stopped: true });
  }

  // ─── Auth command handlers ─────────────────────────────────────────────────

  private async cmdAuthStatus(id: string): Promise<OkResponse<unknown>> {
    return ok(id, await this.accounts.snapshot());
  }

  private cmdAuthLogin(id: string, req: AuthLoginRequest): OkResponse<unknown> | ErrResponse {
    const { providerId, loginType = "oauth" } = req;
    if (!providerId || typeof providerId !== "string") {
      return err(id, "bad_request", "providerId is required");
    }
    if (!this.accounts.providerIds.includes(providerId)) {
      return err(id, "bad_request", `Unknown provider: ${providerId}`);
    }
    if (loginType !== "oauth" && loginType !== "api_key") {
      return err(id, "bad_request", 'loginType must be "oauth" or "api_key"');
    }
    if (!supportsCredentialType(providerId, loginType)) {
      return err(id, "bad_request", `${providerId} does not support ${loginType} login`);
    }
    if (!this.loginFn) return err(id, "unavailable", "Sign-in is not available.");
    const loginId = this.authManager.startLogin(providerId, loginType);
    return ok(id, { loginId });
  }

  private cmdAuthRespond(id: string, req: AuthRespondRequest): OkResponse<unknown> | ErrResponse {
    const { loginId, promptId, value } = req;
    if (!loginId || !promptId || typeof value !== "string") {
      return err(id, "bad_request", "loginId, promptId, and value are required");
    }
    const accepted = this.authManager.respond(loginId, promptId, value);
    if (!accepted) {
      return err(
        id,
        "not_found",
        `No pending prompt for loginId "${loginId}" / promptId "${promptId}"`,
      );
    }
    return ok(id, { accepted: true });
  }

  private cmdAuthCancel(id: string, req: AuthCancelRequest): OkResponse<unknown> | ErrResponse {
    const { loginId } = req;
    if (!loginId) return err(id, "bad_request", "loginId is required");
    const cancelled = this.authManager.cancel(loginId);
    if (!cancelled) {
      return err(id, "not_found", `No active login session: ${loginId}`);
    }
    return ok(id, { cancelled: true });
  }

  private async cmdAuthSetApiKey(
    id: string,
    req: AuthSetApiKeyRequest,
  ): Promise<OkResponse<unknown> | ErrResponse> {
    const { providerId, apiKey } = req;
    if (!providerId || typeof providerId !== "string") {
      return err(id, "bad_request", "providerId is required");
    }
    if (!apiKey || typeof apiKey !== "string") {
      return err(id, "bad_request", "apiKey is required");
    }
    // An unknown id is refused before anything changes: it would otherwise be
    // stored and could become the active provider without being listed.
    if (!this.accounts.providerIds.includes(providerId)) {
      return err(id, "bad_request", `Unknown provider: ${providerId}`);
    }
    if (!supportsCredentialType(providerId, "api_key")) {
      return err(id, "bad_request", `${providerId} does not accept an API key`);
    }
    const outcome = await this.accountChange(id, () => this.accounts.setApiKey(providerId, apiKey));
    if (!outcome.ok) return outcome.error;

    // The first credentials in the usual case: BOSSMAN, created before the user
    // signed in, introduces itself now (once — see `submitIntro`).
    await this.ensurePrimaryBotIntro();

    return ok(id, { stored: true });
  }

  private async cmdAuthLogout(
    id: string,
    req: AuthLogoutRequest,
  ): Promise<OkResponse<unknown> | ErrResponse> {
    const { providerId } = req;
    if (!providerId || typeof providerId !== "string") {
      return err(id, "bad_request", "providerId is required");
    }
    // A login of this provider still waiting on the browser or the catalog check
    // must not sign the user straight back in.
    this.authManager.invalidate(providerId);
    const outcome = await this.accountChange(id, () => this.accounts.logout(providerId));
    if (!outcome.ok) return outcome.error;
    return ok(id, { loggedOut: true, activeProvider: outcome.value.activeProvider });
  }

  private async cmdAuthSetActiveProvider(
    id: string,
    req: AuthSetActiveProviderRequest,
  ): Promise<OkResponse<unknown> | ErrResponse> {
    const { providerId } = req;
    if (!providerId || typeof providerId !== "string") {
      return err(id, "bad_request", "providerId is required");
    }
    if (!this.accounts.providerIds.includes(providerId)) {
      return err(id, "bad_request", `Unknown provider: ${providerId}`);
    }
    const outcome = await this.accountChange(id, () => this.accounts.pick(providerId));
    if (!outcome.ok) return outcome.error;
    return ok(id, outcome.value);
  }

  /**
   * Run an account change; it announces its own state inside its transition. A
   * provider that is not signed in is `not_signed_in`; a move that could not
   * converge is an error (an explicit pick is kept and the next change or start
   * retries the move; a failed sign-in is rolled back).
   */
  private async accountChange<T>(
    id: string,
    change: () => Promise<T>,
  ): Promise<{ ok: true; value: T } | { ok: false; error: ErrResponse }> {
    try {
      return { ok: true, value: await change() };
    } catch (e: unknown) {
      if (e instanceof NotSignedInError) {
        return { ok: false, error: err(id, "not_signed_in", "That provider is not signed in.") };
      }
      process.stderr.write(`[hydra-daemon] account change failed (${describeError(e)})\n`);
      return {
        ok: false,
        error: err(id, "internal_error", "Couldn't switch the bots to the new model. Try again."),
      };
    }
  }

  private cmdConnectorsList(id: string): OkResponse<unknown> | ErrResponse {
    if (!this.connectors) return err(id, "unavailable", "Connectors are not available.");
    return ok(id, this.connectors.list());
  }

  private async cmdConnectorsSignIn(
    id: string,
    req: ConnectorsSignInRequest,
  ): Promise<OkResponse<unknown> | ErrResponse> {
    return this.connectorCommand(id, req.connectorId, async (c) => {
      await c.signIn(req.connectorId);
      return { accepted: true };
    });
  }

  private async cmdConnectorsSignOut(
    id: string,
    req: ConnectorsSignOutRequest,
  ): Promise<OkResponse<unknown> | ErrResponse> {
    return this.connectorCommand(id, req.connectorId, async (c) => {
      await c.signOut(req.connectorId);
      return { signedOut: true };
    });
  }

  private async connectorCommand<T>(
    id: string,
    connectorId: unknown,
    run: (c: ConnectorManager) => Promise<T>,
  ): Promise<OkResponse<T> | ErrResponse> {
    if (!this.connectors) return err(id, "unavailable", "Connectors are not available.");
    if (!connectorId || typeof connectorId !== "string") {
      return err(id, "bad_request", "connectorId is required");
    }
    try {
      return ok(id, await run(this.connectors));
    } catch (e: unknown) {
      if (e instanceof ConnectorError) return err(id, e.code, e.message);
      throw e;
    }
  }

  // ─── Routine command handlers ─────────────────────────────────────────────

  private async cmdRoutinesList(
    id: string,
    req: RoutinesListRequest,
  ): Promise<OkResponse<unknown> | ErrResponse> {
    const target = this.routineTarget(id, req.botId);
    if (!target.ok) return target.error;
    const routines = await target.routines.list(target.convId);
    return ok(id, { routines: routines.map(routineInfo) });
  }

  /**
   * Pause (active: false) or resume (active: true) a routine.
   *
   * Idempotent: setting a paused routine paused, or an active one active, is a
   * successful no-op that returns the routine unchanged.
   */
  private async cmdRoutinesSetActive(
    id: string,
    req: RoutinesSetActiveRequest,
  ): Promise<OkResponse<unknown> | ErrResponse> {
    const target = this.routineTarget(id, req.botId);
    if (!target.ok) return target.error;
    const routineId = trimmedField(req.routineId);
    if (routineId === undefined) return err(id, "bad_request", "routineId is required");
    if (typeof req.active !== "boolean") return err(id, "bad_request", "active must be a boolean");

    const result = req.active
      ? await target.routines.resume(target.convId, routineId)
      : await target.routines.pause(target.convId, routineId);
    if (!result.ok) return err(id, result.code, result.message);
    return ok(id, { routine: routineInfo(result.value) });
  }

  /**
   * Run a routine now, without changing its schedule or whether it is active.
   *
   * `clientRunId` is the idempotency key: retrying the same key never starts a
   * second run and reports the run it already reserved.
   */
  private async cmdRoutinesRunNow(
    id: string,
    req: RoutinesRunNowRequest,
  ): Promise<OkResponse<unknown> | ErrResponse> {
    const target = this.routineTarget(id, req.botId);
    if (!target.ok) return target.error;
    const routineId = trimmedField(req.routineId);
    if (routineId === undefined) return err(id, "bad_request", "routineId is required");
    const clientRunId = typeof req.clientRunId === "string" ? req.clientRunId.trim() : "";
    if (!clientRunId) return err(id, "bad_request", "clientRunId is required");

    const result = await target.routines.runNow(target.convId, routineId, clientRunId);
    if (!result.ok) return err(id, result.code, result.message);
    return ok(id, result.value);
  }

  /**
   * Delete a routine.  Idempotent: an id this bot has no routine for — deleted
   * already, or another bot's — reports `removed: false` and changes nothing.
   */
  private async cmdRoutinesDelete(
    id: string,
    req: RoutinesDeleteRequest,
  ): Promise<OkResponse<unknown> | ErrResponse> {
    const target = this.routineTarget(id, req.botId);
    if (!target.ok) return target.error;
    const routineId = trimmedField(req.routineId);
    if (routineId === undefined) return err(id, "bad_request", "routineId is required");

    const result = await target.routines.remove(target.convId, routineId);
    if (!result.ok) return err(id, result.code, result.message);
    return ok(id, result.value);
  }

  /**
   * Resolve a routine request's bot to its conversation and service.
   *
   * Ownership is the bot itself: routines live in the bot's own document, so a
   * routine id from another bot is simply not found here.
   */
  private routineTarget(
    id: string,
    botId: unknown,
  ):
    | { ok: true; routines: RoutineService; convId: ConversationId }
    | { ok: false; error: ErrResponse } {
    if (!this.routines) {
      return { ok: false, error: err(id, "unavailable", "Routines are not available.") };
    }
    if (typeof botId !== "string" || !botId) {
      return { ok: false, error: err(id, "bad_request", "botId is required") };
    }
    if (!this.botsCache.has(botId)) {
      return { ok: false, error: err(id, "not_found", `Bot not found: ${botId}`) };
    }
    return { ok: true, routines: this.routines, convId: Number(botId) as ConversationId };
  }

  // ─── Memory command handlers ──────────────────────────────────────────────

  /**
   * One bot's memory and the shared about-you fields, with both revisions.
   *
   * Entries come back in a stable order — by kind (preference, rule, fact: the
   * order <memory> renders them) and oldest id first within a kind — so the app
   * can render them as they arrive and a refetch keeps the same order.
   */
  private async cmdMemoryList(
    id: string,
    req: MemoryListRequest,
  ): Promise<OkResponse<unknown> | ErrResponse> {
    const target = this.memoryTarget(id, req.botId);
    if (!target.ok) return target.error;

    const { entries, revision } = await target.memory.state(target.convId);
    const aboutYou = await target.memory.aboutYou();
    return ok(id, {
      entries: entries.slice().sort(byKindThenId).map(memoryEntryInfo),
      aboutYou: aboutYouInfo(aboutYou),
      revision,
      aboutYouRevision: aboutYou?.revision ?? 0,
    });
  }

  /**
   * Forget one bot memory entry.  No human-turn guard: this request comes from
   * the person in the app, not from a model turn.  An id this bot does not have
   * is `not_found`, like a routine id it does not have.
   *
   * Forgetting stops the entry being carried into future prompts; it does not
   * erase the chat messages or stored history that produced it.
   */
  private async cmdMemoryForget(
    id: string,
    req: MemoryForgetRequest,
  ): Promise<OkResponse<unknown> | ErrResponse> {
    const target = this.memoryTarget(id, req.botId);
    if (!target.ok) return target.error;
    const entryId = trimmedField(req.entryId);
    if (entryId === undefined) return err(id, "bad_request", "entryId is required");

    const result = await target.memory.forgetEntry(target.convId, entryId);
    if (!result.ok) return err(id, "bad_request", result.message);
    if (!result.value.removed) return err(id, "not_found", noEntryText(entryId));
    return ok(id, { removed: true });
  }

  /**
   * Clear one shared about-you field.  Idempotent: clearing a field that is
   * already empty succeeds with `cleared: false` and changes nothing, so it
   * reports no event.
   */
  private async cmdAboutYouClear(
    id: string,
    req: AboutYouClearRequest,
  ): Promise<OkResponse<unknown> | ErrResponse> {
    if (!this.memory) return err(id, "unavailable", "Memory is not available.");
    const field = aboutYouProtocolField(req.field);
    if (field === undefined) {
      return err(id, "bad_request", 'field is required: "name", "role" or "workingHours"');
    }

    const result = await this.memory.clearAboutYouField(aboutYouServiceField(field));
    if (!result.ok) return err(id, "bad_request", result.message);
    return ok(id, { cleared: result.value.cleared });
  }

  /**
   * Resolve a memory request's bot to its conversation and service.
   *
   * Ownership is the bot itself: memory lives in the bot's own document, so an
   * entry id from another bot is simply not found here.
   */
  private memoryTarget(
    id: string,
    botId: unknown,
  ):
    | { ok: true; memory: MemoryService; convId: ConversationId }
    | { ok: false; error: ErrResponse } {
    if (!this.memory) {
      return { ok: false, error: err(id, "unavailable", "Memory is not available.") };
    }
    if (typeof botId !== "string" || !botId) {
      return { ok: false, error: err(id, "bad_request", "botId is required") };
    }
    if (!this.botsCache.has(botId)) {
      return { ok: false, error: err(id, "not_found", `Bot not found: ${botId}`) };
    }
    return { ok: true, memory: this.memory, convId: Number(botId) as ConversationId };
  }

  // ─── Helpers ──────────────────────────────────────────────────────────────

  private getAllBotInfos(): BotInfo[] {
    return Array.from(this.botsCache.entries()).map(([id, meta]) => metaToBotInfo(id, meta));
  }

  private async allEntries(conv: Conversation): Promise<EntryRecord[]> {
    const entries: EntryRecord[] = [];
    let cursor: Cursor | undefined;
    do {
      const page = await conv.entries({}, 100, cursor, this.ctx);
      entries.push(...page.items);
      cursor = page.next;
    } while (cursor);
    return entries;
  }

  /**
   * Every bot-to-bot item this bot's chat shows, oldest first, from the ledger.
   * Without the messaging service a chat has none, not a failure.
   */
  private async botMessageItems(convId: ConversationId): Promise<BotMessageInfo[]> {
    const messages = this.botMessages;
    if (!messages) return [];
    return messages
      .itemsFor(convId, (botId) => this.botsCache.get(botId)?.name)
      .catch((error: unknown) => {
        process.stderr.write(
          `[hydra-daemon] bot messages: reading items for bot ${String(convId)} failed ` +
            `(${describeError(error)})\n`,
        );
        return [];
      });
  }

  /**
   * Tell the app which bot-to-bot items a chat shows, as `bot.messages`.
   *
   * `only` narrows it to the items that just changed (one arriving, one exchange's
   * relay ending); without it the whole chat is re-sent, which is what a watcher's
   * attach, an overflow or a stop needs so a client can rebuild what it missed.  A
   * re-send is marked `resync` — every item in it may be one the client already has
   * — so an arrival and a catch-up are never the same event.  Items carry stable
   * ids, so an unchanged one is simply the same item again.
   */
  private async emitBotMessages(
    convId: ConversationId,
    only?: (item: BotMessageInfo) => boolean,
  ): Promise<void> {
    if (this.closing) return;
    const items = await this.botMessageItems(convId);
    if (this.closing) return;
    const messages = only === undefined ? items : items.filter(only);
    if (messages.length === 0) return;
    this.emitFn({
      type: "event",
      event: "bot.messages",
      botId: String(convId),
      ...(only === undefined ? { resync: true as const } : {}),
      messages,
    });
  }

  private async attachWatcher(convId: ConversationId): Promise<void> {
    if (this.closing || this.watchers.has(convId)) return;

    const getBot: GetBotFn = (id) => this.botsCache.get(String(id));

    const updateLastMessage: UpdateLastMessageFn = async (id, preview, at) => {
      const cached = this.botsCache.get(String(id));
      if (cached) {
        const updated = { ...cached, lastMessagePreview: preview, lastMessageAt: at };
        this.botsCache.set(String(id), updated);
      }

      // The preview write is storage work like a hook: tracked, and never started
      // once the core is closing.
      await this.trackHook(() =>
        this.harness.commit(async (tx) => {
          const reg = await tx.doc(BotsRegistryDoc);
          const existing = reg.bots[String(id)];
          if (existing) {
            existing["lastMessagePreview"] = preview;
            existing["lastMessageAt"] = at;
          }
        }, this.ctx),
      );
    };

    const watcher = new BotWatcher(
      this.harness,
      convId,
      this.emitFn,
      getBot,
      updateLastMessage,
      this.ctx,
      this.onRunStart,
      this.botEventHooks(convId),
      this.commitRouter,
    );
    this.watchers.set(convId, watcher);
    await watcher.start();
  }

  /**
   * Everything this bot's events feed, or undefined when there is nothing to feed.
   *
   * Routines and bot messaging both follow durable state that a watcher event can
   * move on without its record: routines a run's outcome, messaging an exchange's
   * delivery, its report or its relay.  Each hook is contained by the watcher, so
   * one of them failing never ends the watch for the other.
   */
  private botEventHooks(convId: ConversationId): BotEventHooks | undefined {
    const routines = this.routineHooks(convId);
    const messages = this.botMessageHooks(convId);
    if (!routines) return messages;
    if (!messages) return routines;
    return {
      submission: (record) => {
        routines.submission?.(record);
        messages.submission?.(record);
      },
      entry: (entry) => messages.entry?.(entry),
      resync: () => {
        routines.resync?.();
        messages.resync?.();
      },
    };
  }

  /**
   * The bot-messaging follower of one bot, or undefined without the service.
   *
   * Every call is handed off and never awaited: they run from the watcher's drain
   * loop, and a reconciliation waits on submissions of this very bot, so
   * awaiting one here would hold back every protocol event.  A failure is logged
   * and left to the next reconciliation — every state the service writes is
   * re-derivable from durable state, so a dropped event costs lateness, not truth.
   *
   * This is also where the app hears about bot-to-bot items: one entry
   * arriving, an exchange's relay ending, and the whole chat again whenever a
   * watcher attaches or overflows.
   */
  private botMessageHooks(convId: ConversationId): BotEventHooks | undefined {
    const messages = this.botMessages;
    if (!messages) return undefined;
    const report = (action: string, error: unknown): void => {
      process.stderr.write(
        `[hydra-daemon] bot messages: ${action} failed for bot ${String(convId)} ` +
          `(${describeError(error)})\n`,
      );
    };
    const emitFor = (filter: (item: BotMessageInfo) => boolean): void => {
      void this.trackHook(() =>
        this.emitBotMessages(convId, filter).catch((error: unknown) =>
          report("emitting items", error),
        ),
      );
    };
    return {
      submission: (record) => {
        void this.trackHook(() =>
          messages
            .noteSubmission(convId, record)
            .then((exchangeId) => {
              // A relay that ended can add a status item with no entry of its own,
              // so the exchange's items are re-read rather than waited for.
              if (exchangeId !== undefined) {
                emitFor((item) => item.botMessage.exchangeId === exchangeId);
              }
            })
            .catch((error: unknown) => report("recording a submission", error)),
        );
      },
      entry: (entry) => {
        // Only an input that could be a bot message is looked up at all; the
        // ledger then decides, by the submission that placed it.
        const text = lastUserText(entry.model);
        if (text === undefined || !looksLikeBotMessageText(text)) return;
        emitFor((item) => item.botMessage.entryId === String(entry.id));
      },
      resync: () => {
        // The attach snapshot and an overflow both land here: the app is sent the
        // chat's items again, because the batches it missed are gone.
        void this.trackHook(() =>
          this.emitBotMessages(convId).catch((error: unknown) => report("emitting items", error)),
        );
        void this.trackHook(() =>
          messages.reconcile().catch((error: unknown) => report("reconciling exchanges", error)),
        );
      },
    };
  }

  /**
   * The routine outcome follower of one bot, or undefined without routines.
   *
   * Both calls are handed off and never awaited: they run from the watcher's
   * drain loop, so waiting here — especially for a routine operation's serial
   * queue — would hold back every protocol event of the bot.  Failures are logged
   * and left to the next reconciliation, which re-derives outcomes from the
   * durable submissions, so nothing is lost by dropping one.
   */
  private routineHooks(convId: ConversationId): BotEventHooks | undefined {
    const routines = this.routines;
    if (!routines) return undefined;
    const report = (action: string, error: unknown): void => {
      process.stderr.write(
        `[hydra-daemon] routines: ${action} failed for bot ${String(convId)} ` +
          `(${describeError(error)})\n`,
      );
    };
    return {
      submission: (record) => {
        void this.trackHook(() =>
          routines
            .noteSubmission(convId, record)
            .catch((error: unknown) => report("recording a run outcome", error)),
        );
      },
      resync: () => {
        void this.trackHook(() =>
          routines.reconcile(convId).catch((error: unknown) => report("reconciling runs", error)),
        );
      },
    };
  }
}

// ─── Routine mapping ──────────────────────────────────────────────────────────

/** A request id field (routine, memory entry): a non-empty trimmed string, or undefined. */
function trimmedField(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

/** One routine as the protocol reports it: derived summary, ISO times, no internals. */
function routineInfo(routine: RoutineRecord): RoutineInfo {
  const info: RoutineInfo = {
    id: routine.id,
    name: routine.name,
    instruction: routine.instruction,
    whenSummary: routineWhenSummary(routine),
    active: routine.active,
    done: routine.done,
    nextAt: routine.nextAt > 0 ? new Date(routine.nextAt).toISOString() : null,
    runs: routine.runs.map(runInfo),
  };
  if (routine.pausedReason) info.pausedReason = routine.pausedReason;
  return info;
}

/** One run: fixed status and reason codes only, never upstream text. */
function runInfo(run: RoutineRunRecord): RoutineRunInfo {
  const info: RoutineRunInfo = {
    id: run.id,
    trigger: run.trigger,
    status: run.status,
    scheduledAt: new Date(run.scheduledAt).toISOString(),
  };
  if (run.reason) info.reason = run.reason;
  if (run.startedAt > 0) info.startedAt = new Date(run.startedAt).toISOString();
  if (run.finishedAt > 0) info.finishedAt = new Date(run.finishedAt).toISOString();
  return info;
}

// ─── Memory mapping ───────────────────────────────────────────────────────────

/** The about-you field names the protocol uses (`workingHours` is stored as `working_hours`). */
type AboutYouProtocolField = "name" | "role" | "workingHours";

const ABOUT_YOU_PROTOCOL_FIELDS: readonly AboutYouProtocolField[] = [
  "name",
  "role",
  "workingHours",
];

/** A request's about-you field, or undefined when it names none. */
function aboutYouProtocolField(raw: unknown): AboutYouProtocolField | undefined {
  if (typeof raw !== "string") return undefined;
  return (ABOUT_YOU_PROTOCOL_FIELDS as readonly string[]).includes(raw)
    ? (raw as AboutYouProtocolField)
    : undefined;
}

/** The service's name for a protocol field: only working hours differ. */
function aboutYouServiceField(field: AboutYouProtocolField): AboutYouField {
  return field === "workingHours" ? "working_hours" : field;
}

/** The set about-you fields, as the protocol reports them; an unset field is absent. */
function aboutYouInfo(doc: AboutYouDocValue | undefined): AboutYouInfo {
  const info: AboutYouInfo = {};
  if (doc?.name) info.name = doc.name;
  if (doc?.role) info.role = doc.role;
  if (doc?.workingHours) info.workingHours = doc.workingHours;
  return info;
}

/** One memory entry as the protocol reports it: the fields <memory> shows, nothing else. */
function memoryEntryInfo(entry: MemoryEntry): MemoryEntryInfo {
  return {
    id: entry.id,
    kind: entry.kind,
    text: entry.text,
    savedAt: entry.savedAt,
    updatedAt: entry.updatedAt,
  };
}

/** List order: by kind as <memory> groups them (preference, rule, fact), then oldest id first. */
function byKindThenId(a: MemoryEntry, b: MemoryEntry): number {
  return (
    MEMORY_ENTRY_KINDS.indexOf(a.kind) - MEMORY_ENTRY_KINDS.indexOf(b.kind) ||
    Number(a.id) - Number(b.id) ||
    a.id.localeCompare(b.id)
  );
}

// ─── Text extraction ──────────────────────────────────────────────────────────

/**
 * Put one history item where its time says it belongs, oldest first.  Used for a
 * bot-to-bot status whose input never reached the transcript: it has no entry to
 * be read in place of, so its recorded finish time orders it.
 */
function insertByTime(items: HistoryItem[], item: HistoryItem): void {
  const at = items.findIndex((existing) => existing.createdAt > item.createdAt);
  if (at === -1) items.push(item);
  else items.splice(at, 0, item);
}

/**
 * The message one transcript entry shows by itself, or undefined when it shows none.
 *
 * A person's message and the bot's own replies are returned; a marked trigger — a
 * routine run, the intro, a bot-to-bot delivery or report — and the `NO_REPLY`
 * sentinel are omitted, so nothing the daemon wrote on its own behalf is shown as if
 * it were said.  A bot-to-bot item anchored to an entry is added after this, so an
 * entry that carries both keeps its own text first.
 */
function historyItemOf(entry: EntryRecord): MessageInfo | undefined {
  if (!entry.model || entry.model.length === 0) return undefined;
  if (UserEntry.is(entry)) {
    const userMsg = entry.model[0] as UserMessage;
    const text = extractUserText(userMsg);
    // Omit hidden trigger messages (intro and check-in) identified by their marker prefix.
    if (!text || text.startsWith(HYDRA_MARKER_PREFIX)) return undefined;
    return {
      id: String(entry.id),
      role: "user",
      text,
      // pi-ai UserMessage.timestamp is milliseconds since epoch.
      createdAt: new Date(userMsg.timestamp).toISOString(),
    };
  }
  if (AssistantEntry.is(entry)) {
    const assistantMsg = entry.model[0] as AssistantMessage;
    // A crash, retry or compaction persists aborted and errored entries: they were
    // never an answer, live or on reopen.
    if (assistantMsg.stopReason === "aborted" || assistantMsg.stopReason === "error") {
      return undefined;
    }
    const text = extractAssistantText(assistantMsg);
    // Omit NO_REPLY sentinel messages from history.
    if (!text || text.trim() === NO_REPLY) return undefined;
    return {
      id: String(entry.id),
      role: "assistant",
      text,
      // pi-ai AssistantMessage.timestamp is milliseconds since epoch.
      createdAt: new Date(assistantMsg.timestamp).toISOString(),
    };
  }
  return undefined;
}

function extractUserText(msg: UserMessage): string {
  const content = msg.content;
  if (typeof content === "string") return content;
  return content
    .filter((b): b is TextContent => b.type === "text")
    .map((b) => b.text)
    .join("");
}

function extractAssistantText(msg: AssistantMessage): string {
  return msg.content
    .filter((b): b is TextContent => b.type === "text")
    .map((b) => b.text)
    .join("");
}
