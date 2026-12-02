import Foundation

// MARK: - Bot

public struct Bot: Equatable, Identifiable, Sendable {
    public let id: String
    public let name: String
    /// `true` for the data directory's main bot (`BOSSMAN`), which the daemon creates
    /// and no other bot can become.
    public let isPrimary: Bool
    public let instructions: String
    public let model: String
    public let createdAt: Date
    /// `nil` when the bot has no messages yet (daemon sends `""` for a fresh bot).
    public let lastMessagePreview: String?
    /// `nil` when the bot has no messages yet (daemon sends `""` for a fresh bot).
    public let lastMessageAt: Date?

    public init(
        id: String,
        name: String,
        isPrimary: Bool = false,
        instructions: String,
        model: String,
        createdAt: Date,
        lastMessagePreview: String? = nil,
        lastMessageAt: Date? = nil
    ) {
        self.id = id
        self.name = name
        self.isPrimary = isPrimary
        self.instructions = instructions
        self.model = model
        self.createdAt = createdAt
        self.lastMessagePreview = lastMessagePreview
        self.lastMessageAt = lastMessageAt
    }
}

/// Custom `Codable` that maps empty-string `lastMessageAt` / `lastMessagePreview`
/// (emitted by the daemon for brand-new bots) to `nil`.
extension Bot: Codable {
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        name = try c.decode(String.self, forKey: .name)
        // A daemon older than the main bot sends no `primary`: read it as an ordinary bot.
        isPrimary = try c.decodeIfPresent(Bool.self, forKey: .isPrimary) ?? false
        instructions = try c.decode(String.self, forKey: .instructions)
        model = try c.decode(String.self, forKey: .model)
        createdAt = try c.decode(Date.self, forKey: .createdAt)

        // The daemon sends `""` for bots without any messages; treat that as nil.
        let preview = try c.decodeIfPresent(String.self, forKey: .lastMessagePreview)
        lastMessagePreview = (preview?.isEmpty == false) ? preview : nil

        // `lastMessageAt` is `""` for fresh bots; ISO 8601 decoding would fail on "".
        // Try with fractional-seconds first (common from JS Date.toISOString()), then plain.
        let atString = try c.decodeIfPresent(String.self, forKey: .lastMessageAt)
        if let atString, !atString.isEmpty {
            guard let date = Bot.parseISO8601(atString) else {
                throw DecodingError.dataCorruptedError(
                    forKey: .lastMessageAt,
                    in: c,
                    debugDescription: "Invalid ISO 8601 date: \(atString)"
                )
            }
            lastMessageAt = date
        } else {
            lastMessageAt = nil
        }
    }

    /// Parses an ISO 8601 date string, trying fractional-seconds and plain variants.
    private static func parseISO8601(_ string: String) -> Date? {
        let fmtFractional = ISO8601DateFormatter()
        fmtFractional.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        if let date = fmtFractional.date(from: string) { return date }
        let fmtPlain = ISO8601DateFormatter()
        fmtPlain.formatOptions = [.withInternetDateTime]
        return fmtPlain.date(from: string)
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(id, forKey: .id)
        try c.encode(name, forKey: .name)
        try c.encode(isPrimary, forKey: .isPrimary)
        try c.encode(instructions, forKey: .instructions)
        try c.encode(model, forKey: .model)
        try c.encode(createdAt, forKey: .createdAt)
        try c.encodeIfPresent(lastMessagePreview, forKey: .lastMessagePreview)
        if let lastMessageAt {
            try c.encode(ISO8601DateFormatter().string(from: lastMessageAt), forKey: .lastMessageAt)
        }
    }

    private enum CodingKeys: String, CodingKey {
        case id, name, instructions, model, createdAt
        case isPrimary = "primary"
        case lastMessagePreview, lastMessageAt
    }
}

// MARK: - Message

/// One item of a bot's history: something the person typed (`user`), the bot's own
/// answer (`assistant`), or a bot-to-bot item (`bot`).
public struct Message: Equatable, Identifiable, Sendable {
    public let id: String
    public let role: String
    public let text: String
    public let createdAt: Date
    /// Present only on a bot-to-bot item (`role == "bot"`): the ledger's details for it.
    public let botMessage: BotMessage?

    public init(id: String, role: String, text: String, createdAt: Date, botMessage: BotMessage? = nil) {
        self.id = id
        self.role = role
        self.text = text
        self.createdAt = createdAt
        self.botMessage = botMessage
    }
}

