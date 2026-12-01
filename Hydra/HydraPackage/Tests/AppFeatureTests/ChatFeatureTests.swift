import AppFeature
import ComposableArchitecture
import DaemonClient
import Foundation
import IdentifiedCollections
import Testing

// MARK: - Fixtures

private let stubBot = Bot(
    id: "1",
    name: "Helper",
    instructions: "Be helpful.",
    model: "anthropic/claude-sonnet-5-5",
    createdAt: Date(timeIntervalSince1970: 1_700_000_000)
)

private let stubMessages: [Message] = [
    Message(id: "10", role: "user", text: "Hello", createdAt: Date(timeIntervalSince1970: 1_700_000_001)),
    Message(id: "11", role: "assistant", text: "Hi!", createdAt: Date(timeIntervalSince1970: 1_700_000_002)),
]

private let fixedDate = Date(timeIntervalSince1970: 1_700_100_000)
private let fixedClientID = "00000000-0000-0000-0000-000000000001"

/// One bot-to-bot item as the daemon sends it, in both `bots.history` and `bot.messages`.
private func botItem(
    id: String,
    kind: BotMessageKind,
    text: String,
    botName: String,
    botID: String = "3",
    exchangeID: String = "4",
    entryID: String? = nil,
    at: Date
) -> Message {
    Message(
        id: id,
        role: "bot",
        text: text,
        createdAt: at,
        botMessage: BotMessage(
            exchangeID: exchangeID,
            kind: kind,
            botID: botID,
            botName: botName,
            entryID: entryID
        )
    )
}

// MARK: - ChatFeatureTests

@Suite("ChatFeature")
@MainActor
struct ChatFeatureTests {

    // MARK: - History loading

    @Test("task loads history")
    func taskLoadsHistory() async {
        let store = TestStore(
            initialState: ChatFeature.State(botID: "1", botName: "Helper")
        ) {
            ChatFeature()
        } withDependencies: {
            $0.daemonClient.botsHistory = { _ in stubMessages }
            $0.date.now = fixedDate
            $0.uuid = .incrementing
        }

        // isHistoryLoading is already true by default; .task starts the load.
        await store.send(.task) {
            $0.focus = .composer
        }
        await store.receive(\.historyLoaded) {
            $0.isHistoryLoading = false
            $0.messages = IdentifiedArray(uniqueElements: stubMessages.map(ChatMessage.from))
        }
    }

    @Test("composerFocusRequested focuses the composer")
    func composerFocusRequested() async {
        let store = TestStore(
            initialState: ChatFeature.State(botID: "1", botName: "Helper")
        ) {
            ChatFeature()
        }

        await store.send(.composerFocusRequested) {
            $0.focus = .composer
        }
    }

    @Test("history load failure sets error")
    func historyLoadFailed() async {
        let store = TestStore(
            initialState: ChatFeature.State(botID: "1", botName: "Helper")
        ) {
            ChatFeature()
        } withDependencies: {
            $0.daemonClient.botsHistory = { _ in
                throw DaemonError(code: "not_found", message: "Bot not found")
            }
            $0.date.now = fixedDate
            $0.uuid = .incrementing
        }

        await store.send(.task) {
            $0.focus = .composer
        }
        await store.receive(\.historyLoadFailed) {
            $0.isHistoryLoading = false
            $0.historyError = "Bot not found"
        }
    }

    @Test("historyLoaded drops stale response for a different botID (gap 1)")
    func historyLoadedDropsStale() async {
        var initialState = ChatFeature.State(botID: "2", botName: "Coder")
        initialState.isHistoryLoading = true

        let store = TestStore(initialState: initialState) {
            ChatFeature()
        } withDependencies: {
            $0.date.now = fixedDate
            $0.uuid = .incrementing
        }

        // Deliver historyLoaded for bot "1" while bot "2" is selected — must be a no-op.
        await store.send(.historyLoaded(botID: "1", messages: stubMessages))
        // No state change expected.
    }

    @Test("historyLoadFailed drops stale failure for a different botID (gap 1)")
    func historyLoadFailedDropsStale() async {
        var initialState = ChatFeature.State(botID: "2", botName: "Coder")
        initialState.isHistoryLoading = true

        let store = TestStore(initialState: initialState) {
            ChatFeature()
        } withDependencies: {
            $0.date.now = fixedDate
            $0.uuid = .incrementing
        }

        await store.send(.historyLoadFailed(botID: "1", error: "Not found"))
        // No state change expected.
    }

    // MARK: - History merge (gap 2)

    @Test("historyLoaded keeps streaming bubble that arrived after snapshot (gap 2)")
    func historyLoadedKeepsStreaming() async {
        let clientID = "00000000-0000-0000-0000-000000000020"
        let streamingID = "msg-stream-live"
        let optimisticMsg = ChatMessage.optimistic(clientMessageID: clientID, text: "Hey", now: fixedDate)
        let streamingMsg = ChatMessage.streaming(streamingID: streamingID, now: fixedDate)

        var initialState = ChatFeature.State(botID: "1", botName: "Helper")
        initialState.messages = [optimisticMsg, streamingMsg]
        initialState.isHistoryLoading = true
        initialState.isStreaming = true

        let store = TestStore(initialState: initialState) {
            ChatFeature()
        } withDependencies: {
            $0.date.now = fixedDate
            $0.uuid = .incrementing
        }

        // Snapshot only has the user message committed (before the reply finished).
        let snapshot = [Message(id: "50", role: "user", text: "Hey", createdAt: fixedDate)]
        await store.send(.historyLoaded(botID: "1", messages: snapshot)) {
            $0.isHistoryLoading = false
            // The committed user message appears first; streaming bubble is kept.
            // The optimistic bubble is reconciled (heuristic: same role + text) → dropped.
            $0.messages = IdentifiedArray(uniqueElements: [
                ChatMessage.from(snapshot[0]),
                streamingMsg,
            ])
        }
    }

    @Test("historyLoaded keeps post-snapshot persisted message and upserts by id (gap 2)")
    func historyLoadedKeepsPostSnapshotPersisted() async {
        // A message.completed arrived after the snapshot was requested.
        let postSnapshotMsg = ChatMessage(
            id: "99",
            role: "assistant",
            text: "Done!",
            createdAt: fixedDate,
            kind: .persisted
        )

        var initialState = ChatFeature.State(botID: "1", botName: "Helper")
        initialState.messages = [postSnapshotMsg]
        initialState.isHistoryLoading = true

        let store = TestStore(initialState: initialState) {
            ChatFeature()
        } withDependencies: {
            $0.date.now = fixedDate
            $0.uuid = .incrementing
        }

        // Snapshot does NOT include msg "99" (it arrived after snapshot was requested).
        let snapshot = [Message(id: "50", role: "user", text: "Hello", createdAt: fixedDate)]
        await store.send(.historyLoaded(botID: "1", messages: snapshot)) {
            $0.isHistoryLoading = false
            $0.messages = IdentifiedArray(uniqueElements: [
                ChatMessage.from(snapshot[0]),
                postSnapshotMsg,
            ])
        }
    }

    @Test("historyLoaded heuristic reconciles optimistic user message with persisted (gap 2)")
    func historyLoadedReconcilesOptimistic() async {
        let clientID = "00000000-0000-0000-0000-000000000021"
        let optimisticMsg = ChatMessage.optimistic(clientMessageID: clientID, text: "Hello there", now: fixedDate)

        var initialState = ChatFeature.State(botID: "1", botName: "Helper")
        initialState.messages = [optimisticMsg]
        initialState.isHistoryLoading = true

        let store = TestStore(initialState: initialState) {
            ChatFeature()
        } withDependencies: {
            $0.date.now = fixedDate
            $0.uuid = .incrementing
        }

        // Snapshot contains the committed version of the user message with same text.
        let committed = Message(id: "51", role: "user", text: "Hello there", createdAt: fixedDate)
        await store.send(.historyLoaded(botID: "1", messages: [committed])) {
            $0.isHistoryLoading = false
            // Optimistic bubble is reconciled (same user text found in snapshot) — dropped.
            $0.messages = [ChatMessage.from(committed)]
        }
    }

    @Test("historyLoaded reconciles at most once per persisted user message (gap 2)")
    func historyLoadedReconcilesAtMostOnce() async {
        let clientID1 = "00000000-0000-0000-0000-000000000022"
        let clientID2 = "00000000-0000-0000-0000-000000000023"
        let opt1 = ChatMessage.optimistic(clientMessageID: clientID1, text: "Hi", now: fixedDate)
        let opt2 = ChatMessage.optimistic(clientMessageID: clientID2, text: "Hi", now: fixedDate)

        var initialState = ChatFeature.State(botID: "1", botName: "Helper")
        initialState.messages = [opt1, opt2]
        initialState.isHistoryLoading = true

        let store = TestStore(initialState: initialState) {
            ChatFeature()
        } withDependencies: {
            $0.date.now = fixedDate
            $0.uuid = .incrementing
        }

        // Only one "Hi" committed — reconcile removes one optimistic bubble, keeps the other.
        let committed = Message(id: "52", role: "user", text: "Hi", createdAt: fixedDate)
        await store.send(.historyLoaded(botID: "1", messages: [committed])) {
            $0.isHistoryLoading = false
            // One matched → dropped; one remains (the second optimistic, clientID2).
            $0.messages = IdentifiedArray(uniqueElements: [
                ChatMessage.from(committed),
                opt2,
            ])
        }
    }

    // MARK: - Send flow

