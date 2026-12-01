import ComposableArchitecture
import DaemonClient
import Foundation
import IdentifiedCollections
import SwiftUI

// MARK: - ChatFeature

@Reducer
public struct ChatFeature {

    /// The app and daemon share the machine clock; the daemon stamps a message after
    /// the send, in whole milliseconds, hence a 1s tolerance when matching bubbles.
    static let historyMatchTolerance: TimeInterval = 1

    // MARK: - State

    @ObservableState
    public struct State: Equatable {
        public var botID: String
        public var botName: String
        public var messages: IdentifiedArrayOf<ChatMessage> = []
        public var activity: BotActivity = .idle
        public var composerText: String = ""
        public var focus: Field?
        public var isHistoryLoading: Bool = true
        public var historyError: String?
        /// `true` while the assistant is generating a reply (shows the Stop button).
        public var isStreaming: Bool = false
        /// clientMessageID of the last accepted user send; used to retry after a generation error.
        public var lastUserClientMessageID: String?
        /// clientMessageID of the newest send (or retry) still waiting for the bot. Keyed by id
        /// rather than a flag so a late failure from an earlier send cannot hide the status row
        /// for a newer one. Set on send and retry; cleared when that send is answered or
        /// definitely fails, and unconditionally when the bot reports idle, errors or reconnects.
        public var awaitingReplyClientMessageID: String?

        public enum Field: Hashable, Sendable {
            case composer
        }

        /// `true` while a send or retry is waiting for the bot.
        public var isAwaitingReply: Bool {
            awaitingReplyClientMessageID != nil
        }

        /// The status row closes the transcript while the bot works. Runs no person started
        /// (a routine, a CI wake, the intro) show it through `activity`; a person's send
        /// shows it immediately through `awaitingReplyClientMessageID`.
        public var showsStatusRow: Bool {
            activity != .idle || isAwaitingReply
        }

        public init(botID: String, botName: String) {
            self.botID = botID
            self.botName = botName
        }
    }

    // MARK: - Action

    public enum Action: BindableAction {
        case binding(BindingAction<State>)
        case task
        /// Sent by AppFeature after a sheet closes, which may have taken keyboard focus.
        case composerFocusRequested
        /// Tagged with the botID and a generation counter so stale responses are dropped.
        case historyLoaded(botID: String, messages: [Message])
        case historyLoadFailed(botID: String, error: String)

        // User intent
        case sendButtonTapped
        case stopButtonTapped
        case retryTapped(clientMessageID: String)
        /// The bot name in the chat header was tapped; AppFeature presents the details sheet.
        case botDetailsButtonTapped
        /// A "Messaged <bot>" row was tapped; AppFeature opens that bot's chat.
        case messagedRowTapped(botID: String)

        // Effects
        case _sendAccepted(clientMessageID: String)
        case _sendRejected(clientMessageID: String, providerID: String?)
        case _sendFailed(clientMessageID: String, error: String)
        case _stopResponse(Bool)

        // Daemon events — dispatched by AppFeature
        case messageStarted(messageID: String)
        case messageDeltaReceived(messageID: String, text: String)
        case messageCompleted(messageID: String, message: Message)
        /// Bot-to-bot items that just joined this bot's chat, oldest first. Upserted by `id`,
        /// because the daemon re-sends an item that is already there rather than a new one.
        case botMessagesReceived(messages: [Message])
        case activityChanged(BotActivity)
        /// `background` is set by the daemon when no person started the failed run
        /// (a routine run, a CI wake, the intro), so there is nothing to resend.
        case botErrorReceived(code: String, message: String, background: Bool)

        // App lifecycle
        /// Sent by AppFeature when the daemon reconnects; clears transient state
        /// and reloads history while keeping unresolved optimistic sends.
        case reconnected
        /// Retry a generation error shown inline in the thread.
        case retryGenerationTapped(errorMessageID: String)

        // Delegate — observed by AppFeature
        case delegate(Delegate)

        public enum Delegate: Equatable {
            /// Sent when `bots.send` is rejected with `auth_required`. `providerID` is the
            /// provider the daemon names (`nil` if it named none); the app decides whether
            /// the sign-in sheet is needed.
            case authRequired(providerID: String?)
            /// The chat header's bot name was tapped: show this bot's details.
            case botDetailsRequested
            /// A "Messaged <bot>" row was tapped: open that bot's chat, exactly as a
            /// sidebar row or a tapped notification does.
            case botChatRequested(botID: String)
        }
    }

    // MARK: - Dependencies

    @Dependency(\.daemonClient) var daemonClient
    @Dependency(\.date.now) var now
    @Dependency(\.uuid) var uuid

    // MARK: - Cancel IDs

    private enum CancelID { case history }

    // MARK: - Init

    public init() {}

    // MARK: - Body