/// Custom decoding so an item whose `botMessage` this version cannot read still appears
/// as an ordinary message instead of failing the whole history.
extension Message: Codable {
    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = try container.decode(String.self, forKey: .id)
        role = try container.decode(String.self, forKey: .role)
        text = try container.decode(String.self, forKey: .text)
        createdAt = try container.decode(Date.self, forKey: .createdAt)
        // `decode` throws on an absent key, so the item simply has no bot-to-bot details.
        botMessage = try? container.decode(BotMessage.self, forKey: .botMessage)
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(id, forKey: .id)
        try container.encode(role, forKey: .role)
        try container.encode(text, forKey: .text)
        try container.encode(createdAt, forKey: .createdAt)
        try container.encodeIfPresent(botMessage, forKey: .botMessage)
    }

    private enum CodingKeys: String, CodingKey {
        case id, role, text, createdAt, botMessage
    }
}

// MARK: - Bot-to-bot messages

/// What one bot-to-bot item is: a message this bot sent (`sent`), a request another bot
/// delivered here (`request`), the answer that came back (`reply`), or why there is no
/// reply to relay (`status`).
///
/// A daemon newer than this app may report a kind this version does not know; it is kept
/// as `unknown` rather than failing the whole history.
public enum BotMessageKind: Equatable, Sendable {
    case sent
    case request
    case reply
    case status
    case unknown(String)
}

extension BotMessageKind: Codable {
    public init(from decoder: Decoder) throws {
        switch try decoder.singleValueContainer().decode(String.self) {
        case "sent": self = .sent
        case "request": self = .request
        case "reply": self = .reply
        case "status": self = .status
        case let raw: self = .unknown(raw)
        }
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        try container.encode(rawValue)
    }

    /// The protocol spelling of this kind.
    public var rawValue: String {
        switch self {
        case .sent: "sent"
        case .request: "request"
        case .reply: "reply"
        case .status: "status"
        case .unknown(let raw): raw
        }
    }
}

/// The exchange ledger's details for one bot-to-bot item, alongside the `Message` fields
/// it shares. Every value comes from the ledger, never from reading the delivered text.
public struct BotMessage: Codable, Equatable, Sendable {
    /// The ledger's exchange; it is never reused.
    public let exchangeID: String
    public let kind: BotMessageKind
    /// The other bot's conversation id: the recipient of a send, the sender of a request,
    /// the recipient otherwise.
    public let botID: String
    /// That bot's current name, or the name recorded when it sent if it no longer exists.
    public let botName: String
    /// The durable entry this item renders: for a request or a reply the input entry it
    /// was placed as, and for a send the assistant entry whose `message_bot` call made it,
    /// so it sits after the text the bot wrote before that call. Absent for a status whose
    /// input never reached the transcript, which is placed by its `createdAt` instead.
    public let entryID: String?

    public init(
        exchangeID: String,
        kind: BotMessageKind,
        botID: String,
        botName: String,
        entryID: String? = nil
    ) {
        self.exchangeID = exchangeID
        self.kind = kind
        self.botID = botID
        self.botName = botName
        self.entryID = entryID
    }

    private enum CodingKeys: String, CodingKey {
        case exchangeID = "exchangeId"
        case kind
        case botID = "botId"
        case botName
        case entryID = "entryId"
    }
}

// MARK: - MessageOrigin

/// Who started the run an assistant message belongs to.
///
/// The daemon names the run's trigger: the person's own message, a routine run, a CI
/// wake, the intro, a message another bot delivered (`botRequest`) or another bot's
/// reply or notice arriving here (`botReply`). A value from a newer daemon is kept as
/// `unknown`, and the field is absent entirely when the daemon cannot tell.
public enum MessageOrigin: Equatable, Sendable {
    case person
    case routine
    case ci
    case intro
    case botRequest
    case botReply
    case unknown(String)
}

extension MessageOrigin: Codable {
    public init(from decoder: Decoder) throws {
        switch try decoder.singleValueContainer().decode(String.self) {
        case "person": self = .person
        case "routine": self = .routine
        case "ci": self = .ci
        case "intro": self = .intro
        case "botRequest": self = .botRequest
        case "botReply": self = .botReply
        case let raw: self = .unknown(raw)
        }
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        try container.encode(rawValue)
    }

    /// The protocol spelling of this origin.
    public var rawValue: String {
        switch self {
        case .person: "person"
        case .routine: "routine"
        case .ci: "ci"
        case .intro: "intro"
        case .botRequest: "botRequest"
        case .botReply: "botReply"
        case .unknown(let raw): raw
        }
    }
}

