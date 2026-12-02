@testable import AppFeature
import ComposableArchitecture
import DaemonClient
import Foundation
import Testing

// MARK: - Test fixtures (top-level: Sendable, accessible from @Sendable closures)

private let stubHello = HelloResult(
    protocolVersion: "1",
    daemonVersion: "0.1.0",
    tools: ["web_search"]
)

private let stubBots: [Bot] = [
    Bot(
        id: "1",
        name: "Helper",
        instructions: "Be helpful.",
        model: "anthropic/claude-sonnet-5-5",
        createdAt: Date(timeIntervalSince1970: 1_700_000_000)
    ),
    Bot(
        id: "2",
        name: "Coder",
        instructions: "Write code.",
        model: "anthropic/claude-sonnet-5-5",
        createdAt: Date(timeIntervalSince1970: 1_700_001_000)
    ),
]

private let stubAuthStatus = AuthStatusResult(
    providers: [ProviderStatus(providerID: "anthropic", type: "api_key", source: "stored")],
    activeProvider: "anthropic"
)

/// The Accounts state the reducer derives from `status`.
private func accounts(for status: AuthStatusResult) -> AccountsFeature.State {
    var state = AccountsFeature.State()
    state.apply(status)
    return state
}

/// Both providers signed in, with `active` picked.
private func bothSignedIn(active: String?) -> AuthStatusResult {
    AuthStatusResult(
        providers: [
            ProviderStatus(providerID: "anthropic", type: "oauth", source: "stored"),
            ProviderStatus(providerID: "openai", type: "oauth", source: "stored"),
        ],
        activeProvider: active
    )
}

// MARK: - Main bot fixtures

/// The data directory's main bot. Its last activity is older than `stubRecentlyActiveBot`'s,
/// so only the primary flag can put it first.
private let stubMainBot = Bot(
    id: "bossman",
    name: "BOSSMAN",
    isPrimary: true,
    instructions: "",
    model: "anthropic/claude-sonnet-5-5",
    createdAt: Date(timeIntervalSince1970: 1_700_000_000),
    lastMessagePreview: "Morning! What's on today?",
    lastMessageAt: Date(timeIntervalSince1970: 1_700_000_000)
)

private let stubRecentlyActiveBot = Bot(
    id: "2",
    name: "Coder",
    instructions: "Write code.",
    model: "anthropic/claude-sonnet-5-5",
    createdAt: Date(timeIntervalSince1970: 1_700_000_000),
    lastMessageAt: Date(timeIntervalSince1970: 1_700_100_000)
)

private let stubIdleBot = Bot(
    id: "3",
    name: "Helper",
    instructions: "Be helpful.",
    model: "anthropic/claude-sonnet-5-5",
    createdAt: Date(timeIntervalSince1970: 1_699_000_000)
)

private let stubNoCredentialStatus = AuthStatusResult(
    providers: [ProviderStatus(providerID: "anthropic", type: nil, source: nil)]
)

/// Every origin that must notify exactly as it did before the field existed, plus an
/// unknown one and an absent one.
private let notifyingOrigins: [MessageOrigin?] = [
    .person, .routine, .ci, .intro, .botReply, .unknown("webhook"), nil,
]

/// One bot-to-bot item as the daemon sends it, in `bots.history` and `bot.messages` alike.
private func botMessageItem() -> Message {
    Message(
        id: "exchange-4-reply",
        role: "bot",
        text: "The deploy is green.",
        createdAt: Date(timeIntervalSince1970: 1_700_000_120),
        botMessage: BotMessage(
            exchangeID: "4",
            kind: .reply,
            botID: "3",
            botName: "Release Bot",
            entryID: "104"
        )
    )
}

/** A delivery another bot made into a chat, as `bot.messages` brings it. */
private func botRequestItem(
    id: String = "exchange-5-request",
    exchangeID: String = "5",
    at: Date = Date(timeIntervalSince1970: 1_700_000_060)
) -> Message {
    Message(
        id: id,
        role: "bot",
        text: "What changed in the deploy?",
        createdAt: at,
        botMessage: BotMessage(exchangeID: exchangeID, kind: .request, botID: "3", botName: "Release Bot")
    )
}

// MARK: - AppFeatureTests

@Suite("AppFeature")
@MainActor
struct AppFeatureTests {

    // MARK: - Launch

    /// Gap (7): replaced withMainSerialExecutor + reverse-merge-order reliance with
    /// test-controlled continuations that release one response at a time, each received exhaustively.
    @Test("launch connects then loads hello and bots")
    func launchLoadsBotsAndHello() async {
        let (events, eventCont) = AsyncStream<DaemonEvent>.makeStream()
        let (helloStream, helloCont) = AsyncStream<HelloResult>.makeStream()
        let (botsStream, botsCont) = AsyncStream<[Bot]>.makeStream()
        let (authStream, authCont) = AsyncStream<AuthStatusResult>.makeStream()

        let store = TestStore(initialState: AppFeature.State()) {
            AppFeature()
        } withDependencies: {
            $0.daemonClient.events = { events }
            $0.daemonClient.hello = { for await v in helloStream { return v }; fatalError() }
            $0.daemonClient.botsList = { for await v in botsStream { return v }; fatalError() }
            $0.daemonClient.authStatus = { for await v in authStream { return v }; fatalError() }
        }

        await store.send(.connectSucceeded) { $0.daemonStatus = .connected }

        // Release auth first — credentials present, no login shown.
        authCont.yield(stubAuthStatus)
        authCont.finish()
        await store.receive(\.authStatusReceived) {
            $0.isSignedIn = true
            $0.accounts = accounts(for: stubAuthStatus)
        }

        // Release bots.
        botsCont.yield(stubBots)
        botsCont.finish()
        await store.receive(\.botsLoaded) {
            $0.bots = IdentifiedArray(uniqueElements: stubBots)
            $0.hasLoadedBots = true
        }

        // Release hello.
        helloCont.yield(stubHello)
        helloCont.finish()
        await store.receive(\.helloReceived) { $0.helloResult = stubHello }

        // End event stream.
        eventCont.finish()
        await store.receive(\.daemonStreamEnded) {
            $0.daemonStatus = .error("Daemon disconnected unexpectedly.")
        }
        await store.finish()
    }

    @Test("connect failure surfaces error state")
    func connectFailureSurfacesError() async {
        let store = TestStore(initialState: AppFeature.State()) {
            AppFeature()
        } withDependencies: {
            $0.daemonClient.connect = {
                throw DaemonError(code: "node_not_found", message: "Node not found")
            }
            $0.notificationsClient.requestAuthorization = { false }
            // Streams that finish immediately so the test is fully exhaustive.
            $0.notificationsClient.tappedBotIDs = { AsyncStream { $0.finish() } }
            $0.appActivityClient.changes = { AsyncStream { $0.finish() } }
        }

        await store.send(.appLaunched) { $0.isLaunched = true }
        await store.receive(\.connectFailed) {
            $0.daemonStatus = .error("Node not found")
        }
        // requestAuthorization and the two now-finite streams complete; no effects remain.
        await store.finish()
    }

    @Test("appLaunched twice is a no-op (idempotency)")
    func appLaunchedTwiceIsNoop() async {
        // Count how many times connect() is called.
        let connectCount = LockIsolated(0)

        let store = TestStore(initialState: AppFeature.State()) {
            AppFeature()
        } withDependencies: {
            $0.daemonClient.connect = {
                connectCount.withValue { $0 += 1 }
                throw DaemonError(code: "node_not_found", message: "Node not found")
            }
            $0.notificationsClient.requestAuthorization = { false }
            // Streams that finish immediately so the test is fully exhaustive.
            $0.notificationsClient.tappedBotIDs = { AsyncStream { $0.finish() } }
            $0.appActivityClient.changes = { AsyncStream { $0.finish() } }
        }

        // First launch: sets isLaunched, starts effects.
        await store.send(.appLaunched) { $0.isLaunched = true }
        await store.receive(\.connectFailed) {
            $0.daemonStatus = .error("Node not found")
        }
        await store.finish()

        // Second launch: isLaunched is already true → no state change, no effects.
        await store.send(.appLaunched)
        await store.finish()

        #expect(connectCount.value == 1, "connect() must only be called once")
    }

    /// Gap (7): replaced withMainSerialExecutor with continuation-based control.
    @Test("hello failure surfaces error state")
    func helloFailureSurfacesError() async {
        let (events, eventCont) = AsyncStream<DaemonEvent>.makeStream()
        let (botsStream, botsCont) = AsyncStream<[Bot]>.makeStream()
        let (authStream, authCont) = AsyncStream<AuthStatusResult>.makeStream()

        let (helloErrStream, helloErrCont) = AsyncStream<DaemonError>.makeStream()

        let store = TestStore(initialState: AppFeature.State()) {
            AppFeature()
        } withDependencies: {
            $0.daemonClient.events = { events }
            // Suspend hello so delivery order is fully controlled (gap 7).
            $0.daemonClient.hello = { for await e in helloErrStream { throw e }; fatalError() }
            $0.daemonClient.botsList = { for await v in botsStream { return v }; fatalError() }
            $0.daemonClient.authStatus = { for await v in authStream { return v }; fatalError() }
        }

        await store.send(.connectSucceeded) { $0.daemonStatus = .connected }

        // Release auth first.
        authCont.yield(stubAuthStatus)
        authCont.finish()
        await store.receive(\.authStatusReceived) {
            $0.isSignedIn = true
            $0.accounts = accounts(for: stubAuthStatus)
        }

        // Release bots.
        botsCont.yield([])
        botsCont.finish()
        await store.receive(\.botsLoaded) { $0.hasLoadedBots = true }

        // Release hello error last, in controlled order.
        helloErrCont.yield(DaemonError(code: "internal_error", message: "Oops"))
        helloErrCont.finish()
        await store.receive(\.helloFailed) { $0.daemonStatus = .error("Oops") }

        eventCont.finish()
        await store.receive(\.daemonStreamEnded) {
            $0.daemonStatus = .error("Daemon disconnected unexpectedly.")
        }
        await store.finish()
    }

    /// Gap (7): replaced withMainSerialExecutor with continuation-based control.
    @Test("bots load failure surfaces error state")
    func botsLoadFailureSurfacesError() async {
        let (events, eventCont) = AsyncStream<DaemonEvent>.makeStream()
        let (helloStream, helloCont) = AsyncStream<HelloResult>.makeStream()
        let (authStream, authCont) = AsyncStream<AuthStatusResult>.makeStream()
        let (botsErrStream, botsErrCont) = AsyncStream<DaemonError>.makeStream()

        let store = TestStore(initialState: AppFeature.State()) {
            AppFeature()
        } withDependencies: {
            $0.daemonClient.events = { events }
            $0.daemonClient.hello = { for await v in helloStream { return v }; fatalError() }
            $0.daemonClient.botsList = { for await e in botsErrStream { throw e }; fatalError() }
            $0.daemonClient.authStatus = { for await v in authStream { return v }; fatalError() }
        }

        await store.send(.connectSucceeded) { $0.daemonStatus = .connected }

        // Release auth first.
        authCont.yield(stubAuthStatus)
        authCont.finish()
        await store.receive(\.authStatusReceived) {
            $0.isSignedIn = true
            $0.accounts = accounts(for: stubAuthStatus)
        }

        // Release bots error.
        botsErrCont.yield(DaemonError(code: "internal_error", message: "DB error"))
        botsErrCont.finish()
        await store.receive(\.botsLoadFailed) { $0.daemonStatus = .error("DB error") }

        // Release hello.
        helloCont.yield(stubHello)
        helloCont.finish()
        await store.receive(\.helloReceived) { $0.helloResult = stubHello }

        eventCont.finish()
        await store.receive(\.daemonStreamEnded) {
            $0.daemonStatus = .error("Daemon disconnected unexpectedly.")
        }
        await store.finish()
    }

