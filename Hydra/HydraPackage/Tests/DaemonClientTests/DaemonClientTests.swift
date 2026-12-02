@testable import DaemonClient
import Foundation
import Testing

// MARK: - DaemonEventLog

/// Thread-safe accumulator for DaemonEvents, used by integration tests that
/// need to wait for specific events without racing against event delivery.
private final class DaemonEventLog: @unchecked Sendable {
    private let lock = NSLock()
    private var events: [DaemonEvent] = []

    func append(_ event: DaemonEvent) {
        lock.withLock { events.append(event) }
    }

    /// Polls every 50 ms until `predicate` matches a collected event or `timeout` elapses.
    /// Returns the first matching event, or `nil` on timeout.
    func waitForFirst(
        timeout: Duration,
        matching predicate: @Sendable (DaemonEvent) -> Bool
    ) async throws -> DaemonEvent? {
        let deadline = ContinuousClock().now.advanced(by: timeout)
        while ContinuousClock().now < deadline {
            if let match = lock.withLock({ events.first(where: predicate) }) { return match }
            try await Task.sleep(for: .milliseconds(50))
        }
        return nil
    }
}

// MARK: - DaemonClientTests

@Suite("DaemonClient")
struct DaemonClientTests {

    // MARK: - LineBuffer framing

    @Suite("LineBuffer framing")
    struct LineBufferTests {