    @Test("sendButtonTapped inserts optimistic message and calls botsSend")
    func sendInsertOptimistic() async {
        let store = TestStore(
            initialState: ChatFeature.State(botID: "1", botName: "Helper")
        ) {
            ChatFeature()
        } withDependencies: {
            $0.daemonClient.botsSend = { _, _, _ in true }
            $0.date.now = fixedDate
            $0.uuid = .constant(UUID(uuidString: fixedClientID)!)
        }

        await store.send(.set(\.composerText, "Hello bot")) {
            $0.composerText = "Hello bot"
        }
        await store.send(.sendButtonTapped) {
            $0.composerText = ""
            $0.awaitingReplyClientMessageID = fixedClientID
            $0.messages = [
                ChatMessage.optimistic(clientMessageID: fixedClientID, text: "Hello bot", now: fixedDate),
            ]
        }
        await store.receive(\._sendAccepted) {
            $0.lastUserClientMessageID = fixedClientID
        }
    }

    @Test("send rejected marks message failed and emits delegate")
    func sendRejectedMarksFailed() async {
        let store = TestStore(
            initialState: ChatFeature.State(botID: "1", botName: "Helper")
        ) {
            ChatFeature()
        } withDependencies: {
            $0.daemonClient.botsSend = { _, _, _ in false }  // accepted = false
            $0.date.now = fixedDate
            $0.uuid = .constant(UUID(uuidString: fixedClientID)!)
        }

        await store.send(.set(\.composerText, "Hi")) {
            $0.composerText = "Hi"
        }
        await store.send(.sendButtonTapped) {
            $0.composerText = ""
            $0.awaitingReplyClientMessageID = fixedClientID
            $0.messages = [
                ChatMessage.optimistic(clientMessageID: fixedClientID, text: "Hi", now: fixedDate),
            ]
        }
        await store.receive(\._sendRejected) {
            $0.awaitingReplyClientMessageID = nil
            $0.messages[id: fixedClientID]?.kind = .failed(
                clientMessageID: fixedClientID,
                reason: "Authentication required"
            )
        }
        await store.receive(\.delegate)  // .authRequired
    }

    @Test("a send rejected for auth fails only that message, names the provider, and leaves a streaming reply alone")
    func rejectedSendLeavesStreamingReplyAlone() async {
        var initial = ChatFeature.State(botID: "1", botName: "Helper")
        initial.isHistoryLoading = false
        initial.isStreaming = true
        initial.activity = .thinking
        initial.messages = [ChatMessage.streaming(streamingID: "msg-s", now: fixedDate)]
        initial.lastUserClientMessageID = "earlier"
        let store = TestStore(initialState: initial) {
            ChatFeature()
        } withDependencies: {
            $0.daemonClient.botsSend = { _, _, _ in
                SendResult(accepted: false, code: "auth_required", providerID: "openai")
            }
            $0.date.now = fixedDate
            $0.uuid = .constant(UUID(uuidString: fixedClientID)!)
        }

        await store.send(.set(\.composerText, "Hi")) { $0.composerText = "Hi" }
        await store.send(.sendButtonTapped) {
            $0.composerText = ""
            $0.awaitingReplyClientMessageID = fixedClientID
            $0.messages.append(ChatMessage.optimistic(clientMessageID: fixedClientID, text: "Hi", now: fixedDate))
        }
        await store.receive(\._sendRejected) {
            $0.awaitingReplyClientMessageID = nil
            $0.messages[id: fixedClientID]?.kind = .failed(
                clientMessageID: fixedClientID,
                reason: "Authentication required"
            )
        }
        await store.receive(\.delegate)
        // The unrelated reply is still streaming, and Retry did not move to another message.
        #expect(store.state.isStreaming)
        #expect(store.state.messages[id: "msg-s"] != nil)
        #expect(store.state.lastUserClientMessageID == "earlier")
    }

    @Test("delta events accumulate text in streaming bubble")
    func deltaAccumulates() async {
        let store = TestStore(
            initialState: ChatFeature.State(botID: "1", botName: "Helper")
        ) {
            ChatFeature()
        } withDependencies: {
            $0.date.now = fixedDate
            $0.uuid = .incrementing
        }

        let streamingID = "msg-stream-1"

        await store.send(.messageStarted(messageID: streamingID)) {
            $0.isStreaming = true
            $0.messages = [ChatMessage.streaming(streamingID: streamingID, now: fixedDate)]
        }
        await store.send(.messageDeltaReceived(messageID: streamingID, text: "Hello")) {
            $0.messages[id: streamingID]?.text = "Hello"
        }
        await store.send(.messageDeltaReceived(messageID: streamingID, text: " world")) {
            $0.messages[id: streamingID]?.text = "Hello world"
        }
    }

    @Test("message.completed finalizes streaming bubble with persisted message")
    func messageCompletedFinalizes() async {
        let streamingID = "msg-stream-2"
        let finalMessage = Message(
            id: "55",
            role: "assistant",
            text: "Done!",
            createdAt: Date(timeIntervalSince1970: 1_700_000_099)
        )
        let streamingMsg = ChatMessage.streaming(streamingID: streamingID, now: fixedDate)
        var initialState = ChatFeature.State(botID: "1", botName: "Helper")
        initialState.messages = [streamingMsg]
        initialState.isHistoryLoading = false
        initialState.isStreaming = true

        let store = TestStore(initialState: initialState) {
            ChatFeature()
        } withDependencies: {
            $0.date.now = fixedDate
            $0.uuid = .incrementing
        }

        await store.send(.messageCompleted(messageID: streamingID, message: finalMessage)) {
            $0.isStreaming = false
            $0.messages = [ChatMessage.from(finalMessage)]
        }
    }

    @Test("full send–stream–complete cycle")
    func fullSendCycle() async {
        let streamingID = "msg-stream-3"
        let persistedMessage = Message(
            id: "77",
            role: "assistant",
            text: "Hello!",
            createdAt: fixedDate
        )

        let store = TestStore(
            initialState: ChatFeature.State(botID: "1", botName: "Helper")
        ) {
            ChatFeature()
        } withDependencies: {
            $0.daemonClient.botsSend = { _, _, _ in true }
            $0.date.now = fixedDate
            $0.uuid = .constant(UUID(uuidString: fixedClientID)!)
        }

        // 1. Send message — inserts optimistic bubble
        await store.send(.set(\.composerText, "Hey")) {
            $0.composerText = "Hey"
        }
        await store.send(.sendButtonTapped) {
            $0.composerText = ""
            $0.awaitingReplyClientMessageID = fixedClientID
            $0.messages = [
                ChatMessage.optimistic(clientMessageID: fixedClientID, text: "Hey", now: fixedDate),
            ]
        }
        await store.receive(\._sendAccepted) {
            $0.lastUserClientMessageID = fixedClientID
        }

        // 2. Streaming starts
        await store.send(.messageStarted(messageID: streamingID)) {
            $0.isStreaming = true
            $0.messages.append(ChatMessage.streaming(streamingID: streamingID, now: fixedDate))
        }

        // 3. Delta
        await store.send(.messageDeltaReceived(messageID: streamingID, text: "Hello!")) {
            $0.messages[id: streamingID]?.text = "Hello!"
        }

        // 4. Completed — streaming bubble replaced by persisted message
        await store.send(.messageCompleted(messageID: streamingID, message: persistedMessage)) {
            $0.isStreaming = false
            $0.messages = [
                ChatMessage.optimistic(clientMessageID: fixedClientID, text: "Hey", now: fixedDate),
                ChatMessage.from(persistedMessage),
            ]
        }
    }

    @Test("idle without a completion removes the stale streaming bubble")
    func idleRemovesStaleStreamingBubble() async {
        let streamingID = "msg-stream-stale"
        var initialState = ChatFeature.State(botID: "1", botName: "Helper")
        initialState.isHistoryLoading = false
        initialState.isStreaming = true
        initialState.activity = .thinking
        initialState.messages = [ChatMessage.streaming(streamingID: streamingID, now: fixedDate)]

        let store = TestStore(initialState: initialState) {
            ChatFeature()
        }
        await store.send(.activityChanged(.idle)) {
            $0.activity = .idle
            $0.isStreaming = false
            $0.messages = []
        }
    }

    @Test("streaming, completed, then idle keeps the completed message")
    func idleKeepsCompletedMessage() async {
        let streamingID = "msg-stream-kept"
        let finalMessage = Message(
            id: "56",
            role: "assistant",
            text: "Done!",
            createdAt: Date(timeIntervalSince1970: 1_700_000_100)
        )
        var initialState = ChatFeature.State(botID: "1", botName: "Helper")
        initialState.isHistoryLoading = false
        initialState.activity = .thinking

        let store = TestStore(initialState: initialState) {
            ChatFeature()
        } withDependencies: {
            $0.date.now = fixedDate
        }
        await store.send(.messageStarted(messageID: streamingID)) {
            $0.isStreaming = true
            $0.messages = [ChatMessage.streaming(streamingID: streamingID, now: fixedDate)]
        }
        await store.send(.messageCompleted(messageID: streamingID, message: finalMessage)) {
            $0.isStreaming = false
            $0.messages = [ChatMessage.from(finalMessage)]
        }
        await store.send(.activityChanged(.idle)) {
            $0.activity = .idle
        }
    }

    // MARK: - Stop

    @Test("stopButtonTapped calls botsStop")
    func stopButtonTapped() async {
        let stopped = LockIsolated(false)
        var initialState = ChatFeature.State(botID: "1", botName: "Helper")
        initialState.isHistoryLoading = false
        initialState.isStreaming = true

        let store = TestStore(initialState: initialState) {
            ChatFeature()
        } withDependencies: {
            $0.daemonClient.botsStop = { _ in stopped.setValue(true); return true }
            $0.date.now = fixedDate
            $0.uuid = .incrementing
        }

        await store.send(.stopButtonTapped)
        await store.receive(\._stopResponse)
        #expect(stopped.value)
    }

