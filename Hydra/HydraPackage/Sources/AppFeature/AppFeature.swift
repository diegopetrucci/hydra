import ComposableArchitecture
import DaemonClient
import IdentifiedCollections
import SwiftUI
import TipKit

// MARK: - AppFeature

@Reducer
public struct AppFeature {

    // MARK: - State

    @ObservableState
    public struct State: Equatable {
        public var bots: IdentifiedArrayOf<Bot> = []
        public var selectedBotID: String?
        public var daemonStatus: DaemonStatus = .connecting
        /// Retains a permanent startup failure across late request/stream failures.
        public var terminalDaemonError: String?
        public var helloResult: HelloResult?
        public var unreadCounts: [String: Int] = [:]
        /// Ids of the bot-to-bot requests this app has already accounted for — the ones its
        /// chat's history showed and the ones it has seen arrive. A request marks its chat
        /// unread once, however many times the daemon re-sends it.
        public var seenBotRequestIDs: Set<String> = []
        public var isAppActive: Bool = true
        /// Per-bot activity state for the sidebar activity indicator.
        public var botActivities: [String: BotActivity] = [:]
        /// True once `appLaunched` has been sent; makes the action idempotent so
        /// reopening the window (or a second send) does not reconnect the daemon.
        public var isLaunched: Bool = false
        /// True while a provider credential is believed to exist; drives the new-bot tip.
        public var isSignedIn: Bool = false
        /// True once the first bot list has arrived, so an empty `bots` is trustworthy.
        public var hasLoadedBots: Bool = false

        // Child features
        public var accounts = AccountsFeature.State()
        public var connectors = ConnectorsFeature.State()
        /// The Settings pane last viewed; persisted so Settings reopens on it.
        @Shared(.appStorage("settingsPane")) public var settingsPane: SettingsPane = .accounts
        public var chat: ChatFeature.State?
        @Presents public var newBot: NewBotFeature.State?
        @Presents public var login: LoginFeature.State?
        /// The window that presents `login`; the other window's sheet stays closed.
        public var loginHost: LoginHost = .main
        /// Counts `auth.changed` events. An `auth.status` read records it when it starts and
        /// is discarded if it moved, so a late reply cannot undo a newer event.
        public var authEpoch: Int = 0
        /// Whether the provider of a sheet cut short by a reconnect was signed out when the
        /// daemon restarted. Only then does a signed-in status prove the login finished.
        public var interruptedProviderWasSignedOut: Bool = false
        @Presents public var botDetails: BotDetailsFeature.State?

        public enum LoginHost: Equatable, Sendable {
            case main
            case settings
        }

        public enum DaemonStatus: Equatable {
            case connecting
            case connected
            /// Daemon exited unexpectedly; a restart is in progress.
            case restarting(attempt: Int)
            case error(String)
        }

        public init(
            bots: IdentifiedArrayOf<Bot> = [],
            selectedBotID: String? = nil,
            daemonStatus: DaemonStatus = .connecting,
            helloResult: HelloResult? = nil,
            unreadCounts: [String: Int] = [:],
            isAppActive: Bool = true,
            botActivities: [String: BotActivity] = [:],
            isLaunched: Bool = false,
            isSignedIn: Bool = false,
            hasLoadedBots: Bool = false,
            seenBotRequestIDs: Set<String> = [],
            chat: ChatFeature.State? = nil,
            newBot: NewBotFeature.State? = nil,
            login: LoginFeature.State? = nil,
            loginHost: LoginHost = .main,
            accounts: AccountsFeature.State = AccountsFeature.State(),
            connectors: ConnectorsFeature.State = ConnectorsFeature.State(),
            botDetails: BotDetailsFeature.State? = nil
        ) {
            self.bots = bots
            self.selectedBotID = selectedBotID
            self.daemonStatus = daemonStatus
            self.helloResult = helloResult
            self.unreadCounts = unreadCounts
            self.isAppActive = isAppActive
            self.botActivities = botActivities
            self.isLaunched = isLaunched
            self.isSignedIn = isSignedIn
            self.hasLoadedBots = hasLoadedBots
            self.seenBotRequestIDs = seenBotRequestIDs
            self.chat = chat
            self.newBot = newBot
            self.login = login
            self.loginHost = loginHost
            self.accounts = accounts
            self.connectors = connectors
            self.botDetails = botDetails
        }

        /// Whether the "Create a bot" tip should show: signed in, bot list loaded, no bots.
        public var isNewBotTipEligible: Bool {
            isSignedIn && hasLoadedBots && bots.isEmpty
        }
    }

    // MARK: - Action

