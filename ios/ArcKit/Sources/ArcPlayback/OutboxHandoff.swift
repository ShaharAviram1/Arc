/// Where a write that could not reach the server goes (FR-S8, FR-N3 item 3).
/// The real outbox, with its persistence and replay, is T10; until then the
/// app hands records to `NoOutbox`, which keeps nothing, so a failed report
/// is simply lost and a failed mark says so.
///
/// **MAL non-negotiable.** Records are minted only from the user's own
/// playback (a report that failed), mark or un-mark (a press that failed).
public enum OutboxRecord: Sendable, Equatable {
    /// A progress report. `allowCompletion`: the report is known not to have
    /// arrived, so past the mark it may count as a completion on replay.
    case position(episodeID: Int, position: Double, duration: Double, allowCompletion: Bool)
    /// A mark watched (`true`) or un-mark (`false`).
    case watched(episodeID: Int, watched: Bool)
}

public protocol OutboxHandoff: Sendable {
    /// Keeps `record` for later; false when it was not kept.
    func keep(_ record: OutboxRecord) -> Bool
}

/// Keeps nothing (until T10's outbox).
public struct NoOutbox: OutboxHandoff {
    public init() {}
    public func keep(_ record: OutboxRecord) -> Bool { false }
}
