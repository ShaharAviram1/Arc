import ArcAPI
import ArcShared
import Foundation
import Observation

/// Everything the Home view draws, derived from the last answers by the
/// web's rules (client/src/pages/Home.tsx), in the web's order.
public struct HomeSections: Sendable {
    public enum Hero: Sendable {
        /// The viewer's next episode and up to three more for the strip.
        case next([EpisodeItem])
        /// Nothing to watch: the season's recommendations, one at a time.
        case season([AnimeSummary])
        /// No hero: the page starts with its title.
        case none
    }

    public enum HealthLine: Sendable, Hashable {
        case checking
        case unreachable
        case ok(status: String, detail: String)
    }

    /// The failure rows not dismissed, after the fold unless expanded.
    public var failures: [FailureEntry]
    /// How many rows the fold hides.
    public var foldedFailures: Int
    public var hero: Hero
    public var continueWatching: [EpisodeItem]
    public var readyToWatch: [EpisodeItem]
    /// Episode ids that aired this week (a Ready card's "E7 new").
    public var fresh: Set<Int>
    public var week: [Appointment]
    public var holdings: Holdings
    public var arriving: [ArrivingEntry]
    public var arrivingCounts: [String]
    public var behind: [BehindEntry]
    public var picks: [AnimeSummary]
    public var picksFromSeason: Bool
    public var health: HealthLine
    public var tmdbAttribution: Bool

    /// Every block below the hero is empty and there is no hero: the page
    /// shows its empty state.
    public var isEmpty: Bool {
        if case .none = hero {
            return continueWatching.isEmpty && readyToWatch.isEmpty && week.isEmpty && arriving.isEmpty
                && behind.isEmpty && picks.isEmpty
        }
        return false
    }

    public static let tmdbAttributionText = "This product uses the TMDB API but is not endorsed or certified by TMDB."
}

/// Home's state (spec FR-W1, FR-N2): loads what the web Home loads, keeps it
/// current the way the web Home does (refresh on return to the foreground,
/// on episode-state events, and every 30 s while a download moves), and keeps
/// the last good page when a refresh fails.
///
/// **It never writes.** Every request it makes is a GET; tapping anything on
/// Home pushes an `AppRoute` and nothing else. Dismissing a failure row is
/// remembered on this device only.
@MainActor
@Observable
public final class HomeModel {
    public enum State: Sendable, Equatable {
        case loading
        case loaded
        /// The page could not be loaded; if an earlier one was, it is still
        /// shown (`page` is kept).
        case failed(String)
    }

    public typealias Sleep = @Sendable (Duration) async throws -> Void

    public private(set) var state: State = .loading
    /// The last good `/api/home` answer.
    public private(set) var page: HomePage?
    public private(set) var schedule: SchedulePage?
    public private(set) var recs: RecsIndex?
    public private(set) var list: [ListRow] = []
    public private(set) var health: Health?
    public private(set) var healthFailed = false
    /// Whether the schedule, recs and list calls have each answered once
    /// (either way): the season line-up waits for all three.
    public private(set) var heroInputsAnswered = false
    /// The season hero's line-up, frozen the first time it is non-empty.
    public private(set) var heroOrder: [Int]?
    public private(set) var dismissed: Set<String> = []
    public private(set) var failuresExpanded = false
    public private(set) var isRefreshing = false

    @ObservationIgnored private let source: any HomeSource
    @ObservationIgnored private let dismissals: FailureDismissals
    @ObservationIgnored private let now: @Sendable () -> Date
    @ObservationIgnored private let sleep: Sleep
    @ObservationIgnored private let reconnectDelay: @Sendable (Int) -> Duration?
    @ObservationIgnored private var homeGeneration = 0
    @ObservationIgnored private var answered: Set<String> = []
    @ObservationIgnored private var flushPending = false
    @ObservationIgnored private var listenerCancelled = false

    /// How long events collect before one refresh goes out (the web's 300 ms).
    public static let coalesce: Duration = .milliseconds(300)
    static let homeError = "Could not load your home page."
    static let catalogueUnavailable = "The catalogue is unavailable right now. Try again in a few minutes."

    /// Reconnect after 2, 5, 15 and 30 s, then every 60 s.
    public static let defaultReconnectDelay: @Sendable (Int) -> Duration? = { attempt in
        let steps: [Duration] = [.seconds(2), .seconds(5), .seconds(15), .seconds(30)]
        return attempt < steps.count ? steps[attempt] : .seconds(60)
    }

    public init(
        source: any HomeSource,
        dismissals: FailureDismissals,
        now: @escaping @Sendable () -> Date = { Date() },
        sleep: @escaping Sleep = { try await Task.sleep(for: $0) },
        reconnectDelay: @escaping @Sendable (Int) -> Duration? = HomeModel.defaultReconnectDelay
    ) {
        self.source = source
        self.dismissals = dismissals
        self.now = now
        self.sleep = sleep
        self.reconnectDelay = reconnectDelay
    }

    // MARK: Loading