    public enum Action {
        // Lifecycle
        /// Sent once at store creation (from HydraApp.init, behind isTesting).
        /// Idempotent: a second send is a no-op, so reopening the window never
        /// reconnects the daemon or resubscribes to long-lived streams.
        case appLaunched
        case appActivityChanged(Bool)
        case connectSucceeded
        case connectFailed(String)
        case helloReceived(HelloResult)
        case helloFailed(String)
        case botsLoaded([Bot])
        case botsLoadFailed(String)
        /// `epoch` is `authEpoch` when the read started (`nil`: apply unconditionally). A
        /// reply that started before a newer `auth.changed` is discarded.
        case authStatusReceived(AuthStatusResult, epoch: Int? = nil)
        /// The answer to the `auth.status` re-read made for an `auth_required` error that
        /// names `providerID` (`nil` status: the read failed).
        case _authRequiredChecked(providerID: String, AuthStatusResult?, epoch: Int)
        case daemonEvent(DaemonEvent)
        case daemonStreamEnded

        // Navigation
        case botSelected(String?)
        case notificationTapped(botID: String)

        // Menu / toolbar
        case newBotButtonTapped
        case newBotSheetDismissed
        case connectorsMenuItemTapped
        case settingsPaneSelected(SettingsPane)
        /// The Settings window went away.
        case settingsClosed
        case _presentMainLogin
        case botDetailsSheetDismissed

        // Child features
        case chat(ChatFeature.Action)
        case newBot(PresentationAction<NewBotFeature.Action>)
        case login(PresentationAction<LoginFeature.Action>)
        case accounts(AccountsFeature.Action)
        case connectors(ConnectorsFeature.Action)
        case botDetails(PresentationAction<BotDetailsFeature.Action>)
    }

    // MARK: - Dependencies

    @Dependency(\.daemonClient) var daemonClient
    @Dependency(\.notificationsClient) var notificationsClient
    @Dependency(\.appActivityClient) var appActivityClient
    @Dependency(\.appWindowClient) var appWindowClient
    @Dependency(\.date.now) var now

    // MARK: - Cancel IDs

    private enum CancelID { case eventStream, activityStream, notificationTaps }

    // MARK: - Init

    public init() {}

    // MARK: - Body

    public var body: some Reducer<State, Action> {
        Scope(state: \.accounts, action: \.accounts) {
            AccountsFeature()
        }
        Scope(state: \.connectors, action: \.connectors) {
            ConnectorsFeature()
        }
        Reduce { state, action in
            reduceCore(into: &state, action: action)
        }
        .ifLet(\.chat, action: \.chat) {
            ChatFeature()
        }
        .ifLet(\.$newBot, action: \.newBot) {
            NewBotFeature()
        }
        .ifLet(\.$login, action: \.login) {
            LoginFeature()
        }
        .ifLet(\.$botDetails, action: \.botDetails) {
            BotDetailsFeature()
        }
    }

    // MARK: - Core reducer

