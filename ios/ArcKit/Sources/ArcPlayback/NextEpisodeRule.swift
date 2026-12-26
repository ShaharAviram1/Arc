/// What the player may do about the next episode (spec FR-S5 item 2,
/// FR-N3 items 4 and 5). The countdown and the end card that use it are
/// T6b; the rule is here so the acquisition half is fixed and tested first.
///
/// **Acquisition non-negotiable.** Nothing automatic ever demands: an
/// automatic advance (the countdown) opens only a **ready** episode, never one
/// that would have to be fetched, never after the last episode of a rewatch
/// pass, and never at a season's end (no `next`). Opening the player on a
/// not-ready episode is not a demand either: the player's waiting view has
/// its own Fetch button, and only that press demands.
public enum NextEpisodeRule {
    public enum Offer: Sendable, Equatable {
        /// Ready: the Next control opens it.
        case open(episodeID: Int)
        /// Not ready but fetchable: the Next control opens the player on it,
        /// where the user's own Fetch press is the demand.
        case fetchable(episodeID: Int)
        /// Nothing to offer (none, or neither ready nor fetchable).
        case unavailable
    }

    /// What an explicit Next press is offered.
    public static func offer(_ next: EpisodeRef?) -> Offer {
        guard let next else { return .unavailable }
        if next.ready { return .open(episodeID: next.id) }
        if next.fetchable == true { return .fetchable(episodeID: next.id) }
        return .unavailable
    }

    /// The episode an automatic advance may open, or nil: only a ready one,
    /// and none once the server said this report ended the rewatch pass.
    public static func autoAdvance(_ next: EpisodeRef?, passEnded: Bool) -> Int? {
        guard !passEnded, let next, next.ready else { return nil }
        return next.id
    }
}