    // MARK: - Activity status line

    @Test("activityChanged updates activity state")
    func activityChangedUpdatesActivity() async {
        let store = TestStore(
            initialState: ChatFeature.State(botID: "1", botName: "Helper")
        ) {
            ChatFeature()
        } withDependencies: {
            $0.date.now = fixedDate
            $0.uuid = .incrementing
        }

        await store.send(.activityChanged(.thinking)) {
            $0.activity = .thinking
        }
        await store.send(.activityChanged(.tool(name: "web_search", label: "Searching the web"))) {
            $0.activity = .tool(name: "web_search", label: "Searching the web")
        }
        await store.send(.activityChanged(.idle)) {
            $0.activity = .idle
            $0.isStreaming = false
        }
    }

    // MARK: - Status row

    /// The status row is the last item of the transcript, not a bar under it: it is shown
    /// from the send (avatar alone until the daemon says what the bot is doing) until idle.
    @Test("the status row runs from the send until the bot reports idle")
    func statusRowShowsFromSendUntilIdle() async {
        let store = TestStore(
            initialState: ChatFeature.State(botID: "1", botName: "Helper")
        ) {
            ChatFeature()
        } withDependencies: {
            $0.daemonClient.botsSend = { _, _, _ in true }
            $0.date.now = fixedDate
            $0.uuid = .constant(UUID(uuidString: fixedClientID)!)
        }

        #expect(store.state.showsStatusRow == false)

        await store.send(.set(\.composerText, "Hello bot")) {
            $0.composerText = "Hello bot"
        }
        await store.send(.sendButtonTapped) {
            $0.composerText = ""
            $0.awaitingReplyClientMessageID = fixedClientID
            $0.messages = [
                ChatMessage.optimistic(clientMessageID: fixedClientID, text: "Hello bot", now: fixedDate),
            ]
        }
        // Shown straight away, with the avatar only until the daemon reports activity.
        #expect(store.state.showsStatusRow)
        #expect(store.state.activity == .idle)

        await store.receive(\._sendAccepted) {
            $0.lastUserClientMessageID = fixedClientID
        }
        await store.send(.activityChanged(.thinking)) {
            $0.activity = .thinking
        }
        #expect(store.state.showsStatusRow)

        await store.send(.activityChanged(.idle)) {
            $0.activity = .idle
            $0.awaitingReplyClientMessageID = nil
        }
        #expect(store.state.showsStatusRow == false)
    }

    @Test("a failed send clears the awaiting flag so the row goes away")
    func sendFailureClearsAwaiting() async {
        let store = TestStore(
            initialState: ChatFeature.State(botID: "1", botName: "Helper")
        ) {
            ChatFeature()
        } withDependencies: {
            $0.daemonClient.botsSend = { _, _, _ in
                throw DaemonError(code: "offline", message: "The daemon is not running")
            }
            $0.date.now = fixedDate
            $0.uuid = .constant(UUID(uuidString: fixedClientID)!)
        }

        await store.send(.set(\.composerText, "Hi")) {
            $0.composerText = "Hi"
        }
        await store.send(.sendButtonTapped) {
            $0.composerText = ""
            $0.awaitingReplyClientMessageID = fixedClientID
            $0.messages = [
                ChatMessage.optimistic(clientMessageID: fixedClientID, text: "Hi", now: fixedDate),
            ]
        }
        await store.receive(\._sendFailed) {
            $0.awaitingReplyClientMessageID = nil
            $0.messages[id: fixedClientID]?.kind = .failed(
                clientMessageID: fixedClientID,
                reason: "The daemon is not running"
            )
        }
        #expect(store.state.showsStatusRow == false)
    }

    /// Two sends can be in flight when the daemon answers the newer one first, so the older
    /// send's failure lands afterwards. It must not hide the row the newer send is holding up.
    @Test("a late failure for an earlier send keeps the row up for the newer send")
    func lateSendFailureKeepsRowForNewerSend() async {
        // `.incrementing` counts up from all zeroes, so both sends get a known clientMessageID.
        let firstID = "00000000-0000-0000-0000-000000000000"
        let secondID = "00000000-0000-0000-0000-000000000001"

        let store = TestStore(
            initialState: ChatFeature.State(botID: "1", botName: "Helper")
        ) {
            ChatFeature()
        } withDependencies: {
            $0.daemonClient.botsSend = { _, _, _ in true }
            $0.date.now = fixedDate
            $0.uuid = .incrementing
        }

        await store.send(.set(\.composerText, "First")) {
            $0.composerText = "First"
        }
        await store.send(.sendButtonTapped) {
            $0.composerText = ""
            $0.awaitingReplyClientMessageID = firstID
            $0.messages = [
                ChatMessage.optimistic(clientMessageID: firstID, text: "First", now: fixedDate),
            ]
        }
        await store.receive(\._sendAccepted) {
            $0.lastUserClientMessageID = firstID
        }

        await store.send(.set(\.composerText, "Second")) {
            $0.composerText = "Second"
        }
        await store.send(.sendButtonTapped) {
            $0.composerText = ""
            $0.awaitingReplyClientMessageID = secondID
            $0.messages.append(
                ChatMessage.optimistic(clientMessageID: secondID, text: "Second", now: fixedDate)
            )
        }
        await store.receive(\._sendAccepted) {
            $0.lastUserClientMessageID = secondID
        }

        // The first send's failure arrives after the second send went out.
        await store.send(._sendFailed(clientMessageID: firstID, error: "The daemon is not running")) {
            $0.messages[id: firstID]?.kind = .failed(
                clientMessageID: firstID,
                reason: "The daemon is not running"
            )
        }
        #expect(store.state.awaitingReplyClientMessageID == secondID)
        #expect(store.state.showsStatusRow)
    }

    @Test("a failure for an unknown clientMessageID leaves the state untouched")
    func unknownSendFailureIsIgnored() async {
        let clientID = "00000000-0000-0000-0000-000000000031"
        let unknownID = "00000000-0000-0000-0000-0000000000FF"
        var initialState = ChatFeature.State(botID: "1", botName: "Helper")
        initialState.isHistoryLoading = false
        initialState.messages = [
            ChatMessage.optimistic(clientMessageID: clientID, text: "Hello", now: fixedDate),
        ]
        initialState.awaitingReplyClientMessageID = clientID

        let store = TestStore(initialState: initialState) {
            ChatFeature()
        } withDependencies: {
            $0.date.now = fixedDate
            $0.uuid = .incrementing
        }

        // No message carries this id and it is not the send being awaited, so nothing changes
        // and in particular the status row stays up.
        await store.send(._sendFailed(clientMessageID: unknownID, error: "The daemon is not running"))
        #expect(store.state.awaitingReplyClientMessageID == clientID)
        #expect(store.state.showsStatusRow)
    }

    @Test("a generation error clears the awaiting flag")
    func generationErrorClearsAwaiting() async {
        let clientID = "00000000-0000-0000-0000-000000000030"
        let streamingID = "msg-stream-awaiting"
        var initialState = ChatFeature.State(botID: "1", botName: "Helper")
        initialState.messages = [
            ChatMessage.optimistic(clientMessageID: clientID, text: "Hello", now: fixedDate),
            ChatMessage.streaming(streamingID: streamingID, now: fixedDate),
        ]
        initialState.isHistoryLoading = false
        initialState.isStreaming = true
        initialState.activity = .thinking
        initialState.awaitingReplyClientMessageID = clientID
        initialState.lastUserClientMessageID = clientID

        let store = TestStore(initialState: initialState) {
            ChatFeature()
        } withDependencies: {
            $0.date.now = fixedDate
            $0.uuid = .constant(UUID(uuidString: "00000000-0000-0000-0000-000000000099")!)
        }

        await store.send(
            .botErrorReceived(code: "generation_failed", message: "Model failed.", background: false)
        ) {
            $0.isStreaming = false
            $0.activity = .idle
            $0.awaitingReplyClientMessageID = nil
            $0.messages[id: streamingID] = ChatMessage(
                id: streamingID,
                role: "assistant",
                text: "Model failed.",
                createdAt: fixedDate,
                kind: .botError(message: "Model failed.", retryClientMessageID: clientID)
            )
        }
        #expect(store.state.showsStatusRow == false)
    }

    // MARK: - Retry

    @Test("retry re-sends failed message with same clientMessageID")
    func retryResendsFailed() async {
        let clientID = "00000000-0000-0000-0000-000000000002"
        var failedMsg = ChatMessage.optimistic(clientMessageID: clientID, text: "Retry me", now: fixedDate)
        failedMsg.kind = .failed(clientMessageID: clientID, reason: "Authentication required")

        var initialState = ChatFeature.State(botID: "1", botName: "Helper")
        initialState.messages = [failedMsg]
        initialState.isHistoryLoading = false

        let store = TestStore(initialState: initialState) {
            ChatFeature()
        } withDependencies: {
            $0.daemonClient.botsSend = { _, _, _ in true }
            $0.date.now = fixedDate
            $0.uuid = .incrementing
        }

        await store.send(.retryTapped(clientMessageID: clientID)) {
            $0.awaitingReplyClientMessageID = clientID
            $0.messages[id: clientID]?.kind = .optimistic(clientMessageID: clientID)
        }
        await store.receive(\._sendAccepted) {
            $0.lastUserClientMessageID = "00000000-0000-0000-0000-000000000002"
        }
    }

    // MARK: - Bot details