        @Test("partial line yields nothing until newline")
        func partialLine() {
            var buffer = LineBuffer()
            let lines = buffer.append(Data(#"{"id":"1","type":"hell"#.utf8))
            #expect(lines.isEmpty)
        }

        @Test("completing a partial line yields one line")
        func completingPartialLine() {
            var buffer = LineBuffer()
            _ = buffer.append(Data(#"{"id":"1","type":"hell"#.utf8))
            let lines = buffer.append(Data("o\"}\n".utf8))
            #expect(lines.count == 1)
            #expect(lines[0] == Data(#"{"id":"1","type":"hello"}"#.utf8))
        }

        @Test("several lines in one chunk are all returned")
        func severalLinesInOneChunk() {
            var buffer = LineBuffer()
            let lines = buffer.append(Data("line1\nline2\nline3\n".utf8))
            #expect(lines.count == 3)
            #expect(lines[0] == Data("line1".utf8))
            #expect(lines[1] == Data("line2".utf8))
            #expect(lines[2] == Data("line3".utf8))
        }

        @Test("empty lines are discarded")
        func emptyLinesDiscarded() {
            var buffer = LineBuffer()
            let lines = buffer.append(Data("\n\nline\n\n".utf8))
            #expect(lines.count == 1)
            #expect(lines[0] == Data("line".utf8))
        }

        @Test("large line spread across many chunks")
        func largeLineAcrossChunks() {
            var buffer = LineBuffer()
            let json = String(repeating: "x", count: 4096) + "\n"
            var allLines: [Data] = []
            for byte in json.utf8 {
                allLines += buffer.append(Data([byte]))
            }
            #expect(allLines.count == 1)
            #expect(allLines[0].count == 4096)
        }

        @Test("malformed JSON does not crash — buffer still yields the line")
        func malformedJSON() {
            var buffer = LineBuffer()
            let lines = buffer.append(Data("not-json\n".utf8))
            #expect(lines.count == 1)
            #expect(lines[0] == Data("not-json".utf8))
        }

        @Test("reset discards partial line")
        func resetDiscardsPartialLine() {
            var buffer = LineBuffer()
            _ = buffer.append(Data("partial".utf8))
            buffer.reset()
            let lines = buffer.append(Data("fresh\n".utf8))
            #expect(lines.count == 1)
            #expect(lines[0] == Data("fresh".utf8))
        }
    }

    // MARK: - Protocol model decoding

    @Suite("Model decoding")
    struct ModelDecodingTests {

        private let isoDecoder: JSONDecoder = {
            let d = JSONDecoder()
            d.dateDecodingStrategy = .iso8601
            return d
        }()

        @Test("decodes Bot with all fields populated")
        func decodesBotFull() throws {
            let json = """
            {
              "id": "42",
              "name": "My Bot",
              "instructions": "Be concise.",
              "model": "anthropic/claude-sonnet-5-5",
              "createdAt": "2025-01-01T00:00:00.000Z",
              "lastMessagePreview": "Hello!",
              "lastMessageAt": "2025-01-02T00:00:00.000Z"
            }
            """.data(using: .utf8)!
            let bot = try isoDecoder.decode(Bot.self, from: json)
            #expect(bot.id == "42")
            #expect(bot.name == "My Bot")
            #expect(bot.lastMessagePreview == "Hello!")
            #expect(bot.lastMessageAt != nil)
        }

        @Test("decodes fresh Bot with empty-string lastMessageAt and lastMessagePreview as nil")
        func decodesBotEmptyDates() throws {
            // The daemon sends "" for bots.create / bots.list on a brand-new bot.
            let json = """
            {
              "id": "1",
              "name": "New Bot",
              "instructions": "",
              "model": "anthropic/claude-sonnet-5-5",
              "createdAt": "2025-01-01T00:00:00.000Z",
              "lastMessagePreview": "",
              "lastMessageAt": ""
            }
            """.data(using: .utf8)!
            // Must not throw even though "" is not a valid ISO 8601 date.
            let bot = try isoDecoder.decode(Bot.self, from: json)
            #expect(bot.lastMessagePreview == nil, "empty string should decode as nil")
            #expect(bot.lastMessageAt == nil, "empty string should decode as nil")
        }

        @Test("decodes Bot without optional fields (fields absent)")
        func decodesBotNoOptionals() throws {
            let json = """
            {
              "id": "1",
              "name": "Plain Bot",
              "instructions": "",
              "model": "anthropic/claude-sonnet-5-5",
              "createdAt": "2025-01-01T00:00:00.000Z"
            }
            """.data(using: .utf8)!
            let bot = try isoDecoder.decode(Bot.self, from: json)
            #expect(bot.lastMessagePreview == nil)
            #expect(bot.lastMessageAt == nil)
        }

        @Test("decodes the main bot's primary flag, and reads a missing one as false")
        func decodesBotPrimary() throws {
            let json = """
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
                "createdAt": "2025-01-01T00:00:00.000Z"
              },
              {
                "id": "3",
                "name": "Old Daemon Bot",
                "instructions": "",
                "model": "anthropic/claude-sonnet-5-5",
                "createdAt": "2025-01-01T00:00:00.000Z"
              }
            ]
            """.data(using: .utf8)!
            let bots = try isoDecoder.decode([Bot].self, from: json)
            #expect(bots.map(\.isPrimary) == [true, false, false])
            #expect(bots.map(\.name) == ["BOSSMAN", "My Bot", "Old Daemon Bot"])
        }

        @Test("decodes HelloResult")
        func decodesHelloResult() throws {
            let json = """
            {
              "protocolVersion": "1",
              "daemonVersion": "0.1.0",
              "tools": ["web_search", "fetch_content", "get_search_content"]
            }
            """.data(using: .utf8)!
            let result = try isoDecoder.decode(HelloResult.self, from: json)
            #expect(result.protocolVersion == "1")
            #expect(result.tools.count == 3)
        }

        @Test("decodes ModelDescriptor with modelId CodingKey")
        func decodesModelDescriptor() throws {
            let json = """
            {
              "provider": "anthropic",
              "modelId": "claude-sonnet-5-5",
              "name": "Claude Sonnet 5.5",
              "default": true
            }
            """.data(using: .utf8)!
            let desc = try isoDecoder.decode(ModelDescriptor.self, from: json)
            #expect(desc.modelID == "claude-sonnet-5-5")
            #expect(desc.default == true)
        }

        @Test("decodes ProviderStatus with providerId CodingKey")
        func decodesProviderStatus() throws {
            let json = """
            { "providerId": "anthropic", "type": "api_key", "source": "stored" }
            """.data(using: .utf8)!
            let status = try isoDecoder.decode(ProviderStatus.self, from: json)
            #expect(status.providerID == "anthropic")
            #expect(status.type == "api_key")
        }
    }

    // MARK: - Connector decoding

    @Suite("Connector decoding")
    struct ConnectorDecodingTests {

        @Test("decodes connectors.list entries including error and every status")
        func decodesList() throws {
            let json = """
            [
              { "id": "sentry", "name": "Sentry", "status": "connected" },
              { "id": "notion", "name": "Notion", "status": "signed_out", "error": "Sign-in timed out. Try again." },
              { "id": "a", "name": "A", "status": "connecting" },
              { "id": "b", "name": "B", "status": "needs_sign_in" },
              { "id": "c", "name": "C", "status": "error", "error": "Offline" }
            ]
            """.data(using: .utf8)!
            let list = try JSONDecoder().decode([Connector].self, from: json)
            #expect(list.map(\.status) == [.connected, .signedOut, .connecting, .needsSignIn, .error])
            #expect(list[0].error == nil)
            #expect(list[1].error == "Sign-in timed out. Try again.")
        }

        @Test("parses connector.signInUrl and connector.updated events")
        func parsesEvents() async {
            let controller = DaemonController()
            let urlLine = #"{"type":"event","event":"connector.signInUrl","connectorId":"sentry","url":"https://mcp.sentry.dev/a"}"#
            let urlEvent = await controller.parseEvent("connector.signInUrl", data: Data(urlLine.utf8))
            #expect(urlEvent == .connectorSignInURL(connectorID: "sentry", url: "https://mcp.sentry.dev/a"))

            let updLine = #"{"type":"event","event":"connector.updated","connector":{"id":"sentry","name":"Sentry","status":"needs_sign_in"}}"#
            let updEvent = await controller.parseEvent("connector.updated", data: Data(updLine.utf8))
            #expect(updEvent == .connectorUpdated(Connector(id: "sentry", name: "Sentry", status: .needsSignIn)))
        }

        @Test("malformed connector events degrade to unknown")
        func malformedEvent() async {
            let controller = DaemonController()
            let event = await controller.parseEvent("connector.updated", data: Data(#"{"connector":{"id":"x"}}"#.utf8))
            #expect(event == .unknown(event: "connector.updated"))
        }

        @Test("connector requests while disconnected throw")
        func requestsWhileDisconnectedThrow() async {
            let controller = DaemonController()
            await #expect(throws: DaemonError.self) { _ = try await controller.connectorsList() }
            await #expect(throws: DaemonError.self) { _ = try await controller.connectorsSignIn(connectorID: "sentry") }
            await #expect(throws: DaemonError.self) { _ = try await controller.connectorsSignOut(connectorID: "sentry") }
        }
    }

    // MARK: - Write safety

    @Suite("Write safety")
    struct WriteSafetyTests {

        @Test("sendRequest while disconnected throws immediately (no unresumed continuation)")
        func requestWhileDisconnectedThrows() async throws {
            // A controller that was never connected has no stdinHandle.
            let controller = DaemonController()
            await #expect(throws: DaemonError.self) {
                _ = try await controller.hello()
            }
        }

        /// Gap (6): after a process crash the handle is cleared before the backoff sleep,
        /// so new requests throw immediately rather than writing to a broken pipe.
        /// A fresh controller (no stdinHandle) is the observable equivalent of the
        /// post-crash state, since both have stdinHandle == nil.
        @Test("sendRequest during backoff (nil handle) throws not_connected immediately")
        func requestDuringBackoffThrows() async throws {
            let controller = DaemonController()
            // Sequential throws: each request fails without leaving an unresumed continuation.
            do {
                _ = try await controller.hello()
                Issue.record("Expected hello to throw while disconnected")
            } catch is DaemonError {
                // expected
            }
            do {
                _ = try await controller.botsList()
                Issue.record("Expected botsList to throw while disconnected")
            } catch is DaemonError {
                // expected
            }
        }

        @Test("routine requests while disconnected throw")
        func routineRequestsWhileDisconnectedThrow() async {
            let controller = DaemonController()
            await #expect(throws: DaemonError.self) { _ = try await controller.routinesList(botID: "1") }
            await #expect(throws: DaemonError.self) {
                _ = try await controller.routinesSetActive(botID: "1", routineID: "r1", active: false)
            }
            await #expect(throws: DaemonError.self) {
                _ = try await controller.routinesRunNow(botID: "1", routineID: "r1", clientRunID: "c-1")
            }
            await #expect(throws: DaemonError.self) {
                _ = try await controller.routinesDelete(botID: "1", routineID: "r1")
            }
        }

        @Test("memory requests while disconnected throw")
        func memoryRequestsWhileDisconnectedThrow() async {
            let controller = DaemonController()
            await #expect(throws: DaemonError.self) { _ = try await controller.memoryList(botID: "1") }
            await #expect(throws: DaemonError.self) {
                _ = try await controller.memoryForget(botID: "1", entryID: "2")
            }
            await #expect(throws: DaemonError.self) {
                _ = try await controller.aboutYouClear(field: .workingHours)
            }
        }
    }

