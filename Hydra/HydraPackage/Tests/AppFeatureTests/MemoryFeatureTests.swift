@testable import AppFeature
import ComposableArchitecture
import DaemonClient
import Foundation
import Testing

// MARK: - MemoryFeatureTests

@Suite("MemoryFeature")
@MainActor
struct MemoryFeatureTests {

    // MARK: - Fixtures

    private let bullet = MemoryEntry(
        id: "2",
        kind: .preference,
        text: "Use bullet points.",
        savedAt: Date(timeIntervalSince1970: 1_700_000_000),
        updatedAt: Date(timeIntervalSince1970: 1_700_000_000)
    )

    private let deploy = MemoryEntry(
        id: "3",
        kind: .rule,
        text: "Never deploy on Fridays.",
        savedAt: Date(timeIntervalSince1970: 1_700_000_100),
        updatedAt: Date(timeIntervalSince1970: 1_700_100_000)
    )

    private let lisbon = MemoryEntry(
        id: "4",
        kind: .fact,
        text: "Works from Lisbon.",
        savedAt: Date(timeIntervalSince1970: 1_700_000_200),
        updatedAt: Date(timeIntervalSince1970: 1_700_000_200)
    )

    private let emptyResult = MemoryListResult(
        entries: [],
        aboutYou: AboutYou(),
        revision: 0,
        aboutYouRevision: 0
    )

    private func state(
        _ entries: [MemoryEntry] = [],
        aboutYou: AboutYou = AboutYou(),
        revision: Int = 0,
        aboutYouRevision: Int = 0,
        isLoading: Bool = false,
        loadToken: Int = 0
    ) -> MemoryFeature.State {
        var state = MemoryFeature.State(botID: "1", botName: "Helper")
        state.entries = IdentifiedArray(uniqueElements: entries)
        state.aboutYou = aboutYou
        state.revision = revision
        state.aboutYouRevision = aboutYouRevision
        state.isLoading = isLoading
        state.loadToken = loadToken
        return state
    }

    // MARK: - Loading

    @Test("onAppear loads the entries and groups them by kind")
    func onAppearLoadsAndGroups() async {
        let result = MemoryListResult(
            entries: [bullet, deploy, lisbon],
            aboutYou: AboutYou(name: "Diego"),
            revision: 2,
            aboutYouRevision: 4
        )

        let store = TestStore(initialState: state()) {
            MemoryFeature()
        } withDependencies: {
            $0.daemonClient.memoryList = { _ in result }
        }

        await store.send(.onAppear) {
            $0.isLoading = true
            $0.loadToken = 1
        }
        await store.receive(\._loaded) {
            $0.isLoading = false
            $0.entries = [self.bullet, self.deploy, self.lisbon]
            $0.aboutYou = AboutYou(name: "Diego")
            $0.revision = 2
            $0.aboutYouRevision = 4
        }

        #expect(store.state.preferences == [bullet])
        #expect(store.state.rules == [deploy])
        #expect(store.state.facts == [lisbon])
    }

    @Test("nothing remembered and no shared field shows the empty state")
    func emptyState() async {
        let store = TestStore(initialState: state(isLoading: true, loadToken: 1)) {
            MemoryFeature()
        }

        await store.send(._loaded(token: 1, result: emptyResult)) {
            $0.isLoading = false
        }

        #expect(store.state.entries.isEmpty, "nothing is remembered")
        #expect(store.state.aboutYou.isEmpty, "no shared field is set")
        #expect(store.state.loadErrorMessage == nil)
    }

    @Test("a load failure shows the daemon's message and keeps what is on screen")
    func loadFailure() async {
        let store = TestStore(initialState: state([bullet])) {
            MemoryFeature()
        } withDependencies: {
            $0.daemonClient.memoryList = { _ in
                throw DaemonError(code: "unavailable", message: "Memory is not available.")
            }
        }

        await store.send(.onAppear) {
            $0.isLoading = true
            $0.loadToken = 1
        }
        await store.receive(\._loadFailed) {
            $0.isLoading = false
            $0.loadErrorMessage = "Memory isn't available in this daemon."
        }
    }