    // swiftlint:disable:next cyclomatic_complexity function_body_length
    private func reduceCore(into state: inout State, action: Action) -> Effect<Action> {
        switch action {

        // MARK: Lifecycle

        case .appLaunched:
            // Idempotent: only run effects once for the store's lifetime.
            // A second call (e.g. window reopened) must not reconnect or resubscribe.
            guard !state.isLaunched else { return .none }
            state.isLaunched = true
            return .merge(
                .run { [daemonClient] send in
                    do {
                        try await daemonClient.connect()
                        await send(.connectSucceeded)
                    } catch {
                        await send(.connectFailed(error.localizedDescription))
                    }
                },
                .run { [notificationsClient] _ in
                    _ = try? await notificationsClient.requestAuthorization()
                },
                .run { [notificationsClient] send in
                    for await botID in notificationsClient.tappedBotIDs() {
                        await send(.notificationTapped(botID: botID))
                    }
                }
                .cancellable(id: CancelID.notificationTaps),
                .run { [appActivityClient] send in
                    for await isActive in appActivityClient.changes() {
                        await send(.appActivityChanged(isActive))
                    }
                }
                .cancellable(id: CancelID.activityStream)
            )

        case .appActivityChanged(let isActive):
            state.isAppActive = isActive
            // Clear unread for the selected bot when app becomes active
            if isActive, let selectedID = state.selectedBotID {
                state.unreadCounts[selectedID] = nil
            }
            return .none

        case .connectSucceeded:
            state.daemonStatus = .connected
            return launchDaemonEffects(authEpoch: state.authEpoch)

        case .connectFailed(let message):
            state.daemonStatus = .error(message)
            return .none

        case .helloReceived(let result):
            state.helloResult = result
            return .none

        case .helloFailed(let message):
            state.daemonStatus = .error(state.terminalDaemonError ?? message)
            return .none

        case .botsLoaded(let bots):
            state.bots = IdentifiedArray(uniqueElements: bots)
            state.hasLoadedBots = true
            return selectMainBotIfNoneSelected(into: &state)

        case .botsLoadFailed(let message):
            state.daemonStatus = .error(state.terminalDaemonError ?? message)
            return .none

        case .authStatusReceived(let status, let epoch):
            // A snapshot older than an `auth.changed` that has since arrived is stale.
            if let epoch, epoch != state.authEpoch { return .none }
            applyAuthStatus(status, into: &state)
            return .none

        // MARK: Navigation

        case .botSelected(let botID):
            guard state.selectedBotID != botID else { return .none }
            state.selectedBotID = botID
            // The details sheet belongs to the bot it opened for: a switch (a sidebar
            // row, or a tapped notification) closes it rather than leaving another
            // bot's routines on screen and able to pre-fill this bot's composer.
            state.botDetails = nil
            if let id = botID, state.bots[id: id] != nil {
                openChat(for: id, into: &state)
            } else {
                state.chat = nil
            }
            return .none

        case .notificationTapped(let botID):
            return .merge(
                .run { [appWindowClient] _ in await appWindowClient.openMain() },
                .send(.botSelected(botID))
            )

        // MARK: Menu / toolbar

        case .newBotSheetDismissed:
            // The sheet may have taken keyboard focus; hand it back to the open chat.
            guard state.chat != nil else { return .none }
            return .send(.chat(.composerFocusRequested))

        case .newBotButtonTapped:
            state.newBot = NewBotFeature.State()
            return .none

        case .connectorsMenuItemTapped:
            // The view opens the Settings window; this selects its pane.
            state.$settingsPane.withLock { $0 = .connectors }
            return .none

        case .settingsClosed:
            // A sign-in hosted by Settings cannot outlive its window: cancel it, and if
            // that leaves the app signed out, offer the chooser in the main window.
            guard state.login != nil, state.loginHost == .settings else { return .none }
            let loginID = state.login?.loginID
            state.login = nil
            state.loginHost = .main
            // The chooser is presented by a follow-up action: the dismissal must settle
            // first, so the closed sheet's in-flight login start is cancelled (and its
            // late id cancelled) rather than answered into the new chooser.
            let rePresent: Effect<Action> = state.isSignedIn ? .none : .send(._presentMainLogin)
            guard let loginID else { return rePresent }
            return .merge(
                rePresent,
                .run { [daemonClient] _ in _ = try? await daemonClient.authCancel(loginID) }
            )

        case ._presentMainLogin:
            if !state.isSignedIn, state.login == nil {
                state.login = LoginFeature.State()
                state.loginHost = .main
            }
            return .none

        case .settingsPaneSelected(let pane):
            state.$settingsPane.withLock { $0 = pane }
            return .none

        case .botDetailsSheetDismissed:
            // The sheet may have taken keyboard focus; hand it back to the open chat.
            guard state.chat != nil else { return .none }
            return .send(.chat(.composerFocusRequested))

        // MARK: Daemon events

        case .daemonEvent(let event):
            return reduceDaemonEvent(into: &state, event: event)

        case .daemonStreamEnded:
            state.daemonStatus = .error(state.terminalDaemonError ?? "Daemon disconnected unexpectedly.")
            return .none

        // MARK: Child: chat delegate

        case .chat(.historyLoaded(_, let messages)):
            // A loaded chat already shows the bot-to-bot items its history carries, so a
            // catch-up that sends them again is not a new arrival. Handled here, before the
            // chat feature, which then does the loading itself; the ids belong to the bot
            // that answered, so a late response for a chat no longer on screen still counts.
            recordBotRequestIDs(messages, into: &state)
            return .none

        case .chat(.delegate(.authRequired(let providerID))):
            return requestLogin(forProvider: providerID, into: &state)

        case ._authRequiredChecked(let providerID, let status, let epoch):
            // A superseded read is dropped entirely: its decision was made on old state.
            guard epoch == state.authEpoch else { return .none }
            if let status { applyAuthStatus(status, into: &state) }
            showLoginIfNeeded(forProvider: providerID, into: &state)
            return .none

        case .accounts(.delegate(.statusRefreshRequested)):
            return authStatusEffect(epoch: state.authEpoch)

        case .accounts(.delegate(.signInRequested(let provider))):
            // One sign-in at a time. A sheet that is only an idle chooser is taken over by
            // Settings; one with a live OAuth attempt is never interrupted.
            if let login = state.login, !login.isIdleChooser { return .none }
            if state.login == nil { state.login = LoginFeature.State() }
            state.loginHost = .settings
            return .send(.login(.presented(.signInButtonTapped(provider))))

        case .chat(.delegate(.botChatRequested(let botID))):
            // A "Messaged <bot>" row opens the recipient's chat, exactly as a sidebar row or
            // a tapped notification does. A row naming a bot that has since been deleted is
            // inert: selecting it would leave the detail pane with no chat behind it.
            guard state.bots[id: botID] != nil else { return .none }
            return .send(.botSelected(botID))

        case .chat(.delegate(.botDetailsRequested)):
            guard let chat = state.chat else { return .none }
            state.botDetails = BotDetailsFeature.State(
                botID: chat.botID,
                botName: chat.botName,
                draftText: chat.composerText
            )
            return .none

        // MARK: Child: bot details delegate

        case .botDetails(.presented(.delegate(.prefillComposer(let text)))):
            // The sheet already asked before replacing a draft, and nothing is sent.
            // Only the bot whose details were open may fill that bot's composer: a
            // switch that raced the sheet must not leave its prompt behind.
            guard let details = state.botDetails, details.botID == state.chat?.botID else {
                state.botDetails = nil
                return .none
            }
            state.botDetails = nil
            state.chat?.composerText = text
            return .send(.chat(.composerFocusRequested))

        // MARK: Child: newBot delegate

        case .newBot(.presented(.delegate(.botCreated(let bot)))):
            state.bots[id: bot.id] = bot
            state.newBot = nil
            return .send(.botSelected(bot.id))

        // MARK: Child: login delegate

        case .login(.presented(.delegate(.authenticated))):
            state.isSignedIn = true
            state.login = nil
            return .none

        // MARK: Pass-through child actions

        case .login(.dismiss):
            // Sheet dismissed by any means (drag, system, or Cancel button).
            // Cancel the in-flight login if a loginID exists AND Cancel didn't already clear it.
            if let loginID = state.login?.loginID {
                let client = daemonClient
                return .run { _ in _ = try? await client.authCancel(loginID) }
            }
            return .none

        case .chat, .newBot, .login, .accounts, .connectors, .botDetails:
            return .none
        }
    }

