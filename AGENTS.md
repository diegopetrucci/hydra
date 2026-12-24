# hydra

## What this is

A personal-trial macOS app for named chat bots, backed by a local Node daemon on `@earendil-works/pi-durable`. The long-term goal is proactive bots (Grok Bot style).

## Layout

```
daemon/                  TypeScript daemon
Hydra/
  HydraWorkspace.xcworkspace
  Hydra.xcodeproj
  HydraPackage/
.agents/skills/          agent skills
```

## Rules

- **Models.** All model and provider setup stays in `daemon/src/models.ts`.
- **Dependency pin.** `@earendil-works/pi-durable`, `pi-ai`, `chord`, `pi-tui` and `pi-mcp` are pinned exactly to `1.7.0`.
- **Protocol.** The daemon's stdout carries protocol lines only; logs go to stderr.
- **Base system prompt.** Every bot receives the identity/tone prompt defined in `daemon/src/system-prompt.ts` (`hydraExtension`), installed before the web-tools extension so it leads the rendered system prompt.
- **Before writing Swift.** Read `.agents/skills/pfw-pfw/SKILL.md`, then the relevant `pfw-*` skills (Swift 6, TCA, Swift Testing).
- **Xcode.** Open the workspace (`HydraWorkspace.xcworkspace`), not the `.xcodeproj`.
- **Commits.** Never commit without the human's approval.

## Apple developer documentation