    @Test("a response for an older load is ignored")
    func staleLoadIgnored() async {
        // Two loads have started (token 2 is the newest); the first answer may predate a change.
        let store = TestStore(initialState: state([bullet], isLoading: true, loadToken: 2)) {
            MemoryFeature()
        }

        await store.send(
            ._loaded(
                token: 1,
                result: MemoryListResult(entries: [lisbon], aboutYou: AboutYou(), revision: 9, aboutYouRevision: 9)
            )
        )

        await store.send(
            ._loaded(
                token: 2,
                result: MemoryListResult(entries: [lisbon], aboutYou: AboutYou(), revision: 9, aboutYouRevision: 9)
            )
        ) {
            $0.isLoading = false
            $0.entries = [self.lisbon]
            $0.revision = 9
            $0.aboutYouRevision = 9
        }
    }

    // MARK: - Live updates

    @Test("memory.changed refetches this bot's memory")
    func memoryChangedRefetches() async {
        let store = TestStore(initialState: state([bullet])) {
            MemoryFeature()
        } withDependencies: { [bullet, deploy] in
            $0.daemonClient.memoryList = { _ in
                MemoryListResult(entries: [bullet, deploy], aboutYou: AboutYou(), revision: 5, aboutYouRevision: 0)
            }
        }

        await store.send(.memoryChanged(revision: 5)) {
            $0.revision = 5
            $0.isLoading = true
            $0.loadToken = 1
        }
        await store.receive(\._loaded) {
            $0.isLoading = false
            $0.entries = [self.bullet, self.deploy]
        }
    }

    @Test("a repeated memory.changed revision does not refetch")
    func duplicateMemoryChangedIgnored() async {
        let store = TestStore(initialState: state([bullet], revision: 5)) {
            MemoryFeature()
        } withDependencies: {
            $0.daemonClient.memoryList = { _ in
                Issue.record("a revision already seen must not refetch")
                return self.emptyResult
            }
        }

        await store.send(.memoryChanged(revision: 5))  // no state change
    }

    @Test("aboutYou.changed refetches the shared fields")
    func aboutYouChangedRefetches() async {
        let shared = AboutYou(name: "Diego", role: "Engineer", workingHours: "09:00-17:00")
        let store = TestStore(initialState: state([bullet])) {
            MemoryFeature()
        } withDependencies: { [bullet, shared] in
            $0.daemonClient.memoryList = { _ in
                MemoryListResult(entries: [bullet], aboutYou: shared, revision: 1, aboutYouRevision: 6)
            }
        }

        await store.send(.aboutYouChanged(revision: 6)) {
            $0.aboutYouRevision = 6
            $0.isLoading = true
            $0.loadToken = 1
        }
        await store.receive(\._loaded) {
            $0.isLoading = false
            $0.aboutYou = shared
            $0.revision = 1
        }
    }

    @Test("an answer older than a change already seen is ignored")
    func staleRevisionIgnored() async {
        // The change moved the revision to 5 and started a newer load; this answer predates it.
        let store = TestStore(initialState: state([bullet], revision: 5, isLoading: true, loadToken: 1)) {
            MemoryFeature()
        }

        await store.send(
            ._loaded(
                token: 1,
                result: MemoryListResult(entries: [], aboutYou: AboutYou(), revision: 4, aboutYouRevision: 0)
            )
        )  // no state change
    }

    @Test("an answer with an older about-you revision is ignored")
    func staleAboutYouRevisionIgnored() async {
        let store = TestStore(
            initialState: state([bullet], aboutYouRevision: 6, isLoading: true, loadToken: 1)
        ) {
            MemoryFeature()
        }

        await store.send(
            ._loaded(
                token: 1,
                result: MemoryListResult(entries: [], aboutYou: AboutYou(), revision: 1, aboutYouRevision: 5)
            )
        )  // no state change
    }

    @Test("reconnecting clears requests that were in flight and refetches")
    func reconnectedRefetches() async {
        var initialState = state([bullet])
        initialState.forgettingIDs = ["2"]
        initialState.actionErrors = ["2": "Something went wrong."]
        initialState.aboutYouActionError = "Something went wrong."

        let store = TestStore(initialState: initialState) {
            MemoryFeature()
        } withDependencies: { [bullet] in
            $0.daemonClient.memoryList = { _ in
                MemoryListResult(entries: [bullet], aboutYou: AboutYou(), revision: 0, aboutYouRevision: 0)
            }
        }

        await store.send(.reconnected) {
            $0.forgettingIDs = []
            $0.actionErrors = [:]
            $0.aboutYouActionError = nil
            $0.isLoading = true
            $0.loadToken = 1
        }
        await store.receive(\._loaded) {
            $0.isLoading = false
        }
    }

    // MARK: - Forget

