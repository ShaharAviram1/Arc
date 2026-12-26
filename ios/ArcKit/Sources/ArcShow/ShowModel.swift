import ArcAPI
import ArcHome
import ArcShared
import Foundation
import Observation

/// What the header's Play offers (`HeroPlay`): the episode, and whether the
/// player will have to ask Arc to fetch it (said, never done here).
public struct PlayOffer: Sendable, Hashable {
    public var episodeID: Int
    public var number: Int
    public var needsFetching: Bool
    /// The episode the Play opens (the view makes the route).
    public var player: PlayerTarget
    /// The page already knows the server would refuse the fetch: the press
    /// goes to `pressHeroPlay`, which says why, instead of the player.
    public var blocked: Bool

    public var label: String { "Play episode \(number)" }
}

/// One episode row, as the view draws it.
public struct EpisodeRow: Sendable, Hashable, Identifiable {
    public var id: Int
    public var number: Int
    /// "01": the number column (decorative; the title says it to VoiceOver).
    public var numberText: String
    /// The episode's title, or "Episode 7".
    public var title: String
    /// "7. The title": what VoiceOver reads for the row.
    public var spokenTitle: String
    public var meta: String
    /// The air date is estimated from the broadcast slot (FR-C6): "est.".
    public var estimated: Bool
    public var state: EpisodeStateLine
    public var demand: ShowChip?
    public var problem: EpisodeProblem?
    public var watched: Bool
    public var aired: Bool
    /// What Play does, or nil for a row with nothing to play.
    public var action: RowAction?
    /// The episode the row's Play opens, when there is something to play.
    public var player: PlayerTarget?
    /// The page already knows the server would refuse the fetch: the press
    /// goes to `pressPlay`, which says why, instead of the player.
    public var blocked: Bool
    /// The episode the header offers: its Play is the teal one too.
    public var primary: Bool
    public var art: ArtChoice
    /// The server's refusal, shown after a press it applies to.
    public var refusal: Refusal?
}

/// A refusal said in place of opening the player (FR-A14): the server's
/// sentence and, for the cap, the open demands to finish or withdraw.
public struct Refusal: Sendable, Hashable {
    public var message: String
    public var openDemands: [OpenDemand]
}

/// The list controls' state.
public struct ListControls: Sendable, Hashable {
    /// The status shown (nil: "Not on list").
    public var status: ListStatus?
    /// The score control is offered only once the show is on the list.
    public var showsScore: Bool
    public var score: Int?
    /// A pick is in flight: both controls are disabled until it answers.
    public var isWriting: Bool
    /// Why the last pick did not stick (rolled back).
    public var error: String?
}

/// Everything the Show view draws, derived by the web's rules.
public struct ShowSections: Sendable, Hashable {
    public var title: String
    public var altTitles: String
    public var eyebrow: String
    public var genres: [String]
    public var rewatchBadge: String?
    public var rewatchNote: String?
    public var meta: String
    public var synopsis: String?
    public var poster: String?
    public var backdrop: String?
    /// nil: "Nothing ready yet", disabled.
    public var play: PlayOffer?
    /// The header Play's refusal, after a press it applied to.
    public var playRefusal: Refusal?
    public var list: ListControls
    public var watchedLine: String?
    public var malSync: MalSyncLine?
    public var dormantNote: String?
    public var waitingNote: String?
    public var fallbackNotice: String?
    public var nextAiring: String?
    public var links: [ExternalLink]
    public var episodes: [EpisodeRow]
}

public struct ExternalLink: Sendable, Hashable {
    public var label: String
    public var url: URL
}

/// Which list control's choices are open.
public enum ListMenu: Sendable, Hashable {
    case status, score
}