- `developer.apple.com` pages are rendered with JavaScript, so fetch them as Markdown instead.
- For `/documentation` pages, add `.md` to the URL (https://developer.apple.com/documentation/swiftui/view.md).
- For `/design` and `/tutorials` pages, also insert `/tutorials/data` before the path (https://developer.apple.com/tutorials/data/design/human-interface-guidelines/buttons.md).
- A few tutorial pages, such as overviews, have no Markdown version; for those, use `.json` in place of `.md` (https://developer.apple.com/tutorials/data/tutorials/swiftui.json).
- If none of this work, use the `sosumi` MCP server — `searchAppleDocumentation` when you don't know the path, then `fetchAppleDocumentation` / `fetchAppleVideoTranscript` / `fetchExternalDocumentation`.

## Commands

For full validation, follow `VALIDATING.md`.

### Daemon

All commands run from `daemon/`.

```bash
# Check the supported Node range before installing dependencies
npm pkg get engines.node
node --version

# Install dependencies (once, or after package.json changes)
npm ci

# Type-check
npm run typecheck

# Build before tests (runtime checks exercise the built bootstrap)
npm run build

# Run tests (no network; uses pi-ai faux provider)
PI_CODING_AGENT_DIR="$(mktemp -d)" npm test

# Lint with oxlint (warnings denied)
npm run lint

# Format with oxfmt
npm run format

# Check formatting without writing
npm run format:check

# Build the bundled daemon binary
npm run build
# → dist/daemon.mjs plus the required sibling daemon-impl.mjs implementation
# Portable layout: dist/ with the runtime node_modules next to it (externals are not bundled).

# Run the daemon (reads JSON-lines on stdin, writes JSON-lines on stdout)
# Data dir defaults to ~/Library/Application Support/Hydra/
node dist/daemon.mjs

# Override data dir (useful for testing)
HYDRA_DATA_DIR=/tmp/my-hydra-data node dist/daemon.mjs

# Smoke test
printf '{"id":"1","type":"hello"}\n{"id":"2","type":"bots.list"}\n' \
  | HYDRA_DATA_DIR=$(mktemp -d) node dist/daemon.mjs
```

See `daemon/PROTOCOL.md` for the full JSON-lines protocol reference.

### App

All commands run from `Hydra/`.

```bash
# Build the app (requires Swift 6 / Xcode 26.6+)
xcodebuild -workspace HydraWorkspace.xcworkspace \
  -scheme Hydra \
  -destination 'platform=macOS' \
  -skipMacroValidation \
  -skipPackagePluginValidation \
  build

# Run tests (skips UI tests; also runs DaemonClientTests + AppFeatureTests from the package)
xcodebuild -workspace HydraWorkspace.xcworkspace \
  -scheme Hydra \
  -destination 'platform=macOS' \
  -skipMacroValidation \
  -skipPackagePluginValidation \
  test -skip-testing:HydraUITests

# Run package tests (DaemonClientTests, AppFeatureTests)
cd HydraPackage && swift test
```

> **Signing note**: automatic signing (team L746MNXFYJ). No extra flags needed for local builds.
> **Node path**: resolved from `HYDRA_NODE` env var, then UserDefaults key `HYDRA_NODE`,
> then `/opt/homebrew/bin/node`, then `/usr/local/bin/node`. The daemon enforces
> the Node range in `daemon/package.json`. See `VALIDATING.md` for details.
> **Daemon path**: resolved from `HYDRA_DAEMON` env var, else derived from `#filePath` at
> build time → `<repo>/daemon/dist/daemon.mjs`. Run `npm run build` in `daemon/` first.

## Manual checks

- Sign in with Claude (OAuth) from the sign-in sheet, which offers "Sign in with Claude" and "Continue with ChatGPT" and no API key option.
- **ChatGPT sign-in (sheet)**: While signed out, choose "Continue with ChatGPT" in the sheet and finish the browser login. The sheet closes and new replies come from ChatGPT (gpt-6.2-sol).
- **ChatGPT sign-in (Accounts)**: Open Settings → Accounts and tap Sign In on ChatGPT. The sign-in sheet appears over Settings, and after the login the row shows Signed in.
- **Failed ChatGPT sign-in**: Sign in with an account that isn't eligible (no ChatGPT plan, or without gpt-6.2-sol). The sheet returns to the chooser with an error message and ChatGPT stays signed out. Starting signed out, nothing is signed in; with an existing Claude sign-in, Claude and the active-provider pick stay unchanged. You can try again or pick Claude. Cancelling the browser login instead returns to the chooser with no error.
- **Last sign-in wins**: With no explicit pick, sign in to Claude and then ChatGPT. Accounts shows ChatGPT as active, and the next reply comes from ChatGPT.
- **Switch provider**: With both signed in and a bot with history, pick the other provider under Active provider in Accounts. The next reply comes from it, and the chat continues. The picker is disabled for a provider that isn't signed in.
- **A pick sticks**: Pick Claude, then sign out and back in to ChatGPT (or re-auth it). Claude stays active.
- **Sign-out fallback**: With both signed in, sign out of the active provider. The other becomes active and bots reply from it. Sign out of the last one and the sign-in sheet appears.
- **Env-key row**: Launch with `ANTHROPIC_API_KEY` set. The Claude row says "Signed in with a key from the environment" and its Sign Out is disabled.
- **Settings**: Press ⌘, and choose "Settings…" from the menu bar item. Each opens Settings using the same single daemon, with Accounts as the first tab. It reopens on the pane you last viewed (Accounts on a first run).
- **Close Settings mid-sign-in**: Start a ChatGPT sign-in from Accounts and close Settings before finishing. The sign-in is cancelled; reopening Settings shows ChatGPT Not signed in.
- **OAuth select prompt (Claude only)**: The first Claude OAuth step presents a "Browser login / Copy code login" selection. Tap one of the options; the browser URL should appear next.
- Ask a bot something that needs a web search.
- A notification arrives in Notification Center while the app is in the background (send a message to a bot, switch to another app, wait for the reply).
- **Chat open position and focus**: Open an existing long chat; the newest message is visible without scrolling and the message field is focused (typing goes straight in).
- **Status row**: Send a message in a long chat; your message and the bot status row (avatar, then the status text) show at the bottom straight away, fully visible, and the reply appears above the row without the view jumping. Watch the message, row and reply animate in smoothly, then repeat with Reduce Motion on (fades only).
- **New bot focus**: Create a new bot; after the sheet closes the message field is focused.
- **Notification window raise**: Tap that notification banner; the main window opens or comes to the front and the correct bot is selected.
- Closing the main window keeps the menu bar item visible; "Open Hydra" in the menu bar reopens the window.
- Clicking the Dock icon while the window is closed reopens the window.
- Quit from the menu bar extra terminates the daemon (check that no `node` process lingers after quit).
- **Window close / notification continuity**: Send a bot a message that needs a long reply (e.g. a web search), then close the main window before the reply finishes. The notification must still arrive. Reopen the window from the menu bar item or Dock icon. The reply should be visible and chat should still work.
- **Bot intro (signed in)**: Create a new bot while signed in. Without sending any message, the bot should introduce itself automatically in the chat view within a few seconds.
- **Bot intro (signed out)**: Create a new bot while signed out. The bot is created successfully but no intro message appears and no error is shown.
- **BOSSMAN first run**: On a fresh data directory while signed out, BOSSMAN is listed with no intro. After signing in, it introduces itself and offers the daily check-in.
- **Main bot pinned**: BOSSMAN sits at the top of the sidebar with a small star whatever its last activity, and its chat is the one open at launch.
- **BOSSMAN creates bots**: Ask BOSSMAN for a bot. It proposes one first, creates it only after you confirm, and the new bot introduces itself in its own chat.
- **Another bot sends you to BOSSMAN**: Ask any other bot for a new bot. It points you to BOSSMAN instead of creating one.
- **BOSSMAN describes another bot**: Give a bot a routine, then ask BOSSMAN how that bot works. It gives the bot's instructions in full and each routine's full instruction, and says it can't see the bot's chat or memory.
- **Any bot describes another bot**: Give a bot a routine, then ask a different bot how it works. Every bot gives the same full instructions and routine text BOSSMAN does, and only BOSSMAN is offered create_bot.
- **Bots ask each other**: Ask a bot "ask Release Bot what changed in the deploy". It sends the message straight away, without asking you to confirm, and the other bot answers in its own chat; the answer arrives back in the asking bot's chat.
- **From items in both chats**: After an exchange, the asked bot's chat shows the question as a "From \<asking bot>" row, and the asking bot's chat shows the answer as a "From \<asked bot>" row. Both are outlined, distinct from your own bubbles and from the bot's own replies, and neither shows the internal `[Hydra …]` line.
- **Messaged row**: Ask a bot to ask another ("ask Release Bot what changed in the deploy"). A centred, muted "Messaged \<avatar> \<name>" line appears where the asking bot sent it — after the text it wrote before sending and before what it says next, including while the reply is still streaming — and it is still there, in the same place, after relaunch. Clicking it opens that bot's chat; a row naming a bot you have deleted does nothing.
- **No banner for the asked bot**: With the app in the background and the asking bot's chat open, the asked bot's answer arrives in its own chat with no notification banner for it, but its sidebar row shows the unread dot. The exchange's answer arriving in the asking bot's chat still notifies as before.
- **Quiet recipient still shows the dot**: Ask a bot something the other bot answers with `NO_REPLY` (nothing it can pass on). The asked bot's row shows the unread dot as soon as the question arrives, even though it never says anything, and no banner appears. Reopening the app sends the chat's bot messages again: the row keeps a single unread count, it does not grow.
- **A routine turn can't send**: Ask for a routine that "asks Release Bot what changed". The routine run never sends a message to the other bot — if it tries, the daemon refuses it — and it says it can't and that you can ask yourself.
- **Quiet and expired status lines**: Have a bot ask one that answers `NO_REPLY`, and one whose question the asked bot never got to in time. Each shows as a quiet single-line status row in the asking bot's chat ("… had nothing to add.", "… didn't get to that message in time.") with no bubble.
- **A never-chatted bot uses Notion**: Ask BOSSMAN to ask a bot you have never chatted with for something from your Notion. That bot answers from Notion, its own chat shows BOSSMAN's question as a "From BOSSMAN" row, and BOSSMAN relays the answer back.
- **Check-in routine**: Confirm the check-in BOSSMAN offers. It appears as a routine in its details sheet with a next run time.
- **From now on**: Say "from now on, …" to BOSSMAN. The rule shows up in its memory in the details sheet.
- **One BOSSMAN**: Quit and relaunch the app. Exactly one BOSSMAN is listed.
- **Bot details sheet**: Click the bot name in the chat header. The details sheet opens as one grouped form with a **Routines** section (Add Routine… in its header, and "Ask in chat to set up a routine" when there are none) then a **Memory** section, and says routines only run while the Mac is awake and Hydra is running. The toolbar has only Done.
- **Create routine**: Ask a bot "check the deploy every 5 minutes". The bot asks you to confirm first; after confirming, the routine is listed with "every 5 minutes" and a next run time, and the check-in arrives within about five minutes (with a notification if it isn't the selected chat).
- **Run Now**: Tap a routine in the details sheet and tap Run Now. A new run shows as Waiting for the chat and then Replied (or Nothing to report).
- **Pause and resume**: Use the routine's pause switch in the list and Pause/Resume in its detail screen. Paused shows Paused with no next run; resuming plans the next run from now.
- **Routine pre-fill**: Tap Add Routine… in the Routines header, and Edit on a routine. The sheet closes, the composer is focused with `Set up a routine to ` / `Edit your routine "<name>": `, and nothing is sent. With text already in the composer, the sheet asks before replacing it and keeps the draft if you cancel.
- **Delete routine**: Tap Delete in a routine's detail screen and confirm; the routine and its run history disappear. Cancel once and confirm nothing changed.
- **Routine persistence**: Create a routine, then quit and relaunch the app. The routine is still listed and still fires when it is due.
- **Missed routine**: Put the Mac to sleep across a routine's due time, then wake it. The run is recorded as Missed with a reason ("the Mac was asleep") and no backlog of runs is replayed.
- **Busy chat**: Send a message that needs a long reply just before a routine is due. The run waits for the chat and then runs once; it does not run twice.
- **Routine failing source**: With Swarmia signed out, ask for a routine that needs it. Each run says briefly that it isn't connected instead of staying silent.
- **CI watch**: Ask a CI bot to watch your PRs; a summary of currently failing PRs arrives, and a new failure triggers a warning.
- **Memory saved from chat**: Ask a bot "remember that I like short answers". It says in one line what it saved, and the details sheet lists it under Memory with "Preference · Saved <date>".
- **What do you remember**: Ask a bot "what do you remember?". It answers from its memory rather than re-reading the chat.
- **Forget a memory**: In the details sheet, tap Forget on an entry and confirm; it disappears. Tap Forget on another and Cancel; it stays, and the sheet says nothing changed. Asking the bot to forget something in chat removes it from the sheet too.
- **About you is shared**: Tell one bot your name ("remember that my name is …"). The name shows under "About you · shared by all bots" in that bot's sheet and in another bot's sheet. Clear it in the second sheet and it goes from the first one too.
- **A routine can't save memory**: Ask for a routine that reminds you to "remember the standup notes". The routine run says it can't save memory outside a chat started by you, and no new entry appears in the sheet.
- **Memory persistence**: Add a memory entry, then quit and relaunch the app. The entry is still listed in the details sheet.
- **Memory limit**: Fill a bot's memory to 50 entries and ask for one more. The bot refuses and says memory is full; the sheet still lists 50 entries.
- **Connectors**: Open the sidebar ellipsis menu → "Connectors…" (it opens Settings → Connectors, and the menu has no Sign Out). For each connector (Sentry, Notion), tap Sign In; the browser opens, finish the sign-in, and the row shows Connected. Cancel a pending sign-in once and confirm the row returns to Not connected. Ask a bot to use the connector (e.g. "list my recent Sentry issues"), then tap Sign Out and confirm the row returns to Not connected.
- **Swarmia, Amplitude and Granola**: Open Settings → Connectors; all five rows (Sentry, Notion, Swarmia, Amplitude, Granola) show and the pane doesn't crash. Sign in to Swarmia, Amplitude and Granola, then ask a bot a question that needs each.
- **Connector not connected**: With Swarmia signed out, ask a bot a Swarmia question; it replies briefly that it isn't connected and points to ⋯ → Connectors… (Settings → Connectors).
- **Chat header**: one centred pill with the avatar and the bot name (no repeated name); clicking it opens the bot details sheet.
- **Sidebar row hit area**: Click anywhere in a sidebar row, including the empty space after the name or time; that bot is selected.
- **New bot tip**: Sign in with no bots; a tip points at the + button and the detail view says "No Bots Yet" without mentioning the sidebar. Clicking + (or closing the tip) dismisses it for good. To see it again, launch with `-com.apple.TipKit.ResetDatastore 1`.

## Web tools configuration

The daemon gives every bot three web tools: **web_search** (Exa),
**fetch_content**, and **get_search_content**.

### Data directory

At startup the daemon sets `PI_CODING_AGENT_DIR` to
`<HYDRA_DATA_DIR>/web-access` (mode `0700`) unless the variable is already
set in the environment.

### Exa API key

Without a key, keyless Exa is used (lower rate limits, no neural search).

Two ways to supply a key:

1. **Environment variable** – `EXA_API_KEY=your-key`.
2. **Settings file** –
   `<PI_CODING_AGENT_DIR>/extensions/pi-web-access/settings.json`:
   ```json
   { "exaApiKey": "your-key-here" }
   ```