// MARK: - HelloResult

public struct HelloResult: Codable, Equatable, Sendable {
    public let protocolVersion: String
    public let daemonVersion: String
    public let tools: [String]

    public init(protocolVersion: String, daemonVersion: String, tools: [String]) {
        self.protocolVersion = protocolVersion
        self.daemonVersion = daemonVersion
        self.tools = tools
    }
}

// MARK: - ModelDescriptor

public struct ModelDescriptor: Codable, Equatable, Sendable {
    public let provider: String
    public let modelID: String
    public let name: String
    public let `default`: Bool

    public init(provider: String, modelID: String, name: String, default isDefault: Bool) {
        self.provider = provider
        self.modelID = modelID
        self.name = name
        self.default = isDefault
    }

    enum CodingKeys: String, CodingKey {
        case provider
        case modelID = "modelId"
        case name
        case `default`
    }
}

// MARK: - AuthStatusResult

/// The shape of `auth.status` and of the `auth.changed` event.
public struct AuthStatusResult: Codable, Equatable, Sendable {
    public let providers: [ProviderStatus]
    /// The provider the bots run on: `"anthropic"`, `"openai"`, or `nil` when nobody is
    /// signed in. Older daemons omit it.
    public let activeProvider: String?

    public init(providers: [ProviderStatus], activeProvider: String? = nil) {
        self.providers = providers
        self.activeProvider = activeProvider
    }
}

/// The result of `bots.send`. A rejected send names why, so the app can fail just that
/// message and decide on a sign-in sheet; the daemon emits no `bot.error` for it.
public struct SendResult: Codable, Equatable, Sendable, ExpressibleByBooleanLiteral {
    public let accepted: Bool
    /// `"auth_required"` when the bot's provider has no usable credential.
    public let code: String?
    /// The provider that failed, when `code` is `auth_required`.
    public let providerID: String?

    public init(accepted: Bool, code: String? = nil, providerID: String? = nil) {
        self.accepted = accepted
        self.code = code
        self.providerID = providerID
    }

    public init(booleanLiteral value: Bool) {
        self.init(accepted: value)
    }

    enum CodingKeys: String, CodingKey {
        case accepted
        case code
        case providerID = "providerId"
    }
}

/// The result of `auth.logout`.
public struct AuthLogoutResult: Codable, Equatable, Sendable {
    public let loggedOut: Bool
    /// The provider the bots run on after the sign-out; `nil` when nobody is signed in
    /// (or the daemon predates the field).
    public let activeProvider: String?

    public init(loggedOut: Bool, activeProvider: String? = nil) {
        self.loggedOut = loggedOut
        self.activeProvider = activeProvider
    }
}

/// The result of `auth.setActiveProvider`.
public struct SetActiveProviderResult: Codable, Equatable, Sendable {
    public let activeProvider: String?
    /// How many bots were moved to the provider's model.
    public let moved: Int

    public init(activeProvider: String?, moved: Int) {
        self.activeProvider = activeProvider
        self.moved = moved
    }
}

public struct ProviderStatus: Codable, Equatable, Sendable {
    public let providerID: String
    public let type: String?
    public let source: String?

    public init(providerID: String, type: String?, source: String?) {
        self.providerID = providerID
        self.type = type
        self.source = source
    }

    enum CodingKeys: String, CodingKey {
        case providerID = "providerId"
        case type
        case source
    }
}

// MARK: - Connector

public enum ConnectorStatus: String, Codable, Equatable, Sendable {
    case signedOut = "signed_out"
    case connecting
    case connected
    case needsSignIn = "needs_sign_in"
    case error
}

/// An MCP connector as returned by `connectors.list` and `connector.updated`.
public struct Connector: Codable, Equatable, Identifiable, Sendable {
    public let id: String
    public let name: String
    public let status: ConnectorStatus
    /// Short user-facing text; present for `error` and after a failed sign-in.
    public let error: String?

    public init(id: String, name: String, status: ConnectorStatus, error: String? = nil) {
        self.id = id
        self.name = name
        self.status = status
        self.error = error
    }
}

// MARK: - Routine

/// When a run was asked for: at its due time (`scheduled`) or by Run Now (`manual`).
public enum RoutineRunTrigger: String, Codable, Equatable, Sendable {
    case scheduled
    case manual
}