    @Test("tapping the bot name asks AppFeature to show the details sheet")
    func botDetailsButtonAsksForSheet() async {
        let store = TestStore(initialState: ChatFeature.State(botID: "1", botName: "Helper")) {
            ChatFeature()
        }

        await store.send(.botDetailsButtonTapped)
        await store.receive(\.delegate)  // .botDetailsRequested
    }

    // MARK: - Generation error inline

    /// A routine run looks exactly like a human turn in `message.*` (the daemon hides the
    /// trigger message), so the app cannot tell them apart. `bot.error` carries the daemon's
    /// `background` marker for the runs no person started; only a person's turn offers Retry.
    @Test("a background failure shows the error without Retry")
    func backgroundFailureOffersNoRetry() async {
        let humanID = "00000000-0000-0000-0000-000000000011"
        let streamingID = "msg-stream-routine"
        var initialState = ChatFeature.State(botID: "1", botName: "Helper")
        initialState.messages = [
            ChatMessage.optimistic(clientMessageID: humanID, text: "Morning", now: fixedDate),
            ChatMessage.from(Message(id: "m-answered", role: "assistant", text: "Morning!", createdAt: fixedDate)),
            ChatMessage.streaming(streamingID: streamingID, now: fixedDate),
        ]
        initialState.isHistoryLoading = false
        initialState.isStreaming = true
        initialState.activity = .thinking
        initialState.lastUserClientMessageID = humanID

        let store = TestStore(initialState: initialState) {
            ChatFeature()
        } withDependencies: {
            $0.date.now = fixedDate
            $0.uuid = .constant(UUID(uuidString: "00000000-0000-0000-0000-000000000099")!)
        }

        await store.send(
            .botErrorReceived(code: "generation_failed", message: "Generation failed.", background: true)
        ) {
            $0.isStreaming = false
            $0.activity = .idle
            // The failed turn was the bot's own routine run, so no human message to resend.
            $0.messages[id: streamingID] = ChatMessage(
                id: streamingID,
                role: "assistant",
                text: "Generation failed.",
                createdAt: fixedDate,
                kind: .botError(message: "Generation failed.", retryClientMessageID: nil)
            )
        }
    }

    @Test("commentary, then a tool, then a failure keeps Retry on the user's message")
    func commentaryThenFailureKeepsRetry() async {
        // The bot said "I'll check" (a message.completed mid-turn), ran a tool, and then the
        // generation failed: nothing was delivered as the turn's answer, so Retry stays.
        let clientID = "00000000-0000-0000-0000-000000000012"
        let commentaryID = "msg-stream-commentary"
        let errorID = "00000000-0000-0000-0000-0000000000E1"
        let commentary = Message(
            id: "c-1",
            role: "assistant",
            text: "I'll check.",
            createdAt: fixedDate
        )
        var initialState = ChatFeature.State(botID: "1", botName: "Helper")
        initialState.messages = [
            ChatMessage.optimistic(clientMessageID: clientID, text: "What changed?", now: fixedDate),
            ChatMessage.streaming(streamingID: commentaryID, now: fixedDate),
        ]
        initialState.isHistoryLoading = false
        initialState.isStreaming = true
        initialState.activity = .thinking
        initialState.lastUserClientMessageID = clientID

        let store = TestStore(initialState: initialState) {
            ChatFeature()
        } withDependencies: {
            $0.date.now = fixedDate
            $0.uuid = .constant(UUID(uuidString: errorID)!)
        }

        // The intermediate commentary completes: the user's turn still has no answer.
        await store.send(.messageCompleted(messageID: commentaryID, message: commentary)) {
            $0.isStreaming = false
            $0.messages = [
                ChatMessage.optimistic(clientMessageID: clientID, text: "What changed?", now: fixedDate),
                ChatMessage.from(commentary),
            ]
        }

        await store.send(.activityChanged(.tool(name: "web_search", label: "Searching the web"))) {
            $0.activity = .tool(name: "web_search", label: "Searching the web")
        }

        // A person's turn failed: the inline error still offers Retry.
        await store.send(
            .botErrorReceived(code: "generation_failed", message: "Generation failed.", background: false)
        ) {
            $0.isStreaming = false
            $0.activity = .idle
            $0.messages.append(
                ChatMessage(
                    id: errorID,
                    role: "assistant",
                    text: "Generation failed.",
                    createdAt: fixedDate,
                    kind: .botError(message: "Generation failed.", retryClientMessageID: clientID)
                )
            )
        }
    }

    @Test("generation_failed bot.error shown inline with retry, streaming cleared")
    func generationFailedShownInline() async {
        let clientID = "00000000-0000-0000-0000-000000000003"
        let streamingID = "msg-stream-err"
        let optimisticMsg = ChatMessage.optimistic(clientMessageID: clientID, text: "Hello", now: fixedDate)
        let streamingMsg = ChatMessage.streaming(streamingID: streamingID, now: fixedDate)

        var initialState = ChatFeature.State(botID: "1", botName: "Helper")
        initialState.messages = [optimisticMsg, streamingMsg]
        initialState.isHistoryLoading = false
        initialState.isStreaming = true
        initialState.activity = .thinking
        initialState.lastUserClientMessageID = clientID

        let store = TestStore(initialState: initialState) {
            ChatFeature()
        } withDependencies: {
            $0.date.now = fixedDate
            $0.uuid = .constant(UUID(uuidString: "00000000-0000-0000-0000-000000000099")!)
        }

        await store.send(
            .botErrorReceived(code: "generation_failed", message: "Model failed to respond.", background: false)
        ) {
            $0.isStreaming = false
            $0.activity = .idle
            // The streaming bubble is replaced by the inline error using the same ID.
            $0.messages[id: streamingID] = ChatMessage(
                id: streamingID,
                role: "assistant",
                text: "Model failed to respond.",
                createdAt: fixedDate,
                kind: .botError(message: "Model failed to respond.", retryClientMessageID: clientID)
            )
        }
    }

    @Test("generation_failed retry uses a fresh clientMessageId and re-keys the optimistic bubble")
    func generationFailedRetry() async {
        // Set up state via the inline-error flow so the errorMsg id is the streaming id.
        let originalClientID = "00000000-0000-0000-0000-000000000004"
        // The uuid dependency is .constant, so the retry will receive this fresh id.
        let newClientID = "00000000-0000-0000-0000-000000000099"
        let streamingID = "msg-stream-retry"
        let optimisticMsg = ChatMessage.optimistic(clientMessageID: originalClientID, text: "Retry this", now: fixedDate)
        let streamingMsg = ChatMessage.streaming(streamingID: streamingID, now: fixedDate)

        var initialState = ChatFeature.State(botID: "1", botName: "Helper")
        initialState.messages = IdentifiedArray(uniqueElements: [optimisticMsg, streamingMsg])
        initialState.isHistoryLoading = false
        initialState.isStreaming = true
        initialState.activity = .thinking
        initialState.lastUserClientMessageID = originalClientID

        let sentClientID = LockIsolated<String?>(nil)

        let store = TestStore(initialState: initialState) {
            ChatFeature()
        } withDependencies: {
            $0.daemonClient.botsSend = { _, _, clientID in
                sentClientID.setValue(clientID)
                return true
            }
            $0.date.now = fixedDate
            // .constant so the retry always draws the same predictable fresh UUID.
            $0.uuid = .constant(UUID(uuidString: newClientID)!)
        }

        // 1. Bot error replaces the streaming bubble with an inline error.
        await store.send(
            .botErrorReceived(code: "generation_failed", message: "Model failed.", background: false)
        ) {
            $0.isStreaming = false
            $0.activity = .idle
            $0.messages[id: streamingID] = ChatMessage(
                id: streamingID,
                role: "assistant",
                text: "Model failed.",
                createdAt: fixedDate,
                kind: .botError(message: "Model failed.", retryClientMessageID: originalClientID)
            )
        }

        // Rekeyed optimistic bubble (old id removed, new id inserted at same position).
        let rekeyed = ChatMessage(
            id: newClientID,
            role: "user",
            text: "Retry this",
            createdAt: fixedDate,
            kind: .optimistic(clientMessageID: newClientID)
        )

        // 2. Retry tapped: error bubble removed, optimistic bubble re-keyed to fresh id,
        //    bots.send called with the new id so pi-durable starts a new generation.
        await store.send(.retryGenerationTapped(errorMessageID: streamingID)) {
            // Error message gone; only the rekeyed optimistic bubble remains; the row now
            // waits on the fresh id, not the one the retry replaced.
            $0.awaitingReplyClientMessageID = newClientID
            $0.messages = IdentifiedArray(uniqueElements: [rekeyed])
        }

        // 3. Send accepted updates lastUserClientMessageID to the NEW id.
        await store.receive(\._sendAccepted) {
            $0.lastUserClientMessageID = newClientID
        }

        #expect(sentClientID.value != originalClientID, "Retry must not reuse the original clientMessageId")
        #expect(sentClientID.value == newClientID, "Retry must use the UUID drawn from the uuid dependency")
    }

    @Test("auth_required bot.error clears streaming state and shows the failed message")
    func authRequiredBotError() async {
        let streamingMsg = ChatMessage.streaming(streamingID: "msg-s", now: fixedDate)
        var initialState = ChatFeature.State(botID: "1", botName: "Helper")
        initialState.messages = [streamingMsg]
        initialState.isHistoryLoading = false
        initialState.isStreaming = true
        initialState.activity = .thinking

        let store = TestStore(initialState: initialState) {
            ChatFeature()
        } withDependencies: {
            $0.date.now = fixedDate
            $0.uuid = .incrementing
        }

        await store.send(
            .botErrorReceived(code: "auth_required", message: "No credentials.", background: false)
        ) {
            $0.isStreaming = false
            $0.activity = .idle
            // The streaming bubble becomes the inline error; the app decides on the sheet.
            $0.messages = [
                ChatMessage(
                    id: "msg-s",
                    role: "assistant",
                    text: "No credentials.",
                    createdAt: fixedDate,
                    kind: .botError(message: "No credentials.", retryClientMessageID: nil)
                )
            ]
        }
    }

