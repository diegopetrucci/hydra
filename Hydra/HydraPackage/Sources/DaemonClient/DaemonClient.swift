import Dependencies
import DependenciesMacros
import Foundation

// MARK: - DaemonClient

/// A client that communicates with the Hydra daemon process over JSON-lines stdio.
///
/// The live value spawns the daemon process on `connect()`, writes JSON-lines to its
/// stdin, correlates stdout lines to pending requests by `id`, and surfaces
/// unsolicited events through the `events()` stream.
@DependencyClient
public struct DaemonClient: Sendable {
    // MARK: Lifecycle

    /// Starts the daemon process and establishes the stdio connection.
    /// Must be called before any other method.
    public var connect: @Sendable () async throws -> Void

    /// Closes the daemon's stdin gracefully (async; waits up to 5 s then terminates).
    public var disconnect: @Sendable () -> Void

    /// Closes stdin synchronously. Safe to call from any thread, e.g.
    /// `applicationWillTerminate`.  Does not wait for the process to exit.
    public var syncClose: @Sendable () -> Void = {}

    // MARK: Events

    /// Returns the async stream of unsolicited events from the daemon.
    /// The stream is ready once `connect()` completes.
    public var events: @Sendable () -> AsyncStream<DaemonEvent> = { .never }

    // MARK: Commands

    public var hello: @Sendable () async throws -> HelloResult
    public var modelsList: @Sendable () async throws -> [ModelDescriptor]
    public var botsList: @Sendable () async throws -> [Bot]
    public var botsCreate: @Sendable (_ name: String, _ instructions: String, _ model: String?) async throws -> Bot
    public var botsHistory: @Sendable (_ botID: String) async throws -> [Message]
    public var botsSend: @Sendable (_ botID: String, _ text: String, _ clientMessageID: String) async throws -> SendResult
    public var botsStop: @Sendable (_ botID: String) async throws -> Bool
    public var authStatus: @Sendable () async throws -> AuthStatusResult
    public var authLogin: @Sendable (_ providerID: String, _ loginType: String?) async throws -> String
    public var authRespond: @Sendable (_ loginID: String, _ promptID: String, _ value: String) async throws -> Bool
    public var authCancel: @Sendable (_ loginID: String) async throws -> Bool
    public var authLogout: @Sendable (_ providerID: String) async throws -> AuthLogoutResult
    /// Picks which signed-in provider the bots run on.
    public var authSetActiveProvider: @Sendable (_ providerID: String) async throws -> SetActiveProviderResult
    public var connectorsList: @Sendable () async throws -> [Connector]
    public var connectorsSignIn: @Sendable (_ connectorID: String) async throws -> Bool
    public var connectorsSignOut: @Sendable (_ connectorID: String) async throws -> Bool

    // MARK: Routines

    /// One bot's routines, newest run last, each with its recent runs.
    public var routinesList: @Sendable (_ botID: String) async throws -> [Routine]
    /// Pauses (`active: false`) or resumes (`active: true`) a routine; returns it as stored.
    public var routinesSetActive: @Sendable (_ botID: String, _ routineID: String, _ active: Bool) async throws -> Routine
    /// Runs a routine now. `clientRunID` is the durable idempotency key: retrying the same
    /// key never starts a second run, so a fresh one is needed for each tap.
    public var routinesRunNow: @Sendable (_ botID: String, _ routineID: String, _ clientRunID: String) async throws -> RoutineRunNowResult
    /// Deletes a routine and its run history. Idempotent: an unknown id reports `false`.
    public var routinesDelete: @Sendable (_ botID: String, _ routineID: String) async throws -> Bool

    // MARK: Memory

    /// One bot's memory entries plus the shared about-you fields, with both revisions.
    public var memoryList: @Sendable (_ botID: String) async throws -> MemoryListResult
    /// Forgets one of a bot's memory entries. Idempotent: an entry that is already gone
    /// reports `not_found`, and nothing else changes.
    public var memoryForget: @Sendable (_ botID: String, _ entryID: String) async throws -> Bool
    /// Clears one shared about-you field for every one of the person's bots. Idempotent:
    /// a field that is already empty reports `false`, so nothing changed.
    public var aboutYouClear: @Sendable (_ field: AboutYouField) async throws -> Bool
}

// MARK: - DependencyKey