    // MARK: - Daemon event routing

    private func reduceDaemonEvent(into state: inout State, event: DaemonEvent) -> Effect<Action> {
        switch event {

        case .botUpdated(let bot):
            state.bots[id: bot.id] = bot
            return .none

        case .messageStarted(let botID, let messageID, _):
            guard state.chat?.botID == botID else { return .none }
            return .send(.chat(.messageStarted(messageID: messageID)))

        case .messageDelta(let botID, let messageID, let text, _):
            guard state.chat?.botID == botID else { return .none }
            return .send(.chat(.messageDeltaReceived(messageID: messageID, text: text)))

        case .messageCompleted(let botID, let messageID, let message, let origin):
            var effects: [Effect<Action>] = []

            // Route to chat if selected
            if state.chat?.botID == botID {
                effects.append(.send(.chat(.messageCompleted(messageID: messageID, message: message))))
            }

            // Unread count: increment when bot is not selected OR app is inactive. This is
            // done for every origin, including a delivery from another bot: something
            // arrived in that chat, so its sidebar row shows the dot.
            let isSelected = state.selectedBotID == botID
            if !isSelected || !state.isAppActive {
                state.unreadCounts[botID, default: 0] += 1
            }

            // Notification: post when not selected or app is inactive — except for a run
            // another bot started by delivering a message here. Nobody asked this chat, and
            // that bot's own chat is where the exchange is followed. The message still
            // reaches the transcript and bumps the unread count above. Every other origin
            // (person, routine, ci, intro, botReply, or an absent one on a daemon that
            // cannot tell) notifies exactly as before.
            if (!isSelected || !state.isAppActive), origin != .botRequest {
                let botName = state.bots[id: botID]?.name ?? "Bot"
                let body = String(message.text.prefix(120))
                let notifID = message.id
                effects.append(.run { [notificationsClient, botName, body, notifID, botID] _ in
                    await notificationsClient.post(notifID, botName, body, botID)
                })
            }

            return effects.isEmpty ? .none : .merge(effects)

        case .botMessages(let botID, let messages, let resync):
            // A bot-to-bot request marks its chat unread as soon as it arrives, with no
            // notification: it is the recipient's question, and a bot that answers only
            // NO_REPLY emits no `message.completed` to report it. A chat being watched is
            // not unread, and a catch-up re-sends items that are already history, so only
            // an item this app has never seen counts.
            let arrived = recordBotRequestIDs(messages, into: &state)
            let isWatched = state.selectedBotID == botID && state.isAppActive
            if !resync, !isWatched, !arrived.isEmpty {
                state.unreadCounts[botID, default: 0] += arrived.count
            }
            guard state.chat?.botID == botID else { return .none }
            return .send(.chat(.botMessagesReceived(messages: messages)))

        case .botActivity(let botID, let activity):
            // Track per-bot activity for sidebar indicator.
            if activity == .idle {
                state.botActivities.removeValue(forKey: botID)
            } else {
                state.botActivities[botID] = activity
            }
            guard state.chat?.botID == botID else { return .none }
            return .send(.chat(.activityChanged(activity)))

        case .botError(let botID, let code, let message, let background, let providerID):
            var effects: [Effect<Action>] = []
            // The failed message is shown in the chat whatever happens to the sheet.
            if state.chat?.botID == botID {
                effects.append(.send(.chat(.botErrorReceived(code: code, message: message, background: background))))
            }
            if code == "auth_required" {
                effects.append(requestLogin(forProvider: providerID, into: &state))
            }
            return effects.isEmpty ? .none : .merge(effects)

        case .authURL(let loginID, let url, let instructions):
            guard state.login != nil else { return .none }
            // Filter stale events: accept when loginID matches or is not yet known in the child.
            let activeLoginID = state.login?.loginID
            guard activeLoginID == nil || activeLoginID == loginID else { return .none }
            return .send(.login(.presented(.authURLReceived(loginID: loginID, url: url, instructions: instructions))))

        case .authPrompt(let loginID, let promptID, let kind, let message, let placeholder, let options):
            guard state.login != nil else { return .none }
            let activeLoginID = state.login?.loginID
            guard activeLoginID == nil || activeLoginID == loginID else { return .none }
            return .send(.login(.presented(.promptReceived(
                loginID: loginID,
                promptID: promptID,
                kind: kind,
                message: message,
                placeholder: placeholder,
                options: options
            ))))

        case .authCompleted(let loginID, let providerID):
            guard state.login != nil else { return .none }
            let activeLoginID = state.login?.loginID
            guard activeLoginID == nil || activeLoginID == loginID else { return .none }
            return .send(.login(.presented(.completed(loginID: loginID, providerID: providerID))))

        case .authFailed(let loginID, let message, let code):
            guard state.login != nil else { return .none }
            let activeLoginID = state.login?.loginID
            guard activeLoginID == nil || activeLoginID == loginID else { return .none }
            return .send(.login(.presented(.loginFailed(loginID: loginID, message: message, code: code))))

        case .authChanged(let status):
            state.authEpoch += 1
            applyAuthStatus(status, into: &state)
            return .none

        case .authInfo:
            return .none

        case .connectorSignInURL(let connectorID, let url):
            return .send(.connectors(.signInURLReceived(connectorID: connectorID, url: url)))

        case .connectorUpdated(let connector):
            return .send(.connectors(.connectorUpdated(connector)))

        case .routinesChanged(let botID, let revision):
            // Only the bot whose details sheet is open cares; the sheet refetches its own list.
            guard state.botDetails?.botID == botID else { return .none }
            return .send(.botDetails(.presented(.routinesChanged(revision: revision))))

        case .memoryChanged(let botID, let revision):
            // Memory belongs to one bot: another bot's change must not touch this sheet.
            guard state.botDetails?.botID == botID else { return .none }
            return .send(.botDetails(.presented(.memoryChanged(revision: revision))))

        case .aboutYouChanged(let revision):
            // The shared fields belong to every bot, so no bot id is involved.
            guard state.botDetails != nil else { return .none }
            return .send(.botDetails(.presented(.aboutYouChanged(revision: revision))))

        case .connectionChanged(.restarting(let attempt)):
            state.daemonStatus = .restarting(attempt: attempt)
            return .none

        case .connectionChanged(.failed(let message)):
            state.terminalDaemonError = message
            state.daemonStatus = .error(message)
            return .none

        case .connectionChanged(.reconnected):
            state.daemonStatus = .connected
            // Clear per-bot transient activity (streaming / tool states are invalid after reconnect).
            state.botActivities = [:]
            var effects: [Effect<Action>] = [
                .run { [daemonClient] send in
                    do {
                        let result = try await daemonClient.hello()
                        await send(.helloReceived(result))
                    } catch {
                        await send(.helloFailed(error.localizedDescription))
                    }
                },
                .run { [daemonClient] send in
                    do {
                        let bots = try await daemonClient.botsList()
                        await send(.botsLoaded(bots))
                    } catch {
                        await send(.botsLoadFailed(error.localizedDescription))
                    }
                },
                // Accounts may have changed while the daemon was down; `auth.changed` is
                // not replayed.
                authStatusEffect(epoch: state.authEpoch),
            ]
            // The Connectors pane is only worth resetting once it has loaded (otherwise it
            // loads fresh when it appears).
            if !state.connectors.connectors.isEmpty || state.connectors.isLoading {
                effects.append(.send(.connectors(.reconnected)))
            }
            if let login = state.login {
                state.interruptedProviderWasSignedOut = login.provider.map { !state.accounts.isSignedIn($0) } ?? false
                effects.append(.send(.login(.presented(.daemonReconnected))))
            }
            // Notify the chat feature so it clears transient state and reloads history.
            if state.chat != nil {
                effects.append(.send(.chat(.reconnected)))
            }
            // Routines and memory may have changed while the daemon was down.
            if state.botDetails != nil {
                effects.append(.send(.botDetails(.presented(.reconnected))))
            }
            return .merge(effects)

        case .unknown:
            return .none
        }
    }