    // MARK: - History merge

    @Test("historyLoaded preserves unresolved optimistic messages not in the snapshot")
    func historyLoadedPreservesOptimistic() async {
        let clientID = "00000000-0000-0000-0000-000000000005"
        let optimisticMsg = ChatMessage.optimistic(clientMessageID: clientID, text: "In flight", now: fixedDate)

        var initialState = ChatFeature.State(botID: "1", botName: "Helper")
        initialState.messages = [optimisticMsg]
        initialState.isHistoryLoading = true

        let store = TestStore(initialState: initialState) {
            ChatFeature()
        } withDependencies: {
            $0.date.now = fixedDate
            $0.uuid = .incrementing
        }

        // History arrives with no committed messages yet.
        await store.send(.historyLoaded(botID: "1", messages: [])) {
            $0.isHistoryLoading = false
            // The optimistic message is kept.
            $0.messages = [optimisticMsg]
        }
    }

    @Test("historyLoaded merges history with optimistic, deduplicating by id")
    func historyLoadedMergesWithOptimistic() async {
        let clientID = "00000000-0000-0000-0000-000000000006"
        let historyMsg = stubMessages[1]  // id "11", assistant
        let optimisticMsg = ChatMessage.optimistic(clientMessageID: clientID, text: "New send", now: fixedDate)

        var initialState = ChatFeature.State(botID: "1", botName: "Helper")
        initialState.messages = [optimisticMsg]
        initialState.isHistoryLoading = true

        let store = TestStore(initialState: initialState) {
            ChatFeature()
        } withDependencies: {
            $0.date.now = fixedDate
            $0.uuid = .incrementing
        }

        await store.send(.historyLoaded(botID: "1", messages: [historyMsg])) {
            $0.isHistoryLoading = false
            // History comes first, then the optimistic message.
            $0.messages = [
                ChatMessage.from(historyMsg),
                optimisticMsg,
            ]
        }
    }

    // MARK: - Bot-to-bot items

    @Test("historyLoaded shows a bot-to-bot item beside the chat's own messages")
    func historyLoadedShowsBotItems() async throws {
        var initialState = ChatFeature.State(botID: "1", botName: "Helper")
        initialState.isHistoryLoading = true

        let store = TestStore(initialState: initialState) {
            ChatFeature()
        } withDependencies: {
            $0.date.now = fixedDate
            $0.uuid = .incrementing
        }

        let reply = botItem(
            id: "exchange-4-reply",
            kind: .reply,
            text: "The deploy is green.",
            botName: "Release Bot",
            at: fixedDate
        )
        let status = botItem(
            id: "exchange-5-status",
            kind: .status,
            text: "Release Bot didn't get to that message in time.",
            botName: "Release Bot",
            at: fixedDate.addingTimeInterval(30)
        )

        await store.send(.historyLoaded(botID: "1", messages: [stubMessages[0], reply, status])) {
            $0.isHistoryLoading = false
            $0.messages = IdentifiedArray(uniqueElements: [
                ChatMessage.from(stubMessages[0]),
                ChatMessage.from(reply),
                ChatMessage.from(status),
            ])
        }

        // The ledger's details survive into the view model, so the row can name the other
        // bot and tell a reply apart from a status with no reply to relay.
        let shownReply = try #require(store.state.messages[id: "exchange-4-reply"])
        #expect(shownReply.botMessage?.botName == "Release Bot")
        #expect(shownReply.botMessage?.kind == .reply)
        #expect(shownReply.text == "The deploy is green.")
        #expect(shownReply.role == "bot")

        let shownStatus = try #require(store.state.messages[id: "exchange-5-status"])
        #expect(shownStatus.botMessage?.kind == .status)
    }

    @Test("a bot-to-bot item with the person's text never confirms or replaces the pending send")
    func botItemDoesNotReconcileOptimistic() async {
        let clientID = "00000000-0000-0000-0000-000000000030"
        let optimisticMsg = ChatMessage.optimistic(
            clientMessageID: clientID,
            text: "What changed in the deploy?",
            now: fixedDate
        )

        var initialState = ChatFeature.State(botID: "1", botName: "Helper")
        initialState.messages = [optimisticMsg]
        initialState.isHistoryLoading = true

        let store = TestStore(initialState: initialState) {
            ChatFeature()
        } withDependencies: {
            $0.date.now = fixedDate
            $0.uuid = .incrementing
        }

        // Another bot's request happens to say exactly what the person is sending.
        let request = botItem(
            id: "exchange-7-request",
            kind: .request,
            text: "What changed in the deploy?",
            botName: "Release Bot",
            at: fixedDate
        )

        await store.send(.historyLoaded(botID: "1", messages: [request])) {
            $0.isHistoryLoading = false
            // The send is still pending: role "bot" is never the person's own message.
            $0.messages = IdentifiedArray(uniqueElements: [
                ChatMessage.from(request),
                optimisticMsg,
            ])
        }
    }

    @Test("bot.messages upserts by id, replacing a re-sent item instead of duplicating it")
    func botMessagesUpsertByID() async throws {
        let reply = botItem(
            id: "exchange-8-reply",
            kind: .reply,
            text: "The deploy is green.",
            botName: "Release Bot",
            at: fixedDate
        )

        let store = TestStore(initialState: ChatFeature.State(botID: "1", botName: "Helper")) {
            ChatFeature()
        }

        await store.send(.botMessagesReceived(messages: [reply])) {
            $0.messages = [ChatMessage.from(reply)]
        }

        // The daemon re-sends the item when it catches up after an overflow.
        let resent = botItem(
            id: "exchange-8-reply",
            kind: .reply,
            text: "The deploy is green: three fixes merged.",
            botName: "Release Bot",
            at: fixedDate
        )
        await store.send(.botMessagesReceived(messages: [resent])) {
            $0.messages = [ChatMessage.from(resent)]
        }

        #expect(store.state.messages.count == 1)
    }

    @Test("a bot item that arrives late lands where it belongs, not below its answer")
    func lateBotItemLandsInPlace() async {
        let history: [Message] = [
            Message(id: "10", role: "user", text: "Ask Bob", createdAt: Date(timeIntervalSince1970: 1_700_000_010)),
            Message(id: "11", role: "assistant", text: "Asking Bob.", createdAt: Date(timeIntervalSince1970: 1_700_000_020)),
            Message(id: "12", role: "assistant", text: "Green.", createdAt: Date(timeIntervalSince1970: 1_700_000_030)),
        ]

        var initialState = ChatFeature.State(botID: "1", botName: "Helper")
        initialState.isHistoryLoading = true

        let store = TestStore(initialState: initialState) {
            ChatFeature()
        }

        await store.send(.historyLoaded(botID: "1", messages: history)) {
            $0.isHistoryLoading = false
            $0.messages = IdentifiedArray(uniqueElements: history.map(ChatMessage.from))
        }

        // The delivery Bob answered was placed before his answer, but the daemon emits
        // it asynchronously: the catch-up bringing it reaches the app afterwards, with
        // newer assistant messages already in the thread.
        let late = botItem(
            id: "exchange-4-request",
            kind: .request,
            text: "What changed?",
            botName: "Release Bot",
            at: Date(timeIntervalSince1970: 1_700_000_015)
        )

        await store.send(.botMessagesReceived(messages: [late])) {
            $0.messages.insert(ChatMessage.from(late), at: 1)
        }
        #expect(store.state.messages.ids == ["10", "exchange-4-request", "11", "12"])
    }

    @Test("an item whose time ties with a later entry keeps transcript order, live and on reload")
    func lateBotItemBreaksTiesByEntry() async {
        // Two inputs placed in the same millisecond: the request (entry 13) and the
        // assistant message the transcript puts after it (entry 14).
        let tie = Date(timeIntervalSince1970: 1_700_000_020)
        let earlier = Message(
            id: "10",
            role: "user",
            text: "Ask Bob",
            createdAt: Date(timeIntervalSince1970: 1_700_000_010)
        )
        let request = botItem(
            id: "exchange-4-request",
            kind: .request,
            text: "What changed?",
            botName: "Release Bot",
            entryID: "13",
            at: tie
        )
        let later = Message(id: "14", role: "assistant", text: "Green.", createdAt: tie)

        var initialState = ChatFeature.State(botID: "1", botName: "Helper")
        initialState.isHistoryLoading = false
        initialState.messages = [ChatMessage.from(earlier), ChatMessage.from(later)]

        let store = TestStore(initialState: initialState) {
            ChatFeature()
        }

        // Its time alone would put it after entry 14; its entry is what history orders by.
        await store.send(.botMessagesReceived(messages: [request])) {
            $0.messages.insert(ChatMessage.from(request), at: 1)
        }
        #expect(store.state.messages.ids == ["10", "exchange-4-request", "14"])

        // A reload brings the same three items in the daemon's order, and nothing moves.
        await store.send(.historyLoaded(botID: "1", messages: [earlier, request, later]))
        #expect(store.state.messages.ids == ["10", "exchange-4-request", "14"])
    }

