import DaemonClient
import Foundation

// MARK: - RoutineCopy

/// The words the routines UI uses for daemon codes.
///
/// Every status and reason code is turned into copy here and nowhere else, so the list and
/// the detail screen always agree and a code this app does not know has one fallback.
public enum RoutineCopy {

    // MARK: Routine

    /// "Paused", "Done", or the next run. A routine Hydra paused because its runner
    /// faulted says so, since nothing restarts it by itself.
    public static func stateLabel(for routine: Routine) -> String {
        if routine.done { return "Done" }
        if !routine.active {
            if routine.pausedReason == "faulted" {
                return "Paused — stopped after repeated failures; resume to retry"
            }
            return "Paused"
        }
        guard let nextAt = routine.nextAt else { return "Not scheduled" }
        return "Next run \(format(nextAt))"
    }

    // MARK: Runs

    /// "Scheduled 10 Nov at 09:15", or "Run Now 10 Nov at 09:15" for a run the user asked for.
    public static func scheduledLabel(for run: RoutineRun) -> String {
        let prefix = run.trigger == .manual ? "Run Now" : "Scheduled"
        return "\(prefix) \(format(run.scheduledAt))"
    }

    /// "Started 10 Nov at 09:15", or `nil` when the run was never seen running.
    public static func actualLabel(for run: RoutineRun) -> String? {
        guard let startedAt = run.startedAt else { return nil }
        return "Started \(format(startedAt))"
    }

    /// A short status for one run: "Replied", "Nothing to report", or why it failed or was missed.
    public static func statusLabel(for run: RoutineRun) -> String {
        switch run.status {
        case .queued: return "Waiting for the chat"
        case .running: return "Running now"
        case .replied: return "Replied"
        case .quiet: return "Nothing to report"
        case .failed: return "Failed — \(reason(for: run.reason, status: run.status))"
        case .missed: return "Missed — \(reason(for: run.reason, status: run.status))"
        case .unknown: return "Unknown status"
        }
    }

    /// A person-readable reason for a run that failed or was missed.
    ///
    /// The daemon only ever sends fixed codes (never provider text), so this is a lookup
    /// rather than free prose.
    static func reason(for code: String?, status: RoutineRunStatus) -> String {
        switch code {
        // Missed: why the run never reached the chat.
        case "busy": return "the chat was busy"
        case "deleted": return "the routine was deleted"
        case "done": return "the routine had already finished"
        case "interrupted": return "Hydra quit before it could run"
        case "late": return "the Mac was asleep"
        case "next_slot": return "the next run was already due"
        case "paused": return "the routine was paused"
        case "queued_expired": return "the chat stayed busy too long"
        case "stale_revision", "updated": return "the routine was edited"
        case "superseded": return "the routine changed"
        // Failed.
        case "aborted": return "it was stopped"
        case "faulted": return "the bot stopped unexpectedly"
        case "model_error": return "the model failed"
        case "no_model": return "no model is set up"
        case "reset": return "the bot was reset"
        case "stale": return "a newer change replaced it"
        default:
            return status == .missed ? "it never reached the chat" : "something went wrong"
        }
    }

    // MARK: Helpers

    private static func format(_ date: Date) -> String {
        date.formatted(date: .abbreviated, time: .shortened)
    }
}
