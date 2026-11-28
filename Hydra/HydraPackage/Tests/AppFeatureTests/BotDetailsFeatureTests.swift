@testable import AppFeature
import ComposableArchitecture
import DaemonClient
import Foundation
import Testing

// MARK: - BotDetailsFeatureTests

@Suite("BotDetailsFeature")
@MainActor
struct BotDetailsFeatureTests {

    // MARK: - Fixtures

    private let standup = Routine(
        id: "r1",
        name: "Morning standup",
        instruction: "Post the standup reminder.",
        whenSummary: "every 30 minutes",
        active: true,
        nextAt: Date(timeIntervalSince1970: 1_700_002_700),
        runs: [
            RoutineRun(
                id: "r1-1",
                trigger: .scheduled,
                status: .replied,
                scheduledAt: Date(timeIntervalSince1970: 1_700_000_100)
            ),
        ]
    )

    private let deploy = Routine(
        id: "r2",
        name: "Deploy check",
        instruction: "Check the deploy.",
        whenSummary: "every 5 minutes",
        active: false
    )

    private let emptyMemory = MemoryListResult(
        entries: [],
        aboutYou: AboutYou(),
        revision: 0,
        aboutYouRevision: 0
    )

    private func state(
        _ routines: [Routine] = [],
        draftText: String = "",
        isLoading: Bool = false,
        loadToken: Int = 0,
        revision: Int = 0
    ) -> BotDetailsFeature.State {
        var state = BotDetailsFeature.State(botID: "1", botName: "Helper", draftText: draftText)
        state.routines = IdentifiedArray(uniqueElements: routines)
        state.isLoading = isLoading
        state.loadToken = loadToken
        state.revision = revision
        return state
    }

    // MARK: - Loading

    @Test("onAppear loads the bot's routines")
    func onAppearLoads() async {
        let store = TestStore(initialState: state()) {
            BotDetailsFeature()
        } withDependencies: { [standup] in
            $0.daemonClient.routinesList = { _ in [standup] }
        }

        await store.send(.onAppear) {
            $0.isLoading = true
            $0.loadToken = 1
        }
        await store.receive(\._loaded) {
            $0.isLoading = false
            $0.routines = [self.standup]
        }
    }

    @Test("a load failure shows the daemon's message and keeps the list")
    func loadFailure() async {
        let store = TestStore(initialState: state([standup])) {
            BotDetailsFeature()
        } withDependencies: {
            $0.daemonClient.routinesList = { _ in
                throw DaemonError(code: "unavailable", message: "Routines are not available.")
            }
        }

        await store.send(.onAppear) {
            $0.isLoading = true
            $0.loadToken = 1
        }
        await store.receive(\._loadFailed) {
            $0.isLoading = false
            $0.loadErrorMessage = "Routines aren't available in this daemon."
        }
    }

    @Test("routines.changed refetches the list")
    func routinesChangedRefetches() async {
        let store = TestStore(initialState: state([standup])) {
            BotDetailsFeature()
        } withDependencies: { [standup, deploy] in
            $0.daemonClient.routinesList = { _ in [standup, deploy] }
        }

        await store.send(.routinesChanged(revision: 4)) {
            $0.revision = 4
            $0.isLoading = true
            $0.loadToken = 1
        }
        await store.receive(\._loaded) {
            $0.isLoading = false
            $0.routines = [self.standup, self.deploy]
        }
    }

    @Test("a repeated routines.changed revision does not refetch")
    func duplicateRoutinesChangedIgnored() async {
        let store = TestStore(initialState: state([standup], revision: 4)) {
            BotDetailsFeature()
        } withDependencies: {
            $0.daemonClient.routinesList = { _ in
                Issue.record("a revision already seen must not refetch")
                return []
            }
        }

        await store.send(.routinesChanged(revision: 4))  // no state change
    }

    @Test("a response for an older load is ignored")
    func staleResponseIgnored() async {
        // Two loads have started (token 2 is the newest); the first answer may predate a change.
        let store = TestStore(initialState: state([standup], isLoading: true, loadToken: 2, revision: 5)) {
            BotDetailsFeature()
        }

        await store.send(._loaded(token: 1, routines: [deploy]))  // no state change

        await store.send(._loaded(token: 2, routines: [deploy])) {
            $0.isLoading = false
            $0.routines = [self.deploy]
        }
    }

