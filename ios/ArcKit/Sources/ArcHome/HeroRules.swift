import ArcAPI
import Foundation

// The next-episode hero and the art rules Home's cards share. Ports of
// client/src/pages/home/NextHero.tsx, EpisodeCards.tsx and the art helpers in
// client/src/lib/anime.ts (keyVisual, heroArt, hasBanner).

/// The tone of a state chip; the view maps each to a design-system colour.
public enum ChipTone: String, Sendable, Hashable {
    case neutral, ready, onDevice, arriving, soon, rewatch, watched, airing, accent, amber, dark, demand
}

/// A chip's tone and words.
public struct Chip: Sendable, Hashable {
    public var tone: ChipTone
    public var text: String

    public init(_ tone: ChipTone, _ text: String) {
        self.tone = tone
        self.text = text
    }
}

/// A show's wide art and, when the column says so, the shape it is.
public struct WideArt: Sendable, Hashable {
    /// The art a wide frame is filled with, or nil.
    public var url: String?
    /// 16:9 for a TMDB backdrop; nil for an AniList banner, whose shape only
    /// the loaded picture can tell.
    public var aspect: Double?
}

/// What an art frame draws.
public enum ArtChoice: Sendable, Hashable {
    /// This picture, filling the frame.
    case picture(String)
    /// The poster, framed on a ground (nil: the placeholder).
    case poster(String?)
}

public enum ArtRules {
    /// 16:9: the shape every TMDB backdrop is.
    public static let backdropAspect = 16.0 / 9.0
    /// The widest picture a 16:9 card shows filled (`EpisodeCards.tsx`).
    public static let maxTileAspect = 2.2
    /// The widest picture the hero frame shows filled (`HeroFrame.tsx`).
    public static let maxBannerAspect = 2.6

    /// The show's key visual: the large cover, else the cover.
    public static func keyVisual(_ anime: AnimeSummary) -> String? {
        anime.cover_large_url ?? anime.cover_url
    }

    private static func present(_ url: String?) -> String? {
        guard let url, !url.isEmpty else { return nil }
        return url
    }

    /// The backdrop (16:9 by construction), else the banner (shape unknown).
    public static func heroArt(_ anime: AnimeSummary) -> WideArt {
        if let backdrop = present(anime.backdrop_url) { return WideArt(url: backdrop, aspect: backdropAspect) }
        return WideArt(url: present(anime.banner_url), aspect: nil)
    }

    /// True when a show has wide art at all.
    public static func hasBanner(_ anime: AnimeSummary) -> Bool {
        heroArt(anime).url != nil
    }

    /// A Continue-watching card's 16:9 art (`EpisodeArt`): the episode's
    /// still; a banner no wider than 2.2:1; else the poster framed. A banner
    /// of unknown shape (`bannerAspect` nil) is framed as a poster, which is
    /// what the web shows until it has measured one.
    public static func episodeCardArt(_ item: EpisodeItem, bannerAspect: Double? = nil) -> ArtChoice {
        if let still = item.episode.still_url { return .picture(still) }
        let art = heroArt(item.anime)
        let poster = keyVisual(item.anime)
        guard let poster else { return art.url.map(ArtChoice.picture) ?? .poster(nil) }
        if let banner = art.url, let aspect = art.aspect ?? bannerAspect, aspect <= maxTileAspect {
            return .picture(banner)
        }
        return .poster(poster)
    }

    /// The hero's picture (`useWideArt`): the backdrop, the episode's still,
    /// a banner measured to fit, else the poster on a ground.
    public static func heroPicture(_ item: EpisodeItem, bannerAspect: Double? = nil) -> ArtChoice {
        let art = heroArt(item.anime)
        if let url = art.url, art.aspect != nil { return .picture(url) }
        if let still = item.episode.still_url { return .picture(still) }
        if let url = art.url, let measured = bannerAspect, measured <= maxBannerAspect { return .picture(url) }
        return .poster(keyVisual(item.anime))
    }

    /// The season hero's frame (`HeroFrame`): the wide art when it fills the
    /// frame, else the poster.
    public static func seasonPicture(_ anime: AnimeSummary, bannerAspect: Double? = nil) -> ArtChoice {
        let art = heroArt(anime)
        if let url = art.url, let aspect = art.aspect ?? bannerAspect, aspect <= maxBannerAspect {
            return .picture(url)
        }
        return .poster(keyVisual(anime) ?? art.url)
    }

    /// A strip thumbnail's art: the still, the backdrop, the poster.
    public static func thumbArt(_ item: EpisodeItem) -> String? {
        item.episode.still_url ?? item.anime.backdrop_url ?? keyVisual(item.anime)
    }
}

public enum HeroRules {
    /// The hero and three more in the strip.
    public static let limit = 4

    /// The hero's candidates: Continue watching, then Ready to watch, each
    /// episode once, at most four.
    public static func nextItems(started: [EpisodeItem], ready: [EpisodeItem]) -> [EpisodeItem] {
        var items: [EpisodeItem] = []
        for item in started + ready {
            if items.contains(where: { $0.episode.id == item.episode.id }) { continue }
            items.append(item)
            if items.count == limit { break }
        }
        return items
    }

    /// "9.2" from AniList's 0–100 mean, or nil when nobody has rated it.
    public static func scoreText(_ anime: AnimeSummary) -> String? {
        guard let score = anime.average_score, score > 0 else { return nil }
        return String(format: "%.1f", Double(score) / 10)
    }

    /// Where the episode will play from: "Ready" (in 1080p where the
    /// rendition says so), "On this device", "Arriving", or the honest note
    /// that pressing Play in the player asks Arc to fetch it (FR-A14).
    public static func stateChip(_ item: EpisodeItem, arriving: Bool) -> Chip {
        if item.onDevice { return Chip(.onDevice, "On this device") }
        if item.episode.state == .ready {
            if let height = item.episode.rendition?.height, height > 0 { return Chip(.ready, "Ready in \(height)p") }
            return Chip(.ready, "Ready")
        }
        if arriving { return Chip(.arriving, "Arriving") }
        return Chip(.soon, "Fetched when you press play")
    }

    /// The kicker over the title: what kind of "next" this is.
    public static func kicker(_ item: EpisodeItem) -> String {
        if item.inRewatch { return "Rewatch in progress" }
        if item.position != nil { return "Pick up where you stopped" }
        return "Next up for you"
    }

    /// "Resume episode 5" / "Play episode 7": the hero's primary button.
    public static func playLabel(_ item: EpisodeItem) -> String {
        "\(item.position != nil ? "Resume" : "Play") episode \(item.episode.number)"
    }

    /// A Ready card's badge: "Rewatch", "E7 new" for an episode that aired
    /// this week, "E7" otherwise.
    public static func readyBadge(_ item: EpisodeItem, fresh: Bool) -> Chip {
        let number = "E\(item.episode.number)"
        if item.inRewatch { return Chip(.amber, "Rewatch") }
        if fresh { return Chip(.accent, "\(number) new") }
        return Chip(.dark, number)
    }
}