    // MARK: - Helpers

    /// Record the bot-to-bot requests in a batch of items as accounted for, and answer the
    /// ones this app had never seen.
    ///
    /// An item keeps its `id` for life, so this is what makes unread idempotent: a catch-up
    /// re-sending a chat's requests, or the same request twice, finds every id known and
    /// counts nothing. Only a request is tracked — a reply or a status arrives in a chat
    /// whose own run already reports itself through `message.completed`.
    @discardableResult
    private func recordBotRequestIDs(_ messages: [Message], into state: inout State) -> [String] {
        var arrived: [String] = []
        for message in messages {
            guard message.botMessage?.kind == .request else { continue }
            if state.seenBotRequestIDs.insert(message.id).inserted {
                arrived.append(message.id)
            }
        }
        return arrived
    }

    /// Opens the main bot's chat when nothing is selected yet, so launching the app
    /// lands in `BOSSMAN`. A selection that already exists — a sidebar click, a newly
    /// created bot, a tapped notification — is never replaced.
    /// Opens the chat for a bot in the roster, starting from the activity the sidebar already shows.
    private func openChat(for id: String, into state: inout State) {
        guard let bot = state.bots[id: id] else { return }
        var chat = ChatFeature.State(botID: id, botName: bot.name)
        chat.activity = state.botActivities[id] ?? .idle
        state.chat = chat
        // Clear unread if app is active
        if state.isAppActive {
            state.unreadCounts[id] = nil
        }
    }