    @Test("Forget asks first, then removes the entry and refetches")
    func forgetWithConfirmation() async {
        let forgotten = LockIsolated<(botID: String, entryID: String)?>(nil)

        let store = TestStore(initialState: state([bullet, deploy])) {
            MemoryFeature()
        } withDependencies: { [deploy] in
            $0.daemonClient.memoryForget = { botID, entryID in
                forgotten.setValue((botID, entryID))
                return true
            }
            $0.daemonClient.memoryList = { _ in
                MemoryListResult(entries: [deploy], aboutYou: AboutYou(), revision: 3, aboutYouRevision: 0)
            }
        }

        await store.send(.forgetButtonTapped(id: "2")) {
            $0.pendingForgetID = "2"
        }
        await store.send(.forgetConfirmedButtonTapped) {
            $0.pendingForgetID = nil
            $0.forgettingIDs = ["2"]
        }
        await store.receive(\._forgotten) {
            $0.forgettingIDs = []
            $0.entries = [self.deploy]
            $0.isLoading = true
            $0.loadToken = 1
        }
        await store.receive(\._loaded) {
            $0.isLoading = false
            $0.revision = 3
        }
        await store.finish()

        #expect(forgotten.value?.botID == "1")
        #expect(forgotten.value?.entryID == "2")
    }

    @Test("dismissing the Forget confirmation forgets nothing")
    func forgetCancelled() async {
        let store = TestStore(initialState: state([bullet])) {
            MemoryFeature()
        } withDependencies: {
            $0.daemonClient.memoryForget = { _, _ in
                Issue.record("forget must not run when the confirmation is dismissed")
                return true
            }
        }

        await store.send(.forgetButtonTapped(id: "2")) {
            $0.pendingForgetID = "2"
        }
        await store.send(.forgetConfirmationPresented(false)) {
            $0.pendingForgetID = nil
        }
    }

    @Test("an entry the daemon no longer has is dropped without an error")
    func forgetAlreadyGone() async {
        let store = TestStore(initialState: state([bullet, deploy])) {
            MemoryFeature()
        } withDependencies: { [deploy] in
            $0.daemonClient.memoryForget = { _, _ in
                throw DaemonError(code: "not_found", message: "Unknown entry")
            }
            $0.daemonClient.memoryList = { _ in
                MemoryListResult(entries: [deploy], aboutYou: AboutYou(), revision: 3, aboutYouRevision: 0)
            }
        }

        await store.send(.forgetButtonTapped(id: "2")) {
            $0.pendingForgetID = "2"
        }
        await store.send(.forgetConfirmedButtonTapped) {
            $0.pendingForgetID = nil
            $0.forgettingIDs = ["2"]
        }
        await store.receive(\._forgotten) {
            $0.forgettingIDs = []
            $0.entries = [self.deploy]
            $0.isLoading = true
            $0.loadToken = 1
        }
        await store.receive(\._loaded) {
            $0.isLoading = false
            $0.revision = 3
        }
        await store.finish()

        #expect(store.state.actionErrors.isEmpty, "an entry that is already gone is not an error")
    }

    @Test("a refused Forget keeps the entry and shows the reason")
    func forgetRefused() async {
        let store = TestStore(initialState: state([bullet])) {
            MemoryFeature()
        } withDependencies: {
            $0.daemonClient.memoryForget = { _, _ in
                throw DaemonError(code: "unavailable", message: "Memory is not available.")
            }
        }

        await store.send(.forgetButtonTapped(id: "2")) {
            $0.pendingForgetID = "2"
        }
        await store.send(.forgetConfirmedButtonTapped) {
            $0.pendingForgetID = nil
            $0.forgettingIDs = ["2"]
        }
        await store.receive(\._forgetFailed) {
            $0.forgettingIDs = []
            $0.actionErrors["2"] = "Memory isn't available in this daemon."
        }

        #expect(store.state.entries == [bullet], "a refused Forget leaves the entry in place")
    }

    // MARK: - About you

