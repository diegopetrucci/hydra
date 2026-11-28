import ComposableArchitecture
import DaemonClient
import Foundation
import IdentifiedCollections
import SwiftUI

// MARK: - BotDetailsFeature

/// One bot's details sheet: its routines, its memory, and the detail screen of a single routine.
///
/// The sheet owns its own `routines.list` requests. AppFeature keeps the single daemon-event
/// subscription and forwards `routines.changed`, `memory.changed`, `aboutYou.changed` and
/// reconnects for the bot it shows, so a change made in chat shows up here without a second
/// event stream. Memory is its own child feature (see `MemoryFeature`), so this sheet does
/// not grow another load/action cycle.
@Reducer
public struct BotDetailsFeature {

    // MARK: - State

    @ObservableState
    public struct State: Equatable {
        /// The bot these routines belong to; a routine id means nothing outside it.
        public let botID: String
        public let botName: String
        /// The composer draft when the sheet opened. A pre-fill may only replace it after asking.
        public let draftText: String
        public var routines: IdentifiedArrayOf<Routine> = []
        /// `true` while a `routines.list` request runs. The list stays visible during a refetch.
        public var isLoading: Bool = false
        /// Set when `routines.list` fails.
        public var loadErrorMessage: String?
        /// The newest `routines.changed` revision seen for this bot.
        public var revision: Int = 0
        /// Identifies the newest load; a response carrying an older token is stale and is dropped.
        public var loadToken: Int = 0
        /// Per-routine inline errors from a failed pause, run or delete.
        public var actionErrors: [String: String] = [:]
        /// Routines with a pause/resume request in flight.
        public var settingActiveIDs: Set<String> = []
        /// Routines with a Run Now request in flight.
        public var runNowIDs: Set<String> = []
        /// The idempotency key of a Run Now whose outcome is unknown (the daemon may have
        /// admitted it before the connection dropped); the next tap retries with it.
        public var runNowKeys: [String: String] = [:]
        /// The routine whose delete confirmation is showing.
        public var pendingDeleteID: String?
        /// The composer text waiting on the "replace your draft?" confirmation.
        public var pendingPrefill: String?
        /// The routine pushed onto the detail screen.
        public var selectedRoutineID: String?
        /// The bot's memory below the routines: its own reducer, its own load.
        public var memory: MemoryFeature.State

        /// The chat composer already holds something the user typed.
        public var hasDraft: Bool {
            !draftText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        }

        public var isDeleteConfirmationPresented: Bool { pendingDeleteID != nil }
        public var isReplaceDraftConfirmationPresented: Bool { pendingPrefill != nil }

        public init(botID: String, botName: String, draftText: String = "") {
            self.botID = botID
            self.botName = botName
            self.draftText = draftText
            self.memory = MemoryFeature.State(botID: botID, botName: botName)
        }
    }

    // MARK: - Action

    public enum Action {
        // Lifecycle
        case onAppear
        /// Sent by AppFeature when the daemon reconnects; the list may have changed while it was down.
        case reconnected
        /// Sent by AppFeature for a `routines.changed` event about this bot.
        case routinesChanged(revision: Int)
        /// Sent by AppFeature for a `memory.changed` event about this bot.
        case memoryChanged(revision: Int)
        /// Sent by AppFeature for an `aboutYou.changed` event; it belongs to every bot.
        case aboutYouChanged(revision: Int)
        /// The load failed and the user asked for another try.
        case reloadButtonTapped
        case doneButtonTapped

        // List
        /// The list's pause switches write the whole array back; a change of `active` is a request.
        case routinesUpdated(IdentifiedArrayOf<Routine>)
        case addRoutineButtonTapped
        case routineSelected(String?)

        // Routine detail
        case setActiveButtonTapped(id: String, active: Bool)
        case runNowButtonTapped(id: String)
        case editButtonTapped(id: String)
        case deleteButtonTapped(id: String)
        case deleteConfirmedButtonTapped
        /// The delete dialog's `isPresented` binding: `true` when the user asks to delete,
        /// `false` when it is dismissed. Only the dismissal changes state.
        case deleteConfirmationPresented(Bool)
        case replaceDraftConfirmed
        /// The "replace your draft?" dialog's `isPresented` binding; `false` keeps the draft.
        case replaceDraftConfirmationPresented(Bool)