    private func selectMainBotIfNoneSelected(into state: inout State) -> Effect<Action> {
        // A selection recorded before the roster arrived (a tapped notification) has no chat yet.
        if let id = state.selectedBotID {
            if state.chat == nil { openChat(for: id, into: &state) }
            return .none
        }
        guard state.selectedBotID == nil,
              let mainBot = state.bots.first(where: { $0.isPrimary })
        else { return .none }
        return .send(.botSelected(mainBot.id))
    }

    private func launchDaemonEffects(authEpoch: Int) -> Effect<Action> {
        .merge(
            .run { [daemonClient] send in
                let stream = daemonClient.events()
                for await event in stream {
                    await send(.daemonEvent(event))
                }
                await send(.daemonStreamEnded)
            }
            .cancellable(id: CancelID.eventStream),

            .run { [daemonClient] send in
                do {
                    let result = try await daemonClient.hello()
                    await send(.helloReceived(result))
                } catch {
                    await send(.helloFailed(error.localizedDescription))
                }
            },

            .run { [daemonClient] send in
                do {
                    let bots = try await daemonClient.botsList()
                    await send(.botsLoaded(bots))
                } catch {
                    await send(.botsLoadFailed(error.localizedDescription))
                }
            },

            authStatusEffect(epoch: authEpoch)
        )
    }

    /// Reads `auth.status`. Non-critical: if it fails, the login prompt is skipped.
    private func authStatusEffect(epoch: Int) -> Effect<Action> {
        .run { [daemonClient] send in
            if let status = try? await daemonClient.authStatus() {
                await send(.authStatusReceived(status, epoch: epoch))
            }
        }
    }

    /// Applies the daemon's account report. Signing out of the last provider shows the
    /// sign-in sheet; a sheet that is already open is never replaced.
    private func applyAuthStatus(_ status: AuthStatusResult, into state: inout State) {
        state.accounts.apply(status)
        let hasCredential = status.providers.contains { $0.type != nil }
        state.isSignedIn = hasCredential
        // A sheet reset by a reconnect: if the provider it was attempting was signed out
        // and is signed in now (the daemon stored the credential before it died), the
        // sign-in succeeded. A re-auth of a provider that was already signed in proves
        // nothing (the old credential may be what status reports): keep the retry prompt.
        if let attempted = state.login?.interruptedProvider, state.interruptedProviderWasSignedOut,
           state.accounts.isSignedIn(attempted) {
            state.login = nil
            state.loginHost = .main
        }
        if !hasCredential, state.login == nil {
            state.login = LoginFeature.State()
            state.loginHost = .main
        }
    }

