import DaemonClient
import Foundation

// MARK: - MemoryCopy

/// The words the memory section uses.
///
/// The kind label, the date line, the field names and the two confirmations live here so
/// the sheet says the same thing everywhere.
public enum MemoryCopy {

    // MARK: Entries

    /// "Preference", "Rule" or "Fact": what kind of thing an entry is.
    public static func kindLabel(for kind: MemoryKind) -> String {
        switch kind {
        case .preference: "Preference"
        case .rule: "Rule"
        case .fact: "Fact"
        }
    }

    /// "Saved 13 Nov", or "Updated 14 Nov" once the entry's text has changed.
    public static func dateLabel(for entry: MemoryEntry) -> String {
        entry.updatedAt > entry.savedAt
            ? "Updated \(format(entry.updatedAt))"
            : "Saved \(format(entry.savedAt))"
    }

    /// The Forget confirmation's message, naming the bot that stops remembering.
    public static func forgetMessage(botName: String) -> String {
        "\(botName) stops remembering it. Earlier messages in this chat don't change."
    }

    // MARK: About you

    /// "Name", "Role" or "Working hours".
    public static func fieldLabel(for field: AboutYouField) -> String {
        switch field {
        case .name: "Name"
        case .role: "Role"
        case .workingHours: "Working hours"
        }
    }

    /// The Clear confirmation's title: "Clear your name?", "Clear your working hours?".
    public static func clearTitle(for field: AboutYouField) -> String {
        "Clear your \(fieldLabel(for: field).lowercased())?"
    }

    // MARK: Helpers

    private static func format(_ date: Date) -> String {
        date.formatted(.dateTime.day().month(.abbreviated))
    }
}