    // MARK: - Events

    @Test("bot.updated event refreshes bot in state")
    func botUpdatedEventRefreshesBot() async {
        let updatedBot = Bot(
            id: "1",
            name: "Helper (updated)",
            instructions: "Be helpful.",
            model: "anthropic/claude-sonnet-5-5",
            createdAt: Date(timeIntervalSince1970: 1_700_000_000),
            lastMessagePreview: "Hi there!"
        )

        let store = TestStore(
            initialState: AppFeature.State(
                bots: IdentifiedArray(uniqueElements: stubBots),
                daemonStatus: .connected
            )
        ) {
            AppFeature()
        }

        await store.send(.daemonEvent(.botUpdated(updatedBot))) {
            $0.bots[id: "1"] = updatedBot
        }
    }

    @Test("daemon stream ended sets error state")
    func daemonStreamEndedSetsError() async {
        let store = TestStore(
            initialState: AppFeature.State(daemonStatus: .connected)
        ) {
            AppFeature()
        }

        await store.send(.daemonStreamEnded) {
            $0.daemonStatus = .error("Daemon disconnected unexpectedly.")
        }
    }

    // MARK: - Restart flow

    @Test("permanent runtime failure stays actionable after the event stream ends")
    func permanentRuntimeFailureStaysVisible() async {
        let store = TestStore(initialState: AppFeature.State(daemonStatus: .connected)) {
            AppFeature()
        }
        let message = "Install a patched Node.js runtime and select it with HYDRA_NODE."
        await store.send(.daemonEvent(.connectionChanged(.failed(message: message)))) {
            $0.terminalDaemonError = message
            $0.daemonStatus = .error(message)
        }
        await store.send(.helloFailed("Failed to write to daemon stdin"))
        await store.send(.botsLoadFailed("Daemon is not connected"))
        await store.send(.daemonStreamEnded)
    }

    @Test("connectionChanged(.restarting) updates status")
    func connectionChangedRestartingUpdatesStatus() async {
        let store = TestStore(
            initialState: AppFeature.State(daemonStatus: .connected)
        ) {
            AppFeature()
        }

        await store.send(.daemonEvent(.connectionChanged(.restarting(attempt: 1)))) {
            $0.daemonStatus = .restarting(attempt: 1)
        }
    }

    /// Gap (7): replaced withMainSerialExecutor with continuation-based control.
    @Test("connectionChanged(.reconnected) re-runs hello and bots.list")
    func connectionChangedReconnectedRefreshes() async {
        let (helloStream, helloCont) = AsyncStream<HelloResult>.makeStream()
        let (botsStream, botsCont) = AsyncStream<[Bot]>.makeStream()

        let store = TestStore(
            initialState: AppFeature.State(
                bots: IdentifiedArray(uniqueElements: stubBots),
                daemonStatus: .restarting(attempt: 1)
            )
        ) {
            AppFeature()
        } withDependencies: {
            $0.daemonClient.hello = { for await v in helloStream { return v }; fatalError() }
            $0.daemonClient.botsList = { for await v in botsStream { return v }; fatalError() }
            $0.daemonClient.authStatus = { throw DaemonError(code: "unused", message: "not under test") }
        }

        await store.send(.daemonEvent(.connectionChanged(.reconnected))) {
            $0.daemonStatus = .connected
        }

        // Release hello first.
        helloCont.yield(stubHello)
        helloCont.finish()
        await store.receive(\.helloReceived) { $0.helloResult = stubHello }

        // Release bots.
        botsCont.yield(stubBots)
        botsCont.finish()
        await store.receive(\.botsLoaded) { $0.hasLoadedBots = true }
        await store.finish()
    }

    @Test("successive restarting events increment attempt")
    func successiveRestartingEventsIncrementAttempt() async {
        let store = TestStore(
            initialState: AppFeature.State(daemonStatus: .connected)
        ) {
            AppFeature()
        }

        await store.send(.daemonEvent(.connectionChanged(.restarting(attempt: 1)))) {
            $0.daemonStatus = .restarting(attempt: 1)
        }
        await store.send(.daemonEvent(.connectionChanged(.restarting(attempt: 2)))) {
            $0.daemonStatus = .restarting(attempt: 2)
        }
    }

    // MARK: - Bot selection

    @Test("selecting a bot creates chat state")
    func selectingBotCreatesChatState() async {
        let store = TestStore(
            initialState: AppFeature.State(
                bots: IdentifiedArray(uniqueElements: stubBots),
                daemonStatus: .connected
            )
        ) {
            AppFeature()
        }

        await store.send(.botSelected("1")) {
            $0.selectedBotID = "1"
            $0.chat = ChatFeature.State(botID: "1", botName: "Helper")
        }
    }

    @Test("selecting nil clears chat state")
    func selectingNilClearsChatState() async {
        let store = TestStore(
            initialState: AppFeature.State(
                bots: IdentifiedArray(uniqueElements: stubBots),
                selectedBotID: "1",
                daemonStatus: .connected,
                chat: ChatFeature.State(botID: "1", botName: "Helper")
            )
        ) {
            AppFeature()
        }

        await store.send(.botSelected(nil)) {
            $0.selectedBotID = nil
            $0.chat = nil
        }
    }

    @Test("selecting the same bot ID is a no-op")
    func selectingSameBotIsNoop() async {
        let store = TestStore(
            initialState: AppFeature.State(
                bots: IdentifiedArray(uniqueElements: stubBots),
                selectedBotID: "1",
                daemonStatus: .connected,
                chat: ChatFeature.State(botID: "1", botName: "Helper")
            )
        ) {
            AppFeature()
        }
        // Exhaustive: botSelected("1") early-returns .none, so no state change and no effects.
        await store.send(.botSelected("1"))
    }

    // MARK: - Main bot

    @Test("the main bot is listed first whatever its last activity")
    func mainBotSortsFirst() {
        let state = AppFeature.State(
            bots: IdentifiedArray(uniqueElements: [stubIdleBot, stubRecentlyActiveBot, stubMainBot])
        )

        // BOSSMAN was the least recently active, yet the primary flag keeps it on top;
        // the rest keep the newest-first order.
        #expect(state.sidebarBots.map(\.id) == ["bossman", "2", "3"])
    }

    @Test("bots.load selects the main bot when nothing is selected yet")
    func botsLoadedSelectsMainBot() async {
        let bots = [stubIdleBot, stubMainBot]
        let store = TestStore(initialState: AppFeature.State(daemonStatus: .connected)) {
            AppFeature()
        }

        await store.send(.botsLoaded(bots)) {
            $0.bots = IdentifiedArray(uniqueElements: bots)
            $0.hasLoadedBots = true
        }
        await store.receive(\.botSelected) {
            $0.selectedBotID = "bossman"
            $0.chat = ChatFeature.State(botID: "bossman", botName: "BOSSMAN")
        }
    }

    @Test("bots.load keeps a selection the user already made")
    func botsLoadedKeepsExistingSelection() async {
        let reloaded = [stubMainBot, stubRecentlyActiveBot]
        let store = TestStore(
            initialState: AppFeature.State(
                bots: IdentifiedArray(uniqueElements: stubBots),
                selectedBotID: "2",
                daemonStatus: .connected,
                chat: ChatFeature.State(botID: "2", botName: "Coder")
            )
        ) {
            AppFeature()
        }

        // Exhaustive: no .botSelected effect, so the main bot never takes the open chat.
        await store.send(.botsLoaded(reloaded)) {
            $0.bots = IdentifiedArray(uniqueElements: reloaded)
            $0.hasLoadedBots = true
        }
    }

    @Test("a notification tapped before bots load is not replaced by the main bot")
    func notificationSelectionSurvivesBotsLoad() async {
        let bots = [stubMainBot, stubRecentlyActiveBot]
        let store = TestStore(initialState: AppFeature.State(daemonStatus: .connected)) {
            AppFeature()
        } withDependencies: {
            $0.appWindowClient.openMain = {}
        }

        await store.send(.notificationTapped(botID: "2"))
        await store.receive(\.botSelected) {
            $0.selectedBotID = "2"
        }
        await store.finish()

        // The list arriving later must not open BOSSMAN over the tapped bot's chat.
        await store.send(.botsLoaded(bots)) {
            $0.bots = IdentifiedArray(uniqueElements: bots)
            $0.hasLoadedBots = true
            // ...and the chat the tap asked for opens now that the bot is known.
            $0.chat = ChatFeature.State(botID: "2", botName: stubRecentlyActiveBot.name)
        }
    }

    @Test("selecting a bot that is already working starts its chat with that activity")
    func selectedChatStartsWithBotActivity() async {
        let activity = BotActivity.tool(name: "web_search", label: "Searching the web")
        let store = TestStore(
            initialState: AppFeature.State(
                bots: [stubMainBot, stubRecentlyActiveBot],
                botActivities: ["2": activity]
            )
        ) {
            AppFeature()
        }

        await store.send(.botSelected("2")) {
            $0.selectedBotID = "2"
            var chat = ChatFeature.State(botID: "2", botName: stubRecentlyActiveBot.name)
            chat.activity = activity
            $0.chat = chat
        }
    }

    // MARK: - New bot

    @Test("newBotSheetDismissed re-requests composer focus only when a chat is open")
    func newBotSheetDismissedRefocusesChat() async {
        let withChat = TestStore(
            initialState: AppFeature.State(chat: ChatFeature.State(botID: "1", botName: "Helper"))
        ) {
            AppFeature()
        }
        await withChat.send(.newBotSheetDismissed)
        await withChat.receive(\.chat.composerFocusRequested) {
            $0.chat?.focus = .composer
        }

        let withoutChat = TestStore(initialState: AppFeature.State()) {
            AppFeature()
        }
        await withoutChat.send(.newBotSheetDismissed)
    }

    @Test("newBotButtonTapped presents new bot sheet")
    func newBotButtonTappedPresentsSheet() async {
        let store = TestStore(
            initialState: AppFeature.State(daemonStatus: .connected)
        ) {
            AppFeature()
        }

        await store.send(.newBotButtonTapped) {
            $0.newBot = NewBotFeature.State()
        }
    }

    @Test("new bot created selects the new bot and dismisses sheet")
    func newBotCreatedSelectsBot() async {
        let newBot = Bot(
            id: "99",
            name: "Fresh Bot",
            instructions: "",
            model: "anthropic/claude-sonnet-5-5",
            createdAt: Date(timeIntervalSince1970: 1_700_002_000)
        )

        let store = TestStore(
            initialState: AppFeature.State(
                bots: IdentifiedArray(uniqueElements: stubBots),
                daemonStatus: .connected,
                newBot: NewBotFeature.State()
            )
        ) {
            AppFeature()
        }

        // The delegate action inserts the bot and nils the sheet synchronously,
        // then dispatches .botSelected("99") as an Effect.send (received next).
        await store.send(.newBot(.presented(.delegate(.botCreated(newBot))))) {
            $0.bots[id: "99"] = newBot
            $0.newBot = nil
        }
        await store.receive(\.botSelected) {
            $0.selectedBotID = "99"
            $0.chat = ChatFeature.State(botID: "99", botName: "Fresh Bot")
        }
    }

    @Test("new bot create validates empty name")
    func newBotValidatesEmptyName() async {
        let store = TestStore(
            initialState: NewBotFeature.State()
        ) {
            NewBotFeature()
        }

        await store.send(.createButtonTapped) {
            $0.nameError = "Name is required."
        }
    }

    // MARK: - New bot tip eligibility

