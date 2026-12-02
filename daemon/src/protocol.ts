/**
 * TypeScript types for the Hydra JSON-lines protocol.
 *
 * Requests flow in on stdin; results and events flow out on stdout.
 * See PROTOCOL.md for the full specification.
 */

// ─── Requests ────────────────────────────────────────────────────────────────

export type HelloRequest = { id: string; type: "hello" };
export type ModelsListRequest = { id: string; type: "models.list" };
export type BotsListRequest = { id: string; type: "bots.list" };
export type BotsCreateRequest = {
  id: string;
  type: "bots.create";
  name: string;
  instructions: string;
  model?: string; // "provider/modelId", e.g. "anthropic/claude-sonnet-4-5"
};
export type BotsHistoryRequest = { id: string; type: "bots.history"; botId: string };
export type BotsSendRequest = {
  id: string;
  type: "bots.send";
  botId: string;
  text: string;
  clientMessageId: string;
};
export type BotsStopRequest = { id: string; type: "bots.stop"; botId: string };

// ─── Auth requests ───────────────────────────────────────────────────────────

export type AuthStatusRequest = { id: string; type: "auth.status" };
export type AuthLoginRequest = {
  id: string;
  type: "auth.login";
  providerId: string;
  /** "oauth" (default) or "api_key". */
  loginType?: "oauth" | "api_key";
};
export type AuthRespondRequest = {
  id: string;
  type: "auth.respond";
  loginId: string;
  promptId: string;
  value: string;
};
export type AuthCancelRequest = { id: string; type: "auth.cancel"; loginId: string };
export type AuthSetApiKeyRequest = {
  id: string;
  type: "auth.setApiKey";
  providerId: string;
  apiKey: string;
};
export type AuthLogoutRequest = { id: string; type: "auth.logout"; providerId: string };
export type AuthSetActiveProviderRequest = {
  id: string;
  type: "auth.setActiveProvider";
  providerId: string;
};

// ─── Connector requests ──────────────────────────────────────────────────────

export type ConnectorsListRequest = { id: string; type: "connectors.list" };
export type ConnectorsSignInRequest = {
  id: string;
  type: "connectors.signIn";
  connectorId: string;
};
export type ConnectorsSignOutRequest = {
  id: string;
  type: "connectors.signOut";
  connectorId: string;
};

// ─── Routine requests ───────────────────────────────────────────────────────

export type RoutinesListRequest = { id: string; type: "routines.list"; botId: string };
export type RoutinesSetActiveRequest = {
  id: string;
  type: "routines.setActive";
  botId: string;
  routineId: string;
  /** true = resume, false = pause. */
  active: boolean;
};
export type RoutinesRunNowRequest = {
  id: string;
  type: "routines.runNow";
  botId: string;
  routineId: string;
  /** Durable idempotency key: the same key never starts a second run. */
  clientRunId: string;
};
export type RoutinesDeleteRequest = {
  id: string;
  type: "routines.delete";
  botId: string;
  routineId: string;
};

// ─── Memory requests ────────────────────────────────────────────────────────

export type MemoryListRequest = { id: string; type: "memory.list"; botId: string };
export type MemoryForgetRequest = {
  id: string;
  type: "memory.forget";
  botId: string;
  /** The entry id from memory.list, e.g. "3". */
  entryId: string;
};
export type AboutYouClearRequest = {
  id: string;
  type: "aboutYou.clear";
  /** The shared field to clear; the protocol names the stored one `workingHours`. */
  field: "name" | "role" | "workingHours";
};

export type Request =
  | HelloRequest
  | ModelsListRequest
  | BotsListRequest
  | BotsCreateRequest
  | BotsHistoryRequest
  | BotsSendRequest
  | BotsStopRequest
  | AuthStatusRequest
  | AuthLoginRequest
  | AuthRespondRequest
  | AuthCancelRequest
  | AuthSetApiKeyRequest
  | AuthLogoutRequest
  | AuthSetActiveProviderRequest
  | ConnectorsListRequest
  | ConnectorsSignInRequest
  | ConnectorsSignOutRequest
  | RoutinesListRequest
  | RoutinesSetActiveRequest
  | RoutinesRunNowRequest
  | RoutinesDeleteRequest
  | MemoryListRequest
  | MemoryForgetRequest
  | AboutYouClearRequest;

// ─── Results ─────────────────────────────────────────────────────────────────

export type HelloResult = {
  protocolVersion: string;
  daemonVersion: string;
  tools: string[];
};

export type ModelInfo = {
  provider: string;
  modelId: string;
  name: string;
  default: boolean;
};