    public var body: some Reducer<State, Action> {
        BindingReducer()
        Reduce { state, action in
            switch action {

            case .binding:
                return .none

            case .task:
                state.focus = .composer
                state.isHistoryLoading = true
                state.historyError = nil
                let botID = state.botID
                let client = daemonClient
                return .run { send in
                    do {
                        let messages = try await client.botsHistory(botID)
                        await send(.historyLoaded(botID: botID, messages: messages))
                    } catch {
                        await send(.historyLoadFailed(botID: botID, error: error.localizedDescription))
                    }
                }
                .cancellable(id: CancelID.history, cancelInFlight: true)

            case .composerFocusRequested:
                state.focus = .composer
                return .none

            case .historyLoaded(let loadedBotID, let messages):
                // Drop stale responses from a previous bot selection.
                guard loadedBotID == state.botID else { return .none }
                state.isHistoryLoading = false
                let historical = messages.map(ChatMessage.from)
                let snapshotIDs = Set(historical.map(\.id))

                // Categorize existing messages that should survive the merge.
                // Live: keep — active generation, and anything committed after the snapshot —
                // in the order the thread has them, so a send's row stays below the bubble it
                // follows.
                // Optimistic/failed not yet committed: keep (pending network send).
                // botError: drop — stale inline error from before the reload.
                var survivingLive: [ChatMessage] = []
                var pendingOptimistic: [ChatMessage] = []
                for msg in state.messages {
                    switch msg.kind {
                    case .streaming:
                        survivingLive.append(msg)
                    // A bot-to-bot item is a persisted item too: it keeps its id for life, so
                    // a copy that arrived live after the snapshot is the same item.
                    case .persisted:
                        if !snapshotIDs.contains(msg.id) {
                            survivingLive.append(msg)
                        }
                    case .optimistic, .failed:
                        if !snapshotIDs.contains(msg.id) {
                            pendingOptimistic.append(msg)
                        }
                    case .botError:
                        break // stale; discard
                    }
                }

                // Build merged array: snapshot first, then what the thread has that the
                // snapshot does not — in the order it is in now, which is how a streaming
                // bubble and the send's row behind it keep their places — then pending
                // optimistic/failed.
                var merged = IdentifiedArray(uniqueElements: historical)
                for msg in survivingLive {
                    if merged[id: msg.id] == nil { merged.append(msg) }
                }

                // Heuristic: reconcile optimistic user messages with committed ones.
                // Match by role "user" and identical text, consuming each persisted
                // entry at most once. This is a best-effort approximation — the
                // protocol provides no client-to-durable ID mapping. A bot-to-bot item
                // is role "bot", never "user", so it can never confirm or replace one.
                // A historical message only matches if it was stamped no earlier than
                // the bubble (minus tolerance), so older identical texts don't eat it.
                var unmatchedPersistedUsers: [ChatMessage] = historical.filter { $0.role == "user" }
                for msg in pendingOptimistic {
                    if msg.role == "user",
                       let idx = unmatchedPersistedUsers.firstIndex(where: {
                           $0.text == msg.text
                               && $0.createdAt >= msg.createdAt.addingTimeInterval(-Self.historyMatchTolerance)
                       }) {
                        unmatchedPersistedUsers.remove(at: idx)
                        // Already committed; don't re-append the optimistic bubble.
                    } else if merged[id: msg.id] == nil {
                        merged.append(msg)
                    }
                }

                state.messages = merged
                return .none

            case .historyLoadFailed(let loadedBotID, let message):
                guard loadedBotID == state.botID else { return .none }
                state.isHistoryLoading = false
                state.historyError = message
                return .none

            case .sendButtonTapped:
                let text = state.composerText.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !text.isEmpty else { return .none }
                let clientMessageID = uuid().uuidString
                let optimistic = ChatMessage.optimistic(clientMessageID: clientMessageID, text: text, now: now)
                state.messages.append(optimistic)
                state.composerText = ""
                state.awaitingReplyClientMessageID = clientMessageID
                let botID = state.botID
                let client = daemonClient
                return .run { send in
                    do {
                        let result = try await client.botsSend(botID, text, clientMessageID)
                        if result.accepted {
                            await send(._sendAccepted(clientMessageID: clientMessageID))
                        } else {
                            await send(._sendRejected(clientMessageID: clientMessageID, providerID: result.providerID))
                        }
                    } catch {
                        await send(._sendFailed(clientMessageID: clientMessageID, error: error.localizedDescription))
                    }
                }

            case ._sendAccepted(let clientMessageID):
                // Optimistic message stays; reply arrives via messageStarted/delta/completed.
                state.lastUserClientMessageID = clientMessageID
                return .none

            case ._sendRejected(let clientMessageID, let providerID):
                // Only the send still being awaited clears the status row: a late failure from
                // an earlier send must not hide it for a newer one.
                if state.awaitingReplyClientMessageID == clientMessageID {
                    state.awaitingReplyClientMessageID = nil
                }
                if var msg = state.messages[id: clientMessageID] {
                    msg.kind = .failed(clientMessageID: clientMessageID, reason: "Authentication required")
                    state.messages[id: clientMessageID] = msg
                }
                // Only this send failed: another reply that is streaming is left alone.
                return .send(.delegate(.authRequired(providerID: providerID)))

            case ._sendFailed(let clientMessageID, let error):
                // Only the send still being awaited clears the status row: a late failure from
                // an earlier send must not hide it for a newer one.
                if state.awaitingReplyClientMessageID == clientMessageID {
                    state.awaitingReplyClientMessageID = nil
                }
                if var msg = state.messages[id: clientMessageID] {
                    msg.kind = .failed(clientMessageID: clientMessageID, reason: error)
                    state.messages[id: clientMessageID] = msg
                }
                return .none

            case .stopButtonTapped:
                let botID = state.botID
                let client = daemonClient
                return .run { send in
                    let stopped = try? await client.botsStop(botID)
                    await send(._stopResponse(stopped ?? false))
                }

            case ._stopResponse:
                // Activity will be updated by the arriving `bot.activity(.idle)` event.
                return .none

            case .retryTapped(let clientMessageID):
                guard let existing = state.messages[id: clientMessageID],
                      case .failed = existing.kind else { return .none }
                let text = existing.text
                var updated = existing
                updated.kind = .optimistic(clientMessageID: clientMessageID)
                state.messages[id: clientMessageID] = updated
                state.awaitingReplyClientMessageID = clientMessageID
                let botID = state.botID
                let client = daemonClient
                return .run { send in
                    do {
                        let result = try await client.botsSend(botID, text, clientMessageID)
                        if result.accepted {
                            await send(._sendAccepted(clientMessageID: clientMessageID))
                        } else {
                            await send(._sendRejected(clientMessageID: clientMessageID, providerID: result.providerID))
                        }
                    } catch {
                        await send(._sendFailed(clientMessageID: clientMessageID, error: error.localizedDescription))
                    }
                }

            case .retryGenerationTapped(let errorMessageID):
                guard let existing = state.messages[id: errorMessageID] else { return .none }
                guard case .botError(_, let retryClientMessageID) = existing.kind else { return .none }
                guard let oldClientMessageID = retryClientMessageID else { return .none }
                guard let userMsg = state.messages[id: oldClientMessageID] else { return .none }
                // Only retry if the user message is still pending (optimistic).
                let isOptimistic: Bool
                if case .optimistic = userMsg.kind { isOptimistic = true } else { isOptimistic = false }
                guard isOptimistic else { return .none }
                // Remove the inline error bubble.
                state.messages.removeAll(where: { $0.id == errorMessageID })
                // Generate a fresh clientMessageId: pi-durable deduplicates bots.send by
                // requestId, so retrying with the same id is a no-op. Re-keying the optimistic
                // bubble keeps a single user-message copy in the thread. Note: the original
                // message may already be stored in durable history, so history will hold two
                // copies of the user turn after a successful retry — accepted for this spike.
                let newClientMessageID = uuid().uuidString
                if let idx = state.messages.index(id: oldClientMessageID) {
                    let rekeyed = ChatMessage(
                        id: newClientMessageID,
                        role: userMsg.role,
                        text: userMsg.text,
                        createdAt: userMsg.createdAt,
                        kind: .optimistic(clientMessageID: newClientMessageID)
                    )
                    state.messages.remove(at: idx)
                    state.messages.insert(rekeyed, at: idx)
                }
                state.awaitingReplyClientMessageID = newClientMessageID
                let text = userMsg.text
                let botID = state.botID
                let client = daemonClient
                return .run { send in
                    do {
                        let result = try await client.botsSend(botID, text, newClientMessageID)
                        if result.accepted {
                            await send(._sendAccepted(clientMessageID: newClientMessageID))
                        } else {
                            await send(._sendRejected(clientMessageID: newClientMessageID, providerID: result.providerID))
                        }
                    } catch {
                        await send(._sendFailed(clientMessageID: newClientMessageID, error: error.localizedDescription))
                    }
                }

            case .botDetailsButtonTapped:
                return .send(.delegate(.botDetailsRequested))

            case .messagedRowTapped(let botID):
                // The row names another bot: which chat to open is the app's to decide, and
                // a bot that is gone from the roster leaves the row inert (see AppFeature).
                return .send(.delegate(.botChatRequested(botID: botID)))

            case .messageStarted(let messageID):
                let bubble = ChatMessage.streaming(streamingID: messageID, now: now)
                state.messages.append(bubble)
                state.isStreaming = true
                return .none

            case .messageDeltaReceived(let messageID, let text):
                if var msg = state.messages[id: messageID] {
                    msg.text += text
                    state.messages[id: messageID] = msg
                }
                return .none

            case .messageCompleted(let messageID, let message):
                let persisted = ChatMessage.from(message)
                if let idx = state.messages.index(id: messageID) {
                    state.messages.remove(at: idx)
                    state.messages.insert(persisted, at: idx)
                } else {
                    state.messages.append(persisted)
                }
                state.isStreaming = false
                return .none

            case .botMessagesReceived(let messages):
                // An item keeps its id for life, so a re-sent one replaces the copy already
                // shown, in place. A new one is *placed*, not appended: the daemon emits these
                // asynchronously, so a request or a reply can reach the app after the message it
                // explains, and a catch-up re-sends the chat's older items too.
                for message in messages {
                    let item = ChatMessage.from(message)
                    if state.messages[id: item.id] != nil {
                        state.messages[id: item.id] = item
                    } else {
                        state.messages.insert(item, at: insertionIndex(of: item, in: state.messages))
                    }
                }
                return .none

            case .activityChanged(let activity):
                state.activity = activity
                if activity == .idle {
                    state.isStreaming = false
                    state.awaitingReplyClientMessageID = nil
                    // The daemon sends idle after a run's `message.completed` or `bot.error`,
                    // so a streaming bubble still here never completed (an aborted or retried
                    // response, a held-back reply): it is not a message, so drop it.
                    state.messages.removeAll(where: { if case .streaming = $0.kind { return true }; return false })
                }
                return .none

            case .botErrorReceived(let code, let message, let background):
                // Clear streaming state regardless of error type.
                state.isStreaming = false
                state.activity = .idle
                state.awaitingReplyClientMessageID = nil
                // Every failure, `auth_required` included, replaces a streaming bubble (if any) with an
                // inline error. The app decides separately whether to show the sign-in sheet.
                let streamingMsg = state.messages.first(where: { if case .streaming = $0.kind { return true }; return false })
                let errorID = streamingMsg?.id ?? uuid().uuidString
                // A background failure (routine run, CI wake, intro) has no human
                // message to resend, so it offers no Retry. A person's turn keeps
                // Retry even when the bot said something and called tools first:
                // intermediate commentary is not the answer.
                let retryClientMessageID = background ? nil : state.lastUserClientMessageID
                let errorMsg = ChatMessage(
                    id: errorID,
                    role: "assistant",
                    text: message,
                    createdAt: now,
                    kind: .botError(message: message, retryClientMessageID: retryClientMessageID)
                )
                if state.messages[id: errorID] != nil {
                    state.messages[id: errorID] = errorMsg
                } else {
                    state.messages.append(errorMsg)
                }
                return .none

            case .reconnected:
                // Clear transient state from an interrupted generation.
                state.activity = .idle
                state.isStreaming = false
                state.awaitingReplyClientMessageID = nil
                // Remove stale streaming / inline-error bubbles.
                state.messages.removeAll(where: {
                    switch $0.kind {
                    case .streaming, .botError: return true
                    default: return false
                    }
                })
                // Reload history while preserving unresolved optimistic sends.
                state.isHistoryLoading = true
                state.historyError = nil
                let botID = state.botID
                let client = daemonClient
                return .run { send in
                    do {
                        let messages = try await client.botsHistory(botID)
                        await send(.historyLoaded(botID: botID, messages: messages))
                    } catch {
                        await send(.historyLoadFailed(botID: botID, error: error.localizedDescription))
                    }
                }
                .cancellable(id: CancelID.history, cancelInFlight: true)

            case .delegate:
                // Handled by AppFeature
                return .none
            }
        }
    }