    @Test("a reply and the status of its withdrawn relay keep the daemon's order")
    func botItemsSharingAnEntryKeepDaemonOrder() async {
        // A failed relay's reply and status share the report's entry, so they share its
        // time too; the assistant message placed after that entry comes later in both.
        let tie = Date(timeIntervalSince1970: 1_700_000_020)
        let reply = botItem(
            id: "exchange-4-reply",
            kind: .reply,
            text: "Green.",
            botName: "Bob",
            entryID: "13",
            at: tie
        )
        let status = botItem(
            id: "exchange-4-status",
            kind: .status,
            text: "Bob replied, but the reply couldn't be passed on.",
            botName: "Bob",
            entryID: "13",
            at: tie
        )
        let later = Message(id: "14", role: "assistant", text: "Noted.", createdAt: tie)

        var initialState = ChatFeature.State(botID: "1", botName: "Helper")
        initialState.isHistoryLoading = false
        initialState.messages = [ChatMessage.from(later)]

        let store = TestStore(initialState: initialState) {
            ChatFeature()
        }

        await store.send(.botMessagesReceived(messages: [reply, status])) {
            $0.messages = [
                ChatMessage.from(reply), ChatMessage.from(status), ChatMessage.from(later),
            ]
        }
        #expect(store.state.messages.ids == ["exchange-4-reply", "exchange-4-status", "14"])
    }

    @Test("a standalone item lands after an equal-time item anchored to an entry")
    func standaloneItemFollowsEqualTimeAnchoredItem() async {
        // The daemon inserts an item with no entry by time, before the first message with a
        // strictly greater `createdAt`: an equal-time message stays ahead of it.
        let tie = Date(timeIntervalSince1970: 1_700_000_020)
        let status = botItem(
            id: "exchange-4-status",
            kind: .status,
            text: "Bob replied, but the reply couldn't be passed on.",
            botName: "Bob",
            entryID: "13",
            at: tie
        )
        let later = Message(
            id: "14",
            role: "assistant",
            text: "Noted.",
            createdAt: tie.addingTimeInterval(10)
        )
        // The answer of a relay withdrawn before it ran: no entry of its own.
        let reply = botItem(
            id: "exchange-4-reply",
            kind: .reply,
            text: "Green.",
            botName: "Bob",
            entryID: nil,
            at: tie
        )

        var initialState = ChatFeature.State(botID: "1", botName: "Helper")
        initialState.isHistoryLoading = false
        initialState.messages = [ChatMessage.from(status), ChatMessage.from(later)]

        let store = TestStore(initialState: initialState) {
            ChatFeature()
        }

        await store.send(.botMessagesReceived(messages: [reply])) {
            $0.messages.insert(ChatMessage.from(reply), at: 1)
        }
        #expect(store.state.messages.ids == ["exchange-4-status", "exchange-4-reply", "14"])

        // A reload brings the daemon's order, which is the one above.
        await store.send(.historyLoaded(botID: "1", messages: [status, reply, later]))
        #expect(store.state.messages.ids == ["exchange-4-status", "exchange-4-reply", "14"])
    }

    @Test("an anchored item arriving after an equal-time standalone item lands before it")
    func anchoredItemPrecedesEqualTimeStandaloneItem() async {
        let tie = Date(timeIntervalSince1970: 1_700_000_020)
        let reply = botItem(
            id: "exchange-4-reply",
            kind: .reply,
            text: "Green.",
            botName: "Bob",
            entryID: nil,
            at: tie
        )
        let status = botItem(
            id: "exchange-4-status",
            kind: .status,
            text: "Bob replied, but the reply couldn't be passed on.",
            botName: "Bob",
            entryID: "13",
            at: tie
        )
        let later = Message(id: "14", role: "assistant", text: "Noted.", createdAt: tie.addingTimeInterval(10))

        var initialState = ChatFeature.State(botID: "1", botName: "Helper")
        initialState.isHistoryLoading = false
        initialState.messages = [ChatMessage.from(reply), ChatMessage.from(later)]

        let store = TestStore(initialState: initialState) {
            ChatFeature()
        }

        await store.send(.botMessagesReceived(messages: [status])) {
            $0.messages.insert(ChatMessage.from(status), at: 0)
        }
        // The order daemon history gives on reload.
        #expect(store.state.messages.ids == ["exchange-4-status", "exchange-4-reply", "14"])
    }

    @Test("an arriving item lands below an optimistic user bubble not yet in the transcript")
    func anchoredItemStaysBelowOptimisticUserTurns() async {
        let first = ChatMessage.optimistic(clientMessageID: "uuid-1", text: "Ask Bob", now: fixedDate)
        let sent = botItem(
            id: "exchange-5-sent",
            kind: .sent,
            text: "What changed?",
            botName: "Bob",
            exchangeID: "5",
            entryID: "11",
            at: fixedDate
        )
        let reply = botItem(
            id: "exchange-5-reply",
            kind: .reply,
            text: "Green.",
            botName: "Bob",
            exchangeID: "5",
            entryID: "11",
            at: fixedDate
        )

        var initialState = ChatFeature.State(botID: "1", botName: "Helper")
        initialState.isHistoryLoading = false
        initialState.messages = [first]

        let store = TestStore(initialState: initialState) {
            ChatFeature()
        }

        await store.send(.botMessagesReceived(messages: [sent])) {
            $0.messages.append(ChatMessage.from(sent))
        }
        await store.send(.botMessagesReceived(messages: [reply])) {
            $0.messages.insert(ChatMessage.from(reply), at: 1)
        }
        #expect(store.state.messages.ids == ["uuid-1", "exchange-5-reply", "exchange-5-sent"])
    }

    @Test("a send row of a streaming reply stays above a turn sent after that reply")
    func sentItemOfStreamingReplyStaysAboveLaterOptimisticTurn() async {
        let user1 = Message(id: "10", role: "user", text: "Ask Bob", createdAt: fixedDate)
        let streaming = ChatMessage.streaming(streamingID: "msg-live", now: fixedDate)
        let user2 = ChatMessage.optimistic(clientMessageID: "uuid-2", text: "And again", now: fixedDate)
        let sent = botItem(
            id: "exchange-5-sent",
            kind: .sent,
            text: "What changed?",
            botName: "Bob",
            exchangeID: "5",
            entryID: "11",
            at: fixedDate
        )

        var initialState = ChatFeature.State(botID: "1", botName: "Helper")
        initialState.isHistoryLoading = false
        initialState.messages = [ChatMessage.from(user1), streaming, user2]

        let store = TestStore(initialState: initialState) {
            ChatFeature()
        }

        await store.send(.botMessagesReceived(messages: [sent])) {
            $0.messages.insert(ChatMessage.from(sent), at: 2)
        }
        #expect(store.state.messages.ids == ["10", "msg-live", "exchange-5-sent", "uuid-2"])
    }

    @Test("a late send row of a completed reply stays above a turn sent after that reply")
    func lateSentItemOfCompletedReplyStaysAboveLaterOptimisticTurn() async {
        let user1 = Message(id: "10", role: "user", text: "Ask Bob", createdAt: fixedDate)
        let reply = Message(id: "11", role: "assistant", text: "Asking.", createdAt: fixedDate)
        let user2 = ChatMessage.optimistic(clientMessageID: "uuid-2", text: "And again", now: fixedDate)
        let sent = botItem(
            id: "exchange-5-sent",
            kind: .sent,
            text: "What changed?",
            botName: "Bob",
            exchangeID: "5",
            entryID: "11",
            at: fixedDate
        )

        var initialState = ChatFeature.State(botID: "1", botName: "Helper")
        initialState.isHistoryLoading = false
        initialState.messages = [ChatMessage.from(user1), ChatMessage.from(reply), user2]

        let store = TestStore(initialState: initialState) {
            ChatFeature()
        }

        await store.send(.botMessagesReceived(messages: [sent])) {
            $0.messages.insert(ChatMessage.from(sent), at: 2)
        }
        #expect(store.state.messages.ids == ["10", "11", "exchange-5-sent", "uuid-2"])
    }

    @Test("an equal-time standalone item never pulls an anchored item above an older entry")
    func anchoredItemStaysBelowOlderEntryDespiteTimeTie() async {
        let standalone = botItem(
            id: "exchange-4-reply",
            kind: .reply,
            text: "Green.",
            botName: "Bob",
            entryID: nil,
            at: Date(timeIntervalSince1970: 1_700_000_020)
        )
        let older = Message(
            id: "10",
            role: "user",
            text: "Ask Bob",
            createdAt: Date(timeIntervalSince1970: 1_700_000_030)
        )
        let status = botItem(
            id: "exchange-5-status",
            kind: .status,
            text: "Bob had nothing to add.",
            botName: "Bob",
            entryID: "11",
            at: Date(timeIntervalSince1970: 1_700_000_020)
        )

        var initialState = ChatFeature.State(botID: "1", botName: "Helper")
        initialState.isHistoryLoading = false
        initialState.messages = [ChatMessage.from(standalone), ChatMessage.from(older)]

        let store = TestStore(initialState: initialState) {
            ChatFeature()
        }

        await store.send(.botMessagesReceived(messages: [status])) {
            $0.messages.append(ChatMessage.from(status))
        }
        #expect(store.state.messages.ids == ["exchange-4-reply", "10", "exchange-5-status"])
    }