    @Test("tip eligible after signed-in launch with no bots")
    func tipEligibleAfterSignedInLaunchWithNoBots() async {
        let store = TestStore(initialState: AppFeature.State(daemonStatus: .connected)) {
            AppFeature()
        }

        await store.send(.authStatusReceived(stubAuthStatus)) {
            $0.isSignedIn = true
            $0.accounts = accounts(for: stubAuthStatus)
        }
        #expect(!store.state.isNewBotTipEligible)  // bot list not loaded yet
        await store.send(.botsLoaded([])) { $0.hasLoadedBots = true }
        #expect(store.state.isNewBotTipEligible)
    }

    @Test("tip not eligible when bots exist")
    func tipNotEligibleWithBots() async {
        let store = TestStore(initialState: AppFeature.State(daemonStatus: .connected)) {
            AppFeature()
        }

        await store.send(.authStatusReceived(stubAuthStatus)) {
            $0.isSignedIn = true
            $0.accounts = accounts(for: stubAuthStatus)
        }
        await store.send(.botsLoaded(stubBots)) {
            $0.bots = IdentifiedArray(uniqueElements: stubBots)
            $0.hasLoadedBots = true
        }
        #expect(!store.state.isNewBotTipEligible)
    }

    @Test("tip becomes eligible after login authenticates")
    func tipEligibleAfterLoginAuthenticated() async {
        let store = TestStore(
            initialState: AppFeature.State(
                daemonStatus: .connected,
                hasLoadedBots: true,
                login: LoginFeature.State()
            )
        ) {
            AppFeature()
        }

        #expect(!store.state.isNewBotTipEligible)
        await store.send(.login(.presented(.delegate(.authenticated)))) {
            $0.isSignedIn = true
            $0.login = nil
        }
        #expect(store.state.isNewBotTipEligible)
    }

    @Test("tip not eligible after the last provider signs out")
    func tipNotEligibleAfterSignOut() async {
        let store = TestStore(
            initialState: AppFeature.State(
                daemonStatus: .connected,
                isSignedIn: true,
                hasLoadedBots: true
            )
        ) {
            AppFeature()
        }

        #expect(store.state.isNewBotTipEligible)
        await store.send(.daemonEvent(.authChanged(stubNoCredentialStatus))) {
            $0.authEpoch = 1
            $0.isSignedIn = false
            $0.accounts = accounts(for: stubNoCredentialStatus)
            $0.login = LoginFeature.State()
        }
        #expect(!store.state.isNewBotTipEligible)
    }

    @Test("tip not eligible after auth_required")
    func tipNotEligibleAfterAuthRequired() async {
        let store = TestStore(
            initialState: AppFeature.State(
                daemonStatus: .connected,
                isSignedIn: true,
                hasLoadedBots: true,
                accounts: accounts(for: stubAuthStatus)
            )
        ) {
            AppFeature()
        } withDependencies: {
            $0.daemonClient.authStatus = { stubAuthStatus }
        }

        await store.send(.daemonEvent(.botError(botID: "1", code: "auth_required", message: "No credentials", background: false, providerID: "anthropic")))
        await store.receive(\._authRequiredChecked) {
            $0.isSignedIn = false
            $0.login = LoginFeature.State()
        }
        #expect(!store.state.isNewBotTipEligible)
    }

    @Test("tip not eligible after a bot is created")
    func tipNotEligibleAfterBotCreated() async {
        let newBot = Bot(
            id: "99",
            name: "Fresh Bot",
            instructions: "",
            model: "anthropic/claude-sonnet-5-5",
            createdAt: Date(timeIntervalSince1970: 1_700_002_000)
        )
        let store = TestStore(
            initialState: AppFeature.State(
                daemonStatus: .connected,
                isSignedIn: true,
                hasLoadedBots: true,
                newBot: NewBotFeature.State()
            )
        ) {
            AppFeature()
        }

        #expect(store.state.isNewBotTipEligible)
        await store.send(.newBot(.presented(.delegate(.botCreated(newBot))))) {
            $0.bots[id: "99"] = newBot
            $0.newBot = nil
        }
        await store.receive(\.botSelected) {
            $0.selectedBotID = "99"
            $0.chat = ChatFeature.State(botID: "99", botName: "Fresh Bot")
        }
        #expect(!store.state.isNewBotTipEligible)
    }

    // MARK: - Auth required → login

    @Test("auth_required naming the active provider presents the login sheet")
    func authRequiredActiveProviderPresentsLogin() async {
        let store = TestStore(
            initialState: AppFeature.State(
                bots: IdentifiedArray(uniqueElements: stubBots),
                daemonStatus: .connected,
                isSignedIn: true,
                accounts: accounts(for: bothSignedIn(active: "openai"))
            )
        ) {
            AppFeature()
        } withDependencies: {
            $0.daemonClient.authStatus = { bothSignedIn(active: "openai") }
        }

        await store.send(.daemonEvent(.botError(botID: "1", code: "auth_required", message: "ChatGPT sign-in has expired or is missing.", background: false, providerID: "openai")))
        await store.receive(\._authRequiredChecked) {
            $0.isSignedIn = false
            $0.login = LoginFeature.State()
        }
    }

    @Test("an old provider's auth_required arriving BEFORE auth.changed shows no sheet")
    func staleAuthRequiredBeforeAuthChanged() async {
        // Cached state still says Claude is active, but the daemon has already switched
        // to ChatGPT: the fresh auth.status (served after the switch) decides.
        let store = TestStore(
            initialState: AppFeature.State(
                daemonStatus: .connected,
                isSignedIn: true,
                accounts: accounts(for: bothSignedIn(active: "anthropic"))
            )
        ) {
            AppFeature()
        } withDependencies: {
            $0.daemonClient.authStatus = { bothSignedIn(active: "openai") }
        }

        await store.send(.daemonEvent(.botError(botID: "9", code: "auth_required", message: "x", background: false, providerID: "anthropic")))
        await store.receive(\._authRequiredChecked) {
            $0.accounts = accounts(for: bothSignedIn(active: "openai"))
        }
        #expect(store.state.login == nil)
        #expect(store.state.isSignedIn)

        // The auth.changed that follows changes nothing more.
        await store.send(.daemonEvent(.authChanged(bothSignedIn(active: "openai")))) {
            $0.authEpoch = 1
        }
        #expect(store.state.login == nil)
    }

    @Test("an old provider's auth_required arriving AFTER auth.changed shows no sheet")
    func staleAuthRequiredAfterAuthChanged() async {
        let store = TestStore(
            initialState: AppFeature.State(
                daemonStatus: .connected,
                isSignedIn: true,
                accounts: accounts(for: bothSignedIn(active: "anthropic"))
            )
        ) {
            AppFeature()
        } withDependencies: {
            $0.daemonClient.authStatus = { bothSignedIn(active: "openai") }
        }

        await store.send(.daemonEvent(.authChanged(bothSignedIn(active: "openai")))) {
            $0.authEpoch = 1
            $0.accounts = accounts(for: bothSignedIn(active: "openai"))
        }
        await store.send(.daemonEvent(.botError(botID: "9", code: "auth_required", message: "x", background: false, providerID: "anthropic")))
        await store.receive(\._authRequiredChecked)
        #expect(store.state.login == nil)
    }

    @Test("a rejected send names its provider: the active one opens the sheet, another does not")
    func rejectedSendDecidesByProvider() async {
        let store = TestStore(
            initialState: AppFeature.State(
                bots: IdentifiedArray(uniqueElements: stubBots),
                selectedBotID: "1",
                daemonStatus: .connected,
                isSignedIn: true,
                chat: ChatFeature.State(botID: "1", botName: "Helper"),
                accounts: accounts(for: bothSignedIn(active: "openai"))
            )
        ) {
            AppFeature()
        } withDependencies: {
            $0.daemonClient.authStatus = { bothSignedIn(active: "openai") }
        }

        await store.send(.chat(.delegate(.authRequired(providerID: "anthropic"))))
        await store.receive(\._authRequiredChecked)
        #expect(store.state.login == nil)

        await store.send(.chat(.delegate(.authRequired(providerID: "openai"))))
        await store.receive(\._authRequiredChecked) {
            $0.isSignedIn = false
            $0.login = LoginFeature.State()
        }
    }

    @Test("auth_required naming a non-active provider shows no sheet but keeps the failed message")
    func authRequiredNonActiveProviderShowsNoSheet() async {
        var chat = chatState()
        chat.lastUserClientMessageID = "client-1"
        let store = TestStore(
            initialState: AppFeature.State(
                bots: IdentifiedArray(uniqueElements: stubBots),
                selectedBotID: "1",
                daemonStatus: .connected,
                isSignedIn: true,
                chat: chat,
                accounts: accounts(for: bothSignedIn(active: "openai"))
            )
        ) {
            AppFeature()
        } withDependencies: {
            $0.date.now = Date(timeIntervalSince1970: 1_700_000_000)
            $0.uuid = .constant(UUID(uuidString: "00000000-0000-0000-0000-0000000000AB")!)
            $0.daemonClient.authStatus = { bothSignedIn(active: "openai") }
        }

        await store.send(.daemonEvent(.botError(botID: "1", code: "auth_required", message: "Claude sign-in has expired or is missing.", background: false, providerID: "anthropic")))
        await store.receive(\.chat) {
            $0.chat?.messages = [
                ChatMessage(
                    id: "00000000-0000-0000-0000-0000000000AB",
                    role: "assistant",
                    text: "Claude sign-in has expired or is missing.",
                    createdAt: Date(timeIntervalSince1970: 1_700_000_000),
                    kind: .botError(message: "Claude sign-in has expired or is missing.", retryClientMessageID: "client-1")
                )
            ]
        }
        await store.receive(\._authRequiredChecked)
        #expect(store.state.login == nil)
    }

    @Test("auth_required naming no provider shows the sheet only while signed out")
    func authRequiredUnnamedProvider() async {
        let signedIn = TestStore(
            initialState: AppFeature.State(
                bots: IdentifiedArray(uniqueElements: stubBots),
                selectedBotID: "1",
                daemonStatus: .connected,
                isSignedIn: true,
                chat: ChatFeature.State(botID: "1", botName: "Helper"),
                accounts: accounts(for: stubAuthStatus)
            )
        ) {
            AppFeature()
        }
        // A bot whose chat is not open: only the sheet decision runs.
        await signedIn.send(.daemonEvent(.botError(botID: "2", code: "auth_required", message: "Sign-in has expired or is missing.", background: false)))
        await signedIn.send(.chat(.delegate(.authRequired(providerID: nil))))
        #expect(signedIn.state.login == nil)

        let signedOut = TestStore(
            initialState: AppFeature.State(
                bots: IdentifiedArray(uniqueElements: stubBots),
                daemonStatus: .connected,
                isSignedIn: false
            )
        ) {
            AppFeature()
        }
        await signedOut.send(.daemonEvent(.botError(botID: "1", code: "auth_required", message: "Sign-in has expired or is missing.", background: false))) {
            $0.login = LoginFeature.State()
        }
    }

    @Test("an open sign-in sheet is not replaced by a later auth_required")
    func authRequiredKeepsOpenSheet() async {
        var login = LoginFeature.State()
        login.loginID = "login-1"
        let store = TestStore(
            initialState: AppFeature.State(
                daemonStatus: .connected,
                isSignedIn: false,
                login: login
            )
        ) {
            AppFeature()
        }
        await store.send(.daemonEvent(.botError(botID: "2", code: "auth_required", message: "Sign-in has expired or is missing.", background: false)))
        #expect(store.state.login?.loginID == "login-1")
    }