    /// The app's foreground state, as the view sees it (SwiftUI's
    /// `ScenePhase`, without importing SwiftUI here).
    public enum Activity: Sendable, Equatable {
        case active, inactive, background
    }

    /// When the last full load (`refresh`) started; nil until the first.
    @ObservationIgnored private var loadStartedAt: Date?
    /// When the app last went to the background after having been in front.
    @ObservationIgnored private var backgroundedAt: Date?
    @ObservationIgnored private var hasBeenActive = false

    /// Without a real trip to the background, becoming active refreshes only
    /// a page loaded at least this long ago.
    public static let activationFreshness: TimeInterval = 60

    /// Home's first load: once per model, however often the view that shows
    /// it is created again (the iPad's adaptable sidebar re-creates its tabs).
    public func loadIfNeeded() async {
        guard loadStartedAt == nil else { return }
        await refresh()
    }

    /// Tells the model the app's foreground state changed; call it with the
    /// state the view starts in too (`old == new`). Becoming active refreshes
    /// only when `refreshesOnActivation` says the page may be out of date, so
    /// the first activation after launch does not repeat the load the launch
    /// has just made. Only a trip to the background after the app has been
    /// in front counts as one (a launch can pass through the background).
    public func activityChanged(from old: Activity, to new: Activity) async {
        switch new {
        case .background:
            if hasBeenActive { backgroundedAt = now() }
        case .active:
            hasBeenActive = true
            guard old != .active else { return }
            if Self.refreshesOnActivation(
                loadStartedAt: loadStartedAt, inFlight: isRefreshing, backgroundedAt: backgroundedAt, now: now()
            ) {
                await refresh()
            }
        case .inactive:
            break
        }
    }

    /// Whether becoming active should load Home again: not before the first
    /// load or while a load is on its way; yes after a real trip to the
    /// background since the last load began; otherwise only once the last
    /// load is `activationFreshness` old (a long spell inactive).
    public static func refreshesOnActivation(
        loadStartedAt: Date?, inFlight: Bool, backgroundedAt: Date?, now: Date
    ) -> Bool {
        guard let started = loadStartedAt, !inFlight else { return false }
        if let backgroundedAt, backgroundedAt >= started { return true }
        return now.timeIntervalSince(started) >= activationFreshness
    }

    /// Loads (or reloads) everything Home reads, at once. Pull to refresh and
    /// a return to the foreground call this too.
    public func refresh() async {
        loadStartedAt = now()
        isRefreshing = true
        defer { isRefreshing = false }
        async let home: Void = refreshHome()
        async let schedule: Void = loadSchedule()
        async let recs: Void = loadRecs()
        async let list: Void = loadList()
        async let health: Void = loadHealth()
        _ = await (home, schedule, recs, list, health)
    }

    /// Asks for `/api/home` again (an event, the arriving poll, a retry).
    /// A failure keeps the last good page.
    public func refreshHome() async {
        homeGeneration += 1
        let generation = homeGeneration
        if page == nil { state = .loading }
        do {
            let answer = try await source.home()
            guard generation == homeGeneration else { return }
            page = answer
            state = .loaded
            dismissed = dismissals.prune(live: (answer.failures ?? []).map(\.key))
        } catch {
            guard generation == homeGeneration, error != .cancelled else { return }
            state = .failed(Self.message(for: error))
        }
    }

    private func loadSchedule() async {
        if let answer = try? await source.schedule() { schedule = answer }
        markAnswered("schedule")
    }

    private func loadRecs() async {
        if let answer = try? await source.recs() { recs = answer }
        markAnswered("recs")
    }

    private func loadList() async {
        if let answer = try? await source.list() { list = answer }
        markAnswered("list")
    }

    private func loadHealth() async {
        do {
            health = try await source.health()
            healthFailed = false
        } catch {
            if error != .cancelled { healthFailed = true }
        }
    }

    private func markAnswered(_ input: String) {
        answered.insert(input)
        heroInputsAnswered = answered.isSuperset(of: ["schedule", "recs", "list"])
        freezeHeroOrder()
    }

    /// The season line-up is worked out once, when its three inputs have
    /// answered and it is not empty: a set rebuilt on every refresh would
    /// reshuffle under the viewer's thumb.
    private func freezeHeroOrder() {
        guard heroOrder == nil, heroInputsAnswered else { return }
        let candidates = SeasonPicks.seasonRecommendations(schedule: schedule, recs: recs, list: list)
        if !candidates.isEmpty { heroOrder = candidates.map(\.id) }
    }

    /// The sentence for a failed load (`catalogErrorMessage`).
    static func message(for error: APIError) -> String {
        if case .server(status: 502, _) = error { return catalogueUnavailable }
        return homeError
    }

    // MARK: Live

    /// True while a bar on the Arriving now panel is moving.
    public var isArrivalMoving: Bool { ArrivingRules.hasMovingArrival(page) }