    @Test("Clear asks first, then clears the shared field and reloads what is left")
    func clearWithConfirmation() async {
        let cleared = LockIsolated<[AboutYouField]>([])

        let store = TestStore(
            initialState: state([bullet], aboutYou: AboutYou(name: "Diego", role: "Engineer"))
        ) {
            MemoryFeature()
        } withDependencies: { [bullet] in
            $0.daemonClient.aboutYouClear = { field in
                cleared.withValue { $0.append(field) }
                return true
            }
            $0.daemonClient.memoryList = { _ in
                MemoryListResult(
                    entries: [bullet],
                    aboutYou: AboutYou(role: "Engineer"),
                    revision: 0,
                    aboutYouRevision: 0
                )
            }
        }

        await store.send(.clearButtonTapped(.name)) {
            $0.pendingClearField = .name
        }
        await store.send(.clearConfirmedButtonTapped) {
            $0.pendingClearField = nil
            $0.clearingFields = [.name]
        }
        await store.receive(\._cleared) {
            $0.clearingFields = []
            $0.aboutYou = AboutYou(role: "Engineer")
            $0.isLoading = true
            $0.loadToken = 1
        }
        await store.receive(\._loaded) {
            $0.isLoading = false
        }
        await store.finish()

        #expect(cleared.value == [.name])
        #expect(store.state.aboutYou == AboutYou(role: "Engineer"), "the cleared field is gone")
    }

    @Test("a Clear that answers after a newer about-you value reloads the daemon's text")
    func clearCompletionAfterNewerValueReloads() async {
        // The daemon's answer to Clear is held until the newer about-you value is on screen.
        let (gate, gateContinuation) = AsyncStream<Void>.makeStream()
        let newer = AboutYou(name: "Diego", role: "Engineer")
        let listCalls = LockIsolated(0)

        let store = TestStore(
            initialState: state(
                [bullet],
                aboutYou: AboutYou(name: "Old name", role: "Engineer"),
                aboutYouRevision: 3
            )
        ) {
            MemoryFeature()
        } withDependencies: { [bullet] in
            $0.daemonClient.aboutYouClear = { _ in
                var iterator = gate.makeAsyncIterator()
                _ = await iterator.next()
                return true
            }
            $0.daemonClient.memoryList = { _ in
                // The first load answers; the refetch after the late Clear fails.
                if listCalls.withValue({ $0 += 1; return $0 }) > 1 {
                    throw DaemonError(code: "other", message: "refetch failed")
                }
                return MemoryListResult(entries: [bullet], aboutYou: newer, revision: 0, aboutYouRevision: 4)
            }
        }

        await store.send(.clearButtonTapped(.name)) {
            $0.pendingClearField = .name
        }
        await store.send(.clearConfirmedButtonTapped) {
            $0.pendingClearField = nil
            $0.clearingFields = [.name]
        }
        // A newer about-you value lands while the Clear is still in flight, and it wins for now.
        await store.send(.aboutYouChanged(revision: 4)) {
            $0.aboutYouRevision = 4
            $0.isLoading = true
            $0.loadToken = 1
        }
        await store.receive(\._loaded) {
            $0.isLoading = false
            $0.aboutYou = newer
        }

        // The late Clear completion must not hide it: it reloads instead of staying with the nil.
        gateContinuation.yield()
        gateContinuation.finish()
        await store.receive(\._cleared) {
            $0.clearingFields = []
            $0.isLoading = true
            $0.loadToken = 2
        }
        await store.receive(\._loadFailed) {
            $0.isLoading = false
            $0.loadErrorMessage = "refetch failed"
        }
        await store.finish()

        #expect(store.state.aboutYou.name == "Diego", "the newer value stays on screen even if the refetch fails")
    }

    @Test("a second Clear confirmation for a field already clearing is ignored")
    func clearWhileClearingIgnored() async {
        let (gate, gateContinuation) = AsyncStream<Void>.makeStream()
        let calls = LockIsolated(0)

        let store = TestStore(initialState: state([bullet], aboutYou: AboutYou(name: "Diego"))) {
            MemoryFeature()
        } withDependencies: { [bullet] in
            $0.daemonClient.aboutYouClear = { _ in
                calls.withValue { $0 += 1 }
                var iterator = gate.makeAsyncIterator()
                _ = await iterator.next()
                return true
            }
            $0.daemonClient.memoryList = { _ in
                MemoryListResult(entries: [bullet], aboutYou: AboutYou(), revision: 0, aboutYouRevision: 0)
            }
        }

        await store.send(.clearButtonTapped(.name)) {
            $0.pendingClearField = .name
        }
        await store.send(.clearConfirmedButtonTapped) {
            $0.pendingClearField = nil
            $0.clearingFields = [.name]
        }
        // The value is still on screen, but a second Clear must not start another call.
        await store.send(.clearButtonTapped(.name))
        await store.send(.clearConfirmedButtonTapped)

        gateContinuation.yield()
        gateContinuation.finish()
        await store.receive(\._cleared) {
            $0.clearingFields = []
            $0.aboutYou = AboutYou()
            $0.isLoading = true
            $0.loadToken = 1
        }
        await store.receive(\._loaded) {
            $0.isLoading = false
        }
        await store.finish()

        #expect(calls.value == 1)
    }

