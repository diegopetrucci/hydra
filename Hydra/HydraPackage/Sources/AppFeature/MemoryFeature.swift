import ComposableArchitecture
import DaemonClient
import Foundation
import IdentifiedCollections
import SwiftUI

// MARK: - MemoryFeature

/// One bot's memory, shown in the bot details sheet below its routines.
///
/// The sheet is read-only here apart from Forget and Clear: the bot writes memory in
/// chat. This feature owns its own `memory.list` requests and the shared about-you
/// fields; BotDetailsFeature forwards `memory.changed` for this bot, `aboutYou.changed`
/// (which belongs to every bot) and reconnects, so a change made in chat shows up here
/// without a second event stream.
@Reducer
public struct MemoryFeature {

    // MARK: - State

    @ObservableState
    public struct State: Equatable {
        /// The bot these entries belong to; an entry id means nothing outside it.
        public let botID: String
        /// Named in the Forget confirmation.
        public let botName: String
        /// In the daemon's order: preference, then rule, then fact, oldest first inside a kind.
        public var entries: IdentifiedArrayOf<MemoryEntry> = []
        /// The fields every one of the person's bots shares.
        public var aboutYou: AboutYou = AboutYou()
        /// `true` while a `memory.list` request runs. What is shown stays visible during a refetch.
        public var isLoading: Bool = false
        /// Set when `memory.list` fails.
        public var loadErrorMessage: String?
        /// Per-entry inline errors from a failed Forget.
        public var actionErrors: [String: String] = [:]
        /// Set when clearing a shared field fails.
        public var aboutYouActionError: String?
        /// The newest `memory.changed` revision seen for this bot.
        public var revision: Int = 0
        /// The newest `aboutYou.changed` revision seen.
        public var aboutYouRevision: Int = 0
        /// Identifies the newest load; a response carrying an older token is stale and is dropped.
        public var loadToken: Int = 0
        /// Entries with a Forget request in flight.
        public var forgettingIDs: Set<String> = []
        /// The entry whose Forget confirmation is showing.
        public var pendingForgetID: String?
        /// Shared fields with a Clear request in flight.
        public var clearingFields: Set<AboutYouField> = []
        /// The shared field whose Clear confirmation is showing.
        public var pendingClearField: AboutYouField?

        public var preferences: [MemoryEntry] { entries.filter { $0.kind == .preference } }
        public var rules: [MemoryEntry] { entries.filter { $0.kind == .rule } }
        public var facts: [MemoryEntry] { entries.filter { $0.kind == .fact } }

        public var isForgetConfirmationPresented: Bool { pendingForgetID != nil }
        public var isClearConfirmationPresented: Bool { pendingClearField != nil }

        public init(botID: String, botName: String) {
            self.botID = botID
            self.botName = botName
        }
    }

    // MARK: - Action

    public enum Action {
        // Lifecycle
        case onAppear
        /// Sent by BotDetailsFeature when the daemon reconnects; memory may have changed.
        case reconnected
        /// Sent by BotDetailsFeature for a `memory.changed` event about this bot.
        case memoryChanged(revision: Int)
        /// Sent by BotDetailsFeature for an `aboutYou.changed` event.
        case aboutYouChanged(revision: Int)
        /// The load failed and the user asked for another try.
        case reloadButtonTapped

        // Entries
        case forgetButtonTapped(id: String)
        case forgetConfirmedButtonTapped
        /// The Forget dialog's `isPresented` binding; only the dismissal changes state.
        case forgetConfirmationPresented(Bool)

        // About you
        case clearButtonTapped(AboutYouField)
        case clearConfirmedButtonTapped
        /// The Clear dialog's `isPresented` binding; only the dismissal changes state.
        case clearConfirmationPresented(Bool)

        // Effects
        case _loaded(token: Int, result: MemoryListResult)
        case _loadFailed(token: Int, message: String)
        case _forgotten(id: String)
        case _forgetFailed(id: String, message: String)
        /// `clearedValue` is the text the user cleared, so a newer value is not hidden by this answer.
        case _cleared(AboutYouField, clearedValue: String?)
        case _clearFailed(field: AboutYouField, message: String)
    }

    // MARK: - Dependencies

    @Dependency(\.daemonClient) var daemonClient

    // MARK: - Init

    public init() {}

    // MARK: - Body

    public var body: some Reducer<State, Action> {
        Reduce { state, action in
            reduceCore(into: &state, action: action)
        }
    }

    // MARK: - Core reducer