    // MARK: - Helpers

    /// Where a message that is not in the thread yet belongs.
    ///
    /// Live insertion has to reproduce what `bots.history` returns, because a reload shows
    /// that and nothing here may move. The daemon builds a chat by walking its transcript
    /// oldest-first, putting an entry's own message first and then the items anchored to
    /// that entry in ledger order — request, reply, status, send — and only then inserts
    /// the items with no entry (a relay withdrawn before it ran) by time, before the first
    /// message with a strictly greater `createdAt`, so an equal-time message stays ahead
    /// of it (`daemon/src/daemon-core.ts`, `daemon/PROTOCOL.md`).
    ///
    /// So an item anchored to an entry is placed by transcript position: before the first
    /// message whose entry id is greater, or equal with a greater kind rank. Rank compares
    /// only messages of the same entry; across entries the entry id decides, whatever the
    /// timestamps say.
    ///
    /// A message with no entry id is not in that transcript yet: an optimistic send or a
    /// streaming bubble, which belongs below every placed item, or a standalone item the
    /// daemon itself places by time. The former always gets the arriving item before it;
    /// the latter only if its `createdAt` is strictly greater, which is the daemon's own
    /// comparison. An arriving item that has no entry keeps that same comparison and no
    /// rank: before the first message with a strictly greater `createdAt`, else at the end.
    ///
    /// An anchored item arriving after a standalone one it shares a timestamp with goes
    /// before it, as daemon history puts the standalone item after the anchored one.
    ///
    /// One case is settled a step later, in this same function: a send whose own entry is
    /// still streaming in (`isSendOfStreamingEntry`), whose row steps over that bubble.
    private func insertionIndex(
        of message: ChatMessage,
        in messages: IdentifiedArrayOf<ChatMessage>
    ) -> Int {
        guard let entryID = message.transcriptEntryID else {
            return messages.firstIndex { $0.createdAt > message.createdAt } ?? messages.count
        }
        // A send is anchored to the assistant entry whose `message_bot` call made it, and
        // that entry's text bubble can still be streaming when the row arrives: the daemon
        // emits the row while the tool runs, from a re-read of the ledger, while
        // `message.completed` — the event that names the entry — comes from the event
        // stream. Either can reach the app first. Such a row steps over that bubble and the
        // comparison carries on, so a second send of the same entry lands behind the first,
        // in the order the ledger made them.
        var isSteppingOverOwnEntry = isSendOfStreamingEntry(message, in: messages)
        var hasSteppedOverOwnEntry = false
        let index = messages.firstIndex { existing in
            if isSteppingOverOwnEntry, existing.isStreamingBubble {
                isSteppingOverOwnEntry = false
                hasSteppedOverOwnEntry = true
                return false
            }
            if existing.transcriptEntryID == entryID { hasSteppedOverOwnEntry = true }
            guard let existingEntryID = existing.transcriptEntryID else {
                // An accepted user turn not yet reconciled: the entry it will become is older
                // than anything an arriving anchored item belongs to, so the item goes after it.
                // Not past the item's own entry, though: a turn after that entry's message
                // (or its streaming bubble) is newer than the item's anchor, so the item
                // stays above it.
                if existing.isPendingUserTurn { return hasSteppedOverOwnEntry }
                return !existing.isUnanchoredBotItem || existing.createdAt >= message.createdAt
            }
            return existingEntryID == entryID
                ? existing.kindRank > message.kindRank
                : existingEntryID > entryID
        } ?? messages.count
        // The time tie rule above must not carry the item past transcript order: it never
        // lands before a message of an older entry (or of its own entry, ranked no later).
        let floor = messages.lastIndex { existing in
            guard let existingEntryID = existing.transcriptEntryID else { return false }
            return existingEntryID == entryID
                ? existing.kindRank <= message.kindRank
                : existingEntryID < entryID
        }.map { $0 + 1 } ?? 0
        return max(index, floor)
    }

