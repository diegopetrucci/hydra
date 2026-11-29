@testable import AppFeature
import DaemonClient
import Foundation
import Testing

// MARK: - RoutineCopyTests

@Suite("RoutineCopy")
struct RoutineCopyTests {

    private let scheduledAt = Date(timeIntervalSince1970: 1_700_000_100)

    private func run(
        status: RoutineRunStatus,
        reason: String? = nil,
        trigger: RoutineRunTrigger = .scheduled,
        startedAt: Date? = nil
    ) -> RoutineRun {
        RoutineRun(
            id: "run-1",
            trigger: trigger,
            status: status,
            reason: reason,
            scheduledAt: scheduledAt,
            startedAt: startedAt
        )
    }

    private func routine(
        active: Bool = true,
        done: Bool = false,
        nextAt: Date? = nil,
        pausedReason: String? = nil
    ) -> Routine {
        Routine(
            id: "r1",
            name: "Morning standup",
            instruction: "Post the standup reminder.",
            whenSummary: "every 30 minutes",
            active: active,
            done: done,
            nextAt: nextAt,
            pausedReason: pausedReason
        )
    }

    // MARK: Routine state

    @Test("an active routine shows its next run")
    func activeShowsNextRun() {
        let next = Date(timeIntervalSince1970: 1_700_002_700)
        let label = RoutineCopy.stateLabel(for: routine(nextAt: next))
        #expect(label.hasPrefix("Next run "))
    }

    @Test("a paused routine says Paused, not the time it would have run")
    func paused() {
        let next = Date(timeIntervalSince1970: 1_700_002_700)
        #expect(RoutineCopy.stateLabel(for: routine(active: false, nextAt: next)) == "Paused")
        #expect(RoutineCopy.stateLabel(for: routine(active: false)) == "Paused")
    }

    @Test("a routine paused because its runner faulted says why and how to recover")
    func pausedAfterFault() {
        let label = RoutineCopy.stateLabel(for: routine(active: false, pausedReason: "faulted"))
        #expect(label == "Paused — stopped after repeated failures; resume to retry")
        // An unknown reason code falls back to the plain label.
        #expect(RoutineCopy.stateLabel(for: routine(active: false, pausedReason: "other")) == "Paused")
    }

    @Test("pausedReason decodes when present and is absent for older daemons")
    func decodesPausedReason() throws {
        let base = #"{"id":"r1","name":"n","instruction":"i","whenSummary":"w","active":false,"done":false,"nextAt":null,"runs":[]"#
        let withReason = try JSONDecoder().decode(Routine.self, from: Data((base + #","pausedReason":"faulted"}"#).utf8))
        #expect(withReason.pausedReason == "faulted")
        let without = try JSONDecoder().decode(Routine.self, from: Data((base + "}").utf8))
        #expect(without.pausedReason == nil)
    }

    @Test("a one-off that already ran says Done")
    func done() {
        #expect(RoutineCopy.stateLabel(for: routine(active: false, done: true)) == "Done")
    }

    @Test("an active routine the daemon planned no run for says so")
    func notScheduled() {
        #expect(RoutineCopy.stateLabel(for: routine()) == "Not scheduled")
    }

    // MARK: Run status

    @Test("each run status has its own short label")
    func statusLabels() {
        #expect(RoutineCopy.statusLabel(for: run(status: .queued)) == "Waiting for the chat")
        #expect(RoutineCopy.statusLabel(for: run(status: .running)) == "Running now")
        #expect(RoutineCopy.statusLabel(for: run(status: .replied)) == "Replied")
        #expect(RoutineCopy.statusLabel(for: run(status: .quiet)) == "Nothing to report")
        #expect(RoutineCopy.statusLabel(for: run(status: .unknown("no_reply"))) == "Unknown status")
    }

    @Test("a failed run says why, in words a person can read")
    func failedReasons() {
        #expect(
            RoutineCopy.statusLabel(for: run(status: .failed, reason: "model_error"))
                == "Failed — the model failed"
        )
        #expect(
            RoutineCopy.statusLabel(for: run(status: .failed, reason: "no_model"))
                == "Failed — no model is set up"
        )
        #expect(
            RoutineCopy.statusLabel(for: run(status: .failed, reason: "aborted"))
                == "Failed — it was stopped"
        )
    }

    @Test("a missed run says why, in words a person can read")
    func missedReasons() {
        #expect(RoutineCopy.statusLabel(for: run(status: .missed, reason: "late")) == "Missed — the Mac was asleep")
        #expect(RoutineCopy.statusLabel(for: run(status: .missed, reason: "busy")) == "Missed — the chat was busy")
        #expect(
            RoutineCopy.statusLabel(for: run(status: .missed, reason: "paused"))
                == "Missed — the routine was paused"
        )
        #expect(
            RoutineCopy.statusLabel(for: run(status: .missed, reason: "interrupted"))
                == "Missed — Hydra quit before it could run"
        )
    }

    @Test("a code this app does not know falls back by status, never to raw text")
    func unknownReasonFallsBack() {
        #expect(
            RoutineCopy.statusLabel(for: run(status: .failed, reason: "quantum_flux"))
                == "Failed — something went wrong"
        )
        #expect(
            RoutineCopy.statusLabel(for: run(status: .missed, reason: "quantum_flux"))
                == "Missed — it never reached the chat"
        )
        #expect(
            RoutineCopy.statusLabel(for: run(status: .missed))
                == "Missed — it never reached the chat"
        )
    }

    // MARK: Run times

    @Test("a scheduled run shows the time it was due, a manual run shows Run Now")
    func scheduledAndManualLabels() {
        #expect(RoutineCopy.scheduledLabel(for: run(status: .replied)).hasPrefix("Scheduled "))
        #expect(
            RoutineCopy.scheduledLabel(for: run(status: .replied, trigger: .manual)).hasPrefix("Run Now ")
        )
    }

    @Test("the actual time shows only once the run was seen running")
    func actualLabel() {
        #expect(RoutineCopy.actualLabel(for: run(status: .missed, reason: "late")) == nil)
        let started = run(status: .replied, startedAt: scheduledAt.addingTimeInterval(2))
        #expect(RoutineCopy.actualLabel(for: started)?.hasPrefix("Started ") == true)
    }
}
