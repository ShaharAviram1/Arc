import ArcAPI
import ArcAuth
import ArcShared
import ArcTestSupport
import Foundation
import Synchronization
import Testing
@testable import ArcHome

// HomeModel against a stub server answering with JSON produced by the
// server's own response models (HomeFixtures). Also translated: Home.test.tsx
// describe('Home failures') (the page error and its retry) and
// schedule.test.ts describe('useHome') (the 30 s poll only while a bar moves).

let secret = "device-token-for-tests"

/// A wait that ends only when its task is cancelled: the coalescing window
/// that only the stream closing ends, so a test controls it without a clock.
@Sendable func parkUntilCancelled(_: Duration) async throws {
    final class Slot: Sendable {
        let continuation = Mutex<CheckedContinuation<Void, any Error>?>(nil)
        let cancelled = Mutex(false)
        func resume() {
            cancelled.withLock { $0 = true }
            continuation.withLock { $0.take() }?.resume(throwing: CancellationError())
        }
    }
    let slot = Slot()
    try await withTaskCancellationHandler {
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, any Error>) in
            slot.continuation.withLock { $0 = continuation }
            if slot.cancelled.withLock({ $0 }) { slot.resume() }
        }
    } onCancel: {
        slot.resume()
    }
}

/// A stub Arc server whose answers a test can change between calls.
final class HomeServer: Sendable {
    final class Table: Sendable {
        let replies: Mutex<[String: StubServer.Reply]>
        init(_ replies: [String: StubServer.Reply]) { self.replies = Mutex(replies) }
    }

    let table: Table
    let server: StubServer