    /// The one place that decides whether an `auth_required` failure shows the sign-in
    /// sheet. While signed out the sheet always shows. While signed in it shows only when
    /// the error names the active provider — a request already in flight when the person
    /// switched fails for the old one, whose bots now run elsewhere. The cached active
    /// provider may be stale (the error can arrive before `auth.changed`), so a named
    /// provider is checked against a fresh `auth.status`, which the daemon answers after
    /// any switch in progress. An error that names no provider never shows the sheet
    /// while signed in. A sheet that is already open stays.
    private func requestLogin(forProvider providerID: String?, into state: inout State) -> Effect<Action> {
        if !state.isSignedIn {
            showLoginIfNeeded(forProvider: providerID, into: &state)
            return .none
        }
        guard let providerID else { return .none }
        let epoch = state.authEpoch
        return .run { [daemonClient] send in
            let status = try? await daemonClient.authStatus()
            await send(._authRequiredChecked(providerID: providerID, status, epoch: epoch))
        }
    }

    private func showLoginIfNeeded(forProvider providerID: String?, into state: inout State) {
        let shouldShow = !state.isSignedIn
            || (providerID != nil && providerID == state.accounts.activeProvider?.rawValue)
        guard shouldShow else { return }
        state.isSignedIn = false
        if state.login == nil {
            state.login = LoginFeature.State()
            state.loginHost = .main
        }
    }
}

// MARK: - AppFeatureView

public struct AppFeatureView: View {
    @Bindable var store: StoreOf<AppFeature>
    @Environment(\.openSettings) private var openSettings
    private let newBotTip = NewBotTip()

    public init(store: StoreOf<AppFeature>) {
        self.store = store
    }

    public var body: some View {
        Group {
            switch store.daemonStatus {
            case .connecting:
                ProgressView("Connecting to daemon…").padding()

            case .connected, .restarting:
                mainView

            case .error(let message):
                VStack(spacing: 12) {
                    Image(systemName: "exclamationmark.triangle")
                        .font(.largeTitle)
                        .foregroundStyle(.red)
                    Text("Daemon Error").font(.headline)
                    Text(message)
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                        .multilineTextAlignment(.center)
                        .padding(.horizontal)
                }
                .padding()
            }
        }
        // NOTE: .appLaunched is fired once from HydraApp.init (store lifetime),
        // not here, so closing the window cannot cancel long-lived app effects.
        .sheet(
            item: $store.scope(state: \.newBot, action: \.newBot),
            onDismiss: { store.send(.newBotSheetDismissed) }
        ) { newBotStore in
            NewBotFeatureView(store: newBotStore)
        }
        .sheet(item: store.loginHost == .main ? $store.scope(state: \.login, action: \.login) : .constant(nil)) { loginStore in
            LoginFeatureView(store: loginStore)
        }
        .sheet(
            item: $store.scope(state: \.botDetails, action: \.botDetails),
            onDismiss: { store.send(.botDetailsSheetDismissed) }
        ) { botDetailsStore in
            BotDetailsFeatureView(store: botDetailsStore)
        }
    }

    // MARK: - Main NavigationSplitView

    private var mainView: some View {
        NavigationSplitView {
            sidebarView
        } detail: {
            if let chatStore = store.scope(state: \.chat, action: \.chat) {
                ChatFeatureView(store: chatStore, existingBotIDs: Set(store.bots.ids))
            } else if store.bots.isEmpty {
                ContentUnavailableView(
                    "No Bots Yet",
                    systemImage: "bubble.left.and.bubble.right",
                    description: Text("Create a bot to get started.")
                )
            } else {
                ContentUnavailableView(
                    "Select a Bot",
                    systemImage: "bubble.left.and.bubble.right",
                    description: Text("Choose a bot from the sidebar, or create a new one.")
                )
            }
        }
        .overlay(alignment: .top) {
            if case .restarting(let attempt) = store.daemonStatus {
                HStack(spacing: 6) {
                    ProgressView().scaleEffect(0.7)
                    Text("Reconnecting… (attempt \(attempt))")
                        .font(.footnote)
                }
                .padding(8)
                .background(.regularMaterial)
                .clipShape(Capsule())
                .padding(.top, 8)
            }
        }
    }

    // MARK: - Sidebar