/// Where a run got to.
///
/// A daemon newer than this app may report a status this version does not know; it is
/// kept as `unknown` rather than failing the whole `routines.list` result.
public enum RoutineRunStatus: Equatable, Sendable {
    /// Waiting behind the chat's current turn.
    case queued
    case running
    /// The bot answered. It never claims the work succeeded.
    case replied
    /// The bot posted nothing visible (`NO_REPLY` or no text at all).
    case quiet
    case failed
    /// It never reached the chat: late, busy, withdrawn or interrupted.
    case missed
    case unknown(String)
}

extension RoutineRunStatus: Codable {
    public init(from decoder: Decoder) throws {
        switch try decoder.singleValueContainer().decode(String.self) {
        case "queued": self = .queued
        case "running": self = .running
        case "replied": self = .replied
        case "quiet": self = .quiet
        case "failed": self = .failed
        case "missed": self = .missed
        case let raw: self = .unknown(raw)
        }
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        try container.encode(rawValue)
    }

    /// The protocol spelling of this status.
    public var rawValue: String {
        switch self {
        case .queued: "queued"
        case .running: "running"
        case .replied: "replied"
        case .quiet: "quiet"
        case .failed: "failed"
        case .missed: "missed"
        case .unknown(let raw): raw
        }
    }
}

/// One recorded run of a routine, as listed in `routines.list`.
public struct RoutineRun: Codable, Equatable, Identifiable, Sendable {
    public let id: String
    public let trigger: RoutineRunTrigger
    public let status: RoutineRunStatus
    /// A fixed code saying why a run was missed or failed; never provider text.
    public let reason: String?
    /// The due time of the occurrence, or when a manual run was asked for.
    public let scheduledAt: Date
    /// Present once the run was seen running.
    public let startedAt: Date?
    /// Present once the run settled.
    public let finishedAt: Date?

    public init(
        id: String,
        trigger: RoutineRunTrigger,
        status: RoutineRunStatus,
        reason: String? = nil,
        scheduledAt: Date,
        startedAt: Date? = nil,
        finishedAt: Date? = nil
    ) {
        self.id = id
        self.trigger = trigger
        self.status = status
        self.reason = reason
        self.scheduledAt = scheduledAt
        self.startedAt = startedAt
        self.finishedAt = finishedAt
    }

    /// Custom decoding so a trigger code from a newer daemon reads as a scheduled run
    /// instead of failing the whole list, and an empty `reason` reads as absent.
    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = try container.decode(String.self, forKey: .id)
        trigger = RoutineRunTrigger(rawValue: try container.decode(String.self, forKey: .trigger)) ?? .scheduled
        status = try container.decode(RoutineRunStatus.self, forKey: .status)
        let decodedReason = try container.decodeIfPresent(String.self, forKey: .reason)
        reason = (decodedReason?.isEmpty == false) ? decodedReason : nil
        scheduledAt = try container.decode(Date.self, forKey: .scheduledAt)
        startedAt = try container.decodeIfPresent(Date.self, forKey: .startedAt)
        finishedAt = try container.decodeIfPresent(Date.self, forKey: .finishedAt)
    }
}

/// A named, bot-owned job that runs at set times, as returned by `routines.list`
/// and `routines.setActive`.
public struct Routine: Codable, Equatable, Identifiable, Sendable {
    public let id: String
    public let name: String
    public let instruction: String
    /// The rule in words, e.g. "every 30 minutes". Derived by the daemon, never sent.
    public let whenSummary: String
    /// `true` while the routine is scheduled. `var` so the list's pause switch can write it
    /// through a binding; the daemon's answer always replaces the local value.
    public var active: Bool
    /// A one-off routine that has already fired; it stays listed until deleted.
    public let done: Bool
    /// `nil` when the routine has no future run (paused, or done).
    public let nextAt: Date?
    /// Why the daemon (not the person) paused the routine: `"faulted"` when its runner
    /// stopped after repeated failures. `nil` for any other pause. Unknown codes are
    /// kept as text so a newer daemon never fails the whole list.
    public let pausedReason: String?
    /// Newest last; bounded by the daemon.
    public let runs: [RoutineRun]

    public init(
        id: String,
        name: String,
        instruction: String,
        whenSummary: String,
        active: Bool,
        done: Bool = false,
        nextAt: Date? = nil,
        pausedReason: String? = nil,
        runs: [RoutineRun] = []
    ) {
        self.id = id
        self.name = name
        self.instruction = instruction
        self.whenSummary = whenSummary
        self.active = active
        self.done = done
        self.nextAt = nextAt
        self.pausedReason = pausedReason
        self.runs = runs
    }
}