    @Test("a routine list answer keeps the switch value of a routine with a pause pending")
    func loadedKeepsPendingSwitchValue() async {
        var paused = standup
        paused.active = false
        var initialState = state([paused], isLoading: true, loadToken: 1)
        initialState.settingActiveIDs = ["r1"]
        let store = TestStore(initialState: initialState) {
            BotDetailsFeature()
        }

        // The list was requested before the tap, so it still says active.
        await store.send(._loaded(token: 1, routines: [standup, deploy])) {
            $0.isLoading = false
            $0.routines = [paused, self.deploy]
        }
    }

    @Test("reconnecting refetches and clears requests that were in flight")
    func reconnectedRefetches() async {
        var initialState = state([standup])
        initialState.settingActiveIDs = ["r1"]
        initialState.runNowIDs = ["r1"]
        initialState.actionErrors = ["r1": "Something went wrong."]

        let store = TestStore(initialState: initialState) {
            BotDetailsFeature()
        } withDependencies: { [standup, emptyMemory] in
            $0.daemonClient.routinesList = { _ in [standup] }
            $0.daemonClient.memoryList = { _ in emptyMemory }
        }

        await store.send(.reconnected) {
            $0.settingActiveIDs = []
            $0.runNowIDs = []
            $0.isLoading = true
            $0.loadToken = 1
        }
        // The routines refetch and the memory refetch are independent effects; assert the
        // settled state rather than the order their answers arrive in.
        store.exhaustivity = .off
        await store.finish()
        await store.skipReceivedActions()
        #expect(!store.state.isLoading)
        #expect(store.state.routines == [standup])
        #expect(!store.state.memory.isLoading)
    }

    // MARK: - Memory routing

    @Test("a memory.changed event reloads this bot's memory")
    func memoryChangedReloads() async {
        let listed = LockIsolated<[String]>([])
        let store = TestStore(initialState: state()) {
            BotDetailsFeature()
        } withDependencies: {
            $0.daemonClient.memoryList = { botID in
                listed.withValue { $0.append(botID) }
                return MemoryListResult(
                    entries: [],
                    aboutYou: AboutYou(),
                    revision: 4,
                    aboutYouRevision: 0
                )
            }
        }

        await store.send(.memoryChanged(revision: 4))
        // The memory child's load is its own effect; assert the settled state.
        store.exhaustivity = .off
        await store.finish()
        await store.skipReceivedActions()
        #expect(store.state.memory.revision == 4)
        #expect(store.state.memory.loadToken == 1)
        #expect(!store.state.memory.isLoading)

        #expect(listed.value == ["1"], "the sheet's own bot id is read")
    }

    @Test("an aboutYou.changed event reloads the shared fields")
    func aboutYouChangedReloads() async {
        let store = TestStore(initialState: state()) {
            BotDetailsFeature()
        } withDependencies: {
            $0.daemonClient.memoryList = { _ in
                MemoryListResult(
                    entries: [],
                    aboutYou: AboutYou(name: "Diego"),
                    revision: 0,
                    aboutYouRevision: 6
                )
            }
        }

        await store.send(.aboutYouChanged(revision: 6))
        store.exhaustivity = .off
        await store.finish()
        await store.skipReceivedActions()
        #expect(store.state.memory.aboutYouRevision == 6)
        #expect(store.state.memory.loadToken == 1)
        #expect(store.state.memory.aboutYou == AboutYou(name: "Diego"))
    }

    // MARK: - Pause switch

    @Test("flipping the pause switch pauses the routine and applies the daemon's answer")
    func pauseSwitchPauses() async {
        let called = LockIsolated<(botID: String, routineID: String, active: Bool)?>(nil)
        var paused = standup
        paused.active = false

        let store = TestStore(initialState: state([standup])) {
            BotDetailsFeature()
        } withDependencies: { [paused] in
            $0.daemonClient.routinesSetActive = { botID, routineID, active in
                called.setValue((botID, routineID, active))
                return paused
            }
        }

        // The switch writes the whole array back through its binding.
        await store.send(.routinesUpdated([paused])) {
            $0.routines = [paused]
            $0.settingActiveIDs = ["r1"]
        }
        await store.receive(\._setActiveLoaded) {
            $0.settingActiveIDs = []
            $0.routines = [paused]
        }
        await store.finish()

        #expect(called.value?.botID == "1")
        #expect(called.value?.routineID == "r1")
        #expect(called.value?.active == false)
    }

    @Test("an array write that does not flip active sends nothing")
    func unchangedArraySendsNothing() async {
        let renamed = Routine(
            id: "r1",
            name: "Morning standup (renamed)",
            instruction: "Post the standup reminder.",
            whenSummary: "every 30 minutes",
            active: true
        )

        let store = TestStore(initialState: state([standup])) {
            BotDetailsFeature()
        } withDependencies: { [renamed] in
            $0.daemonClient.routinesSetActive = { _, _, _ in
                Issue.record("setActive must not be called when active did not change")
                return renamed
            }
        }

        await store.send(.routinesUpdated([renamed])) {
            $0.routines = [renamed]
        }
    }