    private var sidebarView: some View {
        List(store.sidebarBots) { bot in
            Button {
                store.send(.botSelected(bot.id))
            } label: {
                BotRowView(
                    bot: bot,
                    isSelected: store.selectedBotID == bot.id,
                    unreadCount: store.unreadCounts[bot.id] ?? 0,
                    isActive: store.botActivities[bot.id] != nil
                )
            }
            .buttonStyle(.plain)
            .contentShape(.rect)
            .listRowBackground(
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .fill(store.selectedBotID == bot.id ? Color.accentColor.opacity(0.15) : Color.clear)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 1)
            )
        }
        .listStyle(.sidebar)
        .navigationSplitViewColumnWidth(min: 280, ideal: 340, max: 460)
        .navigationTitle("Bots")
        .onChange(of: store.isNewBotTipEligible, initial: true) { _, isEligible in
            NewBotTip.isEligible = isEligible
        }
        .toolbar {
            ToolbarItem {
                Button {
                    newBotTip.invalidate(reason: .actionPerformed)
                    store.send(.newBotButtonTapped)
                } label: {
                    Image(systemName: "plus")
                }
                .popoverTip(newBotTip, arrowEdge: .top)
            }
            ToolbarItem {
                Menu {
                    Button("Connectors…") {
                        store.send(.connectorsMenuItemTapped)
                        openSettings()
                    }
                } label: {
                    Image(systemName: "ellipsis.circle")
                }
            }
        }
    }
}

// MARK: - Sidebar order

extension AppFeature.State {
    /// The sidebar's order: the main bot first whatever its last activity, then the
    /// rest newest first.
    var sidebarBots: [Bot] {
        bots.sorted { a, b in
            if a.isPrimary != b.isPrimary { return a.isPrimary }
            return (a.lastMessageAt ?? a.createdAt) > (b.lastMessageAt ?? b.createdAt)
        }
    }
}

// MARK: - BotRowView

private struct BotRowView: View {
    let bot: Bot
    let isSelected: Bool
    let unreadCount: Int
    let isActive: Bool

    var body: some View {
        HStack(alignment: .top, spacing: 8) {
            BotAvatar(id: bot.id, name: bot.name, size: 36)
            VStack(alignment: .leading, spacing: 2) {
                HStack(alignment: .center, spacing: 6) {
                    if bot.isPrimary {
                        mainBotStar
                    }
                    // The name yields space first: the time keeps its intrinsic width.
                    Text(bot.name)
                        .font(.headline)
                        .lineLimit(1)
                    Spacer(minLength: 4)
                    if isActive {
                        ProgressView()
                            .scaleEffect(0.65)
                            .frame(width: 16, height: 16)
                    }
                    if unreadCount > 0 {
                        unreadDot
                    }
                    if let date = bot.lastMessageAt {
                        Text(date.formatted(.relative(presentation: .named)))
                            .font(.caption)
                            .foregroundStyle(.tertiary)
                            .lineLimit(1)
                            .fixedSize(horizontal: true, vertical: false)
                    }
                }
                if let preview = bot.lastMessagePreview {
                    Text(plainPreview(preview))
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(.vertical, 4)
        .frame(maxWidth: .infinity, alignment: .leading)
        .contentShape(.rect)
    }

    /// Small star marking the main bot; the label names it for VoiceOver.
    private var mainBotStar: some View {
        Image(systemName: "star.fill")
            .font(.caption2)
            .foregroundStyle(.tint)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel("Main bot")
    }

    /// Small accent dot; the count stays available to VoiceOver.
    private var unreadDot: some View {
        Circle()
            .fill(Color.accentColor)
            .frame(width: 8, height: 8)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(unreadCount == 1 ? "1 unread message" : "\(unreadCount) unread messages")
    }
}

// MARK: - Previews

#if DEBUG
#Preview("Connected — bots") {
    AppFeatureView(
        store: Store(
            initialState: AppFeature.State(
                bots: [
                    Bot(
                        id: "1",
                        name: "Helper Bot",
                        instructions: "Be helpful.",
                        model: "anthropic/claude-sonnet-5-5",
                        createdAt: Date(timeIntervalSince1970: 1_700_000_000),
                        lastMessagePreview: "Hello! How can I help?"
                    ),
                ],
                daemonStatus: .connected
            )
        ) {
            AppFeature()
        }
    )
}

#Preview("Connected — no bots") {
    AppFeatureView(
        store: Store(
            initialState: AppFeature.State(
                daemonStatus: .connected,
                isSignedIn: true,
                hasLoadedBots: true
            )
        ) {
            AppFeature()
        }
    )
}

#Preview("Connecting") {
    AppFeatureView(
        store: Store(initialState: AppFeature.State(daemonStatus: .connecting)) {
            AppFeature()
        }
    )
}

#Preview("Restarting") {
    AppFeatureView(
        store: Store(initialState: AppFeature.State(daemonStatus: .restarting(attempt: 2))) {
            AppFeature()
        }
    )
}

#Preview("Error") {
    AppFeatureView(
        store: Store(
            initialState: AppFeature.State(
                daemonStatus: .error("Run `npm run build` in daemon/.")
            )
        ) {
            AppFeature()
        }
    )
}
#endif