/// Where a `routines.runNow` input got to. `missed` means it never ran.
public enum RoutineRunNowOutcome: Equatable, Sendable {
    /// Waiting behind the chat's current turn.
    case queued
    case running
    case done
    case missed
    case unknown(String)
}

extension RoutineRunNowOutcome: Codable {
    public init(from decoder: Decoder) throws {
        switch try decoder.singleValueContainer().decode(String.self) {
        case "queued": self = .queued
        case "running": self = .running
        case "done": self = .done
        case "missed": self = .missed
        case let raw: self = .unknown(raw)
        }
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        try container.encode(rawValue)
    }

    public var rawValue: String {
        switch self {
        case .queued: "queued"
        case .running: "running"
        case .done: "done"
        case .missed: "missed"
        case .unknown(let raw): raw
        }
    }
}

/// What `routines.runNow` reports: the run that client run id maps to, and where
/// its input is. It says nothing about what the run achieved; read `Routine.runs`.
public struct RoutineRunNowResult: Codable, Equatable, Sendable {
    public let runID: String
    public let status: RoutineRunNowOutcome

    public init(runID: String, status: RoutineRunNowOutcome) {
        self.runID = runID
        self.status = status
    }

    private enum CodingKeys: String, CodingKey {
        case runID = "runId"
        case status
    }
}

// MARK: - Memory

/// What a memory entry is: how the person likes things (`preference`), a standing
/// rule (`rule`), or a fact about their work (`fact`). This is also the order the
/// daemon lists them in.
public enum MemoryKind: String, Codable, Equatable, Sendable, CaseIterable {
    case preference
    case rule
    case fact
}

/// One memory entry, as `memory.list` reports it and as `<memory>` shows it to the bot.
public struct MemoryEntry: Equatable, Identifiable, Sendable {
    /// Durable per-bot id; it means nothing to another bot, and is never reused.
    public let id: String
    public let kind: MemoryKind
    public let text: String
    /// When the entry was first saved.
    public let savedAt: Date
    /// When its text last changed; equal to `savedAt` until it is updated.
    public let updatedAt: Date

    public init(id: String, kind: MemoryKind, text: String, savedAt: Date, updatedAt: Date) {
        self.id = id
        self.kind = kind
        self.text = text
        self.savedAt = savedAt
        self.updatedAt = updatedAt
    }
}

/// Custom decoding so a kind from a newer daemon reads as an ordinary fact instead
/// of failing the whole list.
extension MemoryEntry: Codable {
    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = try container.decode(String.self, forKey: .id)
        kind = MemoryKind(rawValue: try container.decode(String.self, forKey: .kind)) ?? .fact
        text = try container.decode(String.self, forKey: .text)
        savedAt = try container.decode(Date.self, forKey: .savedAt)
        updatedAt = try container.decode(Date.self, forKey: .updatedAt)
    }
}

/// One of the three fields every one of the person's bots shares, in the protocol's
/// spelling.
public enum AboutYouField: String, Codable, Equatable, Sendable, CaseIterable {
    case name
    case role
    case workingHours
}

/// The shared about-you fields. A field is absent until it is set; setting one replaces it.
public struct AboutYou: Codable, Equatable, Sendable {
    public var name: String?
    public var role: String?
    public var workingHours: String?

    public init(name: String? = nil, role: String? = nil, workingHours: String? = nil) {
        self.name = name
        self.role = role
        self.workingHours = workingHours
    }

    /// `true` when no field is set, so there is nothing to show.
    public var isEmpty: Bool {
        name == nil && role == nil && workingHours == nil
    }

    public subscript(field: AboutYouField) -> String? {
        get {
            switch field {
            case .name: name
            case .role: role
            case .workingHours: workingHours
            }
        }
        set {
            switch field {
            case .name: name = newValue
            case .role: role = newValue
            case .workingHours: workingHours = newValue
            }
        }
    }
}

/// What `memory.list` reports: one bot's memory and the shared fields, with both revisions.
public struct MemoryListResult: Codable, Equatable, Sendable {
    /// Ordered by kind — `preference`, then `rule`, then `fact` — and oldest id first inside a kind.
    public let entries: [MemoryEntry]
    public let aboutYou: AboutYou
    /// This bot's memory revision; only ever increases, so a stale answer can be dropped.
    public let revision: Int
    /// The shared about-you revision; only ever increases.
    public let aboutYouRevision: Int

