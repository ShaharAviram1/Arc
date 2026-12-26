import ArcAPI
import ArcShared
import Foundation

// The episodes Home offers to play (spec FR-W1): the shape both episode rails
// and the next-episode hero read. A port of client/src/pages/home/episodes.ts;
// pure, so the rules are tested without a view.

public typealias AnimeSummary = Components.Schemas.AnimeSummary
public typealias EpisodeOut = Components.Schemas.EpisodeOut
public typealias HomePage = Components.Schemas.HomePage

/// One episode the viewer can press play on: one they are part way through,
/// or one that is ready and unstarted. `position` is nil for the second kind,
/// which is what a card reads to choose between "Resume" and "Play".
public struct EpisodeItem: Sendable, Hashable, Identifiable {
    public var anime: AnimeSummary
    public var episode: EpisodeOut
    public var position: Double?
    public var duration: Double?
    /// Resumable only from the trip copy on the viewer's device (FR-A12).
    public var onDevice: Bool
    /// The show is in an open rewatch pass (FR-W7): the card says "Rewatch".
    public var inRewatch: Bool

    public init(anime: AnimeSummary, episode: EpisodeOut, position: Double?, duration: Double?, onDevice: Bool = false, inRewatch: Bool = false) {
        self.anime = anime
        self.episode = episode
        self.position = position
        self.duration = duration
        self.onDevice = onDevice
        self.inRewatch = inRewatch
    }

    public var id: Int { episode.id }

    /// The episode the card's Play opens: the view's Play control makes it a
    /// `.playPress` route, which may ask Arc to fetch an episode the server
    /// lacks (FR-A14, FR-N3 item 5).
    public var player: PlayerTarget {
        PlayerTarget(episodeID: episode.id, title: anime.title.preferred, number: episode.number)
    }

    /// The show's page.
    public var showRoute: AppRoute { .show(animeID: anime.id, title: anime.title.preferred) }
}

public enum EpisodeRules {
    /// Where you stopped, then the first thing that is ready. Eight is a shelf.
    public static let shelfLimit = 8

    /// What the viewer started and has not finished, newest first (FR-W1).
    public static func continueWatching(_ home: HomePage) -> [EpisodeItem] {
        (home.continue_watching ?? []).prefix(shelfLimit).map { entry in
            EpisodeItem(
                anime: entry.anime,
                episode: entry.episode,
                // The server always sends a number (default 0).
                position: entry.position_s ?? 0,
                duration: entry.duration_s,
                onDevice: entry.on_device ?? false,
                inRewatch: entry.in_rewatch == true
            )
        }
    }

    /// Episodes Arc holds a file for that the viewer has not started: the
    /// shelf the server decides, cut to a shelf's worth (never derived from
    /// `new_this_week`, owner 2026-09-17).
    public static func readyToWatch(_ home: HomePage) -> [EpisodeItem] {
        (home.ready_to_watch ?? []).prefix(shelfLimit).map { entry in
            EpisodeItem(
                anime: entry.anime,
                episode: entry.episode,
                position: nil,
                duration: entry.episode.rendition?.duration,
                onDevice: false,
                inRewatch: entry.in_rewatch == true
            )
        }
    }

    /// Whole minutes left, or nil when nothing knows how long the episode is.
    public static func minutesLeft(_ item: EpisodeItem) -> Int? {
        guard let position = item.position, let duration = item.duration, duration > 0 else { return nil }
        return max(1, Int((max(0, duration - position) / 60).rounded()))
    }

    /// How far in, 0–1, or nil when there is no fraction to state.
    public static func fractionWatched(_ item: EpisodeItem) -> Double? {
        guard let position = item.position, let duration = item.duration, duration > 0 else { return nil }
        return min(1, max(0, position / duration))
    }

    /// "24 min": the episode's own length, or nil when nothing recorded one.
    public static func lengthText(_ item: EpisodeItem) -> String? {
        guard let seconds = item.duration ?? item.episode.rendition?.duration,
              seconds.isFinite, seconds > 0
        else { return nil }
        return "\(max(1, Int((seconds / 60).rounded()))) min"
    }

    /// "Episode 12 · 9 min left"; "In progress" when started but of unknown
    /// length; "On this device" when the only copy is the trip copy (FR-A12).
    public static func tileLine(_ item: EpisodeItem) -> String {
        var parts = ["Episode \(item.episode.number)"]
        if let left = minutesLeft(item) {
            parts.append("\(left) min left")
        } else if item.position != nil {
            parts.append("In progress")
        }
        if item.onDevice { parts.append("On this device") }
        return parts.joined(separator: " · ")
    }

    /// Whether pressing Play in the player will have to ask Arc to fetch the
    /// episode first (FR-A14). Home only says so; it never asks.
    public static func needsDemand(_ item: EpisodeItem) -> Bool {
        item.episode.state != .ready && !item.onDevice
    }

    /// "Resume Frieren episode 5" / "Play Frieren episode 7": a card's name.
    public static func playName(_ item: EpisodeItem) -> String {
        let verb = item.position != nil ? "Resume" : "Play"
        return "\(verb) \(item.anime.title.preferred) episode \(item.episode.number)"
    }

    /// One key per episode, the same across both rails and the hero.
    public static func episodeKey(_ animeID: Int, _ number: Int) -> String {
        "\(animeID):\(number)"
    }
}