    @Test("dismissing the Clear confirmation clears nothing")
    func clearCancelled() async {
        let store = TestStore(initialState: state([bullet], aboutYou: AboutYou(name: "Diego"))) {
            MemoryFeature()
        } withDependencies: {
            $0.daemonClient.aboutYouClear = { _ in
                Issue.record("clear must not run when the confirmation is dismissed")
                return true
            }
        }

        await store.send(.clearButtonTapped(.name)) {
            $0.pendingClearField = .name
        }
        await store.send(.clearConfirmationPresented(false)) {
            $0.pendingClearField = nil
        }
    }

    @Test("a refused Clear keeps the value and shows the reason")
    func clearRefused() async {
        let store = TestStore(
            initialState: state([bullet], aboutYou: AboutYou(workingHours: "09:00-17:00"))
        ) {
            MemoryFeature()
        } withDependencies: {
            $0.daemonClient.aboutYouClear = { _ in
                throw DaemonError(code: "unavailable", message: "Memory is not available.")
            }
        }

        await store.send(.clearButtonTapped(.workingHours)) {
            $0.pendingClearField = .workingHours
        }
        await store.send(.clearConfirmedButtonTapped) {
            $0.pendingClearField = nil
            $0.clearingFields = [.workingHours]
        }
        await store.receive(\._clearFailed) {
            $0.clearingFields = []
            $0.aboutYouActionError = "Memory isn't available in this daemon."
        }

        #expect(store.state.aboutYou.workingHours == "09:00-17:00")
    }

    // MARK: - Helpers

    @Test("friendly messages cover the memory error codes")
    func friendlyMessages() {
        #expect(MemoryFeature.message(for: DaemonError(code: "bad_request", message: "raw"))
            == "The daemon refused that request.")
        #expect(MemoryFeature.message(for: DaemonError(code: "not_found", message: "raw"))
            == "This bot no longer exists.")
        #expect(MemoryFeature.message(for: DaemonError(code: "unavailable", message: "raw"))
            == "Memory isn't available in this daemon.")
        #expect(MemoryFeature.message(for: DaemonError(code: "other", message: "raw")) == "raw")
    }
}

// MARK: - MemoryCopyTests

@Suite("MemoryCopy")
struct MemoryCopyTests {

    private let savedAt = Date(timeIntervalSince1970: 1_700_000_000)

    @Test("an entry names its kind")
    func kindLabel() {
        #expect(MemoryCopy.kindLabel(for: .preference) == "Preference")
        #expect(MemoryCopy.kindLabel(for: .rule) == "Rule")
        #expect(MemoryCopy.kindLabel(for: .fact) == "Fact")
    }

    @Test("an entry that has not changed says when it was saved")
    func savedLabel() {
        let entry = MemoryEntry(id: "1", kind: .preference, text: "x", savedAt: savedAt, updatedAt: savedAt)
        let label = MemoryCopy.dateLabel(for: entry)
        #expect(label.hasPrefix("Saved "))
        #expect(!label.contains("Updated"))
    }

    @Test("an entry whose text changed says when it was updated")
    func updatedLabel() {
        let entry = MemoryEntry(
            id: "1",
            kind: .rule,
            text: "x",
            savedAt: savedAt,
            updatedAt: savedAt.addingTimeInterval(60 * 60 * 24)
        )
        #expect(MemoryCopy.dateLabel(for: entry).hasPrefix("Updated "))
    }

    @Test("about-you fields and confirmations read as written")
    func aboutYouCopy() {
        #expect(MemoryCopy.fieldLabel(for: .name) == "Name")
        #expect(MemoryCopy.fieldLabel(for: .role) == "Role")
        #expect(MemoryCopy.fieldLabel(for: .workingHours) == "Working hours")
        #expect(MemoryCopy.clearTitle(for: .name) == "Clear your name?")
        #expect(MemoryCopy.clearTitle(for: .workingHours) == "Clear your working hours?")
        #expect(
            MemoryCopy.forgetMessage(botName: "Helper")
                == "Helper stops remembering it. Earlier messages in this chat don't change."
        )
    }
}