extension DaemonClient: DependencyKey {
    public static var liveValue: Self {
        let controller = DaemonController()
        return DaemonClient(
            connect: { try await controller.connect() },
            disconnect: { controller.disconnect() },
            syncClose: { controller.stdinHandleBox.closeAndClear() },
            events: { controller.eventStream },
            hello: { try await controller.hello() },
            modelsList: { try await controller.modelsList() },
            botsList: { try await controller.botsList() },
            botsCreate: { name, instructions, model in
                try await controller.botsCreate(name: name, instructions: instructions, model: model)
            },
            botsHistory: { botID in try await controller.botsHistory(botID: botID) },
            botsSend: { botID, text, clientMessageID in
                try await controller.botsSend(botID: botID, text: text, clientMessageID: clientMessageID)
            },
            botsStop: { botID in try await controller.botsStop(botID: botID) },
            authStatus: { try await controller.authStatus() },
            authLogin: { providerID, loginType in
                try await controller.authLogin(providerID: providerID, loginType: loginType)
            },
            authRespond: { loginID, promptID, value in
                try await controller.authRespond(loginID: loginID, promptID: promptID, value: value)
            },
            authCancel: { loginID in try await controller.authCancel(loginID: loginID) },
            authLogout: { providerID in try await controller.authLogout(providerID: providerID) },
            authSetActiveProvider: { providerID in
                try await controller.authSetActiveProvider(providerID: providerID)
            },
            connectorsList: { try await controller.connectorsList() },
            connectorsSignIn: { connectorID in try await controller.connectorsSignIn(connectorID: connectorID) },
            connectorsSignOut: { connectorID in try await controller.connectorsSignOut(connectorID: connectorID) },
            routinesList: { botID in try await controller.routinesList(botID: botID) },
            routinesSetActive: { botID, routineID, active in
                try await controller.routinesSetActive(botID: botID, routineID: routineID, active: active)
            },
            routinesRunNow: { botID, routineID, clientRunID in
                try await controller.routinesRunNow(
                    botID: botID,
                    routineID: routineID,
                    clientRunID: clientRunID
                )
            },
            routinesDelete: { botID, routineID in
                try await controller.routinesDelete(botID: botID, routineID: routineID)
            },
            memoryList: { botID in try await controller.memoryList(botID: botID) },
            memoryForget: { botID, entryID in
                try await controller.memoryForget(botID: botID, entryID: entryID)
            },
            aboutYouClear: { field in try await controller.aboutYouClear(field: field) }
        )
    }

    public static var testValue: Self { Self() }

    public static var previewValue: Self {
        var client = Self()
        client.connect = {}
        client.syncClose = {}
        client.events = { AsyncStream { _ in } }
        client.hello = {
            HelloResult(protocolVersion: "1", daemonVersion: "0.1.0", tools: ["web_search"])
        }
        client.botsList = {
            [
                Bot(
                    id: "1",
                    name: "Preview Bot",
                    instructions: "Be helpful.",
                    model: "anthropic/claude-sonnet-5-5",
                    createdAt: Date(timeIntervalSince1970: 1_700_000_000)
                ),
            ]
        }
        client.memoryList = { _ in
            MemoryListResult(
                entries: [
                    MemoryEntry(
                        id: "2",
                        kind: .preference,
                        text: "Use bullet points.",
                        savedAt: Date(timeIntervalSince1970: 1_700_000_000),
                        updatedAt: Date(timeIntervalSince1970: 1_700_000_000)
                    ),
                ],
                aboutYou: AboutYou(name: "Diego", workingHours: "09:00-17:00"),
                revision: 2,
                aboutYouRevision: 4
            )
        }
        client.routinesList = { _ in
            [
                Routine(
                    id: "r1",
                    name: "Morning standup",
                    instruction: "Post the standup reminder with yesterday's merged PRs.",
                    whenSummary: "weekly on Mon, Tue, Wed, Thu, Fri at 09:15",
                    active: true,
                    nextAt: Date(timeIntervalSince1970: 1_700_002_700),
                    runs: [
                        RoutineRun(
                            id: "r-1",
                            trigger: .scheduled,
                            status: .replied,
                            scheduledAt: Date(timeIntervalSince1970: 1_700_000_100),
                            startedAt: Date(timeIntervalSince1970: 1_700_000_102),
                            finishedAt: Date(timeIntervalSince1970: 1_700_000_131)
                        ),
                    ]
                ),
            ]
        }
        return client
    }
}

// MARK: - DependencyValues

extension DependencyValues {
    public var daemonClient: DaemonClient {
        get { self[DaemonClient.self] }
        set { self[DaemonClient.self] = newValue }
    }
}