export type BotInfo = {
  id: string;
  name: string;
  /**
   * True for the main bot (BOSSMAN) the daemon creates for every user; false for
   * every bot the app creates. There is at most one.
   */
  primary: boolean;
  instructions: string;
  model: string; // "provider/modelId"
  createdAt: string;
  lastMessagePreview: string;
  lastMessageAt: string;
};

export type MessageInfo = {
  id: string;
  role: "user" | "assistant";
  text: string;
  createdAt: string;
};

/**
 * Who started the turn a run is answering.
 *
 * `person` is a message the user typed; the rest are the daemon's own triggers —
 * a routine run (scheduled or Run Now), a CI wake, the intro, a message another
 * bot delivered (`botRequest`) and a reply or notice another bot sent back
 * (`botReply`).  It is derived from durable state (the input's request id), never
 * from assistant text, and it is absent when the daemon cannot tell — a run
 * carried over from before it attached, or a trigger no version names any more.
 */
export type MessageOrigin = "person" | "routine" | "ci" | "intro" | "botRequest" | "botReply";

/**
 * One bot-to-bot message in a bot's chat: a message this bot sent, a request another
 * bot delivered, the reply that came back, or a status with no reply to relay.
 *
 * It is not a `MessageInfo`: `role` is `"bot"`, so a client can render it apart
 * from the person's messages, and its body carries none of the daemon's internal
 * marker lines.  Everything in `botMessage` comes from the exchange ledger, never
 * from parsing the delivered text.
 */
export type BotMessageInfo = {
  /** Stable id: one per exchange side and kind, never the durable entry id. */
  id: string;
  role: "bot";
  /** The body of the item, without the internal marker line. */
  text: string;
  createdAt: string;
  botMessage: {
    /** The ledger's exchange id; never reused. */
    exchangeId: string;
    /**
     * `sent` is the message this bot sent, in its own chat; `request` is the message
     * another bot delivered here; `reply` is an answer that came back; and `status`
     * is an ending with no reply to relay (quiet, failed, stopped, expired, or a
     * relay this bot never ran).
     */
    kind: "sent" | "request" | "reply" | "status";
    /** The other bot's conversation id: the recipient of a send, the sender of a request, the recipient otherwise. */
    botId: string;
    /** That bot's current name, or the name recorded when it sent if it is gone. */
    botName: string;
    /**
     * The durable entry this item renders: for a request or a reply the input entry
     * it was placed as, and for a sent item the assistant entry whose `message_bot`
     * call made it — so it sits after the text the bot wrote before the call.  Absent
     * for a status whose input never reached the transcript (a relay withdrawn or
     * never admitted).
     */
    entryId?: string;
  };
};

/** One item `bots.history` returns: an ordinary message, or a bot-to-bot item. */
export type HistoryItem = MessageInfo | BotMessageInfo;

export type SendResult =
  | { accepted: true }
  | { accepted: false; code: "auth_required"; providerId: string };

export type StopResult = { stopped: true };

/** One entry in the auth.status providers array. */
export type AuthStatusEntry = {
  providerId: string;
  /** Credential type, or null when no credential is configured. */
  type: "oauth" | "api_key" | null;
  /**
   * How the credential is sourced:
   * - "stored"  – a credential is persisted in credentials.json.
   * - "env"     – the provider resolves from an environment variable
   *               (e.g. ANTHROPIC_API_KEY); no secret is stored on disk.
   * Omitted when type is null.
   */
  source?: "stored" | "env";
};

export type AuthStatusResult = {
  providers: AuthStatusEntry[];
  /** The provider the bots run on; null when nobody is signed in. */
  activeProvider: string | null;
};
export type AuthLoginResult = { loginId: string };

// ─── Routine results ────────────────────────────────────────────────────────

/** One recorded run of a routine. */
export type RoutineRunInfo = {
  id: string;
  trigger: "scheduled" | "manual";
  status: "queued" | "running" | "replied" | "quiet" | "failed" | "missed";
  /** A fixed code, never provider text: why a run was missed or failed. Absent when it was not. */
  reason?: string;
  /** ISO 8601: the due time of the occurrence, or when a manual run was asked for. */
  scheduledAt: string;
  /** ISO 8601, present once the run was seen running. */
  startedAt?: string;
  /** ISO 8601, present once the run settled. */
  finishedAt?: string;
};

export type RoutineInfo = {
  id: string;
  name: string;
  instruction: string;
  /** The rule in words, e.g. "every 30 minutes". Derived from the rule, never stored. */
  whenSummary: string;
  active: boolean;
  /** A one-off routine that has fired; it stays listed until deleted. */
  done: boolean;
  /** ISO 8601 of the next run, or null when there is none (paused, done). */
  nextAt: string | null;
  /** Present when Hydra paused the routine because its runner stopped after repeated failures. */
  pausedReason?: "faulted";
  /** Newest last; bounded by the daemon. */
  runs: RoutineRunInfo[];
};