    // MARK: - Routine decoding

    @Suite("Routine decoding")
    struct RoutineDecodingTests {

        private let isoDecoder: JSONDecoder = {
            let d = JSONDecoder()
            d.dateDecodingStrategy = .iso8601
            return d
        }()

        @Test("decodes a routines.list result with runs, reasons and absent optionals")
        func decodesList() throws {
            let json = """
            {
              "routines": [
                {
                  "id": "r1",
                  "name": "Morning standup",
                  "instruction": "Post the standup reminder.",
                  "whenSummary": "weekly on Mon, Tue, Wed, Thu, Fri at 09:15",
                  "active": true,
                  "done": false,
                  "nextAt": "2026-11-11T09:15:00.000Z",
                  "runs": [
                    {
                      "id": "s-1", "trigger": "scheduled", "status": "replied",
                      "scheduledAt": "2026-11-10T08:15:00.000Z",
                      "startedAt": "2026-11-10T08:15:02.140Z",
                      "finishedAt": "2026-11-10T08:15:31.007Z"
                    },
                    {
                      "id": "m-1", "trigger": "manual", "status": "missed", "reason": "late",
                      "scheduledAt": "2026-11-10T09:00:00.000Z"
                    },
                    {
                      "id": "s-2", "trigger": "scheduled", "status": "failed", "reason": "model_error",
                      "scheduledAt": "2026-11-10T09:15:00.000Z",
                      "startedAt": "2026-11-10T09:15:01.000Z",
                      "finishedAt": "2026-11-10T09:15:04.000Z"
                    },
                    {
                      "id": "s-3", "trigger": "scheduled", "status": "queued",
                      "scheduledAt": "2026-11-10T09:30:00.000Z"
                    }
                  ]
                },
                {
                  "id": "r2", "name": "One-off", "instruction": "Ping once.",
                  "whenSummary": "once at 09:15", "active": false, "done": true,
                  "nextAt": null, "runs": []
                }
              ]
            }
            """.data(using: .utf8)!
            let result = try isoDecoder.decode(RoutinesListResult.self, from: json)

            #expect(result.routines.count == 2)
            let standup = try #require(result.routines.first)
            #expect(standup.id == "r1")
            #expect(standup.active)
            #expect(!standup.done)
            #expect(standup.whenSummary == "weekly on Mon, Tue, Wed, Thu, Fri at 09:15")
            // `nextAt` carries milliseconds; a plain ISO 8601 strategy would reject it.
            #expect(standup.nextAt != nil)
            #expect(standup.nextAt == ISO8601DateFormatter().date(from: "2026-11-11T09:15:00Z"))

            #expect(standup.runs.map(\.status) == [.replied, .missed, .failed, .queued])
            #expect(standup.runs.map(\.trigger) == [.scheduled, .manual, .scheduled, .scheduled])
            #expect(standup.runs[0].reason == nil)
            #expect(standup.runs[1].reason == "late")
            #expect(standup.runs[2].reason == "model_error")
            #expect(standup.runs[1].startedAt == nil, "a missed run was never seen running")
            #expect(standup.runs[0].startedAt != nil)

            let oneOff = result.routines[1]
            #expect(oneOff.done)
            #expect(oneOff.nextAt == nil)
            #expect(oneOff.runs.isEmpty)
        }

