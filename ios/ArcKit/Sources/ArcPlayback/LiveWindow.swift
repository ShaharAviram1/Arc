/// Seeking in a stream that is still being cut from a download (spec FR-P8,
/// FR-S2; FR-N3 item 2). A port of client/src/player/liveSeek.ts. Pure.
///
/// The playable part of a live stream ends at the **download front**. A seek
/// past it cannot be served, so the player never asks for one: a seek beyond
/// `front − 1 s` becomes a **pending seek** — the playhead goes to just short
/// of the front now and jumps to the target once the front is
/// `jumpLead` seconds past it.
public enum LiveWindow {
    /// How far short of the front the playhead is put.
    public static let frontMargin = 1.0
    /// How far past a pending target the front must be before the jump.
    public static let jumpLead = 6.0
    /// Below this many seeders the player says the download may be slow
    /// (the default of the admin's `min_seeders_warn`).
    public static let fewSeeders = 3
    /// Said when the release has few seeders.
    public static let fewSeedersNote = "Few seeders — the download may be slow."

    public struct SeekPlan: Sendable, Equatable {
        /// Where the playhead goes now.
        public var now: Double
        /// Where it goes once the front allows, or nil when `now` is the target.
        public var pending: Double?

        public init(now: Double, pending: Double?) {
            self.now = now
            self.pending = pending
        }
    }

    public enum PendingVerdict: Sendable, Equatable {
        /// Not yet: the front is short of `target + 6 s`.
        case wait
        /// Seek to `at` and forget the pending target.
        case jump(at: Double)
        /// Playback reached the target on its own: forget it, do not seek.
        case drop
    }

    /// The furthest point the playhead may be put at while the front is `front`.
    public static func playableEdge(_ front: Double) -> Double {
        max(0, front - frontMargin)
    }

    /// `planSeek(target, front, current)`: immediate when at or below
    /// `max(front − 1 s, current)` (where the playhead is, or was, is
    /// reachable), otherwise to that edge now and to `target` later.
    public static func planSeek(_ target: Double, front: Double, current: Double = 0) -> SeekPlan {
        let wanted = target.isFinite ? max(0, target) : 0
        let here = current.isFinite ? max(0, current) : 0
        let edge = max(playableEdge(front.isFinite ? front : 0), here)
        if wanted <= edge { return SeekPlan(now: wanted, pending: nil) }
        return SeekPlan(now: edge, pending: wanted)
    }

    /// `clampToFront`: a seek that must not wait, held to the playable edge
    /// (or the playhead if it is further). A playhead already past the edge
    /// is left where it is.
    public static func clampToFront(_ target: Double, front: Double, current: Double = 0) -> Double {
        let wanted = max(0, target)
        let edge = max(playableEdge(front), current)
        return wanted <= edge ? wanted : edge
    }

    /// `settlePending`: what to do with a pending seek to `target`, now that
    /// the player's front is `front`, the playhead `position`, and the
    /// download has (`ended`) or has not finished. `finalFront` is the length
    /// the finished download really has.
    public static func settlePending(
        _ target: Double, front: Double, position: Double, ended: Bool, finalFront: Double? = nil
    ) -> PendingVerdict {
        if position >= target { return .drop }
        if front >= target + jumpLead { return .jump(at: target) }
        if !ended || front <= 0 { return .wait }
        if front >= target - jumpLead { return .jump(at: min(target, playableEdge(front))) }
        if let final = finalFront, final > 0, front >= final - frontMargin {
            return .jump(at: playableEdge(front))
        }
        return .wait
    }

    /// `readFront`: the end of the player's last seekable range, or
    /// `fallback` while it has none (or a non-finite one).
    public static func readFront(_ rangeEnds: [Double], fallback: Double) -> Double {
        guard let end = rangeEnds.last, end.isFinite, end > 0 else { return fallback }
        return end
    }

    /// `liveStatusLabel`: "Downloading — 43 % · 12 seeders · will jump to
    /// 12:30", without the jump when nothing is pending and without the
    /// seeders before there is a count.
    public static func statusLabel(downloadProgress: Double, seeders: Int?, pending: Double?) -> String {
        let percent = Int((max(0, min(1, downloadProgress)) * 100 + 1e-9).rounded(.down))
        var parts = ["Downloading — \(percent) %"]
        if let seeders { parts.append(seeders == 1 ? "1 seeder" : "\(seeders) seeders") }
        if let pending { parts.append("will jump to \(ClockText.format(pending))") }
        return parts.joined(separator: " · ")
    }

    /// `fewSeeders`: fewer than three.
    public static func isFewSeeders(_ seeders: Int?) -> Bool {
        guard let seeders else { return false }
        return seeders < fewSeeders
    }
}