    init(_ answers: [String: StubServer.Reply] = [:]) {
        let table = Table(HomeServer.defaults.merging(answers) { $1 })
        self.table = table
        server = StubServer { request, _ in
            let path = request.url?.path() ?? ""
            return table.replies.withLock { $0[path] } ?? StubServer.Reply.json(404, #"{"detail":"Not Found"}"#)
        }
    }

    static let defaults: [String: StubServer.Reply] = [
        "/api/home": .json(HomeFixtures.homePopulated),
        "/api/schedule": .json(HomeFixtures.schedule),
        "/api/recs": .json(HomeFixtures.recs),
        "/api/list": .json(HomeFixtures.list),
        "/api/health": .json(HomeFixtures.health),
        "/api/events": .init(status: 200, headers: ["Content-Type": "text/event-stream"], body: Data(": open\n\n".utf8)),
    ]

    func answer(_ path: String, _ reply: StubServer.Reply) {
        table.replies.withLock { $0[path] = reply }
    }

    func paths() -> [String] { server.requests.map { $0.request.url?.path() ?? "" } }
    func count(_ path: String) -> Int { paths().filter { $0 == path }.count }
}

@MainActor
func makeModel(
    _ server: HomeServer, credentials: (any CredentialProvider)? = nil, userID: Int = 7,
    reconnect: @escaping @Sendable (Int) -> Duration? = { _ in nil },
    sleep: @escaping HomeModel.Sleep = { _ in await Task.yield() },
    now: @escaping @Sendable () -> Date = { HomeFixtures.today }
) -> HomeModel {
    let client = APIClient(
        address: server.server.address,
        credentials: credentials ?? FakeCredentials(token: BearerToken(secret)),
        configuration: server.server.configuration()
    )
    let name = "arc.tests.\(UUID().uuidString)"
    let defaults = UserDefaults(suiteName: name)!
    defaults.removePersistentDomain(forName: name)
    return HomeModel(
        source: APIHomeSource(client: client),
        dismissals: FailureDismissals(defaults: defaults, userID: userID),
        now: now,
        sleep: sleep,
        reconnectDelay: reconnect
    )
}

@MainActor
@Suite("HomeModel")
struct HomeModelTests {
    @Test func loadsEverythingHomeReadsAndDerivesTheSections() async throws {
        let server = HomeServer()
        let model = makeModel(server)
        #expect(model.state == .loading)
        #expect(model.sections == nil)

        await model.refresh()

        #expect(model.state == .loaded)
        #expect(Set(server.paths()) == ["/api/home", "/api/schedule", "/api/recs", "/api/list", "/api/health"])
        let sections = try #require(model.sections)
        guard case .next(let next) = sections.hero else {
            Issue.record("expected the next-episode hero")
            return
        }
        #expect(next.map(\.anime.title.preferred) == [
            "Frieren: Beyond Journey's End", "Dandadan", "The Apothecary Diaries", "Orb: On the Movements of the Earth",
        ])
        #expect(sections.continueWatching.count == 2)
        #expect(sections.readyToWatch.count == 3)
        #expect(sections.fresh == [503])
        // Today is Saturday 26 Dec in the fixture's zone: tonight's Dandadan,
        // then the week ahead; Tuesday's watched slot has gone.
        #expect(sections.week.map(AiringRules.dayText) == ["Tonight", "Sunday", "Tuesday", "Thursday"])
        #expect(sections.week.map { AiringRules.chip($0, sections.holdings)?.text } == [
            "Airs Sat 20:00", "Ready", "Airs Tue 23:30", "Arriving",
        ])
        #expect(sections.arriving.count == 3)
        #expect(sections.arrivingCounts == ["2 of 3 on demand", "1 of 5 kept"])
        #expect(sections.behind.count == 1)
        #expect(sections.picksFromSeason)
        // The season (banner shows only, three of them) ahead of the run's picks.
        #expect(sections.picks.map(\.title.preferred) == [
            "Gachiakuta", "The Summer Hikaru Died", "Witch Watch", "Takopi's Original Sin", "Mob Psycho 100",
        ])
        #expect(sections.health == .ok(status: "ok", detail: "0.23.0 · prod"))
        #expect(sections.tmdbAttribution)
        #expect(sections.failures.isEmpty)
        #expect(sections.isEmpty == false)
    }

    @Test func everyRequestIsAGetWithTheBearerAndNoOrigin() async throws {
        let server = HomeServer(["/api/home": .json(HomeFixtures.homeFailures)])
        let model = makeModel(server)
        await model.refresh()
        await model.refreshHome()

        // Every tap Home offers: each item's route is a value to push, and
        // the taps that stay on the device send nothing.
        let sections = try #require(model.sections)
        var routes: [AppRoute] = []
        if case .next(let items) = sections.hero { routes += items.flatMap { [$0.player.route(.playPress), $0.showRoute] } }
        routes += (sections.continueWatching + sections.readyToWatch).map { $0.player.route(.playPress) }
        routes += sections.week.map { .show(animeID: $0.anime.id, title: $0.anime.title.preferred) }
        routes += sections.arriving.map { .show(animeID: $0.anime.id, title: $0.anime.title.preferred) }
        routes += sections.behind.map { .show(animeID: $0.anime.id, title: $0.anime.title.preferred) }
        routes += sections.picks.map { .show(animeID: $0.id, title: $0.title.preferred) }
        for failure in sections.failures {
            if case .show(let route) = FailureRules.link(failure) { routes.append(route) }
        }
        #expect(routes.count > 20)
        let before = server.server.requests.count
        model.expandFailures()
        model.dismissFailure(sections.failures[0].key)
        #expect(server.server.requests.count == before)

        for recorded in server.server.requests {
            #expect(recorded.request.httpMethod == "GET")
            #expect(recorded.header("Origin") == nil)
            #expect(recorded.body == nil || recorded.body?.isEmpty == true)
            let path = recorded.request.url?.path() ?? ""
            if path == "/api/health" {
                #expect(recorded.header("Authorization") == nil)
            } else {
                #expect(recorded.header("Authorization") == "Bearer \(secret)")
            }
        }
    }

    @Test func keepsTheLastGoodPageWhenARefreshFails() async throws {
        let server = HomeServer()
        let model = makeModel(server)
        await model.refresh()
        let before = try #require(model.page)

        server.answer("/api/home", .json(500, #"{"detail":"boom"}"#))
        await model.refresh()

        #expect(model.state == .failed("Could not load your home page."))
        #expect(model.page == before)
        #expect(model.sections != nil)

        // The retry asks for the page again and recovers.
        server.answer("/api/home", .json(HomeFixtures.homeEmpty))
        await model.refreshHome()
        #expect(model.state == .loaded)
        #expect(model.sections?.continueWatching.isEmpty == true)
    }

    @Test func reportsAFailureToBuildThePage() async {
        let server = HomeServer(["/api/home": .json(500, #"{"detail":"boom"}"#)])
        let model = makeModel(server)
        await model.refresh()
        #expect(model.state == .failed("Could not load your home page."))
        #expect(model.sections == nil)
        // The footer still says the API answered.
        #expect(model.health?.status == "ok")
    }

    @Test func saysTheCatalogueIsUnavailableOnA502() async {
        let server = HomeServer(["/api/home": .json(502, #"{"detail":"upstream"}"#)])
        let model = makeModel(server)
        await model.refreshHome()
        #expect(model.state == .failed("The catalogue is unavailable right now. Try again in a few minutes."))
    }

    @Test func saysUnreachableWhenHealthDoesNotAnswer() async throws {
        let server = HomeServer(["/api/health": .json(503, "{}")])
        let model = makeModel(server)
        await model.refresh()
        #expect(try #require(model.sections).health == .unreachable)
    }

    @Test func a401EndsTheSessionThroughTheCredentialStore() async throws {
        let server = HomeServer(["/api/home": .json(401, #"{"detail":"not authenticated"}"#)])
        let secrets = InMemorySecretStore()
        let store = CredentialStore(secrets: secrets)
        try await store.save(Credential(token: BearerToken(secret), userID: 7, expiresAt: .distantFuture))
        let model = makeModel(server, credentials: store)

        await model.refreshHome()

        #expect(model.state == .failed("Could not load your home page."))
        #expect(await store.credential() == nil)
        let reason: SignOutReason? = try await withTimeout(60) {
            for await reason in store.signOuts { return reason }
            return nil
        }
        #expect(reason == .sessionEnded)
    }

    @Test func showsTheEmptyPageForANewAccount() async throws {
        let server = HomeServer([
            "/api/home": .json(HomeFixtures.homeEmpty),
            "/api/schedule": .json(HomeFixtures.scheduleEmpty),
            "/api/recs": .json(HomeFixtures.recsEmpty),
            "/api/list": .json("[]"),
        ])
        let model = makeModel(server)
        await model.refresh()
        let sections = try #require(model.sections)
        #expect(sections.isEmpty)
        #expect(model.heroOrder == nil)
    }

    @Test func showsTheSeasonAsTheHeroWithNothingToWatchAndFreezesItsOrder() async throws {
        let server = HomeServer(["/api/home": .json(HomeFixtures.homeEmpty)])
        let model = makeModel(server)
        await model.refresh()
        guard case .season(let shows) = try #require(model.sections).hero else {
            Issue.record("expected the season hero")
            return
        }
        // Ranked by genre overlap then popularity; with three banner shows
        // the banner-less ones (the run's pick too) are left to the rail.
        #expect(shows.map(\.title.preferred) == ["Gachiakuta", "The Summer Hikaru Died", "Witch Watch"])
        #expect(!shows.contains { $0.list_status != nil })
        let order = model.heroOrder

        // A refresh with a different list does not reshuffle the hero.
        server.answer("/api/list", .json("[]"))
        await model.refresh()
        #expect(model.heroOrder == order)
        // With the season as the hero, Picked for you has only the rest of the run.
        #expect(model.sections?.picks.map(\.title.preferred) == ["Takopi's Original Sin", "Mob Psycho 100"])
    }

    @Test func foldsFailuresPastTheThirdAndRemembersADismissal() async throws {
        let server = HomeServer(["/api/home": .json(HomeFixtures.homeFailures)])
        let model = makeModel(server)
        await model.refresh()
        var sections = try #require(model.sections)
        #expect(sections.failures.count == 3)
        #expect(sections.foldedFailures == 1)

        model.expandFailures()
        sections = try #require(model.sections)
        #expect(sections.failures.count == 4)
        #expect(sections.foldedFailures == 0)

        let first = sections.failures[0].key
        model.dismissFailure(first)
        #expect(model.sections?.failures.map(\.key).contains(first) == false)

        // A fresh page keeps the dismissal (pruned only to what is still reported).
        await model.refreshHome()
        #expect(model.sections?.failures.count == 3)
    }

    @Test func pollsWhileABarMovesAndStopsWhenNothingDoes() async {
        let server = HomeServer()
        let model = makeModel(server)
        await model.refreshHome()
        #expect(model.isArrivalMoving)

        // The next answer has nothing moving: one more ask, then the poll ends.
        server.answer("/api/home", .json(HomeFixtures.homeEmpty))
        await model.poll()
        #expect(server.count("/api/home") == 2)
        #expect(model.isArrivalMoving == false)

        await model.poll()
        #expect(server.count("/api/home") == 2)
    }

    @Test func refreshesOnceForABurstOfEpisodeStateEvents() async {
        let events = [
            #"{"kind":"episode_state","anime_id":13,"episode_id":601,"state":"preparing"}"#,
            #"{"kind":"episode_state","anime_id":13,"episode_id":601,"state":"ready"}"#,
            #"{"kind":"art","anime_id":13}"#,
        ].map { "data: \($0)\n\n" }.joined()
        let server = HomeServer([
            "/api/events": .init(status: 200, headers: ["Content-Type": "text/event-stream"], body: Data((": open\n\n" + events).utf8)),
        ])
        // The window never closes by itself: both events land inside it, and
        // the one refresh goes out when the stream ends.
        let model = makeModel(server, sleep: parkUntilCancelled)
        await model.refreshHome()

        await model.live()

        #expect(server.count("/api/events") == 1)
        #expect(server.count("/api/home") == 2)
    }

    @Test func reopensTheStreamAfterItEndsAndCatchesUpOnce() async {
        let server = HomeServer()
        let attempts = Mutex(0)
        let model = makeModel(server) { attempt in
            attempts.withLock { $0 += 1 }
            return attempt == 0 ? .seconds(2) : nil
        }
        await model.live()
        #expect(server.count("/api/events") == 2)
        #expect(server.count("/api/home") == 1)
    }

    @Test func stopsListeningWhenTheSessionHasEnded() async {
        let server = HomeServer(["/api/events": .json(401, #"{"detail":"not authenticated"}"#)])
        let model = makeModel(server) { _ in .seconds(1) }
        await model.live()
        #expect(server.count("/api/events") == 1)
        #expect(server.count("/api/home") == 0)
    }

    // MARK: Becoming active (the iPad's double load at launch)

    /// The iPad's real run: the first load went out while the scene was not
    /// yet active, and the scene became active 7 s later. That activation
    /// must not load everything a second time.
    @Test func theFirstActivationAfterLaunchDoesNotRepeatTheLoad() async {
        let server = HomeServer()
        let clock = TestClock()
        let model = makeModel(server, now: clock.now)
        await model.activityChanged(from: .inactive, to: .inactive)
        await model.loadIfNeeded()
        clock.advance(7)
        await model.activityChanged(from: .inactive, to: .active)
        #expect(server.count("/api/home") == 1)
        #expect(server.count("/api/health") == 1)
    }

    @Test func aViewCreatedAgainDoesNotLoadAgain() async {
        let server = HomeServer()
        let model = makeModel(server)
        await model.loadIfNeeded()
        await model.loadIfNeeded()
        #expect(server.count("/api/home") == 1)
        #expect(server.count("/api/schedule") == 1)
    }

    @Test func aReturnFromTheBackgroundLoadsAgain() async {
        let server = HomeServer()
        let clock = TestClock()
        let model = makeModel(server, now: clock.now)
        await model.activityChanged(from: .active, to: .active)
        await model.loadIfNeeded()
        clock.advance(5)
        await model.activityChanged(from: .active, to: .inactive)
        await model.activityChanged(from: .inactive, to: .background)
        clock.advance(5)
        await model.activityChanged(from: .background, to: .inactive)
        await model.activityChanged(from: .inactive, to: .active)
        #expect(server.count("/api/home") == 2)
        #expect(Set(server.paths()) == ["/api/home", "/api/schedule", "/api/recs", "/api/list", "/api/health"])
    }

    @Test func aShortSpellInactiveDoesNotLoadAgainButALongOneDoes() async {
        let server = HomeServer()
        let clock = TestClock()
        let model = makeModel(server, now: clock.now)
        await model.activityChanged(from: .active, to: .active)
        await model.loadIfNeeded()
        await model.activityChanged(from: .active, to: .inactive)
        clock.advance(10)
        await model.activityChanged(from: .inactive, to: .active)
        #expect(server.count("/api/home") == 1)

        await model.activityChanged(from: .active, to: .inactive)
        clock.advance(HomeModel.activationFreshness)
        await model.activityChanged(from: .inactive, to: .active)
        #expect(server.count("/api/home") == 2)
    }

    @Test func aBackgroundBeforeTheAppWasEverInFrontDoesNotCount() async {
        let server = HomeServer()
        let clock = TestClock()
        let model = makeModel(server, now: clock.now)
        await model.activityChanged(from: .inactive, to: .inactive)
        await model.loadIfNeeded()
        clock.advance(1)
        await model.activityChanged(from: .inactive, to: .background)
        await model.activityChanged(from: .background, to: .active)
        #expect(server.count("/api/home") == 1)
    }

    @Test func activationDecisions() {
        let start = HomeFixtures.today
        let later = start.addingTimeInterval(5)
        // Nothing loaded yet: the first load does it.
        #expect(!HomeModel.refreshesOnActivation(loadStartedAt: nil, inFlight: false, backgroundedAt: nil, now: later))
        // A load on its way is not doubled, even after the background.
        #expect(!HomeModel.refreshesOnActivation(loadStartedAt: start, inFlight: true, backgroundedAt: later, now: later))
        #expect(HomeModel.refreshesOnActivation(loadStartedAt: start, inFlight: false, backgroundedAt: later, now: later))
        // A background before the last load began is already covered by it.
        #expect(!HomeModel.refreshesOnActivation(
            loadStartedAt: later, inFlight: false, backgroundedAt: start, now: later.addingTimeInterval(1)
        ))
        #expect(HomeModel.refreshesOnActivation(
            loadStartedAt: start, inFlight: false, backgroundedAt: nil,
            now: start.addingTimeInterval(HomeModel.activationFreshness)
        ))
    }

    /// Opening the event stream reads events; it does not itself load Home.
    @Test func openingTheStreamDoesNotByItselfRefresh() async {
        let server = HomeServer()
        let model = makeModel(server)
        await model.loadIfNeeded()
        await model.live()
        #expect(server.count("/api/events") == 1)
        #expect(server.count("/api/home") == 1)
    }
}

/// A clock a test moves by hand.
final class TestClock: Sendable {
    private let current = Mutex(HomeFixtures.today)
    var now: @Sendable () -> Date { { [self] in self.current.withLock { $0 } } }
    func advance(_ seconds: TimeInterval) { current.withLock { $0 = $0.addingTimeInterval(seconds) } }
}