    /// Whether this message is a send anchored to an assistant entry that is still streaming
    /// in, so its row belongs below that bubble rather than above it.
    ///
    /// A streaming bubble has no entry id yet (its id is the transient `msg-…`), so
    /// `insertionIndex` treats it as belonging below every placed item and would put the row
    /// above the text it follows. Its entry is the only one newer than everything already
    /// placed, and nowhere in the thread has that entry's message — the send's own entry has
    /// no bubble yet — so the row is anchored to it, and goes after it. That is also where
    /// history puts it once the bubble completes: `message.completed` replaces the bubble in
    /// place, keeping its id, so nothing moves again.
    private func isSendOfStreamingEntry(
        _ message: ChatMessage,
        in messages: IdentifiedArrayOf<ChatMessage>
    ) -> Bool {
        guard message.botMessage?.kind == .sent,
              let entryID = message.transcriptEntryID,
              // A bubble for that entry already there means this row's turn is over: the
              // streaming one is a later entry, which the row belongs above.
              !messages.contains(where: { $0.id == String(entryID) })
        else { return false }
        return messages.contains { $0.isStreamingBubble }
    }
}

// MARK: - Transcript placement

private extension ChatMessage {
    /// The durable transcript entry this message belongs to, when it has one: a message's
    /// own id, or the entry a bot-to-bot item is anchored to. `nil` for an id that is not
    /// an entry id (an optimistic send, a streaming bubble) and for a standalone item.
    var transcriptEntryID: Int? {
        Int(botMessage?.entryID ?? id)
    }

    /// Whether this is a bot-to-bot item with no entry: the daemon places those by time,
    /// because the input they render never reached the transcript.
    var isUnanchoredBotItem: Bool {
        guard let botMessage else { return false }
        return botMessage.entryID == nil
    }

    /// Whether this is a user turn the daemon accepted (or is still sending) that history has
    /// not yet replaced with its transcript entry.
    var isPendingUserTurn: Bool {
        switch kind {
        case .optimistic, .failed: true
        default: false
        }
    }

    /// Whether this is the assistant reply still streaming in: it carries no durable entry
    /// id yet, so nothing can say which entry it will become.
    var isStreamingBubble: Bool {
        if case .streaming = kind { return true }
        return false
    }

    /// Position among the messages sharing one entry, matching the daemon's order and the
    /// order `daemon/PROTOCOL.md` lists: the entry's own message first (rank below every
    /// item), then request, reply, status and send.
    var kindRank: Int {
        switch botMessage?.kind {
        // The entry's own message: an assistant entry that calls `message_bot` holds the
        // text the bot wrote before the call, and its `sent` item follows it.
        case nil: -1
        case .request: 0
        case .reply: 1
        case .status: 2
        case .sent: 3
        // A kind this version cannot lay out is shown as an ordinary message of the bot's,
        // so it keeps the rank of one.
        case .unknown: -1
        }
    }
}

// MARK: - ChatFeatureView

public struct ChatFeatureView: View {
    @Bindable var store: StoreOf<ChatFeature>
    /// The bots that exist right now. A "Messaged" row opens the bot it names, and one
    /// naming a bot that has since been deleted is inert: there is no chat behind it.
    let existingBotIDs: Set<String>
    @FocusState private var focus: ChatFeature.State.Field?
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    // MARK: - Animation