        // Effects
        case _loaded(token: Int, routines: [Routine])
        case _loadFailed(token: Int, message: String)
        case _setActiveLoaded(Routine)
        case _setActiveFailed(id: String, previousActive: Bool, message: String)
        case _runNowFinished(id: String, result: RoutineRunNowResult)
        case _runNowFailed(id: String, message: String, isDefinitive: Bool)
        case _deleted(id: String)
        case _deleteFailed(id: String, message: String)

        // Delegate
        case delegate(Delegate)

        // Child feature
        case memory(MemoryFeature.Action)

        public enum Delegate: Equatable {
            /// Put this text in the chat composer and close the sheet. The sheet has already
            /// asked before replacing a draft, and nothing is sent.
            case prefillComposer(String)
        }
    }

    // MARK: - Dependencies

    @Dependency(\.daemonClient) var daemonClient
    @Dependency(\.dismiss) var dismiss
    @Dependency(\.uuid) var uuid

    // MARK: - Init

    public init() {}

    // MARK: - Body

    public var body: some Reducer<State, Action> {
        Reduce { state, action in
            reduceCore(into: &state, action: action)
        }
        Scope(state: \.memory, action: \.memory) {
            MemoryFeature()
        }
    }

    // MARK: - Core reducer

    private func reduceCore(into state: inout State, action: Action) -> Effect<Action> {
        switch action {

        // MARK: Lifecycle

        case .onAppear:
            return startLoad(&state)

        case .reconnected:
            state.settingActiveIDs = []
            state.runNowIDs = []
            return .merge(startLoad(&state), .send(.memory(.reconnected)))

        case .routinesChanged(let revision):
            // One change can emit several events; only a newer revision needs another refetch.
            guard revision > state.revision else { return .none }
            state.revision = revision
            return startLoad(&state)

        case .memoryChanged(let revision):
            return .send(.memory(.memoryChanged(revision: revision)))

        case .aboutYouChanged(let revision):
            return .send(.memory(.aboutYouChanged(revision: revision)))

        case .reloadButtonTapped:
            return startLoad(&state)

        case .doneButtonTapped:
            return .run { [dismiss] _ in await dismiss() }

        // MARK: List

        case .routinesUpdated(let updated):
            // The pause switches write the whole array back. Only a flip of `active` is a
            // request to the daemon; everything else in the array is unchanged or stale.
            // A routine with a pause/resume request in flight ignores further flips: its
            // local value is what was already asked for, and the daemon's answer is the
            // only thing that may change it again.
            var accepted = updated
            for id in state.settingActiveIDs {
                guard let current = state.routines[id: id] else { continue }
                accepted[id: id]?.active = current.active
            }
            let previous = state.routines
            state.routines = accepted
            var effects: [Effect<Action>] = []
            for routine in accepted {
                guard let old = previous[id: routine.id], old.active != routine.active else { continue }
                effects.append(
                    requestSetActive(
                        id: routine.id,
                        active: routine.active,
                        previousActive: old.active,
                        into: &state
                    )
                )
            }
            return effects.isEmpty ? .none : .merge(effects)

        case .addRoutineButtonTapped:
            return prefill("Set up a routine to ", into: &state)

        case .routineSelected(let id):
            state.selectedRoutineID = id
            return .none

        // MARK: Routine detail

        case .setActiveButtonTapped(let id, let active):
            guard let routine = state.routines[id: id] else { return .none }
            return requestSetActive(id: id, active: active, previousActive: routine.active, into: &state)

        case .runNowButtonTapped(let id):
            guard state.routines[id: id] != nil, !state.runNowIDs.contains(id) else { return .none }
            // A fresh key for every new run. After a failure with an unknown outcome the daemon
            // dedupes on the key, so the retry reuses it rather than starting a second run.
            let clientRunID = state.runNowKeys[id] ?? uuid().uuidString
            state.runNowKeys[id] = clientRunID
            let botID = state.botID
            let client = daemonClient
            state.runNowIDs.insert(id)
            state.actionErrors[id] = nil
            return .run { send in
                do {
                    let result = try await client.routinesRunNow(botID, id, clientRunID)
                    await send(._runNowFinished(id: id, result: result))
                } catch {
                    await send(
                        ._runNowFailed(
                            id: id,
                            message: Self.message(for: error),
                            isDefinitive: Self.isDefinitiveRejection(error)
                        )
                    )
                }
            }

        case .editButtonTapped(let id):
            guard let routine = state.routines[id: id] else { return .none }
            return prefill("Edit your routine \"\(routine.name)\": ", into: &state)

        case .deleteButtonTapped(let id):
            guard state.routines[id: id] != nil else { return .none }
            state.pendingDeleteID = id
            state.actionErrors[id] = nil
            return .none

        case .deleteConfirmedButtonTapped:
            guard let id = state.pendingDeleteID, state.routines[id: id] != nil else {
                state.pendingDeleteID = nil
                return .none
            }
            state.pendingDeleteID = nil
            let botID = state.botID
            let routineID = id
            let client = daemonClient
            return .run { send in
                do {
                    _ = try await client.routinesDelete(botID, routineID)
                    await send(._deleted(id: routineID))
                } catch {
                    await send(._deleteFailed(id: routineID, message: Self.message(for: error)))
                }
            }

        case .deleteConfirmationPresented(let isPresented):
            if !isPresented { state.pendingDeleteID = nil }
            return .none

        case .replaceDraftConfirmed:
            guard let text = state.pendingPrefill else { return .none }
            state.pendingPrefill = nil
            return .send(.delegate(.prefillComposer(text)))

        case .replaceDraftConfirmationPresented(let isPresented):
            if !isPresented { state.pendingPrefill = nil }
            return .none

        // MARK: Effects

        case ._loaded(let token, let routines):
            // A newer load has started since; this answer may predate a change already shown.
            guard token == state.loadToken else { return .none }
            state.isLoading = false
            state.loadErrorMessage = nil
            // A routine with a pause/resume in flight keeps the value shown for it: the list
            // may predate the tap, and the daemon's answer is what settles it.
            let shown = state.routines
            state.routines = IdentifiedArray(
                uniqueElements: routines.map { routine in
                    var routine = routine
                    if state.settingActiveIDs.contains(routine.id), let current = shown[id: routine.id] {
                        routine.active = current.active
                    }
                    return routine
                }
            )
            return .none

        case ._loadFailed(let token, let message):
            guard token == state.loadToken else { return .none }
            state.isLoading = false
            state.loadErrorMessage = message
            return .none

        case ._setActiveLoaded(let routine):
            state.settingActiveIDs.remove(routine.id)
            state.actionErrors[routine.id] = nil
            state.routines[id: routine.id] = routine
            return .none

        case ._setActiveFailed(let id, let previousActive, let message):
            state.settingActiveIDs.remove(id)
            state.actionErrors[id] = message
            state.routines[id: id]?.active = previousActive
            return .none

        case ._runNowFinished(let id, let result):
            state.runNowIDs.remove(id)
            state.runNowKeys[id] = nil
            // `missed` means the daemon never placed the run; the list has nothing to show.
            if result.status == .missed {
                state.actionErrors[id] = "That run couldn't start. Try Run Now again."
            }
            return .none

        case ._runNowFailed(let id, let message, let isDefinitive):
            state.runNowIDs.remove(id)
            if isDefinitive { state.runNowKeys[id] = nil }
            state.actionErrors[id] = message
            return .none

        case ._deleted(let id):
            state.routines[id: id] = nil
            state.actionErrors[id] = nil
            if state.selectedRoutineID == id { state.selectedRoutineID = nil }
            return startLoad(&state)

        case ._deleteFailed(let id, let message):
            state.actionErrors[id] = message
            return .none

        case .delegate, .memory:
            // Delegate actions are handled by AppFeature; memory actions by the scoped reducer.
            return .none
        }
    }