    @Test("an item anchored to an entry is placed by entry id, not by its time")
    func anchoredItemPlacedByEntryNotTime() async {
        // The delivery was placed before the answer it later draws, but the two inputs
        // carry timestamps in the other order: history follows the transcript.
        let earlier = Message(
            id: "10",
            role: "user",
            text: "Ask Bob",
            createdAt: Date(timeIntervalSince1970: 1_700_000_010)
        )
        let request = botItem(
            id: "exchange-5-request",
            kind: .request,
            text: "What changed?",
            botName: "Release Bot",
            exchangeID: "5",
            entryID: "11",
            at: Date(timeIntervalSince1970: 1_700_000_030)
        )
        let next = Message(
            id: "12",
            role: "assistant",
            text: "Green.",
            createdAt: Date(timeIntervalSince1970: 1_700_000_020)
        )

        var initialState = ChatFeature.State(botID: "1", botName: "Helper")
        initialState.isHistoryLoading = false
        initialState.messages = [ChatMessage.from(earlier), ChatMessage.from(next)]

        let store = TestStore(initialState: initialState) {
            ChatFeature()
        }

        await store.send(.botMessagesReceived(messages: [request])) {
            $0.messages.insert(ChatMessage.from(request), at: 1)
        }
        #expect(store.state.messages.ids == ["10", "exchange-5-request", "12"])

        await store.send(.historyLoaded(botID: "1", messages: [earlier, request, next]))
        #expect(store.state.messages.ids == ["10", "exchange-5-request", "12"])
    }

    @Test("items sharing an entry keep the daemon's order: request, reply, status")
    func itemsSharingAnEntryKeepKindOrder() async {
        // One entry's items arrive out of order, after the status is already shown: rank
        // within the entry — never the timestamps, which they all share — puts them right.
        let at = Date(timeIntervalSince1970: 1_700_000_020)
        let request = botItem(
            id: "exchange-6-request",
            kind: .request,
            text: "What changed?",
            botName: "Release Bot",
            exchangeID: "6",
            entryID: "13",
            at: at
        )
        let reply = botItem(
            id: "exchange-6-reply",
            kind: .reply,
            text: "Green.",
            botName: "Bob",
            exchangeID: "6",
            entryID: "13",
            at: at
        )
        let status = botItem(
            id: "exchange-6-status",
            kind: .status,
            text: "Bob replied, but the reply couldn't be passed on.",
            botName: "Bob",
            exchangeID: "6",
            entryID: "13",
            at: at
        )
        let after = Message(id: "14", role: "assistant", text: "Noted.", createdAt: at)

        var initialState = ChatFeature.State(botID: "1", botName: "Helper")
        initialState.isHistoryLoading = false
        initialState.messages = [ChatMessage.from(status), ChatMessage.from(after)]

        let store = TestStore(initialState: initialState) {
            ChatFeature()
        }

        await store.send(.botMessagesReceived(messages: [request])) {
            $0.messages.insert(ChatMessage.from(request), at: 0)
        }
        await store.send(.botMessagesReceived(messages: [reply])) {
            $0.messages.insert(ChatMessage.from(reply), at: 1)
        }
        #expect(
            store.state.messages.ids == [
                "exchange-6-request", "exchange-6-reply", "exchange-6-status", "14",
            ]
        )