    /// Targets the scroll view can bring into view by id.
    private enum ScrollTarget: Hashable {
        /// The status row, kept at a stable id so it is never mistaken for a message.
        case statusRow
        /// Marker at the true end of the transcript, past every message and the status row.
        case bottom
    }

    /// Soft spring with no bounce: a damping fraction above 0.8 settles without overshooting.
    private static let insertAnimation: Animation = .spring(response: 0.34, dampingFraction: 0.86)
    /// Reduce Motion asks for no movement, which leaves a quick fade.
    private static let fadeAnimation: Animation = .easeOut(duration: 0.15)

    private var transcriptAnimation: Animation {
        reduceMotion ? Self.fadeAnimation : Self.insertAnimation
    }

    /// A bubble fades in with a slight rise from below, and leaves with a fade so the
    /// rows after it slide up without the thread appearing to jump.
    private var bubbleTransition: AnyTransition {
        reduceMotion
            ? .opacity
            : .asymmetric(
                insertion: .opacity.combined(with: .offset(y: 12)),
                removal: .opacity
            )
    }

    /// The status row rises into place and fades out; nothing else moves on removal.
    private var statusRowTransition: AnyTransition {
        reduceMotion
            ? .opacity
            : .asymmetric(
                insertion: .opacity.combined(with: .offset(y: 8)),
                removal: .opacity
            )
    }

    public init(store: StoreOf<ChatFeature>, existingBotIDs: Set<String>) {
        self.store = store
        self.existingBotIDs = existingBotIDs
    }

    public var body: some View {
        VStack(spacing: 0) {
            messagesPane
            composerBar
        }
        // Gap (1): key the task by botID so SwiftUI restarts it whenever the selected
        // bot changes, triggering a fresh history load for the new bot.
        .task(id: store.botID) { await store.send(.task).finish() }
        .bind($store.focus, to: $focus)
        .navigationTitle(store.botName)
        // The name lives in the principal item below; keep it for the window title only.
        .toolbar(removing: .title)
        .toolbar {
            // The principal item carries the toolbar's single glass pill.
            ToolbarItem(placement: .principal) {
                Button {
                    store.send(.botDetailsButtonTapped)
                } label: {
                    HStack(spacing: 6) {
                        BotAvatar(id: store.botID, name: store.botName, size: 20)
                        Text(store.botName)
                            .font(.headline)
                            .lineLimit(1)
                        Image(systemName: "chevron.down")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                    // The macOS 26 glass capsule hugs the label's frame, so inset the content:
                    // 6pt leading keeps the avatar concentric with the capsule's end and 10pt
                    // trailing keeps the chevron off the edge.
                    .padding(.leading, 6)
                    .padding(.trailing, 10)
                    .contentShape(.rect)
                }
                .buttonStyle(.plain)
                .help("Bot details")
                .accessibilityLabel("Bot details for \(store.botName)")
            }
        }
    }

    // MARK: Messages

    @ViewBuilder private var messagesPane: some View {
        if store.isHistoryLoading {
            ProgressView("Loading…")
                .frame(maxWidth: .infinity, maxHeight: .infinity)
        } else if let error = store.historyError {
            VStack(spacing: 8) {
                Image(systemName: "exclamationmark.triangle")
                    .foregroundStyle(.red)
                Text(error)
                    .foregroundStyle(.secondary)
                    .font(.subheadline)
            }
            .padding()
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        } else {
            ScrollViewReader { proxy in
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 12) {
                        ForEach(store.messages) { message in
                            MessageBubble(
                                botID: store.botID,
                                message: message,
                                existingBotIDs: existingBotIDs,
                                onRetry: { clientMessageID in
                                    store.send(.retryTapped(clientMessageID: clientMessageID))
                                },
                                onRetryGeneration: { errorMessageID in
                                    store.send(.retryGenerationTapped(errorMessageID: errorMessageID))
                                },
                                onOpenBot: { botID in
                                    store.send(.messagedRowTapped(botID: botID))
                                }
                            )
                            .id(message.id)
                            .transition(bubbleTransition)
                        }
                        if store.showsStatusRow {
                            ChatStatusRow(
                                botID: store.botID,
                                botName: store.botName,
                                activity: store.activity
                            )
                            .id(ScrollTarget.statusRow)
                            .transition(statusRowTransition)
                        }
                        // Zero-height marker past the last row, so the scroll always lands on
                        // the true bottom of the transcript and never on a half-hidden bubble.
                        Color.clear
                            .frame(height: 0)
                            .id(ScrollTarget.bottom)
                    }
                    // Insertions and removals animate. A streaming delta only grows an
                    // existing bubble, so the count is unchanged and its text stays unanimated.
                    .animation(transcriptAnimation, value: store.messages.count)
                    .animation(transcriptAnimation, value: store.showsStatusRow)
                }
                // Content margins, not padding inside the LazyVStack: with the padding the first
                // chat after launch stayed blank until a scroll or an app activation forced a
                // redraw. 16 is the inset the default padding gave. Scroll content only, so the
                // scroll indicator stays at the window edge.
                .contentMargins(.all, 16, for: .scrollContent)
                // Initial offset and size changes stay pinned to the bottom, which keeps a
                // long streaming reply in view without re-running the insertion animation.
                .defaultScrollAnchor(.bottom, for: .initialOffset)
                .defaultScrollAnchor(.bottom, for: .sizeChanges)
                .onChange(of: store.messages.count) { _, _ in scrollToBottom(proxy) }
                .onChange(of: store.showsStatusRow) { _, isShown in
                    guard isShown else { return }
                    scrollToBottom(proxy)
                }
            }
        }
    }

    /// Brings the end of the transcript into view with the same spring the rows animate
    /// with, so a new bubble and the status row arrive already on screen. Reduce Motion
    /// keeps the scroll but jumps to the bottom instead of sliding there.
    private func scrollToBottom(_ proxy: ScrollViewProxy) {
        withAnimation(reduceMotion ? nil : Self.insertAnimation) {
            proxy.scrollTo(ScrollTarget.bottom, anchor: .bottom)
        }
    }

    // MARK: Composer

    /// Radius that reads as a capsule for one line of text and still looks right when it grows.
    private static let composerCornerRadius: CGFloat = 20
    /// Keeps the composer floating clear of the window edges.
    private static let composerInset: CGFloat = 12

    private var composerBar: some View {
        HStack(alignment: .bottom, spacing: 6) {
            TextField("Message \(store.botName)", text: $store.composerText, axis: .vertical)
                .lineLimit(1...6)
                .textFieldStyle(.plain)
                .focused($focus, equals: .composer)
                .onSubmit {
                    guard !NSEvent.modifierFlags.contains(.shift) else { return }
                    store.send(.sendButtonTapped)
                }

            if store.isStreaming {
                Button {
                    store.send(.stopButtonTapped)
                } label: {
                    Image(systemName: "stop.circle.fill")
                        .imageScale(.large)
                }
                .buttonStyle(.plain)
                .foregroundStyle(.red)
            } else {
                Button {
                    store.send(.sendButtonTapped)
                } label: {
                    Image(systemName: "arrow.up.circle.fill")
                        .imageScale(.large)
                        .foregroundStyle(botAvatarColor(for: store.botID))
                        .opacity(isComposerEmpty ? 0.35 : 1)
                }
                .buttonStyle(.plain)
                .disabled(isComposerEmpty)
            }
        }
        .padding(.leading, 14)
        .padding(.trailing, 10)
        .padding(.vertical, 10)
        .background {
            RoundedRectangle(cornerRadius: Self.composerCornerRadius, style: .continuous)
                .fill(Color.primary.opacity(0.05))
        }
        .overlay {
            RoundedRectangle(cornerRadius: Self.composerCornerRadius, style: .continuous)
                .strokeBorder(Color.primary.opacity(0.10), lineWidth: 1)
        }
        .padding(.horizontal, Self.composerInset)
        .padding(.top, 8)
        .padding(.bottom, Self.composerInset)
    }

    private var isComposerEmpty: Bool {
        store.composerText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }
}