    public init(entries: [MemoryEntry], aboutYou: AboutYou, revision: Int, aboutYouRevision: Int) {
        self.entries = entries
        self.aboutYou = aboutYou
        self.revision = revision
        self.aboutYouRevision = aboutYouRevision
    }
}

// MARK: - BotActivity

public enum BotActivity: Equatable, Sendable {
    case thinking
    case tool(name: String, label: String)
    case idle
}

// MARK: - ConnectionStatus

/// Emitted by DaemonController when the daemon exits unexpectedly, including
/// permanent startup failures that must not restart.
public enum ConnectionStatus: Equatable, Sendable {
    /// The daemon exited and a restart is in progress. `attempt` starts at 1.
    case restarting(attempt: Int)
    /// The daemon has been successfully restarted and is ready for requests.
    case reconnected
    /// A permanent startup failure. The controller will not restart the daemon.
    case failed(message: String)
}

// MARK: - AuthPromptOption

/// One selectable option in an `auth.prompt` event of kind `"select"`.
public struct AuthPromptOption: Equatable, Codable, Identifiable, Sendable {
    public let id: String
    public let label: String
    public let description: String?

    public init(id: String, label: String, description: String? = nil) {
        self.id = id
        self.label = label
        self.description = description
    }
}

// MARK: - DaemonEvent

public enum DaemonEvent: Equatable, Sendable {
    case botUpdated(Bot)
    /// `origin` is absent when the daemon cannot tell, which the app treats as it did
    /// before the field existed (notify).
    case messageStarted(botID: String, messageID: String, origin: MessageOrigin? = nil)
    case messageDelta(botID: String, messageID: String, text: String, origin: MessageOrigin? = nil)
    case messageCompleted(botID: String, messageID: String, message: Message, origin: MessageOrigin? = nil)
    /// Bot-to-bot items that just joined one bot's chat, oldest first. Each item is the
    /// shape `bots.history` returns, and keeps its `id` for life, so a client adds or
    /// replaces by it. The daemon re-sends the whole list when it catches up after an
    /// overflow, so receiving an item twice is a replace, never a duplicate.
    ///
    /// `resync` is `true` when that whole list is being sent again — a catch-up, not
    /// an item arriving — so a client can treat every item in it as one it may
    /// already have.
    case botMessages(botID: String, messages: [Message], resync: Bool = false)
    case botActivity(botID: String, activity: BotActivity)
    /// `background` is `true` when no person started the failed run (a routine run, a
    /// CI wake, the intro), so the app must not offer Retry on the user's last message.
    ///
    /// `providerID` is set on `auth_required` when the daemon knows which provider the
    /// failed request ran on; it is `nil` when it cannot tell.
    case botError(botID: String, code: String, message: String, background: Bool, providerID: String? = nil)
    case authURL(loginID: String, url: String, instructions: String?)
    case authInfo(loginID: String, message: String)
    case authPrompt(loginID: String, promptID: String, kind: String, message: String, placeholder: String?, options: [AuthPromptOption]?)
    case authCompleted(loginID: String, providerID: String)
    /// `code` is the daemon's optional machine-readable reason (`cancelled`,
    /// `model_unavailable`, `not_eligible`, …); `message` is always user-facing.
    case authFailed(loginID: String, message: String, code: String? = nil)
    /// The account state changed (sign-in, sign-out or an active-provider pick).
    case authChanged(AuthStatusResult)
    case connectorSignInURL(connectorID: String, url: String)
    case connectorUpdated(Connector)
    /// A bot's routines changed (created, updated, paused, resumed, deleted, or a run
    /// recorded or settled). `revision` only ever increases for a bot, so it can drop
    /// a stale `routines.list` response.
    case routinesChanged(botID: String, revision: Int)
    /// One bot's memory changed (an entry saved, updated or forgotten). `revision` only
    /// ever increases for a bot, so it can drop a stale `memory.list` response.
    case memoryChanged(botID: String, revision: Int)
    /// A shared about-you field changed; it belongs to every bot, so no bot id is needed.
    case aboutYouChanged(revision: Int)
    /// Lifecycle events emitted when the daemon exits unexpectedly and is restarted.
    case connectionChanged(ConnectionStatus)
    case unknown(event: String)
}

// MARK: - DaemonError

public struct DaemonError: Error, LocalizedError, Equatable, Sendable {
    public let code: String
    public let message: String

    public init(code: String, message: String) {
        self.code = code
        self.message = message
    }

    public var errorDescription: String? { message }
}