    @Test("not_eligible and usage_limit are ordinary bot errors: no sheet")
    func eligibilityAndUsageErrorsAreOrdinary() async {
        for (code, message) in [
            ("not_eligible", "Your ChatGPT plan can't be used from other apps."),
            ("usage_limit", "You've reached your ChatGPT usage limit."),
        ] {
            var chat = chatState()
            chat.lastUserClientMessageID = "client-1"
            let store = TestStore(
                initialState: AppFeature.State(
                    bots: IdentifiedArray(uniqueElements: stubBots),
                    selectedBotID: "1",
                    daemonStatus: .connected,
                    isSignedIn: true,
                    chat: chat,
                    accounts: accounts(for: bothSignedIn(active: "openai"))
                )
            ) {
                AppFeature()
            } withDependencies: {
                $0.date.now = Date(timeIntervalSince1970: 1_700_000_000)
                $0.uuid = .constant(UUID(uuidString: "00000000-0000-0000-0000-0000000000AB")!)
            }
            await store.send(.daemonEvent(.botError(botID: "1", code: code, message: message, background: false, providerID: "openai")))
            await store.receive(\.chat) {
                $0.chat?.messages = [
                    ChatMessage(
                        id: "00000000-0000-0000-0000-0000000000AB",
                        role: "assistant",
                        text: message,
                        createdAt: Date(timeIntervalSince1970: 1_700_000_000),
                        kind: .botError(message: message, retryClientMessageID: "client-1")
                    )
                ]
            }
            #expect(store.state.login == nil)
            #expect(store.state.isSignedIn)
        }
    }

    @Test("a bot.error for the open chat is forwarded with the daemon's background marker")
    func botErrorForwardsBackgroundMarker() async {
        // A send is on record, so a non-background error would offer Retry for it.
        var chat = chatState()
        chat.lastUserClientMessageID = "client-1"
        let store = TestStore(
            initialState: AppFeature.State(
                bots: IdentifiedArray(uniqueElements: stubBots),
                selectedBotID: "1",
                daemonStatus: .connected,
                chat: chat
            )
        ) {
            AppFeature()
        } withDependencies: {
            $0.date.now = Date(timeIntervalSince1970: 1_700_000_000)
            $0.uuid = .constant(UUID(uuidString: "00000000-0000-0000-0000-0000000000AB")!)
        }

        await store.send(
            .daemonEvent(
                .botError(botID: "1", code: "generation_failed", message: "Generation failed.", background: true)
            )
        )
        // The marker survives the hop: the inline error offers no Retry.
        await store.receive(\.chat) {
            $0.chat?.activity = .idle
            $0.chat?.messages = [
                ChatMessage(
                    id: "00000000-0000-0000-0000-0000000000AB",
                    role: "assistant",
                    text: "Generation failed.",
                    createdAt: Date(timeIntervalSince1970: 1_700_000_000),
                    kind: .botError(message: "Generation failed.", retryClientMessageID: nil)
                )
            ]
        }
    }

    // MARK: - Accounts

    @Test("auth.changed updates the accounts, including the fallback after a sign-out")
    func authChangedUpdatesAccounts() async {
        let both = bothSignedIn(active: "anthropic")
        let store = TestStore(
            initialState: AppFeature.State(
                daemonStatus: .connected,
                isSignedIn: true,
                accounts: accounts(for: both)
            )
        ) {
            AppFeature()
        }

        // Claude signs out; the bots move to ChatGPT, so no sheet.
        let fallback = AuthStatusResult(
            providers: [
                ProviderStatus(providerID: "anthropic", type: nil, source: nil),
                ProviderStatus(providerID: "openai", type: "oauth", source: "stored"),
            ],
            activeProvider: "openai"
        )
        await store.send(.daemonEvent(.authChanged(fallback))) {
            $0.authEpoch = 1
            $0.accounts = accounts(for: fallback)
        }
        #expect(store.state.login == nil)
        #expect(store.state.accounts.activeProvider == .openai)

        // The last provider signs out: the sheet comes up.
        await store.send(.daemonEvent(.authChanged(stubNoCredentialStatus))) {
            $0.authEpoch = 2
            $0.isSignedIn = false
            $0.accounts = accounts(for: stubNoCredentialStatus)
            $0.login = LoginFeature.State()
        }
    }

    @Test("Accounts Sign In opens the sheet and starts that provider's login")
    func accountsSignInStartsLogin() async {
        let requested = LockIsolated<[String]>([])
        let store = TestStore(
            initialState: AppFeature.State(
                daemonStatus: .connected,
                isSignedIn: true,
                accounts: accounts(for: stubAuthStatus)
            )
        ) {
            AppFeature()
        } withDependencies: {
            $0.daemonClient.authLogin = { providerID, _ in
                requested.withValue { $0.append(providerID) }
                return "login-1"
            }
        }
        store.exhaustivity = .off

        await store.send(.accounts(.signInButtonTapped(.openai)))
        await store.receive(\.accounts.delegate.signInRequested)
        await store.receive(\.login.presented.signInButtonTapped)
        await store.receive(\.login.presented._loginStarted)
        #expect(requested.value == ["openai"])
        #expect(store.state.login?.provider == .openai)
        #expect(store.state.login?.loginID == "login-1")
        #expect(store.state.loginHost == .settings)
    }

    @Test("launch and auth_required present the sheet in the main window")
    func launchAndAuthRequiredUseMainHost() async {
        let store = TestStore(initialState: AppFeature.State(daemonStatus: .connected, isSignedIn: true)) {
            AppFeature()
        }
        await store.send(.authStatusReceived(stubNoCredentialStatus)) {
            $0.isSignedIn = false
            $0.accounts = accounts(for: stubNoCredentialStatus)
            $0.login = LoginFeature.State()
        }
        #expect(store.state.loginHost == .main)

        let required = TestStore(
            initialState: AppFeature.State(
                daemonStatus: .connected,
                isSignedIn: true,
                accounts: accounts(for: stubAuthStatus)
            )
        ) {
            AppFeature()
        } withDependencies: {
            $0.daemonClient.authStatus = { stubAuthStatus }
        }
        await required.send(.daemonEvent(.botError(botID: "9", code: "auth_required", message: "x", background: false, providerID: "anthropic")))
        await required.receive(\._authRequiredChecked) {
            $0.isSignedIn = false
            $0.login = LoginFeature.State()
        }
        #expect(required.state.loginHost == .main)
    }

    @Test("closing Settings cancels its sign-in and re-presents in main when signed out")
    func settingsClosedCancelsHostedLogin() async {
        let cancelled = LockIsolated<[String]>([])
        var login = LoginFeature.State()
        login.loginID = "login-1"
        let store = TestStore(
            initialState: AppFeature.State(
                daemonStatus: .connected,
                isSignedIn: false,
                login: login,
                loginHost: .settings
            )
        ) {
            AppFeature()
        } withDependencies: {
            $0.daemonClient.authCancel = { id in
                cancelled.withValue { $0.append(id) }
                return true
            }
        }
        await store.send(.settingsClosed) {
            $0.login = nil
            $0.loginHost = .main
        }
        await store.receive(\._presentMainLogin) { $0.login = LoginFeature.State() }
        await store.finish()
        #expect(cancelled.value == ["login-1"])
    }

    /// A login whose `auth.login` reply the test releases by hand. Unlike an `AsyncStream`
    /// loop, a checked continuation ignores task cancellation, like the real controller.
    private func suspendedLogin() -> (
        login: @Sendable (String, String?) async throws -> String,
        release: @Sendable (String) -> Void
    ) {
        let continuation = LockIsolated<CheckedContinuation<String, Never>?>(nil)
        return (
            { _, _ in
                await withCheckedContinuation { cont in continuation.setValue(cont) }
            },
            { id in continuation.value?.resume(returning: id) }
        )
    }

    @Test("closing Settings before auth.login answers still cancels that login when its id arrives")
    func settingsClosedBeforeLoginIDCancelsLate() async {
        for signedIn in [true, false] {
            let cancelled = LockIsolated<[String]>([])
            let suspended = suspendedLogin()
            let store = TestStore(
                initialState: AppFeature.State(
                    daemonStatus: .connected,
                    isSignedIn: signedIn,
                    accounts: accounts(for: signedIn ? stubAuthStatus : stubNoCredentialStatus)
                )
            ) {
                AppFeature()
            } withDependencies: {
                $0.daemonClient.authLogin = suspended.login
                $0.daemonClient.authCancel = { id in
                    cancelled.withValue { $0.append(id) }
                    return true
                }
            }
            store.exhaustivity = .off

            await store.send(.accounts(.signInButtonTapped(.openai)))
            await store.receive(\.login.presented.signInButtonTapped)
            #expect(store.state.loginHost == .settings)

            // Settings closes while the login request is still unanswered.
            await store.send(.settingsClosed)
            #expect(cancelled.value.isEmpty)

            suspended.release("login-late")
            await store.finish()
            #expect(cancelled.value == ["login-late"])
        }
    }

    @Test("dismissing the sheet before auth.login answers still cancels that login")
    func sheetDismissedBeforeLoginIDCancelsLate() async {
        let cancelled = LockIsolated<[String]>([])
        let suspended = suspendedLogin()
        let store = TestStore(
            initialState: AppFeature.State(daemonStatus: .connected, isSignedIn: false)
        ) {
            AppFeature()
        } withDependencies: {
            $0.daemonClient.authLogin = suspended.login
            $0.daemonClient.authCancel = { id in
                cancelled.withValue { $0.append(id) }
                return true
            }
        }
        store.exhaustivity = .off
        await store.send(.authStatusReceived(stubNoCredentialStatus))
        await store.send(.login(.presented(.signInButtonTapped(.anthropic))))
        await store.send(.login(.dismiss))
        suspended.release("login-late")
        await store.finish()
        #expect(cancelled.value == ["login-late"])
    }

    @Test("Accounts Sign In takes over an idle chooser but never a live OAuth attempt")
    func accountsSignInTakesOverIdleChooser() async {
        let requested = LockIsolated<[String]>([])
        let store = TestStore(
            initialState: AppFeature.State(
                daemonStatus: .connected,
                isSignedIn: false,
                login: LoginFeature.State(),
                loginHost: .main
            )
        ) {
            AppFeature()
        } withDependencies: {
            $0.daemonClient.authLogin = { providerID, _ in
                requested.withValue { $0.append(providerID) }
                return "login-1"
            }
        }
        store.exhaustivity = .off

        await store.send(.accounts(.signInButtonTapped(.openai)))
        await store.finish()
        await store.skipReceivedActions()
        #expect(store.state.loginHost == .settings)
        #expect(store.state.login?.loginID == "login-1")
        #expect(requested.value == ["openai"])

        // A second tap while that attempt is live changes nothing.
        await store.send(.accounts(.signInButtonTapped(.anthropic)))
        await store.finish()
        await store.skipReceivedActions()
        #expect(requested.value == ["openai"])
        #expect(store.state.login?.provider == .openai)
    }

    @Test("a reconnect returns an interrupted sign-in to a retryable chooser")
    func reconnectResetsInterruptedLogin() async {
        var login = LoginFeature.State()
        login.provider = .openai
        login.screen = .oauthInProgress
        login.loginID = "dead-login"
        login.oauthURL = "https://example.com/auth"
        let store = TestStore(
            initialState: AppFeature.State(daemonStatus: .connected, isSignedIn: false, login: login)
        ) {
            AppFeature()
        } withDependencies: {
            $0.daemonClient.hello = { stubHello }
            $0.daemonClient.botsList = { [] }
            $0.daemonClient.authStatus = { stubNoCredentialStatus }
        }
        store.exhaustivity = .off

        await store.send(.daemonEvent(.connectionChanged(.reconnected)))
        await store.finish()
        await store.skipReceivedActions()
        let reset = store.state.login
        #expect(reset?.screen == .chooser)
        #expect(reset?.loginID == nil)
        #expect(reset?.oauthURL == nil)
        #expect(reset?.errorMessage == "Sign-in was interrupted. Try again.")
        #expect(reset?.isIdleChooser == true)
    }