    // MARK: - Helpers

    /// Requests `routines.list`, tagging the effect so a stale answer can be dropped.
    private func startLoad(_ state: inout State) -> Effect<Action> {
        state.loadToken += 1
        state.isLoading = true
        let token = state.loadToken
        let botID = state.botID
        let client = daemonClient
        return .run { send in
            do {
                let routines = try await client.routinesList(botID)
                await send(._loaded(token: token, routines: routines))
            } catch {
                await send(._loadFailed(token: token, message: Self.message(for: error)))
            }
        }
    }

    /// Sends a pause/resume request; the switch already shows the requested state.
    private func requestSetActive(
        id: String,
        active: Bool,
        previousActive: Bool,
        into state: inout State
    ) -> Effect<Action> {
        guard !state.settingActiveIDs.contains(id) else { return .none }
        state.settingActiveIDs.insert(id)
        state.actionErrors[id] = nil
        let botID = state.botID
        let client = daemonClient
        return .run { send in
            do {
                let routine = try await client.routinesSetActive(botID, id, active)
                await send(._setActiveLoaded(routine))
            } catch {
                await send(._setActiveFailed(id: id, previousActive: previousActive, message: Self.message(for: error)))
            }
        }
    }

    /// Hands a composer pre-fill to AppFeature, or asks first when the composer is not empty.
    private func prefill(_ text: String, into state: inout State) -> Effect<Action> {
        guard !state.hasDraft else {
            state.pendingPrefill = text
            return .none
        }
        return .send(.delegate(.prefillComposer(text)))
    }