// MARK: - ChatStatusRow

/// The bot's status, shown as the last row of the transcript: its avatar, then what it is
/// doing. Sitting inside the scroll view means the composer never resizes the viewport after
/// a send, so a new bubble is never left half hidden.
private struct ChatStatusRow: View {
    /// Small enough to read as a status line; it matches the avatar in the chat header.
    private static let avatarSize: CGFloat = 20

    let botID: String
    let botName: String
    let activity: BotActivity

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var isBreathing = false
    @State private var shimmerPhase: CGFloat = 0

    private var isWorking: Bool {
        activity != .idle
    }

    /// While the row shows only the avatar, a space keeps the label's line height reserved,
    /// so the row does not resize when the daemon's status text arrives.
    private var statusText: String {
        let label = activityLabel(activity)
        return label.isEmpty ? " " : label
    }

    var body: some View {
        HStack(spacing: 6) {
            BotAvatar(id: botID, name: botName, size: Self.avatarSize)
                .opacity(isBreathing ? 0.72 : 1)
                .scaleEffect(isBreathing ? 0.9 : 1)
            label
            Spacer(minLength: 0)
        }
        .frame(minHeight: Self.avatarSize)
        .accessibilityElement(children: .combine)
        .accessibilityHidden(!isWorking)
        .onAppear { updateAnimations() }
        .onChange(of: isWorking) { _, _ in updateAnimations() }
        .onChange(of: reduceMotion) { _, _ in updateAnimations() }
    }

    private var label: some View {
        Text(statusText)
            .font(.footnote)
            .foregroundStyle(.secondary)
            .lineLimit(1)
            .opacity(statusText == " " ? 0 : 1)
            .contentTransition(.opacity)
            .animation(.easeInOut(duration: 0.2), value: statusText)
            .overlay { shimmer }
    }

    /// A light band sweeping across the label while the bot works, like Grok's status line.
    @ViewBuilder private var shimmer: some View {
        if isWorking && !reduceMotion {
            GeometryReader { proxy in
                let width = proxy.size.width
                LinearGradient(
                    colors: [.clear, .white.opacity(0.85), .clear],
                    startPoint: .leading,
                    endPoint: .trailing
                )
                .frame(width: max(width * 0.5, 8), height: proxy.size.height)
                .offset(x: (shimmerPhase - 0.5) * width * 2)
            }
            .mask(alignment: .topLeading) {
                Text(statusText)
                    .font(.footnote)
                    .lineLimit(1)
            }
            .allowsHitTesting(false)
        }
    }

    /// Breathing runs for as long as the row is on screen, so the avatar is already alive in
    /// the avatar-only moment right after a send; the shimmer needs status text to sweep.
    /// Reduce Motion parks both, and drops the pulse without animating it back to rest, so
    /// nothing moves on the way out either.
    private func updateAnimations() {
        guard !reduceMotion else {
            isBreathing = false
            shimmerPhase = 0
            return
        }
        withAnimation(.easeInOut(duration: 1.1).repeatForever(autoreverses: true)) {
            isBreathing = true
        }
        guard isWorking else {
            withAnimation(.easeOut(duration: 0.2)) { shimmerPhase = 0 }
            return
        }
        withAnimation(.linear(duration: 1.6).repeatForever(autoreverses: false)) {
            shimmerPhase = 1
        }
    }

    private func activityLabel(_ activity: BotActivity) -> String {
        switch activity {
        case .thinking: return "Thinking…"
        case .tool(_, let label): return "\(label)…"
        case .idle: return ""
        }
    }
}

// MARK: - MessageBubble

private struct MessageBubble: View {
    /// Comfortable reading width for a long reply; a short reply still hugs its text.
    private static let maxReadingWidth: CGFloat = 640
    /// Gutter that keeps a short bubble off the opposite edge of the transcript.
    private static let minGutter: CGFloat = 60

    let botID: String
    let message: ChatMessage
    /// The bots that exist right now, so a row naming a removed bot is inert.
    let existingBotIDs: Set<String>
    let onRetry: (String) -> Void
    let onRetryGeneration: (String) -> Void
    /// Opens another bot's chat from the row that names it.
    let onOpenBot: (String) -> Void