    @Test("a late auth.status reply cannot undo a newer auth.changed")
    func lateAuthStatusIsDiscarded() async {
        let (gate, release) = AsyncStream<Void>.makeStream()
        let old = bothSignedIn(active: "anthropic")
        let new = bothSignedIn(active: "openai")
        let store = TestStore(
            initialState: AppFeature.State(
                daemonStatus: .connected,
                isSignedIn: true,
                accounts: accounts(for: old)
            )
        ) {
            AppFeature()
        } withDependencies: {
            // The daemon answers with the old snapshot, but only after the new event.
            $0.daemonClient.authStatus = {
                for await _ in gate { break }
                return old
            }
            $0.daemonClient.hello = { stubHello }
            $0.daemonClient.botsList = { [] }
        }
        store.exhaustivity = .off

        await store.send(.daemonEvent(.connectionChanged(.reconnected)))
        await store.send(.daemonEvent(.authChanged(new)))
        #expect(store.state.accounts.activeProvider == .openai)
        release.yield()
        await store.finish()
        await store.skipReceivedActions()
        #expect(store.state.accounts.activeProvider == .openai)
    }

    @Test("a late auth.status for an auth_required check is discarded and the decision uses current state")
    func lateAuthRequiredCheckUsesCurrentState() async {
        let (gate, release) = AsyncStream<Void>.makeStream()
        let old = bothSignedIn(active: "anthropic")
        let new = bothSignedIn(active: "openai")
        let store = TestStore(
            initialState: AppFeature.State(
                daemonStatus: .connected,
                isSignedIn: true,
                accounts: accounts(for: old)
            )
        ) {
            AppFeature()
        } withDependencies: {
            $0.daemonClient.authStatus = {
                for await _ in gate { break }
                return old
            }
        }
        store.exhaustivity = .off

        // Claude (cached as active) fails; the check's reply is held.
        await store.send(.daemonEvent(.botError(botID: "9", code: "auth_required", message: "x", background: false, providerID: "anthropic")))
        await store.send(.daemonEvent(.authChanged(new)))
        release.yield()
        await store.finish()
        await store.skipReceivedActions()
        // The stale snapshot would have kept Claude active and opened its sheet.
        #expect(store.state.accounts.activeProvider == .openai)
        #expect(store.state.login == nil)
        #expect(store.state.isSignedIn)
    }

    @Test("a stale auth_required check drops the login decision entirely")
    func staleAuthRequiredCheckShowsNoSheet() async {
        let (gate, release) = AsyncStream<Void>.makeStream()
        let status = bothSignedIn(active: "anthropic")
        let store = TestStore(
            initialState: AppFeature.State(
                daemonStatus: .connected,
                isSignedIn: true,
                accounts: accounts(for: status)
            )
        ) {
            AppFeature()
        } withDependencies: {
            $0.daemonClient.authStatus = {
                for await _ in gate { break }
                return status
            }
        }
        store.exhaustivity = .off

        // Claude 401 starts a read; Claude re-auth (auth.changed, still active) lands first.
        await store.send(.daemonEvent(.botError(botID: "9", code: "auth_required", message: "x", background: false, providerID: "anthropic")))
        await store.send(.daemonEvent(.authChanged(status)))
        release.yield()
        await store.finish()
        await store.skipReceivedActions()
        #expect(store.state.login == nil)
        #expect(store.state.isSignedIn)
    }

    @Test("after a reconnect, a re-auth of an already signed-in provider keeps the retry prompt")
    func reconnectKeepsRetryForReauth() async {
        let status = bothSignedIn(active: "anthropic")
        var initial = interruptedLoginState(provider: .anthropic)
        initial.accounts = accounts(for: status)
        initial.isSignedIn = true
        let store = TestStore(initialState: initial) {
            AppFeature()
        } withDependencies: {
            $0.daemonClient.hello = { stubHello }
            $0.daemonClient.botsList = { [] }
            $0.daemonClient.authStatus = { status }
        }
        store.exhaustivity = .off

        await store.send(.daemonEvent(.connectionChanged(.reconnected)))
        await store.finish()
        await store.skipReceivedActions()
        #expect(store.state.login?.isIdleChooser == true)
        #expect(store.state.login?.errorMessage == "Sign-in was interrupted. Try again.")
    }

    @Test("a sign-out reply re-reads auth.status, so a daemon without auth.changed still updates the row")
    func signOutRereadsStatus() async {
        let both = bothSignedIn(active: "anthropic")
        let after = AuthStatusResult(
            providers: [
                ProviderStatus(providerID: "anthropic", type: "oauth", source: "stored"),
                ProviderStatus(providerID: "openai", type: nil, source: nil),
            ],
            activeProvider: "anthropic"
        )
        let store = TestStore(
            initialState: AppFeature.State(daemonStatus: .connected, isSignedIn: true, accounts: accounts(for: both))
        ) {
            AppFeature()
        } withDependencies: {
            $0.daemonClient.authLogout = { _ in AuthLogoutResult(loggedOut: true, activeProvider: nil) }
            $0.daemonClient.authStatus = { after }
        }
        store.exhaustivity = .off

        await store.send(.accounts(.signOutButtonTapped(.openai)))
        await store.finish()
        await store.skipReceivedActions()
        #expect(!store.state.accounts.isSignedIn(.openai))
        #expect(store.state.accounts.isSignedIn(.anthropic))
    }

    private func interruptedLoginState(provider: AuthProvider) -> AppFeature.State {
        var login = LoginFeature.State()
        login.provider = provider
        login.screen = .oauthInProgress
        login.loginID = "dead-login"
        return AppFeature.State(daemonStatus: .connected, isSignedIn: false, login: login)
    }

    @Test("after a reconnect, an interrupted sign-in that actually succeeded dismisses the sheet")
    func reconnectDismissesSucceededLogin() async {
        let signedIn = AuthStatusResult(
            providers: [
                ProviderStatus(providerID: "anthropic", type: nil, source: nil),
                ProviderStatus(providerID: "openai", type: "oauth", source: "stored"),
            ],
            activeProvider: "openai"
        )
        let store = TestStore(initialState: interruptedLoginState(provider: .openai)) {
            AppFeature()
        } withDependencies: {
            $0.daemonClient.hello = { stubHello }
            $0.daemonClient.botsList = { [] }
            $0.daemonClient.authStatus = { signedIn }
        }
        store.exhaustivity = .off

        await store.send(.daemonEvent(.connectionChanged(.reconnected)))
        await store.finish()
        await store.skipReceivedActions()
        #expect(store.state.login == nil)
        #expect(store.state.isSignedIn)
    }

    @Test("after a reconnect, an interrupted sign-in that did not succeed stays a retryable chooser")
    func reconnectKeepsFailedLoginRetryable() async {
        // Claude is signed in, but the interrupted attempt was for ChatGPT.
        let status = AuthStatusResult(
            providers: [
                ProviderStatus(providerID: "anthropic", type: "oauth", source: "stored"),
                ProviderStatus(providerID: "openai", type: nil, source: nil),
            ],
            activeProvider: "anthropic"
        )
        let store = TestStore(initialState: interruptedLoginState(provider: .openai)) {
            AppFeature()
        } withDependencies: {
            $0.daemonClient.hello = { stubHello }
            $0.daemonClient.botsList = { [] }
            $0.daemonClient.authStatus = { status }
        }
        store.exhaustivity = .off

        await store.send(.daemonEvent(.connectionChanged(.reconnected)))
        await store.finish()
        await store.skipReceivedActions()
        #expect(store.state.login?.isIdleChooser == true)
        #expect(store.state.login?.errorMessage == "Sign-in was interrupted. Try again.")
    }

    @Test("a reconnect resets a loaded Connectors pane: pending sign-in cleared, rows replaced")
    func reconnectResetsConnectors() async {
        var connectors = ConnectorsFeature.State()
        connectors.connectors = [Connector(id: "sentry", name: "Sentry", status: .connecting)]
        connectors.signingInID = "sentry"
        connectors.actionErrors["notion"] = "old error"
        let store = TestStore(
            initialState: AppFeature.State(daemonStatus: .connected, isSignedIn: true, connectors: connectors)
        ) {
            AppFeature()
        } withDependencies: {
            $0.daemonClient.hello = { stubHello }
            $0.daemonClient.botsList = { [] }
            $0.daemonClient.authStatus = { stubAuthStatus }
            $0.daemonClient.connectorsList = {
                [Connector(id: "sentry", name: "Sentry", status: .signedOut)]
            }
        }
        store.exhaustivity = .off

        await store.send(.daemonEvent(.connectionChanged(.reconnected)))
        await store.finish()
        await store.skipReceivedActions()
        #expect(store.state.connectors.signingInID == nil)
        #expect(store.state.connectors.actionErrors.isEmpty)
        #expect(store.state.connectors.connectors[id: "sentry"]?.status == .signedOut)
    }

    @Test("closing Settings while signed in just cancels the sign-in")
    func settingsClosedSignedIn() async {
        let cancelled = LockIsolated<[String]>([])
        var login = LoginFeature.State()
        login.loginID = "login-1"
        let store = TestStore(
            initialState: AppFeature.State(
                daemonStatus: .connected,
                isSignedIn: true,
                login: login,
                loginHost: .settings
            )
        ) {
            AppFeature()
        } withDependencies: {
            $0.daemonClient.authCancel = { id in
                cancelled.withValue { $0.append(id) }
                return true
            }
        }
        await store.send(.settingsClosed) {
            $0.login = nil
            $0.loginHost = .main
        }
        await store.finish()
        #expect(cancelled.value == ["login-1"])
    }

    @Test("closing Settings with no login, or a main-hosted one, does nothing")
    func settingsClosedIgnored() async {
        let none = TestStore(initialState: AppFeature.State(daemonStatus: .connected)) { AppFeature() }
        await none.send(.settingsClosed)

        let main = TestStore(
            initialState: AppFeature.State(daemonStatus: .connected, isSignedIn: false, login: LoginFeature.State())
        ) { AppFeature() }
        await main.send(.settingsClosed)
    }

    @Test("auth.failed with a code reaches the sheet; the daemon's message is shown")
    func authFailedCodeReachesSheet() async {
        var login = LoginFeature.State()
        login.screen = .oauthInProgress
        login.loginID = "login-1"
        let store = TestStore(
            initialState: AppFeature.State(daemonStatus: .connected, login: login)
        ) {
            AppFeature()
        }
        let message = "ChatGPT sign-in worked, but GPT-6.2 Sol isn't available for this account."
        await store.send(.daemonEvent(.authFailed(loginID: "login-1", message: message, code: "model_unavailable")))
        await store.receive({ action in
            guard case .login(.presented(.loginFailed("login-1", message, "model_unavailable"))) = action else { return false }
            return true
        }) {
            $0.login?.screen = .chooser
            $0.login?.loginID = nil
            $0.login?.errorMessage = message
        }
    }

    @Test("a daemon reconnect re-reads auth.status")
    func reconnectRereadsAuthStatus() async {
        let both = bothSignedIn(active: "openai")
        let store = TestStore(initialState: AppFeature.State(daemonStatus: .connected)) {
            AppFeature()
        } withDependencies: {
            $0.daemonClient.hello = { stubHello }
            $0.daemonClient.botsList = { [] }
            $0.daemonClient.authStatus = { both }
        }
        store.exhaustivity = .off

        await store.send(.daemonEvent(.connectionChanged(.reconnected)))
        await store.finish()
        await store.skipReceivedActions()
        #expect(store.state.accounts.activeProvider == .openai)
        #expect(store.state.isSignedIn)
    }