export type RoutinesListResult = { routines: RoutineInfo[] };
export type RoutinesSetActiveResult = { routine: RoutineInfo };
export type RoutinesRunNowResult = {
  /** Stable id of the run this client run id maps to. */
  runId: string;
  /** Where the input is: queued behind the chat, running, done, or never ran. */
  status: "queued" | "running" | "done" | "missed";
};
export type RoutinesDeleteResult = { removed: boolean };

// ─── Memory results ─────────────────────────────────────────────────────────

/** One bot memory entry, as <memory> shows it to the bot. */
export type MemoryEntryInfo = {
  /** Durable per-bot id; never reused after a forget. */
  id: string;
  kind: "preference" | "rule" | "fact";
  text: string;
  /** ISO 8601: when the entry was first saved. */
  savedAt: string;
  /** ISO 8601: when its text last changed. */
  updatedAt: string;
};

/** The shared about-you fields; a field is absent until it is set. */
export type AboutYouInfo = {
  name?: string;
  role?: string;
  workingHours?: string;
};

export type MemoryListResult = {
  /** Stable order: by kind (preference, rule, fact), oldest id first within a kind. */
  entries: MemoryEntryInfo[];
  aboutYou: AboutYouInfo;
  /** This bot's memory revision; only ever increases. */
  revision: number;
  /** The shared about-you revision; only ever increases. */
  aboutYouRevision: number;
};

export type MemoryForgetResult = { removed: true };
export type AboutYouClearResult = {
  /** false when the field was already empty, so nothing changed. */
  cleared: boolean;
};

// ─── Responses ───────────────────────────────────────────────────────────────

export type OkResponse<T> = { id: string; type: "result"; result: T };
export type ErrResponse = {
  id: string | null;
  type: "error";
  error: { code: string; message: string };
};
export type Response<T> = OkResponse<T> | ErrResponse;

// ─── Events ──────────────────────────────────────────────────────────────────

export type BotUpdatedEvent = {
  type: "event";
  event: "bot.updated";
  bot: BotInfo;
};

export type MessageStartedEvent = {
  type: "event";
  event: "message.started";
  botId: string;
  messageId: string;
  /** Who started the run this message belongs to; absent when the daemon cannot tell. */
  origin?: MessageOrigin;
};

export type MessageDeltaEvent = {
  type: "event";
  event: "message.delta";
  botId: string;
  messageId: string;
  text: string;
  /** Who started the run this message belongs to; absent when the daemon cannot tell. */
  origin?: MessageOrigin;
};

export type MessageCompletedEvent = {
  type: "event";
  event: "message.completed";
  botId: string;
  /** Streaming id from the corresponding message.started / message.delta events. */
  messageId: string;
  /** The committed message; message.id is the durable entry id (same as bots.history). */
  message: MessageInfo;
  /**
   * Who started the run this message belongs to. Every assistant message of a run
   * carries the same origin, its tool-use narration included, so a client can
   * suppress notifications for a whole run — a bot answering another bot notifies
   * nobody (`botRequest`), while a routine run and a relay of a reply do.
   */
  origin?: MessageOrigin;
};

export type BotActivityEvent = {
  type: "event";
  event: "bot.activity";
  botId: string;
  activity: "thinking" | "tool" | "idle";
  /** Present when activity === "tool": the tool's registered name. */
  tool?: string;
  /** Present when activity === "tool": a human-readable label for the UI. */
  label?: string;
};

export type BotErrorEvent = {
  type: "event";
  event: "bot.error";
  botId: string;
  code: string;
  message: string;
  /**
   * Present and `true` when no person started the run that failed: a routine
   * run (scheduled or Run Now), a CI wake or the intro, so there is no human
   * message to resend and no Retry to offer. Absent when a person's turn failed,
   * and when the daemon cannot tell (a run carried over from before it attached).
   */
  background?: boolean;
  /**
   * For `auth_required`: the provider the failed request ran on, when the daemon
   * can tell. Absent otherwise; never guessed.
   */
  providerId?: string;
};

export type BotMessageEvent = {
  type: "event";
  event: "bot.messages";
  botId: string;
  /**
   * Present and `true` when every item of this chat is being sent again — a
   * watcher attaching, an event overflow, a stop that settled this chat's items —
   * rather than one just appearing.  Absent for the live items themselves, so a
   * client can tell an arrival from a catch-up and never counts the same item
   * twice (`botMessage.kind: "request"` is what marks a chat unread).
   */
  resync?: true;
  /**
   * Bot-to-bot items of this bot's chat, oldest first — the same shape
   * `bots.history` returns, with the same stable ids.  Emitted when one arrives
   * (a delivery here, a reply or status there), and re-emitted for the whole chat
   * when a watcher attaches or overflows, so a client can rebuild what it missed.
   */
  messages: BotMessageInfo[];
};