    private func reduceCore(into state: inout State, action: Action) -> Effect<Action> {
        switch action {

        // MARK: Lifecycle

        case .onAppear:
            return startLoad(&state)

        case .reconnected:
            state.forgettingIDs = []
            state.clearingFields = []
            state.actionErrors = [:]
            state.aboutYouActionError = nil
            return startLoad(&state)

        case .memoryChanged(let revision):
            // One change can emit several events; only a newer revision needs another refetch.
            guard revision > state.revision else { return .none }
            state.revision = revision
            return startLoad(&state)

        case .aboutYouChanged(let revision):
            guard revision > state.aboutYouRevision else { return .none }
            state.aboutYouRevision = revision
            return startLoad(&state)

        case .reloadButtonTapped:
            return startLoad(&state)

        // MARK: Entries

        case .forgetButtonTapped(let id):
            guard state.entries[id: id] != nil, !state.forgettingIDs.contains(id) else { return .none }
            state.pendingForgetID = id
            state.actionErrors[id] = nil
            return .none

        case .forgetConfirmedButtonTapped:
            guard let id = state.pendingForgetID, state.entries[id: id] != nil else {
                state.pendingForgetID = nil
                return .none
            }
            state.pendingForgetID = nil
            let botID = state.botID
            let client = daemonClient
            state.forgettingIDs.insert(id)
            return .run { send in
                do {
                    _ = try await client.memoryForget(botID, id)
                    await send(._forgotten(id: id))
                } catch {
                    // `not_found` means it is already forgotten: nothing to report, just catch up.
                    if (error as? DaemonError)?.code == "not_found" {
                        await send(._forgotten(id: id))
                    } else {
                        await send(._forgetFailed(id: id, message: Self.message(for: error)))
                    }
                }
            }

        case .forgetConfirmationPresented(let isPresented):
            if !isPresented { state.pendingForgetID = nil }
            return .none

        // MARK: About you

        case .clearButtonTapped(let field):
            guard state.aboutYou[field] != nil, !state.clearingFields.contains(field) else { return .none }
            state.pendingClearField = field
            state.aboutYouActionError = nil
            return .none

        case .clearConfirmedButtonTapped:
            guard let field = state.pendingClearField else { return .none }
            state.pendingClearField = nil
            guard !state.clearingFields.contains(field) else { return .none }
            state.clearingFields.insert(field)
            state.aboutYouActionError = nil
            let clearedValue = state.aboutYou[field]
            let client = daemonClient
            return .run { send in
                do {
                    _ = try await client.aboutYouClear(field)
                    await send(._cleared(field, clearedValue: clearedValue))
                } catch {
                    await send(._clearFailed(field: field, message: Self.message(for: error)))
                }
            }

        case .clearConfirmationPresented(let isPresented):
            if !isPresented { state.pendingClearField = nil }
            return .none

        // MARK: Effects

        case ._loaded(let token, let result):
            guard token == state.loadToken else { return .none }
            // A change that landed after this request started has already moved the revision
            // on, so this answer predates it; the refetch it started will bring the newer text.
            guard result.revision >= state.revision,
                  result.aboutYouRevision >= state.aboutYouRevision else { return .none }
            state.isLoading = false
            state.loadErrorMessage = nil
            state.entries = IdentifiedArray(uniqueElements: result.entries)
            state.aboutYou = result.aboutYou
            state.revision = result.revision
            state.aboutYouRevision = result.aboutYouRevision
            return .none

        case ._loadFailed(let token, let message):
            guard token == state.loadToken else { return .none }
            state.isLoading = false
            state.loadErrorMessage = message
            return .none

        case ._forgotten(let id):
            state.forgettingIDs.remove(id)
            state.entries[id: id] = nil
            state.actionErrors[id] = nil
            return startLoad(&state)

        case ._forgetFailed(let id, let message):
            state.forgettingIDs.remove(id)
            state.actionErrors[id] = message
            return .none

        case ._cleared(let field, let clearedValue):
            state.clearingFields.remove(field)
            // Clear can answer after a newer about-you change has already put a fresh value on
            // screen: only the value the user cleared goes, and the reload settles the rest.
            if state.aboutYou[field] == clearedValue { state.aboutYou[field] = nil }
            state.aboutYouActionError = nil
            return startLoad(&state)

        case ._clearFailed(let field, let message):
            state.clearingFields.remove(field)
            state.aboutYouActionError = message
            return .none
        }
    }

    // MARK: - Helpers

    /// Requests `memory.list`, tagging the effect so a stale answer can be dropped.
    private func startLoad(_ state: inout State) -> Effect<Action> {
        state.loadToken += 1
        state.isLoading = true
        let token = state.loadToken
        let botID = state.botID
        let client = daemonClient
        return .run { send in
            do {
                let result = try await client.memoryList(botID)
                await send(._loaded(token: token, result: result))
            } catch {
                await send(._loadFailed(token: token, message: Self.message(for: error)))
            }
        }
    }

    /// Friendly text for the error codes the memory commands return; otherwise the daemon's own.
    static func message(for error: Error) -> String {
        guard let daemonError = error as? DaemonError else { return error.localizedDescription }
        switch daemonError.code {
        case "bad_request":
            return "The daemon refused that request."
        case "not_found":
            return "This bot no longer exists."
        case "unavailable":
            return "Memory isn't available in this daemon."
        default:
            return daemonError.message
        }
    }
}

// MARK: - MemorySectionsView

/// The memory area of the bot details sheet: one Memory section holding every entry, then
/// the shared fields when any is set.
///
/// It emits its own sections so the sheet's form keeps grouped headings. The two
/// confirmations live on the surrounding sheet, which is a single view.
struct MemorySectionsView: View {
    let store: StoreOf<MemoryFeature>