    /// Gap (7): replaced withMainSerialExecutor with continuation-based control.
    @Test("no-credential auth.status presents login at launch")
    func noCredentialAuthStatusPresentsLogin() async {
        let (events, eventCont) = AsyncStream<DaemonEvent>.makeStream()
        let (helloStream, helloCont) = AsyncStream<HelloResult>.makeStream()
        let (botsStream, botsCont) = AsyncStream<[Bot]>.makeStream()
        let (authStream, authCont) = AsyncStream<AuthStatusResult>.makeStream()

        let store = TestStore(initialState: AppFeature.State()) {
            AppFeature()
        } withDependencies: {
            $0.daemonClient.events = { events }
            $0.daemonClient.hello = { for await v in helloStream { return v }; fatalError() }
            $0.daemonClient.botsList = { for await v in botsStream { return v }; fatalError() }
            $0.daemonClient.authStatus = { for await v in authStream { return v }; fatalError() }
        }

        await store.send(.connectSucceeded) { $0.daemonStatus = .connected }

        // Release auth — no credentials → login sheet presented.
        authCont.yield(stubNoCredentialStatus)
        authCont.finish()
        await store.receive(\.authStatusReceived) {
            $0.login = LoginFeature.State()
            $0.accounts = accounts(for: stubNoCredentialStatus)
        }

        // Release bots.
        botsCont.yield([])
        botsCont.finish()
        await store.receive(\.botsLoaded) { $0.hasLoadedBots = true }

        // Release hello.
        helloCont.yield(stubHello)
        helloCont.finish()
        await store.receive(\.helloReceived) { $0.helloResult = stubHello }

        eventCont.finish()
        await store.receive(\.daemonStreamEnded) {
            $0.daemonStatus = .error("Daemon disconnected unexpectedly.")
        }
        await store.finish()
    }

    // MARK: - Notifications

    @Test("message.completed for unselected bot increments unread and posts notification")
    func messageCompletedForUnselectedBotIncrementsUnread() async {
        let notifPosted = LockIsolated(false)
        let completedMessage = Message(
            id: "101",
            role: "assistant",
            text: "Hello!",
            createdAt: Date(timeIntervalSince1970: 1_700_000_100)
        )

        let store = TestStore(
            initialState: AppFeature.State(
                bots: IdentifiedArray(uniqueElements: stubBots),
                selectedBotID: "1",   // Bot "2" is NOT selected
                daemonStatus: .connected
            )
        ) {
            AppFeature()
        } withDependencies: {
            $0.notificationsClient.post = { _, _, _, _ in notifPosted.setValue(true) }
        }

        await store.send(.daemonEvent(.messageCompleted(botID: "2", messageID: "msg-abc", message: completedMessage))) {
            $0.unreadCounts["2"] = 1
        }

        // Notification should have been posted (effect runs async)
        await store.finish()
        #expect(notifPosted.value)
    }

    @Test("message.completed for selected bot with app active does NOT post notification")
    func messageCompletedForSelectedBotDoesNotNotify() async {
        let notifPosted = LockIsolated(false)
        let completedMessage = Message(
            id: "102",
            role: "assistant",
            text: "Hello!",
            createdAt: Date(timeIntervalSince1970: 1_700_000_100)
        )

        let store = TestStore(
            initialState: AppFeature.State(
                bots: IdentifiedArray(uniqueElements: stubBots),
                selectedBotID: "1",
                daemonStatus: .connected,
                isAppActive: true,
                chat: ChatFeature.State(botID: "1", botName: "Helper")
            )
        ) {
            AppFeature()
        } withDependencies: {
            $0.notificationsClient.post = { _, _, _, _ in notifPosted.setValue(true) }
        }

        // Bot "1" IS selected and app IS active: no unread increment, no notification.
        // The message is still forwarded to the chat child via Effect.send.
        await store.send(.daemonEvent(.messageCompleted(botID: "1", messageID: "msg-xyz", message: completedMessage)))
        await store.receive(\.chat) {
            $0.chat?.messages.append(ChatMessage.from(completedMessage))
        }
        await store.finish()

        // No notification for the currently selected, active bot.
        #expect(!notifPosted.value)
    }

    @Test("message.completed for selected bot but app inactive DOES post notification")
    func messageCompletedAppInactiveNotifies() async {
        let notifPosted = LockIsolated(false)
        let completedMessage = Message(
            id: "103",
            role: "assistant",
            text: "Hello!",
            createdAt: Date(timeIntervalSince1970: 1_700_000_100)
        )

        let store = TestStore(
            initialState: AppFeature.State(
                bots: IdentifiedArray(uniqueElements: stubBots),
                selectedBotID: "1",
                daemonStatus: .connected,
                isAppActive: false,  // App is in background
                chat: ChatFeature.State(botID: "1", botName: "Helper")
            )
        ) {
            AppFeature()
        } withDependencies: {
            $0.notificationsClient.post = { _, _, _, _ in notifPosted.setValue(true) }
        }

        // Bot IS selected but app is inactive: unread increments and notification fires.
        // The message is also forwarded to the chat child via Effect.send.
        await store.send(.daemonEvent(.messageCompleted(botID: "1", messageID: "msg-xyz2", message: completedMessage))) {
            $0.unreadCounts["1"] = 1
        }
        await store.receive(\.chat) {
            $0.chat?.messages.append(ChatMessage.from(completedMessage))
        }
        await store.finish()

        #expect(notifPosted.value)
    }

    // MARK: - Bot-to-bot notifications

    @Test("a run another bot started posts no notification but still bumps unread")
    func botRequestRunDoesNotNotify() async {
        let notifPosted = LockIsolated(false)
        // Narration counts too: every message of the run carries the same origin.
        let narration = Message(
            id: "201",
            role: "assistant",
            text: "Asking Release Bot for the deploy status.",
            createdAt: Date(timeIntervalSince1970: 1_700_000_100)
        )

        let store = TestStore(
            initialState: AppFeature.State(
                bots: IdentifiedArray(uniqueElements: stubBots),
                selectedBotID: "1", // Bot "2" is NOT selected, so it would normally notify.
                daemonStatus: .connected
            )
        ) {
            AppFeature()
        } withDependencies: {
            $0.notificationsClient.post = { _, _, _, _ in notifPosted.setValue(true) }
        }

        await store.send(.daemonEvent(.messageCompleted(
            botID: "2",
            messageID: "msg-bot-request",
            message: narration,
            origin: .botRequest
        ))) {
            // Nobody asked bot 2's chat, so there is nothing to announce — but something
            // arrived there, so the sidebar row shows its dot.
            $0.unreadCounts["2"] = 1
        }

        await store.finish()
        #expect(!notifPosted.value)
        #expect(store.state.unreadCounts["2"] == 1)
    }

    @Test("every origin but botRequest still notifies", arguments: notifyingOrigins)
    func otherOriginsStillNotify(origin: MessageOrigin?) async {
        let notifPosted = LockIsolated(false)
        let message = Message(
            id: "202",
            role: "assistant",
            text: "The deploy is green.",
            createdAt: Date(timeIntervalSince1970: 1_700_000_100)
        )

        let store = TestStore(
            initialState: AppFeature.State(
                bots: IdentifiedArray(uniqueElements: stubBots),
                selectedBotID: "1",
                daemonStatus: .connected
            )
        ) {
            AppFeature()
        } withDependencies: {
            $0.notificationsClient.post = { _, _, _, _ in notifPosted.setValue(true) }
        }

        await store.send(.daemonEvent(.messageCompleted(
            botID: "2",
            messageID: "msg-\(origin?.rawValue ?? "absent")",
            message: message,
            origin: origin
        ))) {
            $0.unreadCounts["2"] = 1
        }

        await store.finish()
        #expect(notifPosted.value, "origin \(origin?.rawValue ?? "absent") must notify as before")
    }

    @Test("bot.messages reaches the open chat")
    func botMessagesReachesTheOpenChat() async {
        let item = botMessageItem()
        let store = TestStore(
            initialState: AppFeature.State(
                bots: IdentifiedArray(uniqueElements: stubBots),
                selectedBotID: "1",
                daemonStatus: .connected,
                chat: ChatFeature.State(botID: "1", botName: "Helper")
            )
        ) {
            AppFeature()
        }

        await store.send(.daemonEvent(.botMessages(botID: "1", messages: [item])))
        await store.receive(\.chat) {
            $0.chat?.messages = [ChatMessage.from(item)]
        }
    }

    @Test("a reply from another chat changes neither unread nor notifications")
    func botMessagesForAnotherChatIsQuiet() async {
        let store = TestStore(
            initialState: AppFeature.State(
                bots: IdentifiedArray(uniqueElements: stubBots),
                selectedBotID: "1",
                daemonStatus: .connected,
                chat: ChatFeature.State(botID: "1", botName: "Helper")
            )
        ) {
            AppFeature()
        }

        // A reply comes back to the chat whose own relay run reports it through
        // `message.completed`; the item itself adds nothing. Only a delivery marks its
        // recipient's chat unread (see the request tests below).
        await store.send(.daemonEvent(.botMessages(botID: "2", messages: [botMessageItem()])))
        #expect(store.state.unreadCounts.isEmpty)
    }

    // MARK: - Bot-to-bot requests and unread

    @Test("a request marks its chat unread without a notification, once however often it is sent")
    func botRequestMarksUnreadOnce() async {
        let notifPosted = LockIsolated(false)
        let request = botRequestItem()

        let store = TestStore(
            initialState: AppFeature.State(
                bots: IdentifiedArray(uniqueElements: stubBots),
                selectedBotID: "1", // Bot "2" is NOT selected: its chat is not on screen.
                daemonStatus: .connected,
                chat: ChatFeature.State(botID: "1", botName: "Helper")
            )
        ) {
            AppFeature()
        } withDependencies: {
            $0.notificationsClient.post = { _, _, _, _ in notifPosted.setValue(true) }
        }

        // A bot that answers only NO_REPLY emits no `message.completed`, so the delivery
        // itself is what makes its chat unread — with no banner, because nobody asked it.
        await store.send(.daemonEvent(.botMessages(botID: "2", messages: [request]))) {
            $0.seenBotRequestIDs = [request.id]
            $0.unreadCounts["2"] = 1
        }

        // The daemon re-sends the same item when it catches up: the same message, not
        // another one.
        await store.send(.daemonEvent(.botMessages(botID: "2", messages: [request], resync: true)))
        #expect(store.state.unreadCounts["2"] == 1)

        await store.finish()
        #expect(!notifPosted.value)
    }

    @Test("a request for the chat on screen is not unread")
    func botRequestInWatchedChatStaysRead() async {
        let request = botRequestItem()
        let store = TestStore(
            initialState: AppFeature.State(
                bots: IdentifiedArray(uniqueElements: stubBots),
                selectedBotID: "2",
                daemonStatus: .connected,
                isAppActive: true,
                chat: ChatFeature.State(botID: "2", botName: "Coder")
            )
        ) {
            AppFeature()
        }

        await store.send(.daemonEvent(.botMessages(botID: "2", messages: [request]))) {
            $0.seenBotRequestIDs = [request.id]
        }
        await store.receive(\.chat) {
            $0.chat?.messages = [ChatMessage.from(request)]
        }
        #expect(store.state.unreadCounts.isEmpty)
    }