        @Test("an unknown run status or trigger degrades instead of failing the list")
        func decodesUnknownCodes() throws {
            let json = """
            {
              "routines": [
                {
                  "id": "r1", "name": "Future", "instruction": "…",
                  "whenSummary": "every 5 minutes", "active": true, "done": false,
                  "nextAt": null,
                  "runs": [
                    {
                      "id": "s-1", "trigger": "webhook", "status": "no_reply", "reason": "",
                      "scheduledAt": "2026-11-10T08:15:00.000Z"
                    }
                  ]
                }
              ]
            }
            """.data(using: .utf8)!
            let result = try isoDecoder.decode(RoutinesListResult.self, from: json)
            let run = try #require(result.routines.first?.runs.first)
            #expect(run.status == .unknown("no_reply"))
            #expect(run.trigger == .scheduled, "a newer trigger code must not fail the whole list")
            #expect(run.reason == nil, "an empty reason reads as absent")
        }

        @Test("decodes a routines.runNow result")
        func decodesRunNowResult() throws {
            let queued = try JSONDecoder().decode(
                RoutineRunNowResult.self,
                from: Data(#"{"runId":"m-1","status":"queued"}"#.utf8)
            )
            #expect(queued.runID == "m-1")
            #expect(queued.status == .queued)

            let future = try JSONDecoder().decode(
                RoutineRunNowResult.self,
                from: Data(#"{"runId":"m-2","status":"throttled"}"#.utf8)
            )
            #expect(future.status == .unknown("throttled"))
        }

        @Test("parses bot.error with and without the background marker")
        func parsesBotError() async {
            let controller = DaemonController()
            let background = #"{"type":"event","event":"bot.error","botId":"2","code":"generation_failed","message":"Generation failed.","background":true}"#
            let marked = await controller.parseEvent("bot.error", data: Data(background.utf8))
            #expect(
                marked == .botError(
                    botID: "2",
                    code: "generation_failed",
                    message: "Generation failed.",
                    background: true
                )
            )

            // An older daemon, or a failure a person started: no flag, so Retry stays.
            let plain = #"{"type":"event","event":"bot.error","botId":"2","code":"generation_failed","message":"Generation failed."}"#
            let unmarked = await controller.parseEvent("bot.error", data: Data(plain.utf8))
            #expect(
                unmarked == .botError(
                    botID: "2",
                    code: "generation_failed",
                    message: "Generation failed.",
                    background: false
                )
            )
        }

        @Test("parses the providerId on bot.error and the code on auth.failed")
        func parsesProviderAndFailureCode() async {
            let controller = DaemonController()
            let error = #"{"type":"event","event":"bot.error","botId":"2","code":"auth_required","message":"ChatGPT sign-in has expired or is missing.","providerId":"openai"}"#
            #expect(
                await controller.parseEvent("bot.error", data: Data(error.utf8))
                    == .botError(
                        botID: "2", code: "auth_required",
                        message: "ChatGPT sign-in has expired or is missing.",
                        background: false, providerID: "openai"
                    )
            )