    @Test("a refused pause reverts the switch and shows the reason")
    func refusedPauseReverts() async {
        var paused = standup
        paused.active = false

        let store = TestStore(initialState: state([standup])) {
            BotDetailsFeature()
        } withDependencies: {
            $0.daemonClient.routinesSetActive = { _, _, _ in
                throw DaemonError(code: "not_found", message: "Unknown routine")
            }
        }

        await store.send(.routinesUpdated([paused])) {
            $0.routines = [paused]
            $0.settingActiveIDs = ["r1"]
        }
        await store.receive(\._setActiveFailed) {
            $0.settingActiveIDs = []
            $0.routines = [self.standup]
            $0.actionErrors["r1"] = "This routine no longer exists."
        }
    }

    @Test("the detail screen's Pause button resumes a paused routine")
    func detailPauseButton() async {
        var resumed = deploy
        resumed.active = true
        let called = LockIsolated<(String, Bool)?>(nil)

        let store = TestStore(initialState: state([deploy])) {
            BotDetailsFeature()
        } withDependencies: { [resumed] in
            $0.daemonClient.routinesSetActive = { _, routineID, active in
                called.setValue((routineID, active))
                return resumed
            }
        }

        await store.send(.setActiveButtonTapped(id: "r2", active: true)) {
            $0.settingActiveIDs = ["r2"]
        }
        await store.receive(\._setActiveLoaded) {
            $0.settingActiveIDs = []
            $0.routines = [resumed]
        }
        await store.finish()

        #expect(called.value?.0 == "r2")
        #expect(called.value?.1 == true)
    }

    @Test("a second switch change while the first is in flight is ignored")
    func secondSwitchChangeIgnoredWhileBusy() async {
        var paused = standup
        paused.active = false
        let sent = LockIsolated<[Bool]>([])
        // The first request's answer is held until the second change has been handled.
        let (gate, gateContinuation) = AsyncStream<Void>.makeStream()

        let store = TestStore(initialState: state([standup])) {
            BotDetailsFeature()
        } withDependencies: { [paused] in
            $0.daemonClient.routinesSetActive = { _, _, active in
                sent.withValue { $0.append(active) }
                var iterator = gate.makeAsyncIterator()
                _ = await iterator.next()
                return paused
            }
        }

        await store.send(.routinesUpdated([paused])) {
            $0.routines = [paused]
            $0.settingActiveIDs = ["r1"]
        }
        // The switch is flipped back before the daemon answers: the change is dropped
        // before it can touch local state, which keeps showing what was asked for.
        await store.send(.routinesUpdated([standup]))

        gateContinuation.yield()
        gateContinuation.finish()
        await store.receive(\._setActiveLoaded) {
            $0.settingActiveIDs = []
            $0.routines = [paused]
        }
        await store.finish()

        #expect(sent.value == [false], "only the first change reaches the daemon")
    }

    // MARK: - Run Now

    @Test("Run Now uses a fresh client run id for every tap")
    func runNowUsesFreshClientRunID() async {
        let seen = LockIsolated<[String]>([])

        let store = TestStore(initialState: state([standup])) {
            BotDetailsFeature()
        } withDependencies: {
            $0.uuid = .incrementing
            $0.daemonClient.routinesRunNow = { _, _, clientRunID in
                seen.withValue { $0.append(clientRunID) }
                return RoutineRunNowResult(runID: "m-\(clientRunID)", status: .queued)
            }
        }

        await store.send(.runNowButtonTapped(id: "r1")) {
            $0.runNowIDs = ["r1"]
            $0.runNowKeys = ["r1": "00000000-0000-0000-0000-000000000000"]
        }
        await store.receive(\._runNowFinished) {
            $0.runNowIDs = []
            $0.runNowKeys = [:]
        }
        await store.send(.runNowButtonTapped(id: "r1")) {
            $0.runNowIDs = ["r1"]
            $0.runNowKeys = ["r1": "00000000-0000-0000-0000-000000000001"]
        }
        await store.receive(\._runNowFinished) {
            $0.runNowIDs = []
            $0.runNowKeys = [:]
        }
        await store.finish()

        #expect(seen.value.count == 2)
        #expect(seen.value[0] != seen.value[1], "each tap needs its own idempotency key")
    }