    /// Whether the daemon refused the request before admitting it. Only these codes are
    /// known to have started no run; anything else (a dropped connection, an exit, an
    /// `internal_error` after admission) leaves it unknown, so a retry must reuse its key.
    static func isDefinitiveRejection(_ error: Error) -> Bool {
        guard let daemonError = error as? DaemonError else { return false }
        return ["already_queued", "bad_request", "done", "invalid", "limit", "not_found", "unavailable"]
            .contains(daemonError.code)
    }

    /// Friendly text for the error codes the routine commands return; otherwise the daemon's own.
    static func message(for error: Error) -> String {
        guard let daemonError = error as? DaemonError else { return error.localizedDescription }
        switch daemonError.code {
        case "already_queued":
            return "A run is already waiting."
        case "bad_request":
            return "The daemon refused that request."
        case "done":
            return "This routine is finished and won't run again. Create a new one instead."
        case "invalid":
            return "The daemon refused this routine."
        case "limit":
            return "This bot already has as many routines as it can have (5)."
        case "not_found":
            return "This routine no longer exists."
        case "unavailable":
            return "Routines aren't available in this daemon."
        default:
            return daemonError.message
        }
    }
}

// MARK: - BotDetailsFeatureView

public struct BotDetailsFeatureView: View {
    @Bindable var store: StoreOf<BotDetailsFeature>
    /// The scoped memory store. The sheet presents memory's confirmations, because the
    /// memory area itself emits several sections and a dialog needs a single host.
    @Bindable var memory: StoreOf<MemoryFeature>

    public init(store: StoreOf<BotDetailsFeature>) {
        self.store = store
        self.memory = store.scope(state: \.memory, action: \.memory)
    }

    public var body: some View {
        NavigationStack {
            content
                .navigationTitle(store.botName)
                .navigationDestination(item: $store.selectedRoutineID.sending(\.routineSelected)) { routineID in
                    RoutineDetailView(store: store, routineID: routineID)
                }
                .toolbar {
                    ToolbarItem(placement: .confirmationAction) {
                        Button("Done") { store.send(.doneButtonTapped) }
                    }
                }
        }
        .frame(minWidth: 520, minHeight: 440)
        .confirmationDialog(
            "Replace your draft?",
            isPresented: $store.isReplaceDraftConfirmationPresented.sending(\.replaceDraftConfirmationPresented),
            titleVisibility: .visible
        ) {
            Button("Replace Draft") { store.send(.replaceDraftConfirmed) }
            Button("Cancel", role: .cancel) { store.send(.replaceDraftConfirmationPresented(false)) }
        } message: {
            Text("The message you were typing is replaced by the routine prompt and is not sent.")
        }
        .task { onAppear() }
    }

    // MARK: Content

    /// Top to bottom: the routines, the bot's memory, then the fields every bot shares.
    /// Memory emits its own sections, so the sheet reads as one grouped form rather than a
    /// flat list of headers.
    private var content: some View {
        Form {
            RoutinesSectionView(store: store)
            MemorySectionsView(store: memory)
        }
        .formStyle(.grouped)
        .confirmationDialog(
            "Forget this?",
            isPresented: $memory.isForgetConfirmationPresented.sending(\.forgetConfirmationPresented),
            titleVisibility: .visible
        ) {
            Button("Forget", role: .destructive) { memory.send(.forgetConfirmedButtonTapped) }
            Button("Cancel", role: .cancel) { memory.send(.forgetConfirmationPresented(false)) }
        } message: {
            Text(MemoryCopy.forgetMessage(botName: memory.botName))
        }
        .confirmationDialog(
            memory.pendingClearField.map(MemoryCopy.clearTitle(for:)) ?? "Clear this?",
            isPresented: $memory.isClearConfirmationPresented.sending(\.clearConfirmationPresented),
            titleVisibility: .visible
        ) {
            Button("Clear", role: .destructive) { memory.send(.clearConfirmedButtonTapped) }
            Button("Cancel", role: .cancel) { memory.send(.clearConfirmationPresented(false)) }
        } message: {
            Text("All your bots stop using this.")
        }
    }