    @Test("items already loaded from history are not unread when the daemon sends them again")
    func historyItemsCountAsSeen() async {
        let request = botRequestItem()
        let store = TestStore(
            initialState: AppFeature.State(
                bots: IdentifiedArray(uniqueElements: stubBots),
                selectedBotID: "2",
                daemonStatus: .connected,
                chat: ChatFeature.State(botID: "2", botName: "Coder")
            )
        ) {
            AppFeature()
        }

        // Opening a chat loads its history, which already holds the request it shows.
        await store.send(.chat(.historyLoaded(botID: "2", messages: [request]))) {
            $0.seenBotRequestIDs = [request.id]
            $0.chat?.isHistoryLoading = false
            $0.chat?.messages = [ChatMessage.from(request)]
        }

        // A catch-up then re-sends it — while another chat is open, so it would count if
        // it looked new. It does not: it was already read.
        await store.send(.botSelected("1")) { state in
            state.selectedBotID = "1"
            state.chat = ChatFeature.State(botID: "1", botName: "Helper")
        }
        await store.send(.daemonEvent(.botMessages(botID: "2", messages: [request], resync: true)))
        #expect(store.state.unreadCounts.isEmpty)
    }

    // MARK: - Messaged row

    @Test("a Messaged row opens the bot's chat, as a sidebar row or a notification does")
    func messagedRowOpensBotChat() async {
        let store = TestStore(
            initialState: AppFeature.State(
                bots: IdentifiedArray(uniqueElements: stubBots),
                selectedBotID: "1",
                daemonStatus: .connected,
                chat: ChatFeature.State(botID: "1", botName: "Helper")
            )
        ) {
            AppFeature()
        }

        await store.send(.chat(.delegate(.botChatRequested(botID: "2"))))
        await store.receive(\.botSelected) {
            $0.selectedBotID = "2"
            $0.chat = ChatFeature.State(botID: "2", botName: "Coder")
        }
    }

    @Test("a Messaged row naming a bot that is gone changes nothing")
    func messagedRowForDeletedBotIsInert() async {
        let store = TestStore(
            initialState: AppFeature.State(
                bots: IdentifiedArray(uniqueElements: stubBots),
                selectedBotID: "1",
                daemonStatus: .connected,
                chat: ChatFeature.State(botID: "1", botName: "Helper")
            )
        ) {
            AppFeature()
        }

        // Exhaustive: there is no chat behind a deleted bot, so nothing is selected.
        await store.send(.chat(.delegate(.botChatRequested(botID: "gone"))))
        #expect(store.state.selectedBotID == "1")
    }

    @Test("a sent item marks neither unread nor a notification")
    func sentItemIsQuiet() async {
        let notifPosted = LockIsolated(false)
        let sent = Message(
            id: "exchange-6-sent",
            role: "bot",
            text: "What changed in the deploy?",
            createdAt: Date(timeIntervalSince1970: 1_700_000_040),
            botMessage: BotMessage(
                exchangeID: "6",
                kind: .sent,
                botID: "3",
                botName: "Release Bot",
                entryID: "103"
            )
        )

        let store = TestStore(
            initialState: AppFeature.State(
                bots: IdentifiedArray(uniqueElements: stubBots),
                selectedBotID: "1", // Bot "2" is not on screen, and the app is inactive.
                daemonStatus: .connected,
                isAppActive: false,
                chat: ChatFeature.State(botID: "1", botName: "Helper")
            )
        ) {
            AppFeature()
        } withDependencies: {
            $0.notificationsClient.post = { _, _, _, _ in notifPosted.setValue(true) }
        }

        // A send is this chat's own doing, not something that arrived for its attention:
        // only a request marks its chat unread (and never notifies).
        await store.send(.daemonEvent(.botMessages(botID: "2", messages: [sent])))
        #expect(store.state.unreadCounts.isEmpty)
        #expect(store.state.seenBotRequestIDs.isEmpty)

        await store.finish()
        #expect(!notifPosted.value)
    }

    // MARK: - App activity & unread

    @Test("becoming active clears unread for selected bot")
    func becomingActiveClearsUnread() async {
        let store = TestStore(
            initialState: AppFeature.State(
                bots: IdentifiedArray(uniqueElements: stubBots),
                selectedBotID: "2",
                daemonStatus: .connected,
                unreadCounts: ["2": 3],
                isAppActive: false
            )
        ) {
            AppFeature()
        }

        await store.send(.appActivityChanged(true)) {
            $0.isAppActive = true
            $0.unreadCounts["2"] = nil
        }
    }

    // MARK: - Activity status line

    @Test("bot.activity event updates chat activity state")
    func botActivityUpdatesChat() async {
        let store = TestStore(
            initialState: AppFeature.State(
                bots: IdentifiedArray(uniqueElements: stubBots),
                selectedBotID: "1",
                daemonStatus: .connected,
                chat: ChatFeature.State(botID: "1", botName: "Helper")
            )
        ) {
            AppFeature()
        }

        await store.send(.daemonEvent(.botActivity(botID: "1", activity: .thinking))) {
            $0.botActivities["1"] = .thinking
        }
        await store.receive(\.chat) {
            $0.chat?.activity = .thinking
        }
    }

    @Test("bot.activity event for OTHER bot does not affect chat")
    func botActivityForOtherBotDoesNotAffectChat() async {
        let store = TestStore(
            initialState: AppFeature.State(
                bots: IdentifiedArray(uniqueElements: stubBots),
                selectedBotID: "1",
                daemonStatus: .connected,
                chat: ChatFeature.State(botID: "1", botName: "Helper")
            )
        ) {
            AppFeature()
        }

        // Bot "2" is not selected for chat, but botActivities is still updated for sidebar.
        await store.send(.daemonEvent(.botActivity(botID: "2", activity: .thinking))) {
            $0.botActivities["2"] = .thinking
        }
    }

    // MARK: - Per-bot activity tracking

    @Test("bot.activity tracked in botActivities for sidebar")
    func botActivityTrackedPerBot() async {
        let store = TestStore(
            initialState: AppFeature.State(
                bots: IdentifiedArray(uniqueElements: stubBots),
                daemonStatus: .connected
            )
        ) {
            AppFeature()
        }

        await store.send(.daemonEvent(.botActivity(botID: "2", activity: .thinking))) {
            $0.botActivities["2"] = .thinking
        }
        await store.send(.daemonEvent(.botActivity(botID: "2", activity: .idle))) {
            $0.botActivities.removeValue(forKey: "2")
        }
    }

    // MARK: - Unread when inactive

    @Test("message.completed for selected bot but app inactive increments unread")
    func messageCompletedInactiveSelectedBotIncrementsUnread() async {
        let completedMessage = Message(
            id: "104",
            role: "assistant",
            text: "Hello!",
            createdAt: Date(timeIntervalSince1970: 1_700_000_100)
        )

        let store = TestStore(
            initialState: AppFeature.State(
                bots: IdentifiedArray(uniqueElements: stubBots),
                selectedBotID: "1",
                daemonStatus: .connected,
                isAppActive: false,
                chat: ChatFeature.State(botID: "1", botName: "Helper")
            )
        ) {
            AppFeature()
        } withDependencies: {
            $0.notificationsClient.post = { _, _, _, _ in }
        }

        await store.send(.daemonEvent(.messageCompleted(botID: "1", messageID: "msg-inc", message: completedMessage))) {
            // Bot IS selected but app is inactive — unread should increment.
            $0.unreadCounts["1"] = 1
        }
        // Effect.send dispatches asynchronously; receive the forwarded chat action.
        await store.receive(\.chat) {
            $0.chat?.messages.append(ChatMessage.from(completedMessage))
        }
        // Notification effect runs asynchronously; wait for it to complete.
        await store.finish()
    }

    // MARK: - Reconnect history reload

    /// Gap (7): replaced withMainSerialExecutor with continuation-based control.
    @Test("connectionChanged(.reconnected) notifies chat to reload history")
    func reconnectedNotifiesChatToReload() async {
        let (helloStream, helloCont) = AsyncStream<HelloResult>.makeStream()
        let (botsStream, botsCont) = AsyncStream<[Bot]>.makeStream()
        let (historyStream, historyCont) = AsyncStream<[Message]>.makeStream()

        var chatState = ChatFeature.State(botID: "1", botName: "Helper")
        chatState.isHistoryLoading = false

        let store = TestStore(
            initialState: AppFeature.State(
                bots: IdentifiedArray(uniqueElements: stubBots),
                selectedBotID: "1",
                daemonStatus: .restarting(attempt: 1),
                chat: chatState
            )
        ) {
            AppFeature()
        } withDependencies: { [historyStream] in
            $0.daemonClient.hello = { for await v in helloStream { return v }; fatalError() }
            $0.daemonClient.botsList = { for await v in botsStream { return v }; fatalError() }
            $0.daemonClient.authStatus = { throw DaemonError(code: "unused", message: "not under test") }
            $0.daemonClient.botsHistory = { _ in
                for await v in historyStream { return v }
                fatalError()
            }
        }

        await store.send(.daemonEvent(.connectionChanged(.reconnected))) {
            $0.daemonStatus = .connected
        }

        // chat(.reconnected) is dispatched via Effect.send — arrives before the suspended effects.
        await store.receive(\.chat) { $0.chat?.isHistoryLoading = true }

        // Release hello then bots in an explicit order (no reverse-merge-order assumption).
        helloCont.yield(stubHello)
        helloCont.finish()
        await store.receive(\.helloReceived) { $0.helloResult = stubHello }

        botsCont.yield(stubBots)
        botsCont.finish()
        await store.receive(\.botsLoaded) { $0.hasLoadedBots = true }

        // History reload completes with empty snapshot.
        historyCont.yield([])
        historyCont.finish()
        await store.receive(\.chat) { $0.chat?.isHistoryLoading = false }
        await store.finish()
    }

    // MARK: - Login session dismiss cancels login

    @Test("dismissing login sheet (not via Cancel) sends auth.cancel")
    func loginSheetDismissSendsAuthCancel() async {
        let cancelCalled = LockIsolated(false)

        var loginState = LoginFeature.State()
        loginState.loginID = "login-dismiss-1"
        loginState.screen = .oauthInProgress

        let store = TestStore(
            initialState: AppFeature.State(
                bots: IdentifiedArray(uniqueElements: stubBots),
                daemonStatus: .connected,
                login: loginState
            )
        ) {
            AppFeature()
        } withDependencies: {
            $0.daemonClient.authCancel = { _ in cancelCalled.setValue(true); return true }
        }

        // Simulate external sheet dismiss (e.g., drag-to-dismiss).
        await store.send(.login(.dismiss)) {
            $0.login = nil
        }
        await store.finish()
        #expect(cancelCalled.value)
    }

    // MARK: - Settings: Connectors pane

    @Test("Connectors menu item selects the Connectors pane")
    func connectorsMenuSelectsPane() async {
        let store = TestStore(initialState: AppFeature.State(daemonStatus: .connected)) {
            AppFeature()
        }
        await store.send(.connectorsMenuItemTapped) { $0.$settingsPane.withLock { $0 = .connectors } }
        #expect(store.state.settingsPane == .connectors)
    }

    @Test("the selected Settings pane is remembered")
    func settingsPaneIsRestored() async {
        let store = TestStore(initialState: AppFeature.State(daemonStatus: .connected)) {
            AppFeature()
        }
        await store.send(.settingsPaneSelected(.connectors)) { $0.$settingsPane.withLock { $0 = .connectors } }
        let restored = AppFeature.State(daemonStatus: .connected)
        #expect(restored.settingsPane == .connectors)
    }

    @Test("connector events reach the always-present Connectors state")
    func connectorEventsForwarded() async {
        let opened = LockIsolated<[URL]>([])
        let updated = Connector(id: "sentry", name: "Sentry", status: .connected)

        var connectors = ConnectorsFeature.State()
        connectors.signingInID = "sentry"
        let store = TestStore(initialState: AppFeature.State(daemonStatus: .connected, connectors: connectors)) {
            AppFeature()
        } withDependencies: {
            $0.openURL = OpenURLEffect { url in
                opened.withValue { $0.append(url) }
                return true
            }
        }
        await store.send(.daemonEvent(.connectorSignInURL(connectorID: "sentry", url: "https://example.com/a")))
        await store.receive(\.connectors.signInURLReceived)
        await store.send(.daemonEvent(.connectorUpdated(updated)))
        await store.receive(\.connectors.connectorUpdated) {
            $0.connectors.connectors = [updated]
            $0.connectors.signingInID = nil
        }
        await store.finish()
        #expect(opened.value.map(\.absoluteString) == ["https://example.com/a"])
    }