    var body: some View {
        Section {
            entries
        } header: {
            Text("Memory")
        } footer: {
            Text("Ask in chat to remember, change or forget something.")
        }

        // The shared fields are theirs even when this bot remembers nothing of its own.
        if !store.aboutYou.isEmpty {
            aboutYouSection
        }
    }

    // MARK: Entries

    /// Preferences, then rules, then facts: the order the daemon keeps.
    @ViewBuilder
    private var entries: some View {
        if store.entries.isEmpty {
            placeholder
        } else {
            ForEach(store.preferences + store.rules + store.facts) { entry in
                MemoryEntryRowView(
                    entry: entry,
                    isForgetting: store.forgettingIDs.contains(entry.id),
                    errorMessage: store.actionErrors[entry.id]
                ) {
                    store.send(.forgetButtonTapped(id: entry.id))
                }
            }
            // What is on screen stays usable when a refetch fails; the error joins the rows.
            if let error = store.loadErrorMessage {
                LoadFailureView(message: error) { store.send(.reloadButtonTapped) }
            }
        }
    }

    @ViewBuilder
    private var placeholder: some View {
        if store.isLoading {
            ProgressView("Loading memory…")
        } else if let error = store.loadErrorMessage {
            LoadFailureView(message: error) { store.send(.reloadButtonTapped) }
        } else {
            Text("Ask in chat to remember something.")
                .foregroundStyle(.secondary)
        }
    }

    // MARK: About you

    private var aboutYouSection: some View {
        Section {
            ForEach(AboutYouField.allCases, id: \.self) { field in
                if let value = store.aboutYou[field] {
                    AboutYouRowView(field: field, value: value) {
                        store.send(.clearButtonTapped(field))
                    }
                }
            }
            if let error = store.aboutYouActionError {
                Text(error)
                    .font(.caption)
                    .foregroundStyle(.red)
            }
        } header: {
            Text("About you · shared by all bots")
        }
    }
}

// MARK: - MemoryEntryRowView

/// One remembered thing: its text, what kind it is and when it was saved, and Forget.
private struct MemoryEntryRowView: View {
    let entry: MemoryEntry
    let isForgetting: Bool
    let errorMessage: String?
    let forgetTapped: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            HStack(alignment: .firstTextBaseline, spacing: 12) {
                Text(entry.text)
                    .frame(maxWidth: .infinity, alignment: .leading)
                if isForgetting {
                    ProgressView()
                        .controlSize(.small)
                } else {
                    Button("Forget", action: forgetTapped)
                        .controlSize(.small)
                        .help("Forget this")
                }
            }
            Text("\(MemoryCopy.kindLabel(for: entry.kind)) · \(MemoryCopy.dateLabel(for: entry))")
                .font(.caption)
                .foregroundStyle(.secondary)
            if let errorMessage {
                Text(errorMessage)
                    .font(.caption)
                    .foregroundStyle(.red)
            }
        }
        .padding(.vertical, 2)
    }
}

// MARK: - AboutYouRowView

/// One shared field: its label, its value, and Clear.
private struct AboutYouRowView: View {
    let field: AboutYouField
    let value: String
    let clearTapped: () -> Void

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 12) {
            VStack(alignment: .leading, spacing: 2) {
                Text(MemoryCopy.fieldLabel(for: field))
                    .font(.caption)
                    .foregroundStyle(.secondary)
                Text(value)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            Button("Clear", action: clearTapped)
                .controlSize(.small)
                .help("Stop every bot using this")
        }
        .padding(.vertical, 2)
    }
}

// MARK: - Previews

#if DEBUG
#Preview("Memory") {
    var state = MemoryFeature.State(botID: "1", botName: "Helper Bot")
    state.entries = [
        MemoryEntry(
            id: "2",
            kind: .preference,
            text: "Use bullet points.",
            savedAt: Date(timeIntervalSince1970: 1_700_000_000),
            updatedAt: Date(timeIntervalSince1970: 1_700_000_000)
        ),
        MemoryEntry(
            id: "3",
            kind: .rule,
            text: "Never deploy on Fridays.",
            savedAt: Date(timeIntervalSince1970: 1_700_000_100),
            updatedAt: Date(timeIntervalSince1970: 1_700_100_000)
        ),
    ]
    state.aboutYou = AboutYou(name: "Diego", role: "Engineer", workingHours: "09:00-17:00")
    return Form {
        MemorySectionsView(store: Store(initialState: state) { MemoryFeature() })
    }
    .formStyle(.grouped)
    .frame(minWidth: 520, minHeight: 440)
}

#Preview("Memory empty") {
    Form {
        MemorySectionsView(
            store: Store(initialState: MemoryFeature.State(botID: "1", botName: "Helper Bot")) {
                MemoryFeature()
            }
        )
    }
    .formStyle(.grouped)
    .frame(minWidth: 520, minHeight: 440)
}
#endif
