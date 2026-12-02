# Hydra Daemon Protocol

Version `1`.

## Transport

Newline-delimited JSON over **stdin** (requests) and **stdout** (results and events).
One message per line. All diagnostic/log output goes to **stderr**.

## Message shapes

### Request (client → daemon)

```json
{ "id": "<string>", "type": "<command>", ...params }
```

`id` must be a non-empty **string**. Requests with a missing or non-string `id` are
rejected with `{id: null, type: "error", error: {"code": "bad_request", "message": "..."}}` and are not dispatched.

### Result (daemon → client)

```json
{ "id": "<string>", "type": "result", "result": <payload> }
```

### Error (daemon → client)

```json
{ "id": "<string|null>", "type": "error", "error": { "code": "<string>", "message": "<string>" } }
```

`id` is `null` when:

- the request line is not valid JSON (`parse_error`), or
- the request `id` field is missing or is not a string (`bad_request`).

### Event (daemon → client, unsolicited)

```json
{ "type": "event", "event": "<name>", ...payload }
```

Events are emitted at any time; they are not responses to a specific request.

---

## Commands

### `hello`

Identify the daemon.

**Request**

```json
{ "id": "1", "type": "hello" }
```

**Result**

```json
{
  "protocolVersion": "1",
  "daemonVersion": "0.1.0",
  "tools": [
    "web_search",
    "fetch_content",
    "get_search_content",
    "watch_ci",
    "stop_watching_ci",
    "create_routine",
    "update_routine",
    "list_routines",
    "pause_routine",
    "resume_routine",
    "delete_routine",
    "remember",
    "update_memory",
    "forget",
    "list_bots",
    "describe_bot",
    "message_bot",
    "create_bot"
  ]
}
```

`tools` lists the names of every tool available to bots: the three web tools,
the two CI watcher tools, the six routine tools, the three memory tools (`remember`, `update_memory`, `forget`), the two discovery tools every
bot has (`list_bots` and `describe_bot`), `message_bot` every bot has, and
BOSSMAN's `create_bot` are always present in v1.
Connector tools (`mcp__<connector>__<tool>`) and `tool_search` are dynamic: they exist only
while a connector is connected, so they are not listed here.

---

### `models.list`