        await store.send(.historyLoaded(botID: "1", messages: [request, reply, status, after]))
        #expect(
            store.state.messages.ids == [
                "exchange-6-request", "exchange-6-reply", "exchange-6-status", "14",
            ]
        )
    }

    @Test("an item this version already shows is replaced in place, never moved")
    func botItemReplaceKeepsPosition() async {
        let reply = botItem(
            id: "exchange-8-reply",
            kind: .reply,
            text: "The deploy is green.",
            botName: "Release Bot",
            at: Date(timeIntervalSince1970: 1_700_000_020)
        )
        let after = Message(
            id: "12",
            role: "assistant",
            text: "Green.",
            createdAt: Date(timeIntervalSince1970: 1_700_000_030)
        )

        var initialState = ChatFeature.State(botID: "1", botName: "Helper")
        initialState.isHistoryLoading = false
        initialState.messages = [ChatMessage.from(reply), ChatMessage.from(after)]

        let store = TestStore(initialState: initialState) {
            ChatFeature()
        }

        // A re-send whose own time is newer than the reply it repeats: it is the same item
        // under the same id, so it is replaced where it stands.
        let resent = botItem(
            id: "exchange-8-reply",
            kind: .reply,
            text: "The deploy is green: three fixes merged.",
            botName: "Release Bot",
            at: Date(timeIntervalSince1970: 1_700_000_025)
        )
        await store.send(.botMessagesReceived(messages: [resent])) {
            $0.messages[0] = ChatMessage.from(resent)
        }
        #expect(store.state.messages.ids == ["exchange-8-reply", "12"])
    }

    // MARK: - Messaged row

    @Test("a send's row sits at the entry whose call made it, after the text written first")
    func sentItemFollowsItsPreamble() async {
        // Entry 11 holds the bot's preamble and the `message_bot` call made in it; entry 12
        // is what it said afterwards. The row belongs between the two.
        let preamble = Message(
            id: "11",
            role: "assistant",
            text: "Asking Release Bot.",
            createdAt: Date(timeIntervalSince1970: 1_700_000_020)
        )
        let afterwards = Message(
            id: "12",
            role: "assistant",
            text: "Still waiting to hear back.",
            createdAt: Date(timeIntervalSince1970: 1_700_000_040)
        )
        let sent = botItem(
            id: "exchange-6-sent",
            kind: .sent,
            text: "What changed in the deploy?",
            botName: "Release Bot",
            exchangeID: "6",
            entryID: "11",
            at: Date(timeIntervalSince1970: 1_700_000_020)
        )

        var initialState = ChatFeature.State(botID: "1", botName: "Helper")
        initialState.isHistoryLoading = false
        initialState.messages = [ChatMessage.from(preamble), ChatMessage.from(afterwards)]

        let store = TestStore(initialState: initialState) {
            ChatFeature()
        }

        // The entry's own text comes first at a shared entry, so the row lands below it.
        await store.send(.botMessagesReceived(messages: [sent])) {
            $0.messages.insert(ChatMessage.from(sent), at: 1)
        }
        #expect(store.state.messages.ids == ["11", "exchange-6-sent", "12"])

        // A reload brings the daemon's own order, which is the one above.
        await store.send(.historyLoaded(botID: "1", messages: [preamble, sent, afterwards]))
        #expect(store.state.messages.ids == ["11", "exchange-6-sent", "12"])
    }

    @Test("a send's row arriving before its bubble completes still lands below the text")
    func sentItemArrivingBeforeCompletionStaysBelowItsBubble() async {
        // The daemon emits the row while the `message_bot` tool runs, from a re-read of the
        // ledger, and names the calling entry only in `message.completed`, from the event
        // stream: the row can reach the app first, while the bubble holding that entry's
        // text is still streaming under a transient id.
        let user = Message(
            id: "10",
            role: "user",
            text: "Ask Release Bot what changed in the deploy.",
            createdAt: Date(timeIntervalSince1970: 1_700_000_010)
        )
        var bubble = ChatMessage.streaming(streamingID: "msg-7", now: fixedDate)
        bubble.text = "Asking Release Bot."
        let sent = botItem(
            id: "exchange-6-sent",
            kind: .sent,
            text: "What changed in the deploy?",
            botName: "Release Bot",
            exchangeID: "6",
            entryID: "11",
            at: Date(timeIntervalSince1970: 1_700_000_020)
        )
        let completed = Message(
            id: "11",
            role: "assistant",
            text: "Asking Release Bot.",
            createdAt: Date(timeIntervalSince1970: 1_700_000_020)
        )

        var initialState = ChatFeature.State(botID: "1", botName: "Helper")
        initialState.isHistoryLoading = false
        initialState.isStreaming = true
        initialState.messages = [ChatMessage.from(user), bubble]

        let store = TestStore(initialState: initialState) {
            ChatFeature()
        }

        // Below the text that is streaming, not above it: that bubble's entry is the only
        // one newer than everything placed, so it is the entry this row is anchored to.
        await store.send(.botMessagesReceived(messages: [sent])) {
            $0.messages.append(ChatMessage.from(sent))
        }
        #expect(store.state.messages.ids == ["10", "msg-7", "exchange-6-sent"])

        // `message.completed` then names the entry: the bubble is re-keyed where it stands,
        // so the row stays below the text and nothing moves on screen.
        await store.send(.messageCompleted(messageID: "msg-7", message: completed)) {
            $0.isStreaming = false
            $0.messages = [
                ChatMessage.from(user), ChatMessage.from(completed), ChatMessage.from(sent),
            ]
        }
        #expect(store.state.messages.ids == ["10", "11", "exchange-6-sent"])

        // A reload gives the same order, so live and history agree.
        await store.send(.historyLoaded(botID: "1", messages: [user, completed, sent]))
        #expect(store.state.messages.ids == ["10", "11", "exchange-6-sent"])
    }

    @Test("a send's row whose entry is already complete does not jump a later streaming reply")
    func sentItemDoesNotJumpAnotherBubblesTurn() async {
        // A late row: the entry it names is already in the thread, and the bot is now
        // streaming something said after it. The row belongs above that, before the bubble.
        let user = Message(
            id: "10",
            role: "user",
            text: "Ask Release Bot what changed in the deploy.",
            createdAt: Date(timeIntervalSince1970: 1_700_000_010)
        )
        let preamble = Message(
            id: "11",
            role: "assistant",
            text: "Asking Release Bot.",
            createdAt: Date(timeIntervalSince1970: 1_700_000_020)
        )
        let sent = botItem(
            id: "exchange-6-sent",
            kind: .sent,
            text: "What changed in the deploy?",
            botName: "Release Bot",
            exchangeID: "6",
            entryID: "11",
            at: Date(timeIntervalSince1970: 1_700_000_020)
        )
        let streaming = ChatMessage.streaming(streamingID: "msg-8", now: fixedDate)

        var initialState = ChatFeature.State(botID: "1", botName: "Helper")
        initialState.isHistoryLoading = false
        initialState.isStreaming = true
        initialState.messages = [
            ChatMessage.from(user), ChatMessage.from(preamble), streaming,
        ]

        let store = TestStore(initialState: initialState) {
            ChatFeature()
        }

        await store.send(.botMessagesReceived(messages: [sent])) {
            $0.messages.insert(ChatMessage.from(sent), at: 2)
        }
        #expect(store.state.messages.ids == ["10", "11", "exchange-6-sent", "msg-8"])
    }

    @Test("two sends made in one streaming response keep the ledger's order")
    func twoSendsInOneStreamingEntryKeepOrder() async {
        // One assistant entry can carry two `message_bot` calls, so both rows are anchored to
        // the bubble that is still streaming: each belongs after the text, and the second
        // behind the first, in the order the exchange ids were allocated.
        let user = Message(
            id: "10",
            role: "user",
            text: "Ask Release Bot and CI Bot what changed.",
            createdAt: Date(timeIntervalSince1970: 1_700_000_010)
        )
        var bubble = ChatMessage.streaming(streamingID: "msg-7", now: fixedDate)
        bubble.text = "Asking both."
        let first = botItem(
            id: "exchange-6-sent",
            kind: .sent,
            text: "What changed in the deploy?",
            botName: "Release Bot",
            exchangeID: "6",
            entryID: "11",
            at: Date(timeIntervalSince1970: 1_700_000_020)
        )
        let second = botItem(
            id: "exchange-7-sent",
            kind: .sent,
            text: "What shipped in the release?",
            botName: "CI Bot",
            exchangeID: "7",
            entryID: "11",
            at: Date(timeIntervalSince1970: 1_700_000_020)
        )
        let completed = Message(
            id: "11",
            role: "assistant",
            text: "Asking both.",
            createdAt: Date(timeIntervalSince1970: 1_700_000_020)
        )

        var initialState = ChatFeature.State(botID: "1", botName: "Helper")
        initialState.isHistoryLoading = false
        initialState.isStreaming = true
        initialState.messages = [ChatMessage.from(user), bubble]

        let store = TestStore(initialState: initialState) {
            ChatFeature()
        }

        await store.send(.botMessagesReceived(messages: [first])) {
            $0.messages.append(ChatMessage.from(first))
        }
        await store.send(.botMessagesReceived(messages: [second])) {
            $0.messages.append(ChatMessage.from(second))
        }
        #expect(
            store.state.messages.ids == ["10", "msg-7", "exchange-6-sent", "exchange-7-sent"]
        )

        // The bubble is re-keyed where it stands, so neither row moves.
        await store.send(.messageCompleted(messageID: "msg-7", message: completed)) {
            $0.isStreaming = false
            $0.messages = [
                ChatMessage.from(user),
                ChatMessage.from(completed),
                ChatMessage.from(first),
                ChatMessage.from(second),
            ]
        }
        #expect(store.state.messages.ids == ["10", "11", "exchange-6-sent", "exchange-7-sent"])

        // A reload brings the daemon's order, which is the one above: nothing moves.
        await store.send(.historyLoaded(botID: "1", messages: [user, completed, first, second]))
        #expect(store.state.messages.ids == ["10", "11", "exchange-6-sent", "exchange-7-sent"])
    }

    @Test("a history response for the turn in progress keeps a send's row below its bubble")
    func historyLoadedKeepsLiveOrderOfBubbleAndRow() async {
        // The snapshot was taken before the bot said anything, while the live thread already
        // has the streaming preamble and the row behind it: what the snapshot does not hold
        // keeps the order the thread has, so the pair is not reversed.
        let user = Message(
            id: "10",
            role: "user",
            text: "Ask Release Bot what changed in the deploy.",
            createdAt: Date(timeIntervalSince1970: 1_700_000_010)
        )
        var bubble = ChatMessage.streaming(streamingID: "msg-7", now: fixedDate)
        bubble.text = "Asking Release Bot."
        let sent = botItem(
            id: "exchange-6-sent",
            kind: .sent,
            text: "What changed in the deploy?",
            botName: "Release Bot",
            exchangeID: "6",
            entryID: "11",
            at: Date(timeIntervalSince1970: 1_700_000_020)
        )

        var initialState = ChatFeature.State(botID: "1", botName: "Helper")
        initialState.isHistoryLoading = true
        initialState.isStreaming = true
        initialState.messages = [ChatMessage.from(user), bubble, ChatMessage.from(sent)]

        let store = TestStore(initialState: initialState) {
            ChatFeature()
        }

        await store.send(.historyLoaded(botID: "1", messages: [user])) {
            $0.isHistoryLoading = false
            $0.messages = [ChatMessage.from(user), bubble, ChatMessage.from(sent)]
        }
        #expect(store.state.messages.ids == ["10", "msg-7", "exchange-6-sent"])
    }

    @Test("tapping a Messaged row asks AppFeature to open that bot's chat")
    func messagedRowTappedAsksForBotChat() async {
        let store = TestStore(initialState: ChatFeature.State(botID: "1", botName: "Helper")) {
            ChatFeature()
        }

        await store.send(.messagedRowTapped(botID: "3"))
        await store.receive(\.delegate)  // .botChatRequested(botID: "3")
    }

    @Test("a bot item whose kind this version does not know shows as a plain message from the bot")
    func unknownBotItemKindFallsBack() {
        let item = Message(
            id: "exchange-9-announcement",
            role: "bot",
            text: "Something new arrived.",
            createdAt: fixedDate,
            botMessage: BotMessage(
                exchangeID: "9",
                kind: .unknown("announcement"),
                botID: "9",
                botName: "Future Bot"
            )
        )

        let shown = ChatMessage.from(item)
        #expect(shown.botMessage == nil, "an unknown kind is not laid out as a hand-off")
        #expect(shown.role == "bot", "it is still never the person's own message")
        #expect(shown.kind == .persisted)
    }

    // MARK: - Reconnect

    @Test("reconnected clears streaming state and reloads history")
    func reconnectedClearsAndReloads() async {
        let streamingMsg = ChatMessage.streaming(streamingID: "msg-r", now: fixedDate)
        let clientID = "00000000-0000-0000-0000-000000000007"
        let optimisticMsg = ChatMessage.optimistic(clientMessageID: clientID, text: "Pending", now: fixedDate)

        var initialState = ChatFeature.State(botID: "1", botName: "Helper")
        initialState.messages = [optimisticMsg, streamingMsg]
        initialState.isHistoryLoading = false
        initialState.isStreaming = true
        initialState.activity = .thinking
        initialState.awaitingReplyClientMessageID = clientID
        initialState.lastUserClientMessageID = clientID

        let store = TestStore(initialState: initialState) {
            ChatFeature()
        } withDependencies: {
            $0.daemonClient.botsHistory = { _ in [] }
            $0.date.now = fixedDate
            $0.uuid = .incrementing
        }

        await store.send(.reconnected) {
            $0.activity = .idle
            $0.isStreaming = false
            $0.awaitingReplyClientMessageID = nil
            $0.isHistoryLoading = true
            $0.historyError = nil
            // Streaming bubble removed; optimistic send kept.
            $0.messages = [optimisticMsg]
        }
        await store.receive(\.historyLoaded) {
            $0.isHistoryLoading = false
            // Empty history + optimistic message preserved.
            $0.messages = [optimisticMsg]
        }
    }

    // MARK: - History merge: repeated text

    private func mergeRepeated(
        pending: ChatMessage,
        history: [Message],
        expected: [ChatMessage]
    ) async {
        var initialState = ChatFeature.State(botID: "1", botName: "Helper")
        initialState.messages = [pending]
        initialState.isHistoryLoading = true
        let store = TestStore(initialState: initialState) {
            ChatFeature()
        } withDependencies: {
            $0.date.now = fixedDate
            $0.uuid = .incrementing
        }
        await store.send(.historyLoaded(botID: "1", messages: history)) {
            $0.isHistoryLoading = false
            $0.messages = IdentifiedArray(uniqueElements: expected)
        }
    }

    @Test("historyLoaded keeps optimistic bubble when only an older identical message exists")
    func historyLoadedKeepsOptimisticWithOlderIdentical() async {
        let pending = ChatMessage.optimistic(
            clientMessageID: "00000000-0000-0000-0000-000000000030", text: "yes", now: fixedDate)
        let old = Message(id: "10", role: "user", text: "yes", createdAt: fixedDate.addingTimeInterval(-60))
        await mergeRepeated(pending: pending, history: [old], expected: [ChatMessage.from(old), pending])
    }

    @Test("historyLoaded keeps failed bubble when only an older identical message exists")
    func historyLoadedKeepsFailedWithOlderIdentical() async {
        var pending = ChatMessage.optimistic(
            clientMessageID: "00000000-0000-0000-0000-000000000031", text: "yes", now: fixedDate)
        pending.kind = .failed(
            clientMessageID: "00000000-0000-0000-0000-000000000031", reason: "offline")
        let old = Message(id: "10", role: "user", text: "yes", createdAt: fixedDate.addingTimeInterval(-60))
        await mergeRepeated(pending: pending, history: [old], expected: [ChatMessage.from(old), pending])
    }

    @Test("historyLoaded replaces optimistic bubble with committed copy stamped after it")
    func historyLoadedReplacesWithNewerCommitted() async {
        let pending = ChatMessage.optimistic(
            clientMessageID: "00000000-0000-0000-0000-000000000032", text: "yes", now: fixedDate)
        let old = Message(id: "10", role: "user", text: "yes", createdAt: fixedDate.addingTimeInterval(-60))
        let committed = Message(id: "11", role: "user", text: "yes", createdAt: fixedDate.addingTimeInterval(0.2))
        await mergeRepeated(
            pending: pending, history: [old, committed],
            expected: [ChatMessage.from(old), ChatMessage.from(committed)])
    }
}