    // MARK: Actions

    private func onAppear() {
        store.send(.onAppear)
        memory.send(.onAppear)
    }
}

// MARK: - RoutinesSectionView

/// The sheet's routines section.
///
/// The header carries "Add Routine…" so the action sits with the list it adds to and stays
/// small in every state, and the footer says when routines run whether the section has rows,
/// is loading, failed or is empty.
private struct RoutinesSectionView: View {
    @Bindable var store: StoreOf<BotDetailsFeature>

    var body: some View {
        Section {
            routines
        } header: {
            HStack {
                Text("Routines")
                Spacer()
                Button("Add Routine…") { store.send(.addRoutineButtonTapped) }
                    .controlSize(.small)
            }
        } footer: {
            Text("Routines only run while this Mac is awake and Hydra is running.")
        }
    }

    @ViewBuilder
    private var routines: some View {
        if store.routines.isEmpty {
            if store.isLoading {
                ProgressView("Loading routines…")
            } else if let error = store.loadErrorMessage {
                LoadFailureView(message: error) { store.send(.reloadButtonTapped) }
            } else {
                RoutinesEmptyStateView()
            }
        } else {
            ForEach($store.routines.sending(\.routinesUpdated), id: \.id) { $routine in
                RoutineRowView(
                    routine: $routine,
                    isBusy: store.settingActiveIDs.contains(routine.id),
                    errorMessage: store.actionErrors[routine.id]
                ) {
                    store.send(.routineSelected(routine.id))
                }
            }
            // What is on screen stays usable when a refetch fails; the error joins the rows.
            if let error = store.loadErrorMessage {
                LoadFailureView(message: error) { store.send(.reloadButtonTapped) }
            }
        }
    }
}

// MARK: - RoutinesEmptyStateView

private struct RoutinesEmptyStateView: View {
    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text("Ask in chat to set up a routine")
            Text("For example: “check the deploy every 30 minutes”.")
                .font(.callout)
                .foregroundStyle(.secondary)
        }
        .padding(.vertical, 2)
    }
}

// MARK: - LoadFailureView

/// A failed load: the daemon's message and one retry. The routines and the memory sections
/// of the bot details sheet share it so both fail the same way.
struct LoadFailureView: View {
    let message: String
    let retryTapped: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(message)
                .font(.callout)
                .foregroundStyle(.red)
            Button("Try Again", action: retryTapped)
        }
        .padding(.vertical, 2)
    }
}

// MARK: - RoutineRowView

private struct RoutineRowView: View {
    @Binding var routine: Routine
    let isBusy: Bool
    let errorMessage: String?
    let detailsTapped: () -> Void