Every bot runs on one model, and `models.list` returns exactly that model, marked
`default: true`. The app has no model picker, and `bots.create` needs no model.
The model is the **active provider's** entry in
`PROVIDER_MODELS` in `daemon/src/models.ts` (`anthropic/claude-sonnet-5-5` or
`openai/gpt-6.2-sol` at medium reasoning today); with nobody signed in it is the
default provider's (Claude). It changes when the active provider does (see
[`auth.setActiveProvider`](#authsetactiveprovider)); read `auth.status` or the
`auth.changed` event for the provider, not this list.

**Request**

```json
{ "id": "1", "type": "models.list" }
```

**Result** – array of model descriptors:

```json
[
  {
    "provider": "anthropic",
    "modelId": "claude-sonnet-5-5",
    "name": "Claude Sonnet 5.5",
    "default": true
  }
]
```

**Moving every bot to another model.** A bot's model is stored twice — in the
bot registry and in the conversation's `pi.agent` document — so changing
an entry of `PROVIDER_MODELS` and restarting the daemon moves every bot at
start, before routines, watchers and the scheduler resume. A bot already on the
active model and reasoning level is left untouched. (Signed out, only a bot on a
model that is none of the pinned ones moves, to the default provider's.) The same
move runs live on a sign-in, a sign-out and an `auth.setActiveProvider` pick. The daemon logs one stderr line with the number of bots moved and
nothing else; `bots.list` then reports the new model for every bot. One reply
that was in flight when the daemon stopped finishes its current request on the
previous model — pi-durable fixes a request's model when it is prepared — while
the rest of that reply and everything after use the new one; if the previous
model is gone from the catalogue, that one request fails with a model error.

---

### The primary bot (`BOSSMAN`)

Every data directory has one main bot, `BOSSMAN`. The daemon creates it at
startup when no stored bot is primary — on a fresh data directory, and once in a
data directory that predates it — and a restart finds it stored, so there is
never a second one. It is the user's main bot.

BOSSMAN has empty `instructions`: what it is for comes from the daemon itself
(an extension installed only for it — its `<bossman>` section and `create_bot`,
in "BOSSMAN's bot tool"), not from a text the app sets.
`bots.create` cannot make a primary bot, so the app cannot turn another bot into
one.

A bot object carries the role as `primary`: `true` for BOSSMAN, `false` for every
other bot. It is in `bots.list`, in the `bots.create` result and in every
`bot.updated` event.

**Intro on first sign-in.** BOSSMAN normally exists before the user has signed in,
so it introduces itself when credentials first arrive — after a successful
`auth.login` (with `auth.completed`) or after `auth.setApiKey` — and at the next
start if the daemon was not running then. That intro turn goes out exactly once:
the daemon sees the intro's hidden trigger entry already at the start of the
conversation and skips it, and the turn's durable request id (`hydra-intro`,
scoped to the conversation) would reject a second submission anyway. Repeat
sign-ins and restarts do not repeat it. Until then BOSSMAN says nothing, exactly
like a bot created while signed out.

---

### `bots.list`

List all bots.

**Request**

```json
{ "id": "1", "type": "bots.list" }
```

**Result** – array of bot objects:

```json
[
  {
    "id": "1",
    "name": "BOSSMAN",
    "primary": true,
    "instructions": "",
    "model": "anthropic/claude-sonnet-5-5",
    "createdAt": "2025-01-01T00:00:00.000Z",
    "lastMessagePreview": "",
    "lastMessageAt": ""
  },
  {
    "id": "2",
    "name": "My Bot",
    "primary": false,
    "instructions": "Be concise.",
    "model": "anthropic/claude-sonnet-5-5",
    "createdAt": "2025-01-01T00:00:00.000Z",
    "lastMessagePreview": "Hello there!",
    "lastMessageAt": "2025-01-02T00:00:00.000Z"
  }
]
```

`primary` marks the main bot (see [The primary bot](#the-primary-bot-bossman));
it is `false` for every bot `bots.create` makes.

---

### `bots.create`

Create a new bot backed by a fresh pi-durable conversation.

**Request**

```json
{
  "id": "1",
  "type": "bots.create",
  "name": "My Bot",
  "instructions": "You are a helpful assistant.",
  "model": "anthropic/claude-sonnet-5-5"
}
```

`model` is optional and the app should leave it out. Every bot is created on the
single model `models.list` returns (the active provider's). Format:
`"provider/modelId"`. That model, or no `model` at all, creates the bot on it; the
other provider's pinned model (a stale app mid-switch) is accepted and ignored,
the bot still being created on the active model; any other model is rejected with
`bad_request`.

**Result** – the created bot object (same shape as `bots.list` items). Its
`primary` is always `false`: only the daemon creates the primary bot.

**Side-effects**:

1. Emits a `bot.updated` event immediately.
2. **Intro turn** (signed-in only): if the provider has usable credentials, the
   daemon automatically submits an intro prompt so the bot introduces itself.
   The app receives `message.started`, `message.delta`, and `message.completed`
   events — and `bot.activity` events — for the new bot with **no** preceding
   `bots.send`. The trigger message is hidden: it never appears in
   `bots.history` results. When the provider has no credentials the intro is
   silently skipped; no `bot.error` is emitted.

---

### `bots.history`

Retrieve the text-only message history of a bot.

**Request**

```json
{ "id": "1", "type": "bots.history", "botId": "2" }
```

**Result** – array of message objects, oldest first:

```json
[
  {
    "id": "101",
    "role": "user",
    "text": "Hello",
    "createdAt": "2025-01-01T00:00:00.000Z"
  },
  {
    "id": "102",
    "role": "assistant",
    "text": "Hi! How can I help?",
    "createdAt": "2025-01-01T00:00:01.000Z"
  },
  {
    "id": "exchange-4-reply",
    "role": "bot",
    "text": "The deploy is green.",
    "createdAt": "2025-01-01T00:00:05.000Z",
    "botMessage": {
      "exchangeId": "4",
      "kind": "reply",
      "botId": "9",
      "botName": "CI Bot",
      "entryId": "104"
    }
  }
]
```

Every item has `id`, `role`, `text` and `createdAt`; `createdAt` is an ISO 8601
timestamp derived from the pi-ai message's `timestamp` field. Three roles are
returned:

- `user` – something the person typed.
- `assistant` – what the bot said.
- `bot` – a bot-to-bot message: one this bot sent, a request another bot
  delivered here, a reply that came back, or a status with no reply. These also
  carry `botMessage`; see "Bot-to-bot items" below.

Hidden trigger messages (the intro, routine runs, CI wakes, deliveries and
reports) are never shown as such: a trigger is omitted, and a bot-to-bot message
becomes a `bot` item with the internal marker line stripped. `NO_REPLY` answers
are omitted as before.

**Older clients.** A `bot` item keeps every field a `Message` has — `id`, `role`,
`text`, `createdAt` — so a client that only knows `user` and `assistant` still
decodes the array and shows the message (its unknown role renders like an
assistant message, never like the person's own). `botMessage` is additive and is
ignored. No existing field changed meaning, so an older client loses only the
distinction between a bot's message and the bot's own reply.

---

### `bots.send`

Send a user message to a bot.

**Request**

```json
{
  "id": "1",
  "type": "bots.send",
  "botId": "2",
  "text": "Hello!",
  "clientMessageId": "msg-uuid-1"
}
```

`clientMessageId` is used as a pi-durable `requestId` for idempotent delivery:
submitting the same `clientMessageId` twice delivers the message exactly once.
If the bot is busy, the message is queued as a follow-up.

**Result**

```json
{ "accepted": true }
```

The response is returned immediately; actual streaming events follow asynchronously.

**Auth failure** – if the provider has no usable credential (no stored credential,
no ambient env var, or a failed OAuth refresh), `bots.send` returns
the rejection as the reply to the request itself, and emits **no** `bot.error`
(that event is for generation failures only, so a rejected send never disturbs a
reply that is already streaming):

```json
{ "accepted": false, "code": "auth_required", "providerId": "anthropic" }
```

`providerId` is the bot's current provider. Only that send failed: the app marks
that message failed, and shows its sign-in sheet only when `providerId` is the
active provider, or when no provider is signed in. It should not retry the send.

---

### `bots.stop`

Abort the current bot reply.

**Request**

```json
{ "id": "1", "type": "bots.stop", "botId": "2" }
```

**Result**

```json
{ "stopped": true }
```

---

### `auth.status`

Report the configured credential for each pinned provider (`anthropic`, `openai`)
and which one the bots run on. Never returns secrets. The app reads this on launch
and reconnect; the `auth.changed` event carries the same shape afterwards.

**Request**

```json
{ "id": "1", "type": "auth.status" }
```

**Result**

```json
{
  "providers": [
    {
      "providerId": "anthropic",
      "type": "api_key",
      "source": "stored"
    },
    { "providerId": "openai", "type": null }
  ],
  "activeProvider": "anthropic"
}
```

`activeProvider` is `"anthropic"`, `"openai"` or `null` (nobody is signed in).
Older daemons omit it. OpenAI is ChatGPT-OAuth only: it never reads an
`OPENAI_API_KEY`, and a stored API key for it is not a sign-in (`type: null`).

`type` is `"oauth"`, `"api_key"`, or `null` (not configured).  
`source` indicates how the credential is resolved:

- `"stored"` – a credential is persisted in `credentials.json`.
- `"env"` – the provider reads an environment variable (e.g. `ANTHROPIC_API_KEY`); nothing is stored on disk.

`source` is omitted when `type` is `null`. Signing out removes only the stored
credential, so an `"env"` provider stays signed in; the app should disable Sign
Out for it and say why.

**Active provider rules.** Until the user picks one (`auth.setActiveProvider`), the
most recent sign-in decides (re-auth of the older provider included). A pick sticks:
a later sign-in, or re-auth, does not change it while the picked provider stays
signed in. Signing out of the active provider moves the bots to the other provider
if it is signed in (and drops the pick), else `activeProvider` becomes `null` and
the bots stay on the model they have. The choice is kept in `provider-state.json`
(mode 0600) in the data directory and is repaired against who is signed in at
startup. Every change moves **all** bots at once, in the registry and the
conversation, including their reasoning level; a reply already streaming finishes
on the model it started on, and the next request of any bot (the next step of a
tool turn, the next message, routines, bot exchanges) uses the new one. Each moved
bot is announced with `bot.updated`.

---

### `auth.login`

Start an interactive login flow. Returns a `loginId` immediately; subsequent
events (`auth.url`, `auth.prompt`, `auth.completed` / `auth.failed`) are emitted
asynchronously. The daemon **never** opens the browser — it emits `auth.url` so
the app can open it.

A successful login is credentials arriving for the first time in the usual case,
so BOSSMAN introduces itself now if it never has (see
[The primary bot](#the-primary-bot-bossman)).

**Request**

```json
{ "id": "1", "type": "auth.login", "providerId": "openai", "loginType": "oauth" }
```

`loginType` is optional and defaults to `"oauth"`. Accepted values: `"oauth"` \| `"api_key"`
(not for `openai`). An unknown `providerId`, or `api_key` for `openai`, is `bad_request`.

`openai` is Sign in with ChatGPT: the same events as Claude's (`auth.url`, then an
`auth.prompt` of kind `manual_code`, then `auth.info` progress). The daemon runs the
login against a throwaway store, checks that the account's model list contains the
pinned model (10 s timeout), and only then stores the credential, updates the active
provider and moves the bots; `auth.completed` follows, then `auth.changed`. Cancelling,
a failed check, or a login that is no longer current stores nothing and leaves the
previous credential and pick untouched. `auth.cancel` after the credential is being
stored answers `not_found`.

Starting a login for a provider cancels any earlier login of that provider still
waiting (it emits `auth.failed` with `code: "cancelled"`), and so does `auth.logout`
of that provider; a login cancelled that way can never store its credential. If
storing the credential or moving the bots fails, the previous credential and pick are
restored and the login ends with `auth.failed` (no `auth.completed`, no
`auth.changed`). `bot.updated` (moved bots), `auth.completed` and `auth.changed` are
emitted in that order inside one serialized transition, so no other account change
interleaves with them. A daemon without a login function answers `unavailable`.

**Result**

```json
{ "loginId": "<uuid>" }
```

---

### `auth.respond`

Respond to a pending `auth.prompt` event.

**Request**

```json
{
  "id": "1",
  "type": "auth.respond",
  "loginId": "<uuid>",
  "promptId": "<uuid>",
  "value": "user-input"
}
```

**Result**

```json
{ "accepted": true }
```

---

### `auth.cancel`

Cancel an in-flight login. Emits `auth.failed` as a side-effect.

**Request**

```json
{ "id": "1", "type": "auth.cancel", "loginId": "<uuid>" }
```

**Result**

```json
{ "cancelled": true }
```

---

### `auth.setApiKey`

Persist an API key for a provider. The key is stored in `credentials.json`
(mode 0600); it is never echoed back in any response or event.

**Side-effect**: BOSSMAN introduces itself if it never has and this is its first
credentials (see [The primary bot](#the-primary-bot-bossman)).

**Request**

```json
{ "id": "1", "type": "auth.setApiKey", "providerId": "anthropic", "apiKey": "sk-…" }
```

An unknown `providerId` and `openai` (ChatGPT sign-in only) are rejected with
`bad_request` before anything changes. The key becomes
the active provider by the rules under [`auth.status`](#authstatus).

**Result**

```json
{ "stored": true }
```

---

### `auth.logout`

Remove the stored credential for a provider and apply the active-provider rules
(see [`auth.status`](#authstatus)). The reply is sent after the bots have moved and
after the `auth.changed` event.

**Request**

```json
{ "id": "1", "type": "auth.logout", "providerId": "anthropic" }
```

**Result**

```json
{ "loggedOut": true, "activeProvider": "openai" }
```

`activeProvider` is `"anthropic"`, `"openai"` or `null`. The `auth.changed` event
is emitted before this reply; an app takes account state from the event (or from
`auth.status`), not from this reply.

If the sign-out fails part way (for example the state cannot be saved), the
credential and the active-provider state are restored and an error is returned.

---

### `auth.setActiveProvider`

Choose which signed-in provider the bots run on (an explicit pick, which sticks).
Idempotent: picking the active provider moves nothing but still marks the pick.

**Request**

```json
{ "id": "7", "type": "auth.setActiveProvider", "providerId": "openai" }
```

**Result** – sent after every bot was moved:

```json
{ "activeProvider": "openai", "moved": 4 }
```

Errors: `bad_request` (missing or unknown `providerId`), `not_signed_in` (the
provider has no usable credential; nothing changes), `internal_error` (the bots
could not all be moved; the pick is kept and the next account change or start
retries the move). On success `auth.changed` is emitted before this reply; an app
takes account state from the event, not from the reply.

---

### `connectors.list`

List the MCP connectors. The list is fixed (`sentry`, `notion`, `swarmia`, `amplitude`, `granola`) and belongs to the
account: every bot can use every connected connector.

**Request**

```json
{ "id": "1", "type": "connectors.list" }
```

**Result**

```json
[
  { "id": "sentry", "name": "Sentry", "status": "connected" },
  {
    "id": "notion",
    "name": "Notion",
    "status": "signed_out",
    "error": "Sign-in timed out. Try again."
  }
]
```

`status` is one of `signed_out`, `connecting`, `connected`, `needs_sign_in`
(stored credentials were refused, including a refused token refresh) or `error`.
`error` is a short user-facing string, present for `error` and after a failed or
timed-out sign-in; raw upstream text is never included. Stored connectors
reconnect in the background at daemon start (`connecting`, then `connected`). A connector that fails for a non-auth reason (offline, a 5xx) stays `error` with its message while the daemon retries in the background (5 s, doubling, capped at 5 min), and moves to `connected` on success.

---

### `connectors.signIn`

Start the browser sign-in for a connector. Returns once the flow is under way; the
sign-in URL arrives as `connector.signInUrl` and the outcome as `connector.updated`.
Only one sign-in runs at a time. A sign-in with no browser callback within 5 minutes
returns the connector to `signed_out` with an error.

**Request**

```json
{ "id": "1", "type": "connectors.signIn", "connectorId": "sentry" }
```

**Result**

```json
{ "accepted": true }
```

Errors: `bad_request` (missing `connectorId`), `unknown_connector`, `sign_in_busy`
(another sign-in is pending), `port_busy` (the fixed loopback callback port 47619
is in use), `sign_in_failed`.

---

### `connectors.signOut`

Delete the stored credentials for a connector and close its connection.

**Request**

```json
{ "id": "1", "type": "connectors.signOut", "connectorId": "sentry" }
```

**Result**

```json
{ "signedOut": true }
```

Errors: `bad_request`, `unknown_connector`.

---

### Routines

A routine is a named, bot-owned job that runs at set times ("check the deploy
every 30 minutes", "post the standup every weekday at 09:15"), replacing the old
schedules. A routine belongs to **one bot**: its id is only meaningful inside
that bot, so another bot's routine id is not found. All times are the Mac's local
time, and a routine only runs while the Mac is awake and Hydra is running.

Limits: at most 5 routines per bot (paused and finished ones included), and a
recurring interval of at least 5 minutes.

Rules:

| `kind`    | Fields                                               | Meaning                                          |
| --------- | ---------------------------------------------------- | ------------------------------------------------ |
| `every`   | `minutes`                                            | Repeats at a fixed interval, at least 5 minutes. |
| `weekly`  | `days` (0 = Sunday … 6 = Saturday), `time` `"HH:MM"` | Runs on those weekdays at that time.             |
| `monthly` | `day` (1–28), `time` `"HH:MM"`                       | Runs on that day of each month.                  |
| `once`    | `at` (epoch ms, `"HH:MM"` or `"YYYY-MM-DDTHH:MM"`)   | Runs a single time, then stays listed as done.   |

Every routine lists a derived `whenSummary` (e.g. `"every 30 minutes"`); the
app never sends or edits it. A one-off set to a local time that a clock change
skips (the spring-forward gap) is rejected rather than moved.

A run may start late, but only within 60 minutes of its due time and before the
next occurrence; anything else is recorded `missed` and never replayed as a
backlog. One outstanding run per routine: a second one waits, and `Run Now` is
refused with `already_queued` while one is queued.

#### `routines.list`

List one bot's routines, newest run last, each with its recent runs.

**Request**

```json
{ "id": "1", "type": "routines.list", "botId": "2" }
```

**Result**

```json
{
  "routines": [
    {
      "id": "r1",
      "name": "Morning standup",
      "instruction": "Post the standup reminder with yesterday's merged PRs.",
      "whenSummary": "weekly on Mon, Tue, Wed, Thu, Fri at 09:15",
      "active": true,
      "done": false,
      "nextAt": "2026-11-11T09:15:00.000Z",
      "runs": [
        {
          "id": "s-1794350700000",
          "trigger": "scheduled",
          "status": "replied",
          "scheduledAt": "2026-11-10T08:15:00.000Z",
          "startedAt": "2026-11-10T08:15:02.140Z",
          "finishedAt": "2026-11-10T08:15:31.007Z"
        }
      ]
    }
  ]
}
```

- `nextAt` is `null` when the routine has no future run (paused, or done).
- `pausedReason` is present only as `"faulted"`: the routine's runner stopped after repeated failures and Hydra paused it. Nothing restarts it; resuming starts a new runner.
- `runs[].trigger` is `"scheduled"` or `"manual"` (Run Now).
- `runs[].status` is `"queued"`, `"running"`, `"replied"`, `"quiet"`, `"failed"`
  or `"missed"`. `replied` only means the bot answered; it never claims the work
  succeeded. `quiet` means it posted nothing visible (the `NO_REPLY` sentinel or
  no text at all).
- `runs[].reason` is present only for a `missed` or `failed` run, and is always
  a fixed code (`late`, `busy`, `paused`, `deleted`, `interrupted`,
  `queued_expired`, `aborted`, `model_error`, …) — never provider text.
- `startedAt` appears once the run was seen running; `finishedAt` once it settled.

#### `routines.setActive`

Pause (`active: false`) or resume (`active: true`) a routine. Idempotent: setting
a paused routine to paused, or an active one to active, succeeds and returns it
unchanged. Pausing stops future and queued runs; a run already placed finishes.
Resuming plans the next run from now. A one-off that has already run cannot be
resumed (`done`); create a new one instead.

**Request**

```json
{ "id": "2", "type": "routines.setActive", "botId": "2", "routineId": "r1", "active": false }
```

**Result**

```json
{ "routine": { "...": "as in routines.list" } }
```

#### `routines.runNow`

Run a routine immediately, without changing its schedule or whether it is
active — a paused routine stays paused. `clientRunId` is a durable idempotency
key: retrying the same key never starts a second run and reports the run it
already reserved, so a retry after a lost reply is safe. Use a fresh key for a
genuinely new run the user asked for.

Deduplication looks for the key in the routine's recent run history — the runs
`routines.list` still reports, at most the last 20. A key from further back (an
old run already trimmed out of the history) is no longer recognised and starts a
new run, so a client must not reuse a key it minted long ago: mint one fresh key
per user action, and reuse it only to retry that same request.

**Request**

```json
{
  "id": "3",
  "type": "routines.runNow",
  "botId": "2",
  "routineId": "r1",
  "clientRunId": "6F0C2A1B-4E1D-4E0A-9B3E-1C7A5C2D9F10"
}
```

**Result**

```json
{ "runId": "m-6F0C2A1C-…", "status": "queued" }
```

`status` is where the admitted input is: `"queued"` behind the current turn,
`"running"` (placed in the chat), `"done"` (already settled), or `"missed"` (it
never ran). It says nothing about what the run achieved; read `runs[]` for that.

#### `routines.delete`

Delete a routine and its run history. Idempotent: an id this bot has no routine
for — deleted already, or another bot's — reports `removed: false` and changes
nothing, including no other bot's routines.

**Request**

```json
{ "id": "4", "type": "routines.delete", "botId": "2", "routineId": "r1" }
```

**Result**

```json
{ "removed": true }
```

Errors for all four commands: `bad_request` (a missing or non-string `botId`
/ `routineId`, or a non-boolean `active`), `not_found` (unknown bot, or a routine
this bot does not have — `routines.list`, `routines.setActive` and
`routines.runNow`), `already_queued` (`routines.runNow` while a run waits),
`done` (resuming a one-off that already ran), `limit` and `invalid` (a rule the
service refuses), `unavailable` (no routines service).

#### Routine bot tools

Every bot has six tools that drive the same service; the model calls them, the
app does not:

| Tool             | Arguments                                                      | Consent               |
| ---------------- | -------------------------------------------------------------- | --------------------- |
| `create_routine` | `name`, `instruction`, `kind` + that kind's fields             | needs a human message |
| `update_routine` | `routineId`, and any of `name`, `instruction`, `kind` + fields | needs a human message |
| `list_routines`  | none                                                           | always allowed        |
| `pause_routine`  | `routineId`                                                    | always allowed        |
| `resume_routine` | `routineId`                                                    | needs a human message |
| `delete_routine` | `routineId`                                                    | always allowed        |

**Consent-first rule.** `create_routine`, `update_routine` and `resume_routine`
only run when the conversation's latest user-role input is a real user message.
A hidden trigger — the intro, a routine run (scheduled or Run Now), a CI wake,
anything starting with `[Hydra ` — gets an error result ("Not started: the
user hasn't asked for this yet…") and changes nothing, so a routine run can
never create, edit or revive routines. Stopping is always allowed: `pause_routine`
and `delete_routine` need no human message, because a background bot must be
able to stop what it started. `list_routines`, and `pause_routine`/
`delete_routine`, work in any turn.

#### Bot discovery tools

Every bot is offered two read-only tools that describe the user's bots, from one
small extension selected for every bot's conversation, BOSSMAN included:

| Tool           | Arguments      | Consent        |
| -------------- | -------------- | -------------- |
| `list_bots`    | none           | always allowed |
| `describe_bot` | `id` or `name` | always allowed |

Both only read, so they answer in any turn — a routine run, a CI wake, the intro
— and every bot gets the same answer for the same roster. Knowing who does what
is every bot's; creating a bot is BOSSMAN's alone.

`list_bots` returns one line per bot: its name, its stable id as `[id N]`, `(main bot)` for BOSSMAN, and
the first 200 characters of its instructions. Under a bot that has routines it
adds one indented line per routine, oldest first: the routine's name, its
schedule in parentheses — with `; paused` or `; done` inside them when it is not
running — and the first 200 characters of its instruction. Everything the user
wrote — the bot's name, its instructions, and each routine's name and
instruction — is folded onto one line first: whitespace and newlines become
single spaces, so no part of the text can start a line of its own. The
instructions and the routine instructions are then cut at 200 characters. A bot
whose routines can't be read gets `  - (routines unavailable)` under its line,
and the rest of the list still stands. The list ends, after a blank line, with
the fixed note that this shows each bot's instructions and routines cut at 200
characters, that `describe_bot` has the full text, and that no bot can see
another bot's chats or memory. It works in any turn.

**Result**

```
- BOSSMAN (main bot): (no instructions)
- Deploy watcher: Watch the deploy pipeline and report failures.
  - Nightly deploy check (weekly on Mon, Tue, Wed, Thu, Fri at 09:00): Check last night's deploys and report anything that failed, with the log excerpt.
- CI: (no instructions)
  - PR watch (every 5 minutes; paused): Report new failures on my open PRs.

This shows each bot's instructions and routines, cut at 200 characters. Call describe_bot with a bot's name for the full text. You can't see any bot's chats or memory, so don't guess how it behaves beyond this.
```

`describe_bot` takes one bot's `id` (as `list_bots` shows it; it wins over `name`) or `name` and returns that bot whole: its
instructions and every routine's instruction, with nothing cut and every line
break kept. It is read-only, so it works in any turn, as `list_bots` does.
Structure sits at the start of a line — `Bot:`, alone or with ` (main bot)`;
`Instructions:`; `Routines:`; and one `- ` line per routine with its schedule
and `; paused` or `; done` when it is not running — while every line the user
wrote is indented four spaces, so no line of text can pass for structure. A
bot's name and its routines' names are folded onto one line with the rest of
their structure; instructions keep their own lines. Every kind of line break
starts a line there — CR, LF, CRLF, vertical tab, form feed, U+0085, U+2028 and
U+2029 — so a text that uses one of the rarer ones still has each of its lines
indented, and none of them can put a forged line at the start of a line.

The name is matched trimmed: an exact name picks that bot, a spelling that
matches exactly one bot ignoring case picks it, and a spelling that matches no
bot exactly but several ignoring case is refused, listing their exact names and
asking for one of them, rather than guessing which bot was meant — `create_bot`
refuses a name already taken, but a data directory written before BOSSMAN
existed can hold names that differ only in case. An `Instructions: (none)` line
stands for a bot without instructions, and `Routines: none` for one without
routines; a bot whose routines can't be read gets `Routines: couldn't be read.`
and the rest of the answer still stands. The answer ends, after a blank line,
with the fixed note that this is the bot's full instructions and routines and
that no bot can see another bot's chats or memory. An empty name is refused with
"say which bot", and an unknown one with a pointer to `list_bots` for the
names.

**Result**

```
Bot: Deploy watcher
Instructions:
    Watch the deploy pipeline and report failures.
    Say nothing when every deploy is green.
Routines:
- Nightly deploy check (weekly on Mon, Tue, Wed, Thu, Fri at 09:00)
    Check last night's deploys.
    Report anything that failed, with the log excerpt and the commit.

This is the bot's full instructions and routines. You can't see its chats or memory, so don't guess how it behaves beyond this.
```

#### BOSSMAN's bot tool

The main bot, BOSSMAN, has one more tool that no other bot is offered, and a
`<bossman>` prompt section holding the fixed core of what it is. Only BOSSMAN's
conversation selects the extension that carries them; every other bot keeps
every other extension and tool.

| Tool         | Arguments              | Consent                                  |
| ------------ | ---------------------- | ---------------------------------------- |
| `create_bot` | `name`, `instructions` | main bot only, and needs a human message |

`create_bot` creates a bot the same way `bots.create` does: it gets the normal
intro when the user is signed in and is announced with `bot.updated`. Both
arguments are trimmed; the name is 1–40 characters and the instructions
1–2,000. A name that is already taken is refused, ignoring case and with
BOSSMAN itself included. The tool returns one line naming the new bot and
saying it will introduce itself in its own chat.

`create_bot` refuses any conversation that is not BOSSMAN's own, and follows the
consent-first rule above: a routine run, a CI wake or the intro proposes the bot
— name, job and anti-jobs — and asks instead of creating it.

#### Bot-to-bot messaging

Every bot may send one message to another bot, BOSSMAN included:

| Tool          | Arguments                 | Consent                       |
| ------------- | ------------------------- | ----------------------------- |
| `message_bot` | `id` or `name`, `message` | needs a turn a person started |

`message_bot` delivers the message into the other bot's own chat, where that bot
works on it, and returns one line naming the bot it went to. The delivery is an
ordinary input there — never a second kind of chat — so the receiving bot answers
it in its own conversation. What the two chats show is the ledger's, not the
inputs': the send in the sender's own chat, the delivery, the reply and any status
are **bot-to-bot items**, described below.

Only a turn a person started can send. A routine run, a CI wake, the intro and a
turn started by another bot's delivery are all refused and told to say what they
would ask instead, so every exchange is one bot asking and one bot answering:
sending onwards from a delivery is impossible, which is what keeps an exchange
from chaining or looping. The sending bot cannot message itself.

Two limits hold, both checked inside one commit so parallel tool calls in one
turn cannot both slip past them:

- **Per human input** — 3 sends from one of the user's messages.
- **Waiting for a reply** — 3 unanswered exchanges per sending bot.

`id` selects a bot by the id `list_bots` shows and wins over `name`; it is the way to reach a bot whose name folds differently. `name` is matched exactly as `describe_bot` matches it: trimmed, an exact name
wins, one case-insensitive match is taken, and several are refused with their
names and ids. A name no bot has is refused with the bot names themselves, one
line each, so a bot can correct itself in one call. Both arguments are trimmed
and the message is 1–2,000 characters.

Each exchange is recorded in one session-wide document (`hydra.bot-exchanges`)
before anything is delivered: the sending and receiving bot, the user input the
turn came from, the message and the exact delivered text, a deterministic request
id (which pi-durable deduplicates, so a crash cannot deliver twice), a deadline
of an hour, and a state that only ever moves forward — `reserved` when recorded,
`submitted` once pi-durable holds the input, then the outcome a later ticket
records. A replayed tool call finds its exchange by its own tool task id —
pi-durable's identity for that call, not the provider's call id, which need not
be unique — instead of making a second one, and a reservation with no input is
resubmitted at startup.

A delivery is a follow-up: it waits for the receiving bot's turn to end rather
than joining it. It stays a background turn for every other
guard — memory, routines, `create_bot` and `message_bot`
itself all refuse it — with one exception: connector tools may be used in it,
because the person started the request and another bot only relayed it. That is
verified against the exchange record, not by reading the marker.

#### Bot-to-bot items

What the app renders for an exchange, in both `bots.history` and the
`bot.messages` event. One shape in both places, and every field comes from the
exchange ledger — never from reading the other bot's name out of the delivered
text.

```json
{
  "id": "exchange-4-reply",
  "role": "bot",
  "text": "The deploy is green.",
  "createdAt": "2025-01-01T00:00:05.000Z",
  "botMessage": {
    "exchangeId": "4",
    "kind": "reply",
    "botId": "9",
    "botName": "CI Bot",
    "entryId": "104"
  }
}
```

- `role` is `"bot"`, never `"user"`: these are not messages the person typed, and
  a client that matches its own pending messages by role must not see them as one.
- `text` is the body without the internal marker line, so nothing of the daemon's
  `[Hydra …]` wrapper can leak into a bubble.
- `id` is stable: one per exchange side and kind, so a refetched or re-sent item is
  the same item. It is deliberately not the entry id — a reply and the status of
  the relay it never got share one entry.
- `botMessage.exchangeId` is the ledger's exchange; `botMessage.botId` and
  `botMessage.botName` are the other bot's conversation id and its current name
  (or the name recorded when it sent, if it no longer exists).
- `botMessage.entryId` is the durable entry the item renders. For a request or a
  reply it is the input entry that input was placed as; for a `sent` item it is the
  `pi.assistant` entry whose `message_bot` call made the send. It is absent only
  when that input never reached the transcript — a relay withdrawn before it ran, or
  a notice never placed — and such an item is placed by its `createdAt` instead.
- `createdAt` orders the item among the chat's other messages. Two inputs placed
  together can share a timestamp, so an item with a `botMessage.entryId` sits at that
  entry, and items sharing an entry keep the order below. Only an item without an
  entry is placed by `createdAt` alone.

`botMessage.kind` has four values:

| `kind`    | Whose chat          | `text`                                             |
| --------- | ------------------- | -------------------------------------------------- |
| `sent`    | the sending bot's   | the message as it was sent                         |
| `request` | the receiving bot's | the message as the sender wrote it                 |
| `reply`   | the sending bot's   | the answer that came back, cut at 4,000 characters |
| `status`  | the sending bot's   | why there is no reply to relay                     |

A send in the sender's own chat — the "Messaged <bot>" row — carries the message
as it was sent, and the assistant entry the call was made in:

```json
{
  "id": "exchange-5-sent",
  "role": "bot",
  "text": "What changed in the deploy?",
  "createdAt": "2025-01-01T00:00:02.000Z",
  "botMessage": {
    "exchangeId": "5",
    "kind": "sent",
    "botId": "9",
    "botName": "CI Bot",
    "entryId": "108"
  }
}
```

**Where an item sits.**

Each item is anchored to one transcript entry, and the entries are what order the
chat: an item sits at its entry, whatever the timestamps say. Within one entry,
everything is ordered by a kind rank, low to high: the entry's own message (0),
`request` (0 — an entry's own message and a request never share one), `reply` (1),
`status` (2), `sent` (3). Two items of the same kind and entry keep ledger order, so
two sends made in one response read in the order the exchange ids were allocated.
The rank only ever compares items of one entry, so it is not a chat-wide ordering:
across entries the entry id decides.

- `request`, `reply` and `status` are anchored to the input pi-durable placed for
  them — the delivery in the receiving bot's chat, the report or notice in the
  sending bot's. Those inputs are marked triggers, so their entry shows no message of
  its own and the item is everything that entry contributes.
- `sent` is anchored to the **`pi.assistant` entry whose `message_bot` call made
  the send**. The assistant entry that carries a tool call is written in the same
  pi-durable commit that creates the tool task, so it is durable before the tool runs,
  and the tool task's own input names it (`{ kind: "model", assistant, callId }`): the
  daemon records that entry on the exchange when it reserves it, and the item is
  emitted already anchored, keeps that entry for life, and no client ever has to move
  it. Being at that entry is what puts it **after the text the bot wrote before the
  call** — which the assistant entry itself holds, so an entry can show both — and
  **before anything the bot said after it**: the next entry, its tool results and the
  reply are all later. An assistant entry with no text of its own still anchors the
  item, so a send made with no preamble sits where the call was made. The item's
  `createdAt` is that entry's own timestamp, exactly as an input entry gives a
  request or a reply its own.
- A send's item exists only when both hold: the delivery was really admitted —
  pi-durable holds the input, or the exchange settled from one — and the chat's
  transcript has the call. A call the transcript does not have (a send made by
  something other than the `message_bot` tool) shows no item rather than one placed
  by time, and a refusal shows none either: a guard, a cap, an unknown or
  ambiguous name and a send to itself create no exchange at all, and a recipient
  with no chat in this daemon settles `failed` with no submission, the tool's error
  being the whole of what the sender was told.
- The anchor is recorded on the exchange when it is reserved — an optional
  `callEntryId` in the ledger, absent rather than empty — so reading a chat's items
  costs one lookup of that entry and never a walk of the transcript. An exchange
  recorded by an earlier daemon has no such field: it is placed by scanning its
  **sender's** chat once per read (keyed by the call id, newest first, resolved by the
  send's own time), and its item is identical to one placed from the field. That scan
  is never made for the receiving bot's chat, which shows no send at all. No migration
  is needed for the field either, in either direction: a record that has it reads the
  same in an older daemon as one that does not.
- An item with no entry at all — a status whose input never reached the transcript
  — is placed by its `createdAt` among the entry-anchored items: before the first
  message with a strictly greater `createdAt`. A client reproducing this must place
  an unanchored item by that comparison, and an anchored one at its entry.

A status is written for every ending the sender has to be told about, in fixed
text and the recipient's name only — never a provider's or connector's error:

| Ending                           | `text`                                              |
| -------------------------------- | --------------------------------------------------- |
| the recipient had nothing to say | `Bob had nothing to add.`                           |
| the recipient's run failed       | `Bob couldn't answer that.`                         |
| the recipient was stopped        | `Bob was stopped before it answered.`               |
| the delivery expired             | `Bob didn't get to that message in time.`           |
| the recipient no longer exists   | `Bob isn't available in Hydra any more.`            |
| the sender's relay never ran     | `Bob replied, but the reply couldn't be passed on.` |

A quiet ending shows as its status item; the `NO_REPLY` sentinel itself is still
filtered everywhere. When the sender's relay of an answer fails, the reply item
stays and the status item follows it, so the person sees what came back and that it
was not passed on. A relay that was withdrawn before it ran has no entry of its
own, so the reply is rendered from the answer the ledger persisted — still as a
reply, still before its status — and the answer is never lost.

Exchanges are pruned from the ledger once they are over, and a pruned exchange's
items keep rendering exactly as they did before: the send, the request, the reply and
any status stay in `bots.history` and in `bot.messages`, with the same ids, the same
text and the same `createdAt`. No body is copied into the archive: a request's or a
reply's is read back from the input entry it was placed as, and a send's from its own
call's arguments in the assistant entry that made it — so a pruned `sent` item reads
its message out of the transcript, and the archive keeps only that call's id to tell
it from another call in the same entry. Only the very oldest items are eventually
dropped, so the daemon's history stays bounded.

A person's message is never turned into one of these, whatever its text says: a
request or a reply exists only where the ledger's own submission placed that entry,
and a `sent` item only where the chat's own `message_bot` call is, so a message that
merely looks like a delivery stays a `user` item.

---

### Bot memory

Each bot keeps its own memory: short entries of kind `preference`, `rule` or
`fact` — how the person likes things, a standing rule, a fact about their work.
Every bot of the person also sees three shared **about-you** fields: `name`,
`role` and `workingHours`. The bot writes both with its own tools (`remember`,
`update_memory`, `forget`, which only change memory in a turn a person started);
the app reads and edits them with the commands below, which need no other
consent because they come from the person.

A memory entry belongs to **one bot**: an entry id is only meaningful inside
that bot, so another bot's entry id is not found. Ids are never reused, so an id
the person or the bot saw earlier can never address a newer entry.

Limits (a trial): at most 50 entries per bot, 300 characters per entry, and 100
characters per shared field.

**Forgetting is not erasing.** `memory.forget`, and the bot's `forget` tool,
remove an entry — or clear a shared field — so it stops being carried into
future prompts, and `memory.list` no longer returns it. That is all it does: it
does not erase the earlier chat messages, the tool calls that saved it, or
stored history. The conversation still holds the text it came from until it is
compacted or reset, and the durable store keeps it. Clearing a shared field
stops every one of the person's bots seeing it, and does not erase it from
their transcripts either.

#### `memory.list`

Read one bot's memory and the shared about-you fields, with both revisions.

**Request**

```json
{ "id": "1", "type": "memory.list", "botId": "2" }
```

**Result**

```json
{
  "entries": [
    {
      "id": "2",
      "kind": "preference",
      "text": "Use bullet points.",
      "savedAt": "2026-11-13T09:00:00.000Z",
      "updatedAt": "2026-11-13T09:00:00.000Z"
    },
    {
      "id": "3",
      "kind": "rule",
      "text": "Never deploy on Fridays.",
      "savedAt": "2026-11-13T09:04:00.000Z",
      "updatedAt": "2026-11-14T10:30:00.000Z"
    }
  ],
  "aboutYou": { "name": "Diego", "workingHours": "09:00-17:00" },
  "revision": 2,
  "aboutYouRevision": 4
}
```

- `entries` come in a stable order: by `kind` — `preference`, then `rule`, then
  `fact`, the order the bot's `<memory>` renders them — and oldest id first
  inside a kind.
- `entries[].savedAt` and `entries[].updatedAt` are ISO 8601; `updatedAt` moves
  when the text changed, `savedAt` does not.
- `aboutYou` holds only the fields that are set; an unset field is absent, not
  empty.
- `revision` is this bot's memory revision and `aboutYouRevision` the shared
  one. Both only ever increase, so a client can use them to drop a stale
  response.

#### `memory.forget`

Forget one of a bot's memory entries. It stops being carried into future
prompts; the chat messages and history that produced it stay (see above).

**Request**

```json
{ "id": "2", "type": "memory.forget", "botId": "2", "entryId": "3" }
```

**Result**

```json
{ "removed": true }
```

#### `aboutYou.clear`

Clear one shared about-you field, for every one of the person's bots. Idempotent:
clearing a field that is already empty succeeds with `cleared: false` and changes
nothing, and reports no event.

**Request**

```json
{ "id": "3", "type": "aboutYou.clear", "field": "workingHours" }
```

**Result**

```json
{ "cleared": true }
```

`field` is `"name"`, `"role"` or `"workingHours"` — the same names
`memory.list` reports back.

Errors for all three commands: `bad_request` (a missing or empty `botId` on
`memory.list` / `memory.forget`, a missing or empty `entryId`, or a `field` that
is not one of the three), `not_found` (an unknown bot for `memory.list` /
`memory.forget`, or an entry id this bot does not have), `unavailable` (no
memory service).

---

### `watch_ci`

Watch CI on the user's own open and draft GitHub PRs (requires the `gh` CLI,
installed and logged in). Polls once a minute and wakes the bot with a hidden
`[Hydra CI]` message only when a check newly fails (the first poll sends one
summary of everything currently failing). One watcher per bot. Subject to the
consent-first rule described under "Routine bot tools".

| Argument       | Type    | Required | Description                        |
| -------------- | ------- | -------- | ---------------------------------- |
| `include_logs` | boolean |          | Stored for opt-in failed-job logs. |

### `stop_watching_ci`

Stop the bot's CI watcher. Takes no arguments.

---

## Routine run turns

When a routine fires, the daemon submits a hidden user message to the bot's
conversation (starting with `[Hydra routine]`) and the bot generates a reply.
A `routines.runNow` turn uses the same marker. This produces the same sequence of
events as a `bots.send` turn:

- `message.started`
- `message.delta` (zero or more)
- `message.completed`
- `bot.updated`

**No `bots.send` request is involved.** Routine turns appear as `message.*` events
and are stored in the bot's conversation history like any other turn; `origin` on
those events is `routine`, so a client that wants to can tell them apart without
changing anything it already does. The hidden trigger message is
filtered out of `bots.history` results. A run that replies `NO_REPLY` (or posts
no text) produces no `message.*` events at all, so the app shows nothing and
notifies nobody.

Routines survive quitting and relaunching the app; the durable runner resumes
automatically when the daemon restarts, and a run that was due while the app was
closed only fires if it is still within the 60-minute window.

---

## Silent replies (`NO_REPLY`)

A bot can stay silent by replying with exactly the word `NO_REPLY` (trimmed).
When the daemon sees this sentinel:

- No `message.started`, `message.delta`, or `message.completed` events are emitted.
- The same applies to text-less assistant turns (e.g. a tool call with no
  accompanying text): they emit no `message.*` events and leave the preview
  unchanged, so `message.completed` fires only for turns with visible text.
- `lastMessagePreview` and `lastMessageAt` are **not** updated.
- The entry is **omitted** from `bots.history` results.
- `bot.activity` still transitions back to `idle` as normal.

This lets a bot decline to reply to a routine run (or any other trigger)
without surfacing noise in the UI. The app needs no change; unread counts and
notifications are driven by `message.completed`, which is simply absent.

A `NO_REPLY` answer to another bot's delivery still ends that exchange: the
sender's chat gets a `status` item ("Bob had nothing to add.", see "Bot-to-bot
items") through `bot.messages`. The sentinel itself is still never sent
anywhere — not into history, not into a bubble — and the quiet run still emits no
`message.*` events.

---

## Events

Events are emitted for **every** assistant message in **every** bot conversation,
not only replies to `bots.send`. Future proactive messages require no protocol change.

### `bot.updated`

Emitted when a bot's metadata changes (creation, last-message update, the creation
of BOSSMAN at startup). The `bot` object is the `bots.list` shape, `primary`
included.

```json
{
  "type": "event",
  "event": "bot.updated",
  "bot": { ...bot object... }
}
```

### `message.started`

Emitted when the model starts generating a new assistant message.

```json
{
  "type": "event",
  "event": "message.started",
  "botId": "2",
  "messageId": "msg-17200000-abc123",
  "origin": "person"
}
```

`messageId` is a transient streaming id. Use it to correlate `message.delta` and
`message.completed` events for the same generation.

`origin` says who started the run this message belongs to, and is described under
`message.completed` below. It is present on `message.started`, `message.delta` and
`message.completed` alike, so a client can decide from the first event.

### `message.delta`

Emitted for each text chunk streamed from the model.

```json
{
  "type": "event",
  "event": "message.delta",
  "botId": "2",
  "messageId": "msg-17200000-abc123",
  "text": "Hello",
  "origin": "person"
}
```

### `message.completed`

Emitted when the assistant message is fully committed to storage.

```json
{
  "type": "event",
  "event": "message.completed",
  "botId": "2",
  "messageId": "msg-17200000-abc123",
  "message": {
    "id": "102",
    "role": "assistant",
    "text": "Hello! How can I help?",
    "createdAt": "2025-01-01T00:00:01.000Z"
  },
  "origin": "person"
}
```

- **`messageId`** – streaming id, matches the `message.started` / `message.delta` events
  for this generation.
- **`message.id`** – durable entry id; the same value returned by `bots.history` for this
  message. Numeric string assigned by the pi-durable storage layer.
- **`message.createdAt`** – ISO 8601 timestamp from the committed pi-ai `AssistantMessage`.
- **`origin`** – who started the run: `person`, `routine`, `ci`, `intro`,
  `botRequest` or `botReply`. Every assistant message of one run carries the same
  origin, the model's tool-use narration included.

`origin` is read from durable state — the request id the run's input was admitted
under — never from what the model wrote, and it is restored from that state when a
watcher attaches or overflows mid-run.

| `origin`     | Started by                                      | Should a notification follow?      |
| ------------ | ----------------------------------------------- | ---------------------------------- |
| `person`     | the user's own message                          | yes                                |
| `routine`    | one of the bot's routines, scheduled or Run Now | yes                                |
| `ci`         | a CI watch                                      | yes                                |
| `intro`      | the bot's first introduction                    | yes                                |
| `botRequest` | a message another bot delivered here            | no — nobody asked this chat        |
| `botReply`   | another bot's reply or notice arriving here     | yes — it is the sender relaying it |

The field is **absent** when the daemon cannot tell: a run that was already in
flight when it attached, or a trigger from a version that no longer has a request
id here. Treat an absent origin exactly as before this field existed — notify —
and never as `person`.

### `bot.messages`

Emitted when a bot-to-bot item becomes part of a bot's chat: a message this bot
sent, a message another bot delivered there, a reply that came back, or the status
of an exchange that ended without one. Each item has exactly the shape
`bots.history` returns for it (see "Bot-to-bot items"), so a client decodes both
with one type and can add, replace or refetch by `id`.

A `sent` item is emitted as soon as the send is durable, and it is already
anchored: the `pi.assistant` entry that carried the call is in the transcript
before the tool runs, so the item arrives with the `id`, `createdAt` and
`botMessage.entryId` that `bots.history` will give it. It belongs after the
assistant text of the entry it is anchored to and before anything the bot says
next, so a client adds it in its final place and never has to move it.

```json
{
  "type": "event",
  "event": "bot.messages",
  "botId": "2",
  "messages": [
    {
      "id": "exchange-4-request",
      "role": "bot",
      "text": "What changed in the deploy?",
      "createdAt": "2025-01-01T00:00:02.000Z",
      "botMessage": {
        "exchangeId": "4",
        "kind": "request",
        "botId": "3",
        "botName": "Release Bot",
        "entryId": "103"
      }
    }
  ]
}
```

- **`botId`** – the bot whose chat the items belong to, like every other event.
- **`messages`** – one or more items, oldest first: the items that just appeared —
  the `sent` item of a send this bot just made, a delivery's request, or a reply
  together with the status explaining why its relay never ran — and the whole
  current list on the resync described next.
- **`resync`** – present and `true` when the whole current list is being sent
  again rather than items just appearing (see "Catching up"). It is absent for a
  live arrival, so a client can tell a catch-up from a new item without guessing.
- An item keeps its `id` for life, so a client adds or replaces by it: receiving one
  twice is the same item, never a duplicate.

**Catching up.** When the daemon attaches to a conversation that already has
bot-to-bot items — at startup, or again after an event overflow — it sends the
bot's current items in one `bot.messages` event per conversation, so a client that
missed events while it was away is whole again without polling `bots.history`. A
stop that settles this bot's own side of an exchange re-reads its items the same
way. Such an event always carries `resync: true`: every item in it may already be
the client's. Receiving an item it already has is a replace, not a duplicate,
because `id` is stable.

**Older clients** ignore this event entirely, as they must ignore any event name
they do not know; `bots.history` still carries the same items, so they gain the
messages without the live update. Nothing else depends on `bot.messages` having
been seen.

### `bot.activity`

Emitted when the bot's activity state changes.

```json
{
  "type": "event",
  "event": "bot.activity",
  "botId": "2",
  "activity": "thinking"
}
```

When `activity` is `"tool"`, two additional fields are present:

```json
{
  "type": "event",
  "event": "bot.activity",
  "botId": "2",
  "activity": "tool",
  "tool": "web_search",
  "label": "Searching the web"
}
```

`activity` values:

- `"thinking"` – the model is generating a response.
- `"tool"` – a tool call is in progress; `tool` is the registered tool name and
  `label` is a short human-readable description for the UI:
  - `web_search` → `"Searching the web"`
  - `fetch_content` (1 URL) → `"Reading <hostname>"`
  - `fetch_content` (N URLs) → `"Reading N pages"`
  - `get_search_content` → `"Reading saved results"`
- `"idle"` – the bot is idle (run ended).

### `bot.error`

Emitted when an unrecoverable error occurs during a run.

```json
{
  "type": "event",
  "event": "bot.error",
  "botId": "2",
  "code": "auth_required",
  "message": "Claude sign-in has expired or is missing.",
  "providerId": "anthropic"
}
```

`code` values:

- `"auth_required"` – missing or invalid credentials. `providerId` names the
  provider the failed request ran on, taken from the failed request itself; it is
  omitted when the daemon cannot tell (never guessed), and then `message` is
  `"Sign-in has expired or is missing."`. After a provider switch a request that
  was already in flight can fail for the old provider: an app should show its
  sign-in sheet only when `providerId` is the active provider (or absent while
  signed out), but still show the failed message. Re-read `auth.status` first when
  signed in, since the error can arrive before `auth.changed`. A rejected
  `bots.send` precheck is not reported here; see [`bots.send`](#botssend).
- `"not_eligible"` – ChatGPT answered `subscription_sharing_user_not_eligible`:
  `"Your ChatGPT plan can't be used from other apps."` Not an auth failure: do not
  loop through sign-in.
- `"usage_limit"` – ChatGPT answered `subscription_sharing_usage_limit_exceeded`:
  `"You've reached your ChatGPT usage limit."` No reset time is given.
- `"generation_failed"` – other model/generation failure. A ChatGPT
  `subscription_sharing_usage_unavailable` (503) is this code with
  `"ChatGPT usage is temporarily unavailable. Try again."`; credentials are kept.

`message` is always a stable, user-facing string. Raw upstream error strings
(HTTP response bodies, provider error details) are never surfaced in this event.

`background` is present and `true` when no person started the run that failed:
a routine run (scheduled or Run Now), a CI wake, or the intro. There is then no
human message to send again, so an app must not offer Retry for it — the failed
turn is not the user's message. The flag is absent when a person's turn failed
(including a turn that only said something and then hit a tool before failing),
and when the daemon cannot tell — a run that was already in flight when the
daemon attached, or one whose submission records it has no longer.

```json
{
  "type": "event",
  "event": "bot.error",
  "botId": "2",
  "code": "generation_failed",
  "message": "Generation failed.",
  "background": true
}
```

---

### `routines.changed`

Emitted whenever a bot's routines change: a routine created, updated, paused,
resumed or deleted — by a bot tool or by a protocol command — and whenever a run
is recorded or changes status. The app refetches `routines.list` for that bot and
can use `revision` to drop a stale response.

```json
{
  "type": "event",
  "event": "routines.changed",
  "botId": "2",
  "revision": 7
}
```

`revision` never decreases for a bot while its data lives.

---

### `memory.changed`

Emitted whenever a bot's memory changes: an entry saved, updated or forgotten —
by a bot tool or by `memory.forget`. The app refetches `memory.list` for that bot
and can use `revision` to drop a stale response.

```json
{
  "type": "event",
  "event": "memory.changed",
  "botId": "2",
  "revision": 5
}
```

`revision` never decreases for a bot while its data lives.

---

### `aboutYou.changed`

Emitted whenever one of the shared about-you fields changes: set by a bot tool,
or cleared by `aboutYou.clear`. There is no `botId` in it — the fields are shared
by every one of the person's bots, so the app refetches `memory.list` for the
bot it is showing, or simply refetches when it next needs the fields.

```json
{
  "type": "event",
  "event": "aboutYou.changed",
  "revision": 3
}
```

`revision` is the shared about-you revision and never decreases.

---

## Error codes

| Code                | Meaning                                                                         |
| ------------------- | ------------------------------------------------------------------------------- |
| `parse_error`       | The request line is not valid JSON.                                             |
| `bad_request`       | The request is missing a required field (including `id`) or has invalid values. |
| `unknown_command`   | The `type` field names a command that does not exist.                           |
| `not_found`         | The referenced bot or conversation does not exist.                              |
| `internal_error`    | An unexpected error occurred in the daemon.                                     |
| `auth_required`     | A credential is missing; re-configure and retry.                                |
| `unknown_connector` | `connectorId` is not a known connector.                                         |
| `sign_in_busy`      | Another connector sign-in is already pending.                                   |
| `port_busy`         | The connector sign-in callback port (47619) is in use.                          |
| `sign_in_failed`    | The connector sign-in could not be started.                                     |
| `unavailable`       | Connectors, routines or memory are not available in this daemon.                |
| `already_queued`    | The routine already has a run waiting for the chat.                             |
| `done`              | The routine is a one-off that has already run.                                  |
| `limit`             | The bot already has the maximum number of routines.                             |
| `invalid`           | The routine definition was refused (e.g. an interval below 5 minutes).          |

---

### `auth.url`

Emitted during an OAuth login when the user must visit a URL to authorise. The
daemon never opens the browser; the app receives this event and opens it.

```json
{
  "type": "event",
  "event": "auth.url",
  "loginId": "<uuid>",
  "url": "https://claude.ai/oauth/authorize?...",
  "instructions": "Open this URL to sign in."
}
```

`instructions` is optional.

---

### `auth.info`

Informational message from the login flow (e.g. progress or status updates).

```json
{
  "type": "event",
  "event": "auth.info",
  "loginId": "<uuid>",
  "message": "Exchanging authorisation code…"
}
```

---

### `auth.prompt`

The login flow requires user input. Respond with `auth.respond`.

```json
{
  "type": "event",
  "event": "auth.prompt",
  "loginId": "<uuid>",
  "promptId": "<uuid>",
  "kind": "manual_code",
  "message": "Paste the redirect URL or authorisation code:",
  "placeholder": "https://..."
}
```

`kind` values: `"text"` | `"secret"` | `"select"` | `"manual_code"`.
For `"select"` prompts, `options` is an array of `{ id, label, description? }` objects.

---

### `auth.completed`

The login flow succeeded: the credential is stored, the active provider updated and
the bots moved. `auth.changed` follows.

```json
{
  "type": "event",
  "event": "auth.completed",
  "loginId": "<uuid>",
  "providerId": "anthropic"
}
```

---

### `auth.failed`

The login flow failed or was cancelled.

```json
{
  "type": "event",
  "event": "auth.failed",
  "loginId": "<uuid>",
  "message": "Login cancelled",
  "code": "cancelled"
}
```

`message` is a stable, user-facing string. Raw upstream error text (HTTP bodies,
OAuth token details) is never included. `code` is optional (absent on the older
generic failures) and is one of:

| `code`                | `message`                                                                    |
| --------------------- | ---------------------------------------------------------------------------- |
| `cancelled`           | `Login cancelled`                                                            |
| `model_unavailable`   | `ChatGPT sign-in worked, but GPT-6.2 Sol isn't available for this account.`  |
| `catalog_unavailable` | `Couldn't check ChatGPT's model list. Try again.`                            |
| `port_in_use`         | `Port 1455 is in use. Finish or cancel the other sign-in and try again.`     |
| `not_eligible`        | `Your ChatGPT plan doesn't allow signing in from other apps.`                |
| `plan_usage_declined` | `ChatGPT sign-in needs permission to use your plan. Try again and allow it.` |
| `failed`              | `Login failed.`                                                              |

Other failures carry no `code` and one of `"OAuth authentication failed. Please sign in again."`,
`"Authentication failed. Check your credentials and try again."` or `"Login failed."`.
`model_unavailable` is only for a well-formed model list without the pinned model;
a malformed list, timeout, non-200 or network error is `catalog_unavailable`. The
authorization URL appears only in the `auth.url` event.

After `auth.cancel`, any later resolution or rejection of the same `loginId`
produces no further events.

---

### `auth.changed`

The account state changed: a sign-in completed, an API key was stored, a sign-out,
or an active-provider pick. Carries what `auth.status` returns. Emitted after the
bots moved (their `bot.updated` events come first) and, for a login, after
`auth.completed`. It is not emitted at startup: read `auth.status` on launch and
reconnect.

```json
{
  "type": "event",
  "event": "auth.changed",
  "providers": [
    { "providerId": "anthropic", "type": "oauth", "source": "stored" },
    { "providerId": "openai", "type": null }
  ],
  "activeProvider": "anthropic"
}
```

---

### `connector.signInUrl`

Emitted during `connectors.signIn` when the user must visit a URL to authorise. The
daemon never opens the browser; the app opens it.

```json
{ "type": "event", "event": "connector.signInUrl", "connectorId": "sentry", "url": "https://…" }
```

---

### `connector.updated`

Emitted whenever a connector's status changes (`connector` has the shape of a
`connectors.list` entry).

```json
{
  "type": "event",
  "event": "connector.updated",
  "connector": { "id": "sentry", "name": "Sentry", "status": "connected" }
}
```