    /// Asks for Home again every 30 s for as long as a download or prepare
    /// step is moving, then returns. Run it while Home is on screen, keyed on
    /// `isArrivalMoving` so it restarts when that turns true again.
    public func poll() async {
        while isArrivalMoving, !Task.isCancelled {
            do { try await sleep(ArrivingRules.refreshInterval) } catch { return }
            guard !Task.isCancelled else { return }
            await refreshHome()
        }
    }

    /// Listens to the server's events while Home is on screen: each
    /// episode-state event makes Home stale, and a burst collects for 300 ms
    /// before one refresh. When the stream ends it is opened again after a
    /// delay, with one refresh to catch up, until the calling task is
    /// cancelled or the session has ended.
    ///
    /// Owned by the Home view for now; which part of the app owns one shared
    /// stream (and its reconnection) is still to be decided.
    public func live() async {
        var attempt = 0
        while !Task.isCancelled {
            let (heard, ended) = await listenOnce()
            if Task.isCancelled || ended == .unauthorized { return }
            if heard { attempt = 0 }
            guard let delay = reconnectDelay(attempt) else { return }
            attempt += 1
            do { try await sleep(delay) } catch { return }
            guard !Task.isCancelled else { return }
            await refreshHome()
        }
    }

    /// One stream, to its end. Returns whether anything arrived and how it
    /// ended (nil: closed by the server).
    private func listenOnce() async -> (heard: Bool, ended: APIError?) {
        var heard = false
        var ended: APIError?
        // Each flush waits out the coalescing window in a nap of its own, so
        // the stream closing can end the wait without cancelling the refresh.
        var naps: [Task<Void, Never>] = []
        var flushes: [Task<Void, Never>] = []
        do {
            for try await message in source.events() {
                heard = true
                guard case .event(let event) = message, HomeEvents.makesHomeStale(event) else { continue }
                guard !flushPending else { continue }
                flushPending = true
                let sleep = self.sleep
                let nap = Task<Void, Never> { try? await sleep(Self.coalesce) }
                naps.append(nap)
                flushes.append(Task { [weak self] in
                    await nap.value
                    guard let self else { return }
                    self.flushPending = false
                    guard !self.listenerCancelled else { return }
                    await self.refreshHome()
                })
            }
        } catch {
            ended = (error as? APIError) ?? .transport(.unknown)
        }
        // What was collected goes out now that the stream has closed (the
        // web flushes on close too); a cancelled listener (Home left the
        // screen) drops it.
        let cancelled = Task.isCancelled
        listenerCancelled = cancelled
        naps.forEach { $0.cancel() }
        for flush in flushes { await flush.value }
        listenerCancelled = false
        if cancelled { flushPending = false }
        return (heard, ended)
    }

    // MARK: Taps that stay on this device

    /// Puts a failure row away on this device (no request).
    public func dismissFailure(_ key: String) {
        dismissals.remember(key)
        dismissed.insert(key)
    }

    /// Opens the "+N more" fold (no request).
    public func expandFailures() {
        failuresExpanded = true
    }

    // MARK: Derived

    /// What the view draws; nil until the first page has arrived.
    public var sections: HomeSections? {
        guard let page else { return nil }

        let started = EpisodeRules.continueWatching(page)
        let ready = EpisodeRules.readyToWatch(page)
        let nextItems = HeroRules.nextItems(started: started, ready: ready)

        let pool = SeasonPicks.heroPool(schedule: schedule, recs: recs)
        let seasonItems = (heroOrder ?? []).compactMap { pool[$0] }
        let seasonIsHero = nextItems.isEmpty && !seasonItems.isEmpty

        let hero: HomeSections.Hero =
            !nextItems.isEmpty ? .next(nextItems) : seasonIsHero ? .season(seasonItems) : .none

        let picks = heroInputsAnswered
            ? SeasonPicks.pickedForYou(season: seasonItems, picks: (recs?.run?.picks ?? []).map(\.anime), seasonIsHero: seasonIsHero)
            : (shows: [], fromSeason: false)

        let rows = (page.failures ?? []).filter { !dismissed.contains($0.key) }
        let shownFailures = failuresExpanded ? rows : Array(rows.prefix(FailureRules.shownBeforeFold))

        let healthLine: HomeSections.HealthLine
        if let health {
            healthLine = .ok(status: health.status, detail: "\(health.version) · \(health.env)")
        } else {
            healthLine = healthFailed ? .unreachable : .checking
        }

        return HomeSections(
            failures: shownFailures,
            foldedFailures: rows.count - shownFailures.count,
            hero: hero,
            continueWatching: started,
            readyToWatch: ready,
            fresh: Set((page.new_this_week ?? []).map(\.episode.id)),
            week: schedule.map { AiringRules.appointments($0, timeZone: $0.timezone, now: now()) } ?? [],
            holdings: AiringRules.holdings(page),
            arriving: page.arriving ?? [],
            arrivingCounts: ArrivingRules.counts(demand: page.demand, keep: page.keep),
            behind: page.behind ?? [],
            picks: picks.shows,
            picksFromSeason: picks.fromSeason,
            health: healthLine,
            tmdbAttribution: health?.tmdb_enabled == true
        )
    }
}