/// The show page's state (spec FR-N2; the web's client/src/pages/Show.tsx):
/// loads `GET /api/anime/{id}`, keeps the last good show when a refresh
/// fails, refreshes on pull, on return to the foreground and every 15 s
/// while an episode is on its way, and derives the page by the web's rules.
///
/// **Its only writes** are `PUT` and `DELETE /api/list/{id}`, and only from
/// `pickStatus` / `pickScore` — an explicit pick in a list control (MAL
/// non-negotiable). One request per pick; nothing for the value already
/// set; a second pick while one is in flight is ignored (the controls are
/// disabled, as on the web); a failure rolls back and is never retried by
/// itself. Loading, refreshing, opening a menu, and pressing Play send no
/// write: Play only returns the episode to open (FR-A14, FR-N3).
@MainActor
@Observable
public final class ShowModel {
    public enum State: Sendable, Equatable {
        case loading
        case loaded
        /// The show could not be loaded; an earlier answer, if any, is kept.
        case failed(String)
        /// 404: Arc has no show with this id.
        case notFound
    }

    public typealias Sleep = @Sendable (Duration) async throws -> Void

    public let animeID: Int
    /// The title the route carried, for the navigation bar while loading.
    public let routeTitle: String?

    public private(set) var state: State = .loading
    /// The last good answer from the server.
    public private(set) var page: AnimeDetail?
    public private(set) var isRefreshing = false
    /// The pick in flight, if any. While it is set, `show` draws it over
    /// the latest answer (observed, so a rollback redraws by itself).
    public private(set) var writing: ListChange?
    public private(set) var writeError: String?
    public private(set) var openMenu: ListMenu?
    /// The press the server's refusal was said for (nil: the header's Play).
    public private(set) var refused: (episodeID: Int?, refusal: Refusal)?

    @ObservationIgnored private let source: any ShowSource
    @ObservationIgnored private let now: @Sendable () -> Date
    @ObservationIgnored private let timeZone: TimeZone
    @ObservationIgnored private let locale: Locale
    @ObservationIgnored private let sleep: Sleep
    @ObservationIgnored private var generation = 0

    static let loadError = "Could not load this show."
    static let catalogueUnavailable = "The catalogue is unavailable right now. Try again in a few minutes."

    /// - Parameter timeZone: the zone dates are said in. The web uses the
    ///   account's zone from `/api/auth/me`; the app has the device's.
    public init(
        animeID: Int,
        title: String? = nil,
        source: any ShowSource,
        now: @escaping @Sendable () -> Date = { Date() },
        timeZone: TimeZone = .current,
        locale: Locale = .current,
        sleep: @escaping Sleep = { try await Task.sleep(for: $0) }
    ) {
        self.animeID = animeID
        self.routeTitle = title
        self.source = source
        self.now = now
        self.timeZone = timeZone
        self.locale = locale
        self.sleep = sleep
    }

    // MARK: Reading

    /// The show as drawn: the latest answer with the pick in flight applied
    /// to it. Built on every read from the current `page`, so the fields a
    /// pick does not touch (progress, MAL sync, episodes) keep following
    /// answers that land during the write; only the picked field is held.
    public var show: AnimeDetail? {
        guard var show = page else { return nil }
        if let writing { apply(writing, to: &show) }
        return show
    }

    /// Asks for the show again (first load, pull, foreground, retry, poll).
    /// A failure keeps the last good answer.
    public func refresh() async {
        generation += 1
        let mine = generation
        isRefreshing = true
        defer { if mine == generation { isRefreshing = false } }
        if page == nil { state = .loading }
        do {
            let answer = try await source.show(animeID)
            guard mine == generation else { return }
            page = answer
            state = .loaded
        } catch {
            guard mine == generation, error != .cancelled else { return }
            if case .notFound = error, page == nil {
                state = .notFound
            } else {
                state = .failed(Self.message(for: error))
            }
        }
    }

    /// `catalogErrorMessage`: 502 means both catalogues are down.
    static func message(for error: APIError) -> String {
        if case .server(status: 502, _) = error { return catalogueUnavailable }
        return loadError
    }