    var body: some View {
        VStack(alignment: alignment, spacing: 2) {
            content
            if showsTimestamp {
                Text(MessageTimestamp.format(message.createdAt, now: Date()))
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
        }
        // Cap the row, not the bubble: a long reply wraps at the reading width
        // while a short one keeps its natural size.
        .frame(maxWidth: Self.maxReadingWidth + Self.minGutter, alignment: rowAlignment)
        .frame(maxWidth: .infinity, alignment: rowAlignment)
    }

    @ViewBuilder private var content: some View {
        if let item = centreLineItem {
            BotItemRow(item: item, text: message.text, onOpenBot: openBot(for: item))
                .frame(maxWidth: Self.maxReadingWidth)
        } else {
            HStack(alignment: .top) {
                if message.role == "user" {
                    Spacer(minLength: Self.minGutter)
                    bubble
                } else if let botMessage = message.botMessage {
                    // Another bot's message reads as a hand-off, never as this bot's reply.
                    BotItemRow(item: botMessage, text: message.text, onOpenBot: nil)
                    Spacer(minLength: Self.minGutter)
                } else {
                    bubble
                    Spacer(minLength: Self.minGutter)
                }
            }
        }
    }

    /// A send or an ending is an event in the thread rather than something either side said,
    /// so it spans the transcript as one centred, muted line.
    private var centreLineItem: BotMessage? {
        switch message.botMessage?.kind {
        case .sent, .status: message.botMessage
        default: nil
        }
    }

    private var alignment: HorizontalAlignment {
        if centreLineItem != nil { return .center }
        return message.role == "user" ? .trailing : .leading
    }

    private var rowAlignment: Alignment {
        Alignment(horizontal: alignment, vertical: .center)
    }

    /// The row's tap, only while the bot it names is still in the bot list: a deleted bot
    /// has no chat to open, so its row stays inert.
    private func openBot(for item: BotMessage) -> (() -> Void)? {
        guard existingBotIDs.contains(item.botID) else { return nil }
        return { onOpenBot(item.botID) }
    }

    private var bubble: some View {
        messageContent
            .font(.system(size: 14))
            .foregroundStyle(bubbleTextColor)
            .padding(.horizontal, 14)
            .padding(.vertical, 10)
            .background(bubbleFill, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
    }

    /// The user's turn carries the bot's palette colour; the assistant stays on a
    /// fill only slightly lighter than the window.
    private var usesBotTint: Bool {
        guard message.role == "user" else { return false }
        switch message.kind {
        case .persisted, .streaming, .optimistic:
            return true
        // Failures and inline errors keep the neutral fill so their red text and
        // accent Retry stay readable in both appearances.
        case .failed, .botError:
            return false
        }
    }

    private var bubbleFill: Color {
        usesBotTint ? botAvatarColor(for: botID) : Color.primary.opacity(0.06)
    }

    private var bubbleTextColor: Color {
        usesBotTint ? .white : .primary
    }

    /// The time caption appears once the reply is saved, not while it streams. A centred
    /// event line — a send, or the status saying why there is no reply to relay — carries
    /// none: it is a note about an exchange rather than something either side said, and a
    /// send's time is the one the bubble above it already shows.
    private var showsTimestamp: Bool {
        if case .streaming = message.kind { return false }
        return centreLineItem == nil
    }

    @ViewBuilder private var messageContent: some View {
        switch message.kind {
        case .persisted, .streaming, .optimistic:
            if message.text.isEmpty {
                Text(" ")
                    .textSelection(.enabled)
            } else if message.role == "assistant" {
                Text(renderedMarkdown(message.text))
                    .textSelection(.enabled)
            } else {
                Text(message.text)
                    .textSelection(.enabled)
            }

        case .failed(let clientMessageID, let reason):
            VStack(alignment: .leading, spacing: 4) {
                Text(message.text)
                    .textSelection(.enabled)
                Text(reason)
                    .font(.caption)
                    .foregroundStyle(.red)
                Button("Retry") { onRetry(clientMessageID) }
                    .font(.caption)
                    .buttonStyle(.plain)
                    .foregroundStyle(.blue)
            }

        case .botError(_, let retryClientMessageID):
            VStack(alignment: .leading, spacing: 4) {
                Text(message.text)
                    .foregroundStyle(.red)
                    .textSelection(.enabled)
                if retryClientMessageID != nil {
                    Button("Retry") { onRetryGeneration(message.id) }
                        .font(.caption)
                        .buttonStyle(.plain)
                        .foregroundStyle(.blue)
                }
            }
        }
    }
}

// MARK: - BotItemRow

/// A bot-to-bot item, laid out apart from both the person's bubbles and this bot's own
/// replies: a request or reply names the other bot above an outlined bubble, and a send or
/// a status is one quiet centred line across the transcript.
private struct BotItemRow: View {
    /// Comfortable reading width; the same cap a bubble uses in `MessageBubble`.
    private static let maxTextWidth: CGFloat = 640
    /// Small enough to read as part of a status line; the chat header's avatar is 20.
    private static let avatarSize: CGFloat = 16

    let item: BotMessage
    let text: String
    /// Opens the bot this row names — a send's row does — or `nil` when there is nothing to
    /// open: a bot that is no longer in the bot list, or a row that opens nothing at all.
    let onOpenBot: (() -> Void)?

    var body: some View {
        switch item.kind {
        case .request, .reply, .unknown:
            handOff
        case .status:
            ending
        case .sent:
            sent
        }
    }

    /// "From <bot>", above an outlined bubble holding what the other bot said.
    private var handOff: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 4) {
                Image(systemName: "arrow.left.arrow.right")
                    .imageScale(.small)
                Text("From \(item.botName)")
                    .fontWeight(.medium)
            }
            .font(.caption)
            .foregroundStyle(.secondary)

            Text(renderedMarkdown(text))
                .font(.system(size: 14))
                .foregroundStyle(.primary)
                .textSelection(.enabled)
                .padding(.horizontal, 14)
                .padding(.vertical, 10)
                .background {
                    RoundedRectangle(cornerRadius: 18, style: .continuous)
                        .fill(Color.primary.opacity(0.03))
                }
                .overlay {
                    // An outline rather than the solid fill of a bubble, so a hand-off never
                    // reads as something either side of this chat said.
                    RoundedRectangle(cornerRadius: 18, style: .continuous)
                        .strokeBorder(
                            Color.primary.opacity(0.22),
                            style: StrokeStyle(lineWidth: 1, dash: [4, 3])
                        )
                }
                .frame(maxWidth: Self.maxTextWidth, alignment: .leading)
        }
        .accessibilityElement(children: .combine)
    }

    /// Why an exchange ended without a reply to relay: the quietest row of the thread, in
    /// the same centred, muted style as a send.
    private var ending: some View {
        HStack(alignment: .firstTextBaseline, spacing: 6) {
            Image(systemName: "ellipsis.circle")
                .imageScale(.small)
            Text(text)
                .multilineTextAlignment(.center)
                .textSelection(.enabled)
        }
        .font(.footnote)
        .foregroundStyle(.secondary)
        .accessibilityElement(children: .combine)
    }

    /// A send: "Messaged", the recipient's avatar and its name, on one line. Tapping it
    /// opens that bot's chat, so the row is a button while that bot still exists.
    @ViewBuilder private var sent: some View {
        if let onOpenBot {
            Button(action: onOpenBot) { sentLine }
                .buttonStyle(.plain)
                .contentShape(.rect)
                .help("Open \(item.botName)")
                .accessibilityElement(children: .ignore)
                .accessibilityLabel("Messaged \(item.botName)")
                .accessibilityHint("Opens this bot's chat")
        } else {
            sentLine
                .accessibilityElement(children: .ignore)
                .accessibilityLabel("Messaged \(item.botName)")
        }
    }

    private var sentLine: some View {
        HStack(spacing: 6) {
            Text("Messaged")
            BotAvatar(id: item.botID, name: item.botName, size: Self.avatarSize)
            Text(item.botName)
                .lineLimit(1)
        }
        .font(.footnote)
        .foregroundStyle(.secondary)
    }
}