    var body: some View {
        HStack(alignment: .center, spacing: 12) {
            Button {
                detailsTapped()
            } label: {
                VStack(alignment: .leading, spacing: 2) {
                    Text(routine.name)
                    Text(routine.whenSummary)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                    Text(RoutineCopy.stateLabel(for: routine))
                        .font(.caption)
                        .foregroundStyle(.secondary)
                    // A rejected pause or resume: the switch has moved back, so say why.
                    if let errorMessage {
                        Text(errorMessage)
                            .font(.caption)
                            .foregroundStyle(.red)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .help("Routine details")

            if isBusy {
                ProgressView()
                    .controlSize(.small)
            }

            if !routine.done {
                Toggle(isOn: $routine.active) {
                    Text(routine.active ? "Pause" : "Resume")
                }
                .toggleStyle(.switch)
                .controlSize(.small)
                .labelsHidden()
                // One pause/resume request at a time: the switch shows the state that
                // was asked for until the daemon answers.
                .disabled(isBusy)
                .help(routine.active ? "Pause this routine" : "Resume this routine")
                .accessibilityLabel(routine.active ? "Pause \(routine.name)" : "Resume \(routine.name)")
            }

            // The row opens the routine's screen; the chevron says so.
            Image(systemName: "chevron.right")
                .font(.caption)
                .foregroundStyle(.tertiary)
                .accessibilityHidden(true)
        }
        .padding(.vertical, 2)
    }
}

// MARK: - RoutineDetailView

private struct RoutineDetailView: View {
    @Bindable var store: StoreOf<BotDetailsFeature>
    let routineID: String

    var body: some View {
        Group {
            if let routine = store.routines[id: routineID] {
                content(for: routine)
            } else {
                ContentUnavailableView(
                    "Routine Not Found",
                    systemImage: "calendar.badge.exclamationmark",
                    description: Text("It was deleted. Close this screen to go back.")
                )
            }
        }
        .navigationTitle(store.routines[id: routineID]?.name ?? "Routine")
    }

    private func content(for routine: Routine) -> some View {
        Form {
            Section("Instruction") {
                Text(routine.instruction)
                    .textSelection(.enabled)
            }

            Section("When to run") {
                Text(routine.whenSummary)
                Text(RoutineCopy.stateLabel(for: routine))
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }

            Section("Recent runs") {
                if routine.runs.isEmpty {
                    Text("No runs yet.")
                        .foregroundStyle(.secondary)
                } else {
                    // The daemon lists them newest last; the newest is the one people want first.
                    ForEach(routine.runs.reversed()) { run in
                        RoutineRunRow(run: run)
                    }
                }
            }

            Section {
                if !routine.done {
                    Button(routine.active ? "Pause" : "Resume") {
                        store.send(.setActiveButtonTapped(id: routine.id, active: !routine.active))
                    }
                    .disabled(store.settingActiveIDs.contains(routine.id))
                }
                Button("Run Now") { store.send(.runNowButtonTapped(id: routine.id)) }
                    .disabled(store.runNowIDs.contains(routine.id))
                Button("Edit") { store.send(.editButtonTapped(id: routine.id)) }
                Button("Delete", role: .destructive) { store.send(.deleteButtonTapped(id: routine.id)) }

                if let error = store.actionErrors[routine.id] {
                    Text(error)
                        .font(.caption)
                        .foregroundStyle(.red)
                }
            }
        }
        .formStyle(.grouped)
        .confirmationDialog(
            "Delete “\(routine.name)”?",
            isPresented: $store.isDeleteConfirmationPresented.sending(\.deleteConfirmationPresented),
            titleVisibility: .visible
        ) {
            Button("Delete Routine", role: .destructive) { store.send(.deleteConfirmedButtonTapped) }
            Button("Cancel", role: .cancel) { store.send(.deleteConfirmationPresented(false)) }
        } message: {
            Text("Its run history is deleted too. This can't be undone.")
        }
    }
}

// MARK: - RoutineRunRow

private struct RoutineRunRow: View {
    let run: RoutineRun

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(RoutineCopy.statusLabel(for: run))
                .font(.subheadline)
            Text(RoutineCopy.scheduledLabel(for: run))
                .font(.caption)
                .foregroundStyle(.secondary)
            if let actual = RoutineCopy.actualLabel(for: run) {
                Text(actual)
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
        }
        .padding(.vertical, 2)
    }
}

// MARK: - Previews

#if DEBUG
#Preview("Routines") {
    let scheduledAt = Date(timeIntervalSince1970: 1_700_000_100)
    let routine = Routine(
        id: "r1",
        name: "Morning standup",
        instruction: "Post the standup reminder with yesterday's merged PRs.",
        whenSummary: "weekly on Mon, Tue, Wed, Thu, Fri at 09:15",
        active: true,
        nextAt: Date(timeIntervalSince1970: 1_700_002_700),
        runs: [
            RoutineRun(
                id: "r1-1",
                trigger: .scheduled,
                status: .replied,
                scheduledAt: scheduledAt,
                startedAt: scheduledAt.addingTimeInterval(2),
                finishedAt: scheduledAt.addingTimeInterval(31)
            ),
            RoutineRun(id: "r1-2", trigger: .scheduled, status: .missed, reason: "late", scheduledAt: scheduledAt),
        ]
    )
    var state = BotDetailsFeature.State(botID: "1", botName: "Helper Bot")
    state.routines = [routine]
    return BotDetailsFeatureView(store: Store(initialState: state) { EmptyReducer() })
}

#Preview("Empty") {
    BotDetailsFeatureView(
        store: Store(initialState: BotDetailsFeature.State(botID: "1", botName: "Helper Bot")) {
            BotDetailsFeature()
        }
    )
}
#endif