    /// Asks again every 15 s while an episode is on its way, then returns.
    /// Run it while the page is on screen, keyed on `isEpisodeMoving`.
    public func poll() async {
        while isEpisodeMoving, !Task.isCancelled {
            do { try await sleep(ShowEpisodeRules.pollInterval) } catch { return }
            guard !Task.isCancelled else { return }
            await refresh()
        }
    }

    public var isEpisodeMoving: Bool { ShowEpisodeRules.hasActiveEpisode(page) }

    // MARK: Menus (no request)

    public func open(_ menu: ListMenu) {
        guard writing == nil else { return }
        openMenu = menu
    }

    public func closeMenu() {
        openMenu = nil
    }

    // MARK: Writing: explicit picks only

    /// The user picked `choice` in the status control (nil: "Not on list").
    public func pickStatus(_ choice: ListStatus?) async {
        openMenu = nil
        await perform(ListRules.change(pickingStatus: choice, current: show?.list_status))
    }

    /// The user picked `choice` in the score control (nil: "Not rated").
    public func pickScore(_ choice: Int?) async {
        openMenu = nil
        await perform(ListRules.change(pickingScore: choice, entry: show?.list_entry))
    }

    private func perform(_ change: ListChange?) async {
        guard let change, writing == nil, page != nil else { return }
        writing = change
        writeError = nil
        do {
            let entry = try await source.write(change, animeID: animeID)
            settle(entry)
            // The show-page-only fields (`mal_sync`, dormant, waiting) are
            // the server's to compute: read the page again (a GET).
            await refresh()
        } catch {
            // Rollback: `show` is the latest answer again.
            writing = nil
            writeError = ListRules.errorMessage(error)
        }
    }

    /// The pick in flight, drawn over `show`: only the field it changes.
    private func apply(_ change: ListChange, to show: inout AnimeDetail) {
        switch change {
        case .remove:
            show.list_status = nil
            show.list_entry = nil
        case .status(let status):
            var entry = show.list_entry ?? ListEntryOut(anime_id: animeID, progress: 0, status: status, updated_at: now())
            entry.status = status
            show.list_entry = entry
            show.list_status = status
        case .score(let value):
            show.list_entry?.score = value.number
        }
    }

    /// The pick stuck: the answer replaces the entry (keeping the sync state
    /// the answer does not carry, as the web does), the pick is no longer in
    /// flight, and any read that was already on its way is ignored (the
    /// read `perform` starts next bumps the generation too; this one keeps
    /// the guard here should that read ever move).
    private func settle(_ entry: ListEntryOut?) {
        generation += 1
        writing = nil
        guard var show = page else { return }
        if var entry {
            entry.mal_sync = entry.mal_sync ?? show.list_entry?.mal_sync
            show.list_entry = entry
            show.list_status = entry.status
        } else {
            show.list_entry = nil
            show.list_status = nil
        }
        page = show
    }

    // MARK: Play (no request)

    /// A row's Play: the episode to open, or nil when the page already knows
    /// the server would refuse the fetch (the refusal is then shown on the
    /// row). Sends nothing.
    public func pressPlay(episodeID: Int) -> PlayerTarget? {
        guard let show, let episode = show.episodes?.first(where: { $0.id == episodeID }),
              let action = ShowEpisodeRules.rowAction(episode)
        else { return nil }
        if action == .fetchAndPlay, let refusal = ShowEpisodeRules.refusal(show, episode) {
            refused = (episodeID, Refusal(message: refusal.message, openDemands: openDemands(show, refusal)))
            return nil
        }
        refused = nil
        return target(show, episode)
    }

    /// The header's Play, the same way.
    public func pressHeroPlay() -> PlayerTarget? {
        guard let show, let episode = ShowEpisodeRules.playable(show.episodes ?? []) else { return nil }
        if episode.state != .ready, let refusal = ShowEpisodeRules.refusal(show, episode) {
            refused = (nil, Refusal(message: refusal.message, openDemands: openDemands(show, refusal)))
            return nil
        }
        refused = nil
        return target(show, episode)
    }

