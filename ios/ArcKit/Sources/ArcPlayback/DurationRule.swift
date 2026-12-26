/// The duration every report and every seek limit is measured against
/// (spec FR-S4, FR-N3 item 2). Ports of `resolveDuration`
/// (client/src/player/ProgressReporter.ts) and `measureDuration`
/// (client/src/player/liveSeek.ts).
///
/// **MAL non-negotiable.** While the stream is live the player's own duration
/// is never used, finite or not: an EVENT playlist reports a length only as
/// long as what has downloaded, and 90 % of five downloaded minutes would
/// count as watched and write to MyAnimeList. The server's expected duration
/// is the answer then, even when the player's looks final.
public enum DurationRule {
    /// FR-S4's completion mark.
    public static let completionFraction = 0.9

    /// `resolveDuration(media, fallback, live)`: the server's (`server`)
    /// while live; otherwise the media's own when it is finite and positive,
    /// else the server's. A server with no duration yet gives 0, which the
    /// API refuses, so the reporter holds the report back rather than send
    /// one measured against a growing playlist.
    public static func resolve(media: Double, server: Double, live: Bool = false) -> Double {
        if live { return server }
        return media.isFinite && media > 0 ? media : server
    }

    /// `measureDuration`: while `live`, the server's (`fallback`). On a
    /// player that has seen `live` (`seenExpected`, the expected duration it
    /// carried) and no longer does — adopted between two polls — the player
    /// may still hold the partial playlist and report a stale, short
    /// duration: the media's is taken only once it is at least 90 % of the
    /// expected one, and the larger of the two until then, so no completion
    /// (and no MAL write) can come from a truncated duration. Otherwise the
    /// media's own finite positive duration, else `fallback`.
    public static func measure(media: Double, fallback: Double, live: Bool, seenExpected: Double?) -> Double {
        if live { return fallback }
        let known = media.isFinite && media > 0 ? media : 0
        if let seen = seenExpected, seen > 0 {
            return known >= completionFraction * seen ? known : max(known, seen)
        }
        return known > 0 ? known : fallback
    }

    /// `crossesCompletion` (client/src/offline/outbox.ts): at or past the mark.
    public static func crossesCompletion(position: Double, duration: Double) -> Bool {
        duration > 0 && position / duration >= completionFraction
    }
}
