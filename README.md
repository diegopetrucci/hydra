# Hydra

A personal macOS app for named chat bots, backed by a local Node daemon built on `pi-durable`. It is a personal project, headed for open source.

## What it does

- **Bots with instructions.** Each bot follows its own instructions, written by you when you create it or by BOSSMAN.
- **BOSSMAN** is your main point of contact. It's pinned at the top, offers a daily check-in, and creates new bots for you after you confirm.
- **Bots talk to each other.** Ask one bot to ask another, and the answer comes back to your chat.
- **Routines** run a bot on a schedule ("check the deploy every 5 minutes") while the Mac is awake and the app is running.
- **CI watch** wakes a bot when a check on one of your PRs starts failing.
- **Memory**: each bot remembers what you tell it, and "About you" is shared by all bots.
- **Sign in with Claude or ChatGPT.** Choose which one the bots use in Settings (⌘,) → Accounts.
- **Connectors**: Sentry, Notion, Swarmia, Amplitude and Granola, managed in Settings → Connectors.
- **Web search**: every bot can search and fetch web pages (a separate capability, not a connector).
- **Notifications** arrive when a reply lands while the app is in the background.

## Run

Requires Node (Homebrew's `/opt/homebrew/bin/node` is found automatically) and Xcode.

```bash
(cd daemon && npm ci && npm run build)
open Hydra/HydraWorkspace.xcworkspace   # run the Hydra scheme
```

## Docs

- `AGENTS.md`: rules, commands and manual checks
- `VALIDATING.md`: full validation
- `daemon/PROTOCOL.md`: the daemon's JSON-lines protocol