    private func target(_ show: AnimeDetail, _ episode: EpisodeOut) -> PlayerTarget {
        PlayerTarget(episodeID: episode.id, title: show.title.preferred, number: episode.number)
    }

    private func openDemands(_ show: AnimeDetail, _ refusal: DemandRefusal) -> [OpenDemand] {
        refusal.code == "demand_cap" ? (show.demand?.open ?? []) : []
    }

    // MARK: Derived

    /// What the view draws; nil until the first answer.
    public var sections: ShowSections? {
        guard let show else { return nil }
        let episodes = show.episodes ?? []
        let at = now()
        let offered = ShowEpisodeRules.playable(episodes)
        let rows = episodes.map { episode in
            let action = ShowEpisodeRules.rowAction(episode)
            return EpisodeRow(
                id: episode.id,
                number: episode.number,
                numberText: episode.number < 10 ? "0\(episode.number)" : String(episode.number),
                title: episode.title ?? "Episode \(episode.number)",
                spokenTitle: "\(episode.number). \(episode.title ?? "Episode \(episode.number)")",
                meta: ShowEpisodeRules.meta(episode, now: at, timeZone: timeZone, locale: locale),
                estimated: episode.air_at_estimated == true,
                state: ShowEpisodeRules.state(episode, now: at, timeZone: timeZone, locale: locale),
                demand: ShowEpisodeRules.demandChip(episode),
                problem: ShowEpisodeRules.problem(episode),
                watched: episode.watched == true,
                aired: episode.aired,
                action: action,
                player: action == nil ? nil : target(show, episode),
                blocked: action == .fetchAndPlay && ShowEpisodeRules.refusal(show, episode) != nil,
                primary: offered?.id == episode.id,
                art: ShowHeaderRules.rowArt(show, episode),
                refusal: refused?.episodeID == episode.id ? refused?.refusal : nil
            )
        }
        let entry = show.list_entry
        return ShowSections(
            title: show.title.preferred,
            altTitles: ShowHeaderRules.altTitles(show),
            eyebrow: ShowHeaderRules.eyebrow(show),
            genres: show.genres ?? [],
            rewatchBadge: ShowHeaderRules.rewatchBadge(show),
            rewatchNote: show.rewatch == nil ? nil : ShowHeaderRules.rewatchNote,
            meta: ShowHeaderRules.metaLine(show),
            synopsis: show.synopsis.flatMap { $0.isEmpty ? nil : $0 },
            poster: ShowHeaderRules.keyVisual(show),
            backdrop: ShowHeaderRules.backdrop(show),
            play: offered.map {
                PlayOffer(
                    episodeID: $0.id, number: $0.number, needsFetching: $0.state != .ready,
                    player: target(show, $0),
                    blocked: $0.state != .ready && ShowEpisodeRules.refusal(show, $0) != nil
                )
            },
            playRefusal: refused.flatMap { $0.episodeID == nil ? $0.refusal : nil },
            list: ListControls(
                status: show.list_status,
                showsScore: entry != nil,
                score: entry?.score,
                isWriting: writing != nil,
                error: writeError
            ),
            watchedLine: ShowHeaderRules.watchedLine(show),
            malSync: ShowHeaderRules.malSync(show),
            dormantNote: ShowHeaderRules.isDormant(show) ? ShowHeaderRules.dormantNote : nil,
            waitingNote: ShowHeaderRules.waitingNote(show),
            fallbackNotice: ShowHeaderRules.fallbackNotice(show),
            nextAiring: ShowHeaderRules.nextAiring(show, now: at, timeZone: timeZone, locale: locale),
            links: ShowHeaderRules.externalLinks(show).map { ExternalLink(label: $0.label, url: $0.url) },
            episodes: rows
        )
    }
}