export type RoutinesChangedEvent = {
  type: "event";
  event: "routines.changed";
  botId: string;
  /** The bot's routines revision after the change; only ever increases. */
  revision: number;
};

export type MemoryChangedEvent = {
  type: "event";
  event: "memory.changed";
  botId: string;
  /** This bot's memory revision after the change; only ever increases. */
  revision: number;
};

export type AboutYouChangedEvent = {
  type: "event";
  event: "aboutYou.changed";
  /** The shared about-you revision after the change; only ever increases. */
  revision: number;
};

// ─── Auth events ─────────────────────────────────────────────────────────────

/** Emitted when the OAuth flow has a browser URL for the app to open. */
export type AuthUrlEvent = {
  type: "event";
  event: "auth.url";
  loginId: string;
  url: string;
  instructions?: string;
};

/** Informational message from the auth flow (e.g. progress updates). */
export type AuthInfoEvent = {
  type: "event";
  event: "auth.info";
  loginId: string;
  message: string;
};

/** The flow needs input from the user. */
export type AuthPromptEvent = {
  type: "event";
  event: "auth.prompt";
  loginId: string;
  promptId: string;
  kind: "text" | "secret" | "select" | "manual_code";
  message: string;
  placeholder?: string;
  options?: readonly { id: string; label: string; description?: string }[];
};

/** The login flow completed successfully. */
export type AuthCompletedEvent = {
  type: "event";
  event: "auth.completed";
  loginId: string;
  providerId: string;
};

/** The login flow failed or was cancelled. */
export type AuthFailedEvent = {
  type: "event";
  event: "auth.failed";
  loginId: string;
  message: string;
  /**
   * A stable class of failure the app can act on: model_unavailable,
   * catalog_unavailable, port_in_use, cancelled, not_eligible,
   * plan_usage_declined or failed. Absent for the older generic failures.
   */
  code?: string;
};

/**
 * Account state changed: a sign-in completed, a sign-out, an active-provider pick.
 * Carries what `auth.status` returns, emitted after the bots moved and after
 * `auth.completed`. The app also re-reads `auth.status` on launch and reconnect.
 */
export type AuthChangedEvent = {
  type: "event";
  event: "auth.changed";
  providers: AuthStatusEntry[];
  activeProvider: string | null;
};

// ─── Connector events ────────────────────────────────────────────────────────

export type ConnectorStatus = "signed_out" | "connecting" | "connected" | "needs_sign_in" | "error";

export type ConnectorInfo = {
  id: string;
  name: string;
  status: ConnectorStatus;
  /** Present for "error", and for "signed_out" after a failed or timed-out sign-in. */
  error?: string;
};

/** Emitted when a connector sign-in has a browser URL for the app to open. */
export type ConnectorSignInUrlEvent = {
  type: "event";
  event: "connector.signInUrl";
  connectorId: string;
  url: string;
};

/** Emitted whenever a connector's status changes. */
export type ConnectorUpdatedEvent = {
  type: "event";
  event: "connector.updated";
  connector: ConnectorInfo;
};

export type ProtocolEvent =
  | BotUpdatedEvent
  | MessageStartedEvent
  | MessageDeltaEvent
  | MessageCompletedEvent
  | BotMessageEvent
  | BotActivityEvent
  | BotErrorEvent
  | RoutinesChangedEvent
  | MemoryChangedEvent
  | AboutYouChangedEvent
  | AuthUrlEvent
  | AuthInfoEvent
  | AuthPromptEvent
  | AuthCompletedEvent
  | AuthFailedEvent
  | AuthChangedEvent
  | ConnectorSignInUrlEvent
  | ConnectorUpdatedEvent;

// ─── Helpers ─────────────────────────────────────────────────────────────────

export function ok<T>(id: string, result: T): OkResponse<T> {
  return { id, type: "result", result };
}

export function err(id: string | null, code: string, message: string): ErrResponse {
  return { id, type: "error", error: { code, message } };
}

/** Parse "provider/modelId" → {provider, modelId}. */
export function parseModelRef(model: string): { provider: string; modelId: string } | null {
  const slash = model.indexOf("/");
  if (slash < 1 || slash === model.length - 1) return null;
  return { provider: model.slice(0, slash), modelId: model.slice(slash + 1) };
}

/** Format {provider, modelId} → "provider/modelId". */
export function formatModelRef(provider: string, modelId: string): string {
  return `${provider}/${modelId}`;
}

export const PROTOCOL_VERSION = "1";
export const DAEMON_VERSION = "0.1.0";