    @Test("a refused Run Now says a run is already waiting")
    func runNowAlreadyQueued() async {
        let store = TestStore(initialState: state([standup])) {
            BotDetailsFeature()
        } withDependencies: {
            $0.uuid = .incrementing
            $0.daemonClient.routinesRunNow = { _, _, _ in
                throw DaemonError(code: "already_queued", message: "A run is already waiting.")
            }
        }

        await store.send(.runNowButtonTapped(id: "r1")) {
            $0.runNowIDs = ["r1"]
            $0.runNowKeys = ["r1": "00000000-0000-0000-0000-000000000000"]
        }
        await store.receive(\._runNowFailed) {
            $0.runNowIDs = []
            $0.runNowKeys = [:]
            $0.actionErrors["r1"] = "A run is already waiting."
        }
    }

    @Test("Run Now retried after a dropped connection reuses the same client run id")
    func runNowRetryReusesKeyAfterAmbiguousFailure() async {
        let seen = LockIsolated<[String]>([])
        let calls = LockIsolated(0)

        let store = TestStore(initialState: state([standup])) {
            BotDetailsFeature()
        } withDependencies: {
            $0.uuid = .incrementing
            $0.daemonClient.routinesRunNow = { _, _, clientRunID in
                seen.withValue { $0.append(clientRunID) }
                if calls.withValue({ $0 += 1; return $0 }) == 1 {
                    throw DaemonError(code: "daemon_exited", message: "Daemon exited unexpectedly")
                }
                return RoutineRunNowResult(runID: "m-1", status: .queued)
            }
        }

        await store.send(.runNowButtonTapped(id: "r1")) {
            $0.runNowIDs = ["r1"]
            $0.runNowKeys = ["r1": "00000000-0000-0000-0000-000000000000"]
        }
        await store.receive(\._runNowFailed) {
            $0.runNowIDs = []
            $0.actionErrors["r1"] = "Daemon exited unexpectedly"
        }
        await store.send(.runNowButtonTapped(id: "r1")) {
            $0.runNowIDs = ["r1"]
            $0.actionErrors["r1"] = nil
        }
        await store.receive(\._runNowFinished) {
            $0.runNowIDs = []
            $0.runNowKeys = [:]
        }

        #expect(seen.value == ["00000000-0000-0000-0000-000000000000", "00000000-0000-0000-0000-000000000000"], "the daemon replays on the key, so the retry must repeat it")
    }

    @Test("Run Now retried after a correlated internal_error reuses the same client run id")
    func runNowRetryReusesKeyAfterInternalError() async {
        let seen = LockIsolated<[String]>([])
        let calls = LockIsolated(0)

        let store = TestStore(initialState: state([standup])) {
            BotDetailsFeature()
        } withDependencies: {
            $0.uuid = .incrementing
            $0.daemonClient.routinesRunNow = { _, _, clientRunID in
                seen.withValue { $0.append(clientRunID) }
                if calls.withValue({ $0 += 1; return $0 }) == 1 {
                    throw DaemonError(code: "internal_error", message: "Bookkeeping failed")
                }
                return RoutineRunNowResult(runID: "m-1", status: .queued)
            }
        }

        await store.send(.runNowButtonTapped(id: "r1")) {
            $0.runNowIDs = ["r1"]
            $0.runNowKeys = ["r1": "00000000-0000-0000-0000-000000000000"]
        }
        await store.receive(\._runNowFailed) {
            $0.runNowIDs = []
            $0.actionErrors["r1"] = "Bookkeeping failed"
        }
        await store.send(.runNowButtonTapped(id: "r1")) {
            $0.runNowIDs = ["r1"]
            $0.actionErrors["r1"] = nil
        }
        await store.receive(\._runNowFinished) {
            $0.runNowIDs = []
            $0.runNowKeys = [:]
        }

        #expect(seen.value.count == 2 && seen.value[0] == seen.value[1])
    }

    @Test("a Run Now that never reaches the chat says so")
    func runNowMissed() async {
        let store = TestStore(initialState: state([standup])) {
            BotDetailsFeature()
        } withDependencies: {
            $0.uuid = .incrementing
            $0.daemonClient.routinesRunNow = { _, _, _ in
                RoutineRunNowResult(runID: "m-1", status: .missed)
            }
        }

        await store.send(.runNowButtonTapped(id: "r1")) {
            $0.runNowIDs = ["r1"]
            $0.runNowKeys = ["r1": "00000000-0000-0000-0000-000000000000"]
        }
        await store.receive(\._runNowFinished) {
            $0.runNowIDs = []
            $0.runNowKeys = [:]
            $0.actionErrors["r1"] = "That run couldn't start. Try Run Now again."
        }
    }