            let failed = #"{"type":"event","event":"auth.failed","loginId":"l1","message":"Login cancelled","code":"cancelled"}"#
            #expect(
                await controller.parseEvent("auth.failed", data: Data(failed.utf8))
                    == .authFailed(loginID: "l1", message: "Login cancelled", code: "cancelled")
            )
            let plain = #"{"type":"event","event":"auth.failed","loginId":"l1","message":"Login failed."}"#
            #expect(
                await controller.parseEvent("auth.failed", data: Data(plain.utf8))
                    == .authFailed(loginID: "l1", message: "Login failed.", code: nil)
            )
        }

        @Test("parses auth.changed with the active provider and the credential source")
        func parsesAuthChanged() async {
            let controller = DaemonController()
            let json = #"{"type":"event","event":"auth.changed","providers":[{"providerId":"anthropic","type":"api_key","source":"env"},{"providerId":"openai","type":null}],"activeProvider":"anthropic"}"#
            let event = await controller.parseEvent("auth.changed", data: Data(json.utf8))
            #expect(
                event == .authChanged(
                    AuthStatusResult(
                        providers: [
                            ProviderStatus(providerID: "anthropic", type: "api_key", source: "env"),
                            ProviderStatus(providerID: "openai", type: nil, source: nil),
                        ],
                        activeProvider: "anthropic"
                    )
                )
            )
        }

        @Test("decodes both bots.send result shapes")
        func decodesSendResults() throws {
            let accepted = try JSONDecoder().decode(SendResult.self, from: Data(#"{"accepted":true}"#.utf8))
            #expect(accepted == SendResult(accepted: true))
            let rejected = try JSONDecoder().decode(
                SendResult.self,
                from: Data(#"{"accepted":false,"code":"auth_required","providerId":"openai"}"#.utf8)
            )
            #expect(rejected == SendResult(accepted: false, code: "auth_required", providerID: "openai"))
        }

        @Test("decodes auth.status without activeProvider and the logout and pick results")
        func decodesAuthResults() throws {
            let old = try JSONDecoder().decode(
                AuthStatusResult.self,
                from: Data(#"{"providers":[{"providerId":"anthropic","type":null}]}"#.utf8)
            )
            #expect(old.activeProvider == nil)
            let logout = try JSONDecoder().decode(
                AuthLogoutResult.self, from: Data(#"{"loggedOut":true,"activeProvider":"openai"}"#.utf8)
            )
            #expect(logout == AuthLogoutResult(loggedOut: true, activeProvider: "openai"))
            let pick = try JSONDecoder().decode(
                SetActiveProviderResult.self, from: Data(#"{"activeProvider":"openai","moved":4}"#.utf8)
            )
            #expect(pick == SetActiveProviderResult(activeProvider: "openai", moved: 4))
        }

        @Test("parses the routines.changed event")
        func parsesRoutinesChanged() async {
            let controller = DaemonController()
            let line = #"{"type":"event","event":"routines.changed","botId":"2","revision":7}"#
            let event = await controller.parseEvent("routines.changed", data: Data(line.utf8))
            #expect(event == .routinesChanged(botID: "2", revision: 7))

            let malformed = await controller.parseEvent("routines.changed", data: Data(#"{"botId":"2"}"#.utf8))
            #expect(malformed == .unknown(event: "routines.changed"))
        }
    }

    // MARK: - Memory decoding

    @Suite("Memory decoding")
    struct MemoryDecodingTests {

        private let isoDecoder: JSONDecoder = {
            let d = JSONDecoder()
            d.dateDecodingStrategy = .iso8601
            return d
        }()

        @Test("decodes a memory.list result with kinds, revisions and partial about-you")
        func decodesList() throws {
            let json = """
            {
              "entries": [
                {
                  "id": "2", "kind": "preference", "text": "Use bullet points.",
                  "savedAt": "2026-11-13T09:00:00.000Z",
                  "updatedAt": "2026-11-13T09:00:00.000Z"
                },
                {
                  "id": "3", "kind": "rule", "text": "Never deploy on Fridays.",
                  "savedAt": "2026-11-13T09:04:00.000Z",
                  "updatedAt": "2026-11-14T10:30:00.000Z"
                }
              ],
              "aboutYou": { "name": "Diego", "workingHours": "09:00-17:00" },
              "revision": 2,
              "aboutYouRevision": 4
            }
            """.data(using: .utf8)!
            let result = try isoDecoder.decode(MemoryListResult.self, from: json)

            #expect(result.entries.count == 2)
            #expect(result.entries.map(\.kind) == [.preference, .rule])
            #expect(result.entries[0].text == "Use bullet points.")
            // The daemon writes millisecond ISO 8601; a plain strategy would reject it.
            #expect(result.entries[1].updatedAt > result.entries[1].savedAt)
            #expect(result.revision == 2)
            #expect(result.aboutYouRevision == 4)

            #expect(result.aboutYou.name == "Diego")
            #expect(result.aboutYou.role == nil, "an unset field is absent, not empty")
            #expect(result.aboutYou.workingHours == "09:00-17:00")
            #expect(!result.aboutYou.isEmpty)
        }

        @Test("an empty memory with no about-you fields decodes")
        func decodesEmptyList() throws {
            let json = """
            { "entries": [], "aboutYou": {}, "revision": 0, "aboutYouRevision": 0 }
            """.data(using: .utf8)!
            let result = try isoDecoder.decode(MemoryListResult.self, from: json)

            #expect(result.entries.isEmpty)
            #expect(result.aboutYou.isEmpty)
        }

        @Test("a kind from a newer daemon reads as a fact instead of failing the list")
        func decodesUnknownKind() throws {
            let json = """
            {
              "id": "2", "kind": "opinion", "text": "Prefers mornings.",
              "savedAt": "2026-11-13T09:00:00.000Z",
              "updatedAt": "2026-11-13T09:00:00.000Z"
            }
            """.data(using: .utf8)!
            let entry = try isoDecoder.decode(MemoryEntry.self, from: json)
            #expect(entry.kind == .fact)
        }

        @Test("parses the memory.changed and aboutYou.changed events")
        func parsesMemoryEvents() async {
            let controller = DaemonController()

            let memory = #"{"type":"event","event":"memory.changed","botId":"2","revision":7}"#
            let changed = await controller.parseEvent("memory.changed", data: Data(memory.utf8))
            #expect(changed == .memoryChanged(botID: "2", revision: 7))

            let aboutYou = #"{"type":"event","event":"aboutYou.changed","revision":4}"#
            let shared = await controller.parseEvent("aboutYou.changed", data: Data(aboutYou.utf8))
            #expect(shared == .aboutYouChanged(revision: 4))

            let malformed = await controller.parseEvent("memory.changed", data: Data(#"{"botId":"2"}"#.utf8))
            #expect(malformed == .unknown(event: "memory.changed"))
        }
    }

    // MARK: - Bot-to-bot decoding

    @Suite("Bot-to-bot decoding")
    struct BotMessageDecodingTests {

        private let isoDecoder: JSONDecoder = {
            let d = JSONDecoder()
            d.dateDecodingStrategy = .iso8601
            return d
        }()

        /// The daemon writes millisecond ISO 8601; `iso8601` accepts it on this toolchain.
        private let at = ISO8601DateFormatter().date(from: "2026-11-13T09:00:00Z")!

        @Test("bots.history returns bot items beside ordinary messages, with the ledger's details")
        func decodesHistoryItems() throws {
            let json = """
            [
              { "id": "101", "role": "user", "text": "Ask Release Bot.", "createdAt": "2026-11-13T09:00:00.000Z" },
              {
                "id": "exchange-4-request", "role": "bot", "text": "What changed in the deploy?",
                "createdAt": "2026-11-13T09:00:02.000Z",
                "botMessage": {
                  "exchangeId": "4", "kind": "request", "botId": "3", "botName": "Release Bot", "entryId": "103"
                }
              },
              {
                "id": "exchange-4-reply", "role": "bot", "text": "The deploy is green.",
                "createdAt": "2026-11-13T09:00:05.000Z",
                "botMessage": {
                  "exchangeId": "4", "kind": "reply", "botId": "3", "botName": "Release Bot", "entryId": "104"
                }
              },
              {
                "id": "exchange-5-status", "role": "bot", "text": "Release Bot had nothing to add.",
                "createdAt": "2026-11-13T09:00:09.000Z",
                "botMessage": { "exchangeId": "5", "kind": "status", "botId": "3", "botName": "Release Bot" }
              }
            ]
            """.data(using: .utf8)!
            let items = try isoDecoder.decode([Message].self, from: json)

            #expect(items.map(\.role) == ["user", "bot", "bot", "bot"])
            // A plain message carries no bot-to-bot details.
            #expect(items[0].botMessage == nil)
            #expect(items[1].botMessage == BotMessage(
                exchangeID: "4",
                kind: .request,
                botID: "3",
                botName: "Release Bot",
                entryID: "103"
            ))
            #expect(items[2].botMessage?.kind == .reply)
            #expect(items[2].botMessage?.exchangeID == "4")
            // A status whose input never reached the transcript is placed by its time.
            #expect(items[3].botMessage?.kind == .status)
            #expect(items[3].botMessage?.entryID == nil)
            // What the app renders is the body without the daemon's marker line.
            #expect(items[1].text == "What changed in the deploy?")
            #expect(items[1].createdAt == at.addingTimeInterval(2))
        }

        @Test("a send decodes with the entry whose call made it")
        func decodesSentKind() throws {
            let json = """
            {
              "id": "exchange-6-sent", "role": "bot", "text": "What changed in the deploy?",
              "createdAt": "2026-11-13T09:00:02.000Z",
              "botMessage": {
                "exchangeId": "6", "kind": "sent", "botId": "9", "botName": "CI Bot", "entryId": "108"
              }
            }
            """.data(using: .utf8)!
            let item = try isoDecoder.decode(Message.self, from: json)

            #expect(item.botMessage == BotMessage(
                exchangeID: "6",
                kind: .sent,
                botID: "9",
                botName: "CI Bot",
                entryID: "108"
            ))
            #expect(BotMessageKind.sent.rawValue == "sent")
        }

        @Test("a botMessage kind from a newer daemon degrades instead of failing the history")
        func decodesUnknownKind() throws {
            let json = """
            {
              "id": "exchange-6-withdrawal", "role": "bot", "text": "Release Bot withdrew its message.",
              "createdAt": "2026-11-13T09:00:00.000Z",
              "botMessage": {
                "exchangeId": "6", "kind": "withdrawn", "botId": "3", "botName": "Release Bot"
              }
            }
            """.data(using: .utf8)!
            let item = try isoDecoder.decode(Message.self, from: json)

            #expect(item.botMessage?.kind == .unknown("withdrawn"))
            #expect(item.text == "Release Bot withdrew its message.")
        }

        @Test("parses the bot.messages event with the items bots.history returns")
        func parsesBotMessagesEvent() async {
            let controller = DaemonController()
            let json = """
            {
              "type": "event", "event": "bot.messages", "botId": "2",
              "messages": [
                {
                  "id": "exchange-4-reply", "role": "bot", "text": "The deploy is green.",
                  "createdAt": "2026-11-13T09:00:05.000Z",
                  "botMessage": {
                    "exchangeId": "4", "kind": "reply", "botId": "3", "botName": "Release Bot", "entryId": "104"
                  }
                },
                {
                  "id": "exchange-5-status", "role": "bot", "text": "Release Bot was stopped before it answered.",
                  "createdAt": "2026-11-13T09:00:06.000Z",
                  "botMessage": { "exchangeId": "5", "kind": "status", "botId": "3", "botName": "Release Bot" }
                }
              ]
            }
            """.data(using: .utf8)!

            let event = await controller.parseEvent("bot.messages", data: json)
            #expect(event == .botMessages(botID: "2", messages: [
                Message(
                    id: "exchange-4-reply",
                    role: "bot",
                    text: "The deploy is green.",
                    createdAt: at.addingTimeInterval(5),
                    botMessage: BotMessage(
                        exchangeID: "4", kind: .reply, botID: "3", botName: "Release Bot", entryID: "104"
                    )
                ),
                Message(
                    id: "exchange-5-status",
                    role: "bot",
                    text: "Release Bot was stopped before it answered.",
                    createdAt: at.addingTimeInterval(6),
                    botMessage: BotMessage(exchangeID: "5", kind: .status, botID: "3", botName: "Release Bot")
                ),
            ]))
        }

        @Test("a catch-up says it is a catch-up, so an item arriving is never mistaken for one")
        func decodesBotMessagesResync() async {
            let controller = DaemonController()
            let json = """
            {
              "type": "event", "event": "bot.messages", "botId": "2", "resync": true,
              "messages": [
                {
                  "id": "exchange-5-request", "role": "bot", "text": "What changed in the deploy?",
                  "createdAt": "2026-11-13T09:00:04.000Z",
                  "botMessage": { "exchangeId": "5", "kind": "request", "botId": "3", "botName": "Release Bot" }
                }
              ]
            }
            """.data(using: .utf8)!

            let event = await controller.parseEvent("bot.messages", data: json)
            #expect(event == .botMessages(
                botID: "2",
                messages: [
                    Message(
                        id: "exchange-5-request",
                        role: "bot",
                        text: "What changed in the deploy?",
                        createdAt: at.addingTimeInterval(4),
                        botMessage: BotMessage(
                            exchangeID: "5", kind: .request, botID: "3", botName: "Release Bot"
                        )
                    )
                ],
                resync: true
            ))
        }

        @Test("a malformed bot.messages event degrades to unknown")
        func malformedBotMessagesEvent() async {
            let controller = DaemonController()
            let event = await controller.parseEvent("bot.messages", data: Data(#"{"botId":"2"}"#.utf8))
            #expect(event == .unknown(event: "bot.messages"))
        }

        @Test("message events carry who started the run, on every message of it")
        func decodesOrigin() async {
            let controller = DaemonController()

            let started = #"{"type":"event","event":"message.started","botId":"2","messageId":"m-1","origin":"routine"}"#
            let startedEvent = await controller.parseEvent("message.started", data: Data(started.utf8))
            #expect(startedEvent == .messageStarted(botID: "2", messageID: "m-1", origin: .routine))

            let delta = #"{"type":"event","event":"message.delta","botId":"2","messageId":"m-1","text":"Hel","origin":"botRequest"}"#
            let deltaEvent = await controller.parseEvent("message.delta", data: Data(delta.utf8))
            #expect(deltaEvent == .messageDelta(botID: "2", messageID: "m-1", text: "Hel", origin: .botRequest))

            let completed = #"{"type":"event","event":"message.completed","botId":"2","messageId":"m-1","message":{"id":"104","role":"assistant","text":"The deploy is green.","createdAt":"2026-11-13T09:00:05.000Z"},"origin":"botReply"}"#
            let completedEvent = await controller.parseEvent("message.completed", data: Data(completed.utf8))
            #expect(completedEvent == .messageCompleted(
                botID: "2",
                messageID: "m-1",
                message: Message(
                    id: "104",
                    role: "assistant",
                    text: "The deploy is green.",
                    createdAt: at.addingTimeInterval(5)
                ),
                origin: .botReply
            ))
        }

        @Test("an unknown or absent origin does not break decoding")
        func decodesUnknownOrAbsentOrigin() async {
            let controller = DaemonController()

            let unknown = #"{"type":"event","event":"message.started","botId":"2","messageId":"m-2","origin":"webhook"}"#
            let unknownEvent = await controller.parseEvent("message.started", data: Data(unknown.utf8))
            #expect(unknownEvent == .messageStarted(botID: "2", messageID: "m-2", origin: .unknown("webhook")))

            // A daemon that cannot tell leaves the field out: the app then behaves as it
            // did before origins existed. Treating that as `nil`, never as `person`.
            let absent = #"{"type":"event","event":"message.started","botId":"2","messageId":"m-3"}"#
            let absentEvent = await controller.parseEvent("message.started", data: Data(absent.utf8))
            #expect(absentEvent == .messageStarted(botID: "2", messageID: "m-3", origin: nil))
        }
    }

    // MARK: - End-to-end integration (opt-in: requires built daemon)

    @Suite("Integration")
    struct IntegrationTests {

        @Test(
            "connect → hello → bots.create → bots.list → auth.status → disconnect",
            .enabled(if: isIntegrationEnabled())
        )
        func endToEnd() async throws {
            let tmpDir = FileManager.default.temporaryDirectory
                .appendingPathComponent("HydraIntegrationTest-\(UUID().uuidString)")
            try FileManager.default.createDirectory(at: tmpDir, withIntermediateDirectories: true)
            defer { try? FileManager.default.removeItem(at: tmpDir) }

            let controller = DaemonController(overrideEnvironment: [
                "HYDRA_DATA_DIR": tmpDir.path,
            ])
            defer { controller.disconnect() }

            // Connect
            try await controller.connect()

            // hello — verify tools list matches PROTOCOL.md
            let hello = try await controller.hello()
            #expect(hello.protocolVersion == "1")
            #expect(hello.tools.contains("web_search"))
            #expect(hello.tools.contains("fetch_content"))
            #expect(hello.tools.contains("get_search_content"))

            // bots.create — new bot has empty lastMessageAt/Preview (bug 2 regression check)
            let created = try await controller.botsCreate(
                name: "Integration Test Bot",
                instructions: "Say hi.",
                model: nil
            )
            #expect(created.name == "Integration Test Bot")
            #expect(created.lastMessageAt == nil, "fresh bot should have nil lastMessageAt")
            #expect(created.lastMessagePreview == nil, "fresh bot should have nil lastMessagePreview")

            // bots.list — must contain the newly created bot
            let bots = try await controller.botsList()
            #expect(bots.contains(where: { $0.id == created.id }), "bots.list must include new bot")

            // auth.status — just verify it decodes without throwing
            let authStatus = try await controller.authStatus()
            _ = authStatus // suppress unused warning

            // Graceful disconnect — give daemon a moment to exit
            controller.disconnect()
            try await Task.sleep(for: .milliseconds(300))
        }

        /// Gap (7): forces out-of-order delivery by creating a bot first (so bots.list has data
        /// to return), then sending hello and bots.list concurrently. Correct ID-based correlation
        /// is proven by asserting response-specific fields: if hello's response were routed to
        /// botsList or vice versa, the decoders would throw or produce wrong field values.
        @Test(
            "concurrent requests — ID-based correlation routes each response correctly",
            .enabled(if: isIntegrationEnabled())
        )
        func concurrentOutOfOrderResponses() async throws {
            let tmpDir = FileManager.default.temporaryDirectory
                .appendingPathComponent("HydraIntegrationConcurrent-\(UUID().uuidString)")
            try FileManager.default.createDirectory(at: tmpDir, withIntermediateDirectories: true)
            defer { try? FileManager.default.removeItem(at: tmpDir) }

            let controller = DaemonController(overrideEnvironment: [
                "HYDRA_DATA_DIR": tmpDir.path,
            ])
            defer { controller.disconnect() }
            try await controller.connect()

            // Pre-create a bot so bots.list returns a non-empty array.  This ensures the
            // response payloads are structurally different (HelloResult vs [Bot]) and
            // a misrouted response would produce a decoding error.
            let created = try await controller.botsCreate(
                name: "Correlation Test Bot",
                instructions: "Test.",
                model: nil
            )

            // Send hello and bots.list concurrently.  The daemon may respond in any order;
            // the request-ID correlation in DaemonController must route each response to
            // the correct continuation regardless.
            async let helloFuture = controller.hello()
            async let botsFuture = controller.botsList()
            let (hello, bots) = try await (helloFuture, botsFuture)

            // hello response must have decoded as HelloResult (wrong routing would throw
            // or produce a zero-value protocolVersion).
            #expect(hello.protocolVersion == "1",
                    "hello response must be routed to the hello continuation")
            #expect(hello.tools.contains("web_search"),
                    "hello response must carry the tools array")

            // bots.list response must have decoded as [Bot] and contain the pre-created bot.
            #expect(bots.contains(where: { $0.id == created.id }),
                    "bots.list response must be routed to the botsList continuation")

            controller.disconnect()
            try await Task.sleep(for: .milliseconds(200))
        }

        /// Regression test for the bundled OAuth loader.
        ///
        /// Verifies that the built daemon (dist/daemon.mjs) emits an auth.prompt
        /// event with kind "select" immediately after auth.login (before any network
        /// call), then emits auth.failed "Login cancelled" after auth.cancel.
        ///
        /// The test never answers the select prompt and never touches the network.
        @Test(
            "oauth login → select prompt → cancel → auth.failed (bundled OAuth loader regression)",
            .enabled(if: isIntegrationEnabled())
        )
        func oauthLoginSelectPromptThenCancel() async throws {
            let tmpDir = FileManager.default.temporaryDirectory
                .appendingPathComponent("HydraOAuthTest-\(UUID().uuidString)")
            try FileManager.default.createDirectory(at: tmpDir, withIntermediateDirectories: true)
            defer { try? FileManager.default.removeItem(at: tmpDir) }

            let controller = DaemonController(overrideEnvironment: [
                "HYDRA_DATA_DIR": tmpDir.path,
            ])
            defer { controller.disconnect() }
            try await controller.connect()

            // Drain the event stream into a thread-safe log using a persistent
            // background task. This is the sole consumer of controller.eventStream;
            // the test reads from the log without iterating the stream directly.
            let log = DaemonEventLog()
            let collectTask = Task {
                for await event in controller.eventStream {
                    log.append(event)
                }
            }
            defer { collectTask.cancel() }

            // Initiate OAuth login. The daemon emits auth.prompt(kind:"select")
            // before starting any network call or callback server, so this test
            // is entirely offline regardless of environment.
            let loginID = try await controller.authLogin(providerID: "anthropic", loginType: "oauth")

            // Wait up to 10 s for the select prompt.
            let selectEvent = try await log.waitForFirst(timeout: .seconds(10)) {
                if case .authPrompt(_, _, let kind, _, _, _) = $0, kind == "select" { return true }
                return false
            }
            guard let selectEvent else {
                Issue.record("Timed out waiting for auth.prompt(kind:select) — OAuth loader may not be registered in the bundle")
                return
            }
            guard case .authPrompt(let promptLoginID, _, "select", _, _, let options) = selectEvent else {
                Issue.record("Expected authPrompt(select) but got: \(selectEvent)")
                return
            }
            #expect(promptLoginID == loginID)
            let optionIDs = (options ?? []).map(\.id)
            #expect(optionIDs.contains("browser"),
                    "Expected 'browser' option in select prompt; got \(optionIDs)")
            #expect(optionIDs.contains("copy_code"),
                    "Expected 'copy_code' option in select prompt; got \(optionIDs)")

            // Cancel the login — no prompt was answered, no network was used.
            _ = try await controller.authCancel(loginID: loginID)

            // Wait up to 5 s for auth.failed "Login cancelled".
            let failedEvent = try await log.waitForFirst(timeout: .seconds(5)) {
                if case .authFailed = $0 { return true }
                return false
            }
            guard let failedEvent,
                  case .authFailed(let failedLoginID, let message, _) = failedEvent else {
                Issue.record("Timed out waiting for auth.failed after authCancel")
                return
            }
            #expect(failedLoginID == loginID)
            #expect(message == "Login cancelled")

            controller.disconnect()
            try await Task.sleep(for: .milliseconds(300))
        }

        /// Returns `true` only when both node and the built daemon script exist.
        private static func isIntegrationEnabled() -> Bool {
            let nodeExists = ["/opt/homebrew/bin/node", "/usr/local/bin/node"]
                .contains { FileManager.default.fileExists(atPath: $0) }
            // #filePath: …/hydra/Hydra/HydraPackage/Tests/DaemonClientTests/DaemonClientTests.swift
            let daemonPath = URL(fileURLWithPath: #filePath)
                .deletingLastPathComponent() // DaemonClientTests/ (dir)
                .deletingLastPathComponent() // Tests/
                .deletingLastPathComponent() // HydraPackage/
                .deletingLastPathComponent() // Hydra/
                .deletingLastPathComponent() // repo root (hydra/)
                .appendingPathComponent("daemon/dist/daemon.mjs")
                .path
            return nodeExists && FileManager.default.fileExists(atPath: daemonPath)
        }
    }
}
