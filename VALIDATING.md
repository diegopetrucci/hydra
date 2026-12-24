# Validating Hydra changes

Use this document as the repository reference for final validation.

## Daemon (`daemon/`)

Before installing or validating, run `npm pkg get engines.node` in `daemon/`.
Check that `node --version` falls within that range. Hydra rejects prereleases.
The Node 26 minimum includes the JSON parser fix for
[CVE-2026-143945](https://nodejs.org/en/blog/vulnerability/december-2026-json-parse-vulnerability).

Dependencies install from the lockfile with `npm ci`, never from a loose install. Full validation runs from `daemon/`:

```sh
npm ci
npm run lint
npm run format:check
npm run typecheck
npm run build
PI_CODING_AGENT_DIR="$(mktemp -d)" npm test
printf '{"id":"1","type":"hello"}\n{"id":"2","type":"bots.list"}\n' | HYDRA_DATA_DIR=$(mktemp -d) node dist/daemon.mjs
```

The last command is the smoke test against the built daemon.

## Lint and formatting

Oxlint keeps its default rules and registers the anti-slop plugin vendored in `daemon/tools/oxlint/anti-slop` (copied unchanged from the-last-harness at `05c2b54`). `complexity` is capped at 70 and `max-lines` at 2000. The enabled anti-slop rules are listed in `daemon/.oxlintrc.json`; the rest stay commented out for deliberate adoption.

`npm run lint` uses `--deny-warnings`, so any warning fails. Do not use inline disable comments; exceptions go only in per-file `overrides` in `.oxlintrc.json`.

Oxfmt uses default settings. `npm run format` fixes formatting and `npm run format:check` enforces it.

## App (`Hydra/`)

Run from `Hydra/`:

```sh
xcodebuild -workspace HydraWorkspace.xcworkspace -scheme Hydra -destination 'platform=macOS' -skipMacroValidation -skipPackagePluginValidation -derivedDataPath /tmp/hydra-build build
xcodebuild -workspace HydraWorkspace.xcworkspace -scheme Hydra -destination 'platform=macOS' -skipMacroValidation -skipPackagePluginValidation -derivedDataPath /tmp/hydra-build test -skip-testing:HydraUITests
cd HydraPackage && swift test
```

To select a patched runtime for these tests, prefix `swift test` with
`HYDRA_NODE=/absolute/path/to/node` and `xcodebuild` with
`TEST_RUNNER_HYDRA_NODE=/absolute/path/to/node`; Xcode does not forward the plain
`HYDRA_NODE` environment variable to its test runners.

Use a `/tmp` derived-data path. Do not run the UI tests: they launch the app with the real bundle ID.

## CI

On pull requests and pushes to `main`, `.github/workflows/ci.yml` runs lint and
formatting on the oldest supported Node version. It runs typecheck, build and
tests on the minimum version of each supported major. After pushing, watch
the checks until green.

## Final validation guidance

The architect puts the exact ordered shell steps in the final-validation `tk` ticket. `test-runner` runs only those steps and reports without editing. Implementation tickets run their own narrow checks.

## Manual checks

See the "Manual checks" list in `AGENTS.md`.

## Node runtime floor

`NODE_FLOORS` in `daemon/src/runtime.ts` defines the minimum versions in ascending
order. When changing a minimum, update `engines.node` in `daemon/package.json`,
refresh the lockfile and update the CI versions. `daemon/test/runtime.test.ts`
checks all three against `NODE_FLOORS`.

The [October 2026 Node security release](https://nodejs.org/en/blog/vulnerability/october-2026-security-releases)
fixes native Brotli decoding (CVE-2026-111497), TLS issues and the
[eMudhra CA compromise](https://emudhra.we-have-a-problem.com/).
Hydra's web tools and model/connector clients make HTTPS requests in the Node
daemon, and updating npm packages or macOS alone does not patch that executable.

The dependency-free `src/main.ts` bootstrap rejects unsupported Node versions
before loading `src/daemon.ts`. The build emits the bootstrap and implementation
separately so dependency imports cannot be hoisted ahead of the check. Keep **all
files in `daemon/dist/`** together when copying a build; `daemon.mjs` remains the
app's entry point. Give web-tools tests an isolated `PI_CODING_AGENT_DIR`, as above.
Build before testing: `test/runtime.test.ts` checks the actual bootstrap with a
missing implementation bundle, unsafe version preloads, and an isolated protocol
smoke test on the current real runtime.

Operator follow-up: install a patched Node on the machine running Hydra, rebuild
the daemon, then fully quit and relaunch Hydra. The existing app process keeps its
old runtime until relaunched. `HYDRA_NODE` (environment or UserDefaults) can select
a patched executable; the Homebrew fallback paths are unchanged. An unsupported
runtime writes an actionable error to stderr (the app's daemon log) and exits with
`78` (`EX_CONFIG`) without accessing Hydra data. The app treats this as a permanent
startup failure: it stops retries and shows an actionable error that remains visible
after pending requests fail and the event stream ends. Ordinary daemon crashes
retain their restart behavior.

The floor assumes the official patched runtime and its default trust configuration.
Operators using system/custom CA stores (`NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE`,
`SSL_CERT_DIR`, `NODE_OPTIONS`, or Node CA flags) must update and verify those
stores separately; do not disable TLS verification.