    // MARK: - Delete

    @Test("delete asks first, then removes the routine and closes its detail screen")
    func deleteWithConfirmation() async {
        var initialState = state([standup, deploy])
        initialState.selectedRoutineID = "r1"

        let deleted = LockIsolated<[String]>([])
        let store = TestStore(initialState: initialState) {
            BotDetailsFeature()
        } withDependencies: { [deploy] in
            $0.daemonClient.routinesDelete = { _, routineID in
                deleted.withValue { $0.append(routineID) }
                return true
            }
            $0.daemonClient.routinesList = { _ in [deploy] }
        }

        await store.send(.deleteButtonTapped(id: "r1")) {
            $0.pendingDeleteID = "r1"
        }
        await store.send(.deleteConfirmedButtonTapped) {
            $0.pendingDeleteID = nil
        }
        await store.receive(\._deleted) {
            $0.routines = [self.deploy]
            $0.selectedRoutineID = nil
            $0.isLoading = true
            $0.loadToken = 1
        }
        await store.receive(\._loaded) {
            $0.isLoading = false
            $0.routines = [self.deploy]
        }
        await store.finish()

        #expect(deleted.value == ["r1"])
    }

    @Test("dismissing the delete confirmation deletes nothing")
    func deleteCancelled() async {
        let store = TestStore(initialState: state([standup])) {
            BotDetailsFeature()
        } withDependencies: {
            $0.daemonClient.routinesDelete = { _, _ in
                Issue.record("delete must not run when the confirmation is dismissed")
                return true
            }
        }

        await store.send(.deleteButtonTapped(id: "r1")) {
            $0.pendingDeleteID = "r1"
        }
        await store.send(.deleteConfirmationPresented(false)) {
            $0.pendingDeleteID = nil
        }
    }

    // MARK: - Pre-fill

    @Test("Add Routine pre-fills the composer when the draft is empty")
    func addRoutinePrefill() async {
        let store = TestStore(initialState: state([standup])) {
            BotDetailsFeature()
        }

        await store.send(.addRoutineButtonTapped)
        await store.receive(\.delegate)  // .prefillComposer("Set up a routine to ")
    }

    @Test("Edit pre-fills a prompt naming the routine when the draft is empty")
    func editPrefill() async {
        let store = TestStore(initialState: state([standup])) {
            BotDetailsFeature()
        }

        await store.send(.editButtonTapped(id: "r1"))
        await store.receive(\.delegate)
        #expect(
            store.state.pendingPrefill == nil,
            "an empty draft needs no confirmation"
        )
    }

    @Test("Edit asks before replacing a draft the user typed")
    func editAsksBeforeReplacingDraft() async {
        let draft = "Half a thought"
        var store = TestStore(initialState: state([standup], draftText: draft)) {
            BotDetailsFeature()
        }

        await store.send(.editButtonTapped(id: "r1")) {
            $0.pendingPrefill = "Edit your routine \"Morning standup\": "
        }

        await store.send(.replaceDraftConfirmed) {
            $0.pendingPrefill = nil
        }
        await store.receive(\.delegate)
    }

    @Test("cancelling the replace-draft question keeps the draft and sends nothing")
    func replaceDraftCancelled() async {
        var initialState = state([standup], draftText: "Half a thought")
        initialState.pendingPrefill = "Set up a routine to "

        let store = TestStore(initialState: initialState) {
            BotDetailsFeature()
        }

        await store.send(.replaceDraftConfirmationPresented(false)) {
            $0.pendingPrefill = nil
        }
    }

    // MARK: - Helpers

    @Test("friendly messages cover the routine error codes")
    func friendlyMessages() {
        #expect(
            BotDetailsFeature.message(for: DaemonError(code: "already_queued", message: "raw"))
                == "A run is already waiting."
        )
        #expect(
            BotDetailsFeature.message(for: DaemonError(code: "done", message: "raw"))
                == "This routine is finished and won't run again. Create a new one instead."
        )
        #expect(
            BotDetailsFeature.message(for: DaemonError(code: "limit", message: "raw"))
                == "This bot already has as many routines as it can have (5)."
        )
        #expect(
            BotDetailsFeature.message(for: DaemonError(code: "unavailable", message: "raw"))
                == "Routines aren't available in this daemon."
        )
        #expect(BotDetailsFeature.message(for: DaemonError(code: "other", message: "raw")) == "raw")
    }
}