    @Test("a sign-in URL for a sign-in not started in Settings opens nothing")
    func strayConnectorURLIgnored() async {
        let opened = LockIsolated<[URL]>([])
        let store = TestStore(initialState: AppFeature.State(daemonStatus: .connected)) {
            AppFeature()
        } withDependencies: {
            $0.openURL = OpenURLEffect { url in
                opened.withValue { $0.append(url) }
                return true
            }
        }
        await store.send(.daemonEvent(.connectorSignInURL(connectorID: "sentry", url: "https://example.com/a")))
        await store.receive(\.connectors.signInURLReceived)
        await store.finish()
        #expect(opened.value.isEmpty)
    }

    // MARK: - Bot details sheet

    private func chatState(composerText: String = "") -> ChatFeature.State {
        var chat = ChatFeature.State(botID: "1", botName: "Helper")
        chat.composerText = composerText
        return chat
    }

    /// Bot 2's chat with something already typed, for the wrong-bot pre-fill case.
    private var typedChatState: ChatFeature.State {
        var chat = ChatFeature.State(botID: "2", botName: "Coder")
        chat.composerText = "typed"
        return chat
    }

    @Test("tapping the bot name in the chat header opens the details sheet")
    func botDetailsOpenedFromChatHeader() async {
        let store = TestStore(
            initialState: AppFeature.State(
                bots: IdentifiedArray(uniqueElements: stubBots),
                selectedBotID: "1",
                daemonStatus: .connected,
                chat: chatState(composerText: "draft")
            )
        ) {
            AppFeature()
        }

        await store.send(.chat(.delegate(.botDetailsRequested))) {
            // The composer draft comes along so a pre-fill can ask before replacing it.
            $0.botDetails = BotDetailsFeature.State(botID: "1", botName: "Helper", draftText: "draft")
        }
    }

    @Test("a pre-fill closes the sheet, fills the composer and focuses it without sending")
    func prefillFillsComposer() async {
        let sent = LockIsolated(false)
        let store = TestStore(
            initialState: AppFeature.State(
                bots: IdentifiedArray(uniqueElements: stubBots),
                selectedBotID: "1",
                daemonStatus: .connected,
                chat: chatState(),
                botDetails: BotDetailsFeature.State(botID: "1", botName: "Helper")
            )
        ) {
            AppFeature()
        } withDependencies: {
            $0.daemonClient.botsSend = { _, _, _ in
                sent.setValue(true)
                return true
            }
        }

        await store.send(.botDetails(.presented(.delegate(.prefillComposer("Set up a routine to "))))) {
            $0.botDetails = nil
            $0.chat?.composerText = "Set up a routine to "
        }
        await store.receive(\.chat) {
            $0.chat?.focus = .composer
        }
        await store.finish()

        #expect(!sent.value, "a pre-fill never sends")
    }

    @Test("a tapped notification that switches bots closes the open details sheet")
    func botSwitchDismissesDetailsSheet() async {
        let store = TestStore(
            initialState: AppFeature.State(
                bots: IdentifiedArray(uniqueElements: stubBots),
                selectedBotID: "1",
                daemonStatus: .connected,
                chat: chatState(),
                botDetails: BotDetailsFeature.State(botID: "1", botName: "Helper")
            )
        ) {
            AppFeature()
        } withDependencies: {
            $0.appWindowClient.openMain = {}
        }

        // The notification selects bot 2: its chat replaces bot 1's, and bot 1's
        // routines sheet goes with it, so Add/Edit cannot pre-fill the wrong bot.
        await store.send(.notificationTapped(botID: "2"))
        await store.receive(\.botSelected) {
            $0.selectedBotID = "2"
            $0.botDetails = nil
            $0.chat = ChatFeature.State(botID: "2", botName: "Coder")
        }
        await store.finish()
    }

    @Test("a pre-fill from a sheet opened for another bot is dropped")
    func prefillForAnotherBotDropped() async {
        let store = TestStore(
            initialState: AppFeature.State(
                bots: IdentifiedArray(uniqueElements: stubBots),
                selectedBotID: "2",
                daemonStatus: .connected,
                // The sheet is still bot 1's, but the chat on screen is bot 2's.
                chat: typedChatState,
                botDetails: BotDetailsFeature.State(botID: "1", botName: "Helper")
            )
        ) {
            AppFeature()
        }

        await store.send(.botDetails(.presented(.delegate(.prefillComposer("Edit your routine \"Standup\": "))))) {
            $0.botDetails = nil
        }
        // Nothing reached bot 2's composer, and no focus request was made.
        #expect(store.state.chat?.composerText == "typed")
    }

    @Test("closing the details sheet hands focus back to the chat")
    func botDetailsSheetDismissedRefocusesChat() async {
        let store = TestStore(
            initialState: AppFeature.State(
                selectedBotID: "1",
                chat: chatState()
            )
        ) {
            AppFeature()
        }

        await store.send(.botDetailsSheetDismissed)
        await store.receive(\.chat) {
            $0.chat?.focus = .composer
        }
    }

    @Test("routines.changed refetches the open details sheet for that bot")
    func routinesChangedRefetchesOpenSheet() async {
        let listed = LockIsolated<[String]>([])
        let store = TestStore(
            initialState: AppFeature.State(
                bots: IdentifiedArray(uniqueElements: stubBots),
                selectedBotID: "1",
                daemonStatus: .connected,
                chat: chatState(),
                botDetails: BotDetailsFeature.State(botID: "1", botName: "Helper")
            )
        ) {
            AppFeature()
        } withDependencies: {
            $0.daemonClient.routinesList = { botID in
                listed.withValue { $0.append(botID) }
                return []
            }
        }

        await store.send(.daemonEvent(.routinesChanged(botID: "1", revision: 7)))
        await store.receive(\.botDetails.presented.routinesChanged) {
            $0.botDetails?.revision = 7
            $0.botDetails?.isLoading = true
            $0.botDetails?.loadToken = 1
        }
        await store.receive(\.botDetails.presented._loaded) {
            $0.botDetails?.isLoading = false
        }
        await store.finish()

        #expect(listed.value == ["1"])
    }

    @Test("memory.changed refetches the open details sheet's memory for that bot")
    func memoryChangedRefetchesOpenSheet() async {
        let listed = LockIsolated<[String]>([])
        let store = TestStore(
            initialState: AppFeature.State(
                bots: IdentifiedArray(uniqueElements: stubBots),
                selectedBotID: "1",
                daemonStatus: .connected,
                chat: chatState(),
                botDetails: BotDetailsFeature.State(botID: "1", botName: "Helper")
            )
        ) {
            AppFeature()
        } withDependencies: {
            $0.daemonClient.memoryList = { botID in
                listed.withValue { $0.append(botID) }
                return MemoryListResult(entries: [], aboutYou: AboutYou(), revision: 7, aboutYouRevision: 0)
            }
        }

        await store.send(.daemonEvent(.memoryChanged(botID: "1", revision: 7)))
        // The sheet's memory load is its own effect; assert the settled state.
        store.exhaustivity = .off
        await store.finish()
        await store.skipReceivedActions()
        #expect(store.state.botDetails?.memory.revision == 7)
        #expect(store.state.botDetails?.memory.loadToken == 1)
        #expect(store.state.botDetails?.memory.isLoading == false)

        #expect(listed.value == ["1"])
    }

    @Test("memory.changed for another bot leaves the open sheet alone")
    func memoryChangedForOtherBotIgnored() async {
        let store = TestStore(
            initialState: AppFeature.State(
                bots: IdentifiedArray(uniqueElements: stubBots),
                selectedBotID: "1",
                daemonStatus: .connected,
                chat: chatState(),
                botDetails: BotDetailsFeature.State(botID: "1", botName: "Helper")
            )
        ) {
            AppFeature()
        } withDependencies: {
            $0.daemonClient.memoryList = { _ in
                Issue.record("another bot's memory change must not refetch this sheet")
                return MemoryListResult(entries: [], aboutYou: AboutYou(), revision: 0, aboutYouRevision: 0)
            }
        }

        await store.send(.daemonEvent(.memoryChanged(botID: "2", revision: 7)))  // no state change
    }

    @Test("aboutYou.changed refetches the open details sheet")
    func aboutYouChangedRefetchesOpenSheet() async {
        let shared = AboutYou(name: "Diego")
        let store = TestStore(
            initialState: AppFeature.State(
                bots: IdentifiedArray(uniqueElements: stubBots),
                selectedBotID: "1",
                daemonStatus: .connected,
                chat: chatState(),
                botDetails: BotDetailsFeature.State(botID: "1", botName: "Helper")
            )
        ) {
            AppFeature()
        } withDependencies: { [shared] in
            $0.daemonClient.memoryList = { _ in
                MemoryListResult(entries: [], aboutYou: shared, revision: 0, aboutYouRevision: 3)
            }
        }

        await store.send(.daemonEvent(.aboutYouChanged(revision: 3)))
        store.exhaustivity = .off
        await store.finish()
        await store.skipReceivedActions()
        #expect(store.state.botDetails?.memory.aboutYouRevision == 3)
        #expect(store.state.botDetails?.memory.loadToken == 1)
        #expect(store.state.botDetails?.memory.aboutYou == shared)
    }

    @Test("routines.changed for another bot is ignored")
    func routinesChangedForOtherBotIgnored() async {
        let store = TestStore(
            initialState: AppFeature.State(
                bots: IdentifiedArray(uniqueElements: stubBots),
                selectedBotID: "1",
                daemonStatus: .connected,
                chat: chatState(),
                botDetails: BotDetailsFeature.State(botID: "1", botName: "Helper")
            )
        ) {
            AppFeature()
        }

        await store.send(.daemonEvent(.routinesChanged(botID: "2", revision: 7)))  // no state change
    }

    @Test("a reconnect refetches the open details sheet")
    func reconnectRefetchesOpenSheet() async {
        let listed = LockIsolated(0)
        let store = TestStore(
            initialState: AppFeature.State(
                bots: IdentifiedArray(uniqueElements: stubBots),
                selectedBotID: "1",
                daemonStatus: .restarting(attempt: 1),
                botDetails: BotDetailsFeature.State(botID: "1", botName: "Helper")
            )
        ) {
            AppFeature()
        } withDependencies: {
            $0.daemonClient.hello = { stubHello }
            $0.daemonClient.botsList = { stubBots }
            $0.daemonClient.authStatus = { throw DaemonError(code: "unused", message: "not under test") }
            $0.daemonClient.routinesList = { _ in
                listed.withValue { $0 += 1 }
                return []
            }
            $0.daemonClient.memoryList = { _ in
                MemoryListResult(entries: [], aboutYou: AboutYou(), revision: 0, aboutYouRevision: 0)
            }
        }

        await store.send(.daemonEvent(.connectionChanged(.reconnected))) {
            $0.daemonStatus = .connected
            $0.botActivities = [:]
        }

        // hello, bots.list and the routines refetch are independent effects: assert the
        // settled state rather than their completion order.
        store.exhaustivity = .off
        await store.finish()
        await store.skipReceivedActions()
        #expect(store.state.botDetails?.isLoading == false)
        #expect(store.state.botDetails?.loadToken == 1)
        #expect(listed.value == 1)
    }
}