// MARK: - Previews

#if DEBUG
/// The bots the chat previews can open, so a "Messaged" row is a button there.
private let previewBotIDs: Set<String> = ["preview-bot", "release", "notion", "helper"]

#Preview("Long history") {
    let day1 = Date(timeIntervalSince1970: 1_700_000_000)
    let day2 = day1.addingTimeInterval(24 * 3600)
    let oneLiners = [
        "Quick question: what's the capital of Australia?",
        "Thanks, that helps.",
        "Can you summarise that in one line?",
        "Great, and what about next week?",
        "Perfect.",
    ]
    let longReply =
        "Here's a longer answer.\n\nFirst, consider the context: the request touches several moving parts, "
        + "and each of them has its own constraints.\n\nSecond, the practical steps are straightforward — "
        + "start small, verify, then expand.\n\nFinally, let me know if you'd like a deeper dive."
    let shortReplies = ["Canberra.", "Happy to help!", "Sure — done.", "Yes, that works."]
    let messages: [Message] = (0..<30).map { i in
        let isUser = i.isMultiple(of: 2)
        let text: String
        if isUser {
            text = oneLiners[(i / 2) % oneLiners.count]
        } else {
            text = (i / 2).isMultiple(of: 2) ? longReply : shortReplies[(i / 2) % shortReplies.count]
        }
        return Message(
            id: "preview-\(i)",
            role: isUser ? "user" : "assistant",
            text: text,
            createdAt: (i < 15 ? day1 : day2).addingTimeInterval(Double(i) * 300)
        )
    }
    var state = ChatFeature.State(botID: "preview-bot", botName: "Helper Bot")
    state.messages = IdentifiedArray(uniqueElements: messages.map(ChatMessage.from))
    state.isHistoryLoading = false
    // EmptyReducer: static preview snapshots don't wait for effects, so the view's
    // .task (which would reset to "Loading…") must not run the real reducer.
    return ChatFeatureView(
        store: Store(initialState: state) { EmptyReducer() },
        existingBotIDs: previewBotIDs
    )
}

#Preview("Status row") {
    var state = ChatFeature.State(botID: "preview-bot", botName: "Helper Bot")
    state.isHistoryLoading = false
    state.activity = .tool(name: "web_search", label: "Searching the web")
    state.messages = [
        ChatMessage.optimistic(
            clientMessageID: "preview-send",
            text: "What changed in Swift this week?",
            now: Date(timeIntervalSince1970: 1_700_000_500)
        )
    ]
    return ChatFeatureView(
        store: Store(initialState: state) { EmptyReducer() },
        existingBotIDs: previewBotIDs
    )
}
#Preview("Bot hand-off") {
    let at = Date(timeIntervalSince1970: 1_700_000_500)
    let items: [Message] = [
        Message(
            id: "preview-user",
            role: "user",
            text: "Ask Release Bot what changed in the deploy.",
            createdAt: at
        ),
        Message(
            id: "preview-preamble",
            role: "assistant",
            text: "Asking Release Bot now.",
            createdAt: at.addingTimeInterval(10)
        ),
        Message(
            id: "preview-sent",
            role: "bot",
            text: "What changed in the deploy?",
            createdAt: at.addingTimeInterval(10),
            botMessage: BotMessage(
                exchangeID: "1",
                kind: .sent,
                botID: "release",
                botName: "Release Bot",
                entryID: "103"
            )
        ),
        Message(
            id: "preview-reply",
            role: "bot",
            text: "The deploy is green: three fixes merged, nothing rolled back.",
            createdAt: at.addingTimeInterval(20),
            botMessage: BotMessage(
                exchangeID: "1",
                kind: .reply,
                botID: "release",
                botName: "Release Bot",
                entryID: "104"
            )
        ),
        Message(
            id: "preview-status",
            role: "bot",
            text: "Notion Bot had nothing to add.",
            createdAt: at.addingTimeInterval(40),
            botMessage: BotMessage(
                exchangeID: "2",
                kind: .status,
                botID: "notion",
                botName: "Notion Bot"
            )
        ),
        Message(
            id: "preview-request",
            role: "bot",
            text: "What changed in the deploy?",
            createdAt: at.addingTimeInterval(60),
            botMessage: BotMessage(
                exchangeID: "3",
                kind: .request,
                botID: "helper",
                botName: "Helper Bot",
                entryID: "105"
            )
        ),
    ]
    var state = ChatFeature.State(botID: "preview-bot", botName: "Helper Bot")
    state.isHistoryLoading = false
    state.messages = IdentifiedArray(uniqueElements: items.map(ChatMessage.from))
    return ChatFeatureView(
        store: Store(initialState: state) { EmptyReducer() },
        existingBotIDs: previewBotIDs
    )
}
#endif
