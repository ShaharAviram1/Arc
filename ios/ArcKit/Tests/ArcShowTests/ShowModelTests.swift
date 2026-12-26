import ArcAPI
import ArcAuth
import ArcShared
import ArcTestSupport
import Foundation
import Synchronization
import Testing
@testable import ArcShow

// ShowModel against a stub server answering with JSON produced by the
// server's own response models (ShowFixtures). Also translated:
// Show.test.tsx 'names the outage when both catalogue sources are down',
// 'offers a retry that asks for the show again', 'PUTs the chosen status',
// 'PUTs the chosen score', 'DELETEs the entry …', and
// ListStatusControl.test.tsx 'is disabled while the change is in flight'
// and 'shows an inline error when the server fails the change'.
//
// The write-safety cases (MAL non-negotiable, FR-N2) are the
// `WriteSafety` suite at the end.

let secret = "device-token-for-tests"
let showPath = "/api/anime/13"
let listPath = "/api/list/13"

/// A stub Arc server whose answers a test can change between calls, keyed
/// "METHOD /path".
final class ShowServer: Sendable {
    final class Table: Sendable {
        let replies: Mutex<[String: StubServer.Reply]>
        let gets = Mutex(0)
        init(_ replies: [String: StubServer.Reply]) { self.replies = Mutex(replies) }
    }

    /// Holds the `get`-th GET (counted from 1) at `gate`, then answers it
    /// with `reply`, whatever the table says by then: a read that was
    /// already on its way.
    struct Hold: Sendable {
        let get: Int
        let gate: Gate
        let reply: StubServer.Reply
    }

    let table: Table
    let server: StubServer

    /// - Parameter gate: holds every write (PUT, DELETE) until opened.
    init(_ answers: [String: StubServer.Reply] = [:], gate: Gate? = nil, hold: Hold? = nil) {
        let table = Table(ShowServer.defaults.merging(answers) { $1 })
        self.table = table
        server = StubServer { request, _ in
            let key = "\(request.httpMethod ?? "") \(request.url?.path() ?? "")"
            if key.hasPrefix("PUT") || key.hasPrefix("DELETE") { gate?.pass() }
            if key.hasPrefix("GET"), let hold {
                let count = table.gets.withLock { $0 += 1; return $0 }
                if count == hold.get {
                    hold.gate.pass()
                    return hold.reply
                }
            }
            return table.replies.withLock { $0[key] } ?? StubServer.Reply.json(404, #"{"detail":"Not Found"}"#)
        }
    }

    static let defaults: [String: StubServer.Reply] = [
        "GET \(showPath)": .json(ShowFixtures.airing),
        "PUT \(listPath)": .json(ShowFixtures.listEntryPut),
        "DELETE \(listPath)": .noContent,
    ]

    func answer(_ key: String, _ reply: StubServer.Reply) {
        table.replies.withLock { $0[key] = reply }
    }

    var requests: [StubServer.Recorded] { server.requests }
    func keys() -> [String] { requests.map { "\($0.request.httpMethod ?? "") \($0.request.url?.path() ?? "")" } }
    func count(_ key: String) -> Int { keys().filter { $0 == key }.count }
    var writes: [StubServer.Recorded] { requests.filter { $0.request.httpMethod != "GET" } }
    func body(_ recorded: StubServer.Recorded) -> String? { recorded.body.map { String(decoding: $0, as: UTF8.self) } }
}

@MainActor
func makeModel(
    _ server: ShowServer, credentials: (any CredentialProvider)? = nil,
    sleep: @escaping ShowModel.Sleep = { _ in await Task.yield() }
) -> ShowModel {
    let client = APIClient(
        address: server.server.address,
        credentials: credentials ?? FakeCredentials(token: BearerToken(secret)),
        configuration: server.server.configuration()
    )
    return ShowModel(
        animeID: 13, title: "Dandadan", source: APIShowSource(client: client),
        now: { ShowFixtures.today }, timeZone: TimeZone(identifier: "UTC")!, locale: Locale(identifier: "en_GB"),
        sleep: sleep
    )
}

@MainActor
@Suite("ShowModel")
struct ShowModelTests {
    @Test func loadsTheShowAndDerivesThePage() async throws {
        let server = ShowServer()
        let model = makeModel(server)
        #expect(model.state == .loading)
        #expect(model.sections == nil)

        await model.refresh()

        #expect(model.state == .loaded)
        #expect(server.keys() == ["GET \(showPath)"])
        #expect(server.requests[0].header("Authorization") == "Bearer \(secret)")
        let sections = try #require(model.sections)
        #expect(sections.title == "Dandadan")
        #expect(sections.meta == "Science SARU · Fall 2026 · 12 episodes · 4 watched")
        #expect(sections.play?.label == "Play episode 5")
        #expect(sections.list == ListControls(status: .watching, showsScore: true, score: 8, isWriting: false, error: nil))
        #expect(sections.watchedLine == "Watched 4 / 12")
        #expect(sections.malSync == .synced)
        #expect(sections.episodes.map(\.state.label) == [
            "Ready to play", "Ready to play", "Ready to play", "Ready to play", "Ready to play",
            "Downloading 42%", "Preparing 65%", "Searching · 6 forms, 0 results · next try 15:10",
            "Not fetched", "Not fetched", "Airs tonight", "Not yet aired",
        ])
        #expect(sections.episodes.map(\.state.tone) == [
            .watched, .watched, .watched, .watched, .ready, .arriving, .arriving, .soon, .soon, .soon, .airing, .soon,
        ])
        #expect(sections.episodes[7].demand == ShowChip(.demand, "Fetching on request"))
        #expect(sections.episodes.map(\.action) == [
            .play, .play, .play, .play, .play, .fetchAndPlay, .fetchAndPlay, .fetchAndPlay, .fetchAndPlay, .fetchAndPlay, nil, nil,
        ])
        #expect(sections.episodes.filter(\.primary).map(\.number) == [5])
        #expect(sections.nextAiring?.hasPrefix("Next episode: 11 airs Sat") == true)
    }

    @Test func showsAFinishedShowInARewatchPass() async throws {
        let server = ShowServer(["GET \(showPath)": .json(ShowFixtures.rewatch)])
        let model = makeModel(server)
        await model.refresh()
        let sections = try #require(model.sections)
        #expect(sections.rewatchBadge == "Rewatching · ep 3 / 28")
        #expect(sections.rewatchNote == "Your list and MyAnimeList are left as they are.")
        #expect(sections.play?.label == "Play episode 4")
        #expect(sections.list.status == .completed)
        #expect(sections.watchedLine == "Watched 28 / 28")
    }

    @Test func keepsTheLastGoodShowWhenARefreshFails() async throws {
        let server = ShowServer()
        let model = makeModel(server)
        await model.refresh()
        let before = try #require(model.page)

        server.answer("GET \(showPath)", .json(500, #"{"detail":"boom"}"#))
        await model.refresh()

        #expect(model.state == .failed("Could not load this show."))
        #expect(model.page == before)
        #expect(model.sections != nil)

        // 'offers a retry that asks for the show again'
        server.answer("GET \(showPath)", .json(ShowFixtures.airing))
        await model.refresh()
        #expect(model.state == .loaded)
        #expect(server.count("GET \(showPath)") == 3)
    }

    @Test func namesTheOutageWhenBothCatalogueSourcesAreDown() async {
        let server = ShowServer(["GET \(showPath)": .json(502, #"{"detail":"catalogue is unavailable"}"#)])
        let model = makeModel(server)
        await model.refresh()
        #expect(model.state == .failed("The catalogue is unavailable right now. Try again in a few minutes."))
        #expect(model.sections == nil)
    }

    @Test func showsNotFoundForAnUnknownId() async {
        let server = ShowServer(["GET \(showPath)": .json(404, #"{"detail":"anime not found"}"#)])
        let model = makeModel(server)
        await model.refresh()
        #expect(model.state == .notFound)
    }

    @Test func a401EndsTheSessionThroughTheCredentialStore() async throws {
        let server = ShowServer(["GET \(showPath)": .json(401, #"{"detail":"not authenticated"}"#)])
        let store = CredentialStore(secrets: InMemorySecretStore())
        try await store.save(Credential(token: BearerToken(secret), userID: 7, expiresAt: .distantFuture))
        let model = makeModel(server, credentials: store)

        await model.refresh()

        #expect(model.state == .failed("Could not load this show."))
        #expect(await store.credential() == nil)
        let reason: SignOutReason? = try await withTimeout(60) {
            for await reason in store.signOuts { return reason }
            return nil
        }
        #expect(reason == .sessionEnded)
    }

    @Test func pollsWhileAnEpisodeMovesAndStopsWhenNothingDoes() async {
        let server = ShowServer()
        let naps = Mutex(0)
        let model = makeModel(server) { _ in
            // Two naps, then the page has settled.
            let count = naps.withLock { $0 += 1; return $0 }
            if count == 2 { server.answer("GET \(showPath)", .json(ShowFixtures.rewatch)) }
            await Task.yield()
        }
        await model.refresh()
        #expect(model.isEpisodeMoving)
        await model.poll()
        #expect(!model.isEpisodeMoving)
        #expect(server.count("GET \(showPath)") == 3)
        #expect(server.writes.isEmpty)
    }

    @Test func aStatusPickPutsTheStatusThenReadsTheShowAgain() async throws {
        let server = ShowServer()
        let model = makeModel(server)
        await model.refresh()

        await model.pickStatus(.on_hold)

        #expect(server.keys() == ["GET \(showPath)", "PUT \(listPath)", "GET \(showPath)"])
        let put = try #require(server.writes.first)
        #expect(server.body(put) == #"{"status":"on_hold"}"#)
        #expect(put.header("Content-Type") == "application/json")
        #expect(put.header("Origin") == server.server.address.origin)
        #expect(put.header("Authorization") == "Bearer \(secret)")
        #expect(model.writing == nil)
        #expect(model.writeError == nil)
    }
}

// MARK: Write safety (MAL non-negotiable; spec FR-N2)

@MainActor
@Suite("ShowModel write safety")
struct WriteSafetyTests {
    /// (a) Loading, refreshing (pull and foreground both call `refresh`),
    /// building every tap's route, and opening and closing both menus
    /// without picking send only GETs. (e) Play sends nothing.
    @Test func nothingButAPickWrites() async throws {
        let server = ShowServer()
        let model = makeModel(server)
        await model.refresh()
        await model.refresh()
        await model.refresh()

        let sections = try #require(model.sections)
        var routes: [AppRoute] = []
        for row in sections.episodes {
            if let target = model.pressPlay(episodeID: row.id) { routes.append(target.route(.playPress)) }
        }
        if let target = model.pressHeroPlay() { routes.append(target.route(.playPress)) }
        #expect(routes.count == 11)
        model.open(.status)
        #expect(model.openMenu == .status)
        model.closeMenu()
        model.open(.score)
        model.closeMenu()
        #expect(model.openMenu == nil)

        #expect(server.keys() == Array(repeating: "GET \(showPath)", count: 3))
        for recorded in server.requests {
            #expect(recorded.request.httpMethod == "GET")
            #expect(recorded.header("Origin") == nil)
            #expect(recorded.body == nil || recorded.body?.isEmpty == true)
        }
    }

    /// (b) Each explicit pick: exactly one write with exactly the changed
    /// field, then a read.
    @Test func eachPickSendsExactlyOneWriteWithExactlyTheChangedField() async throws {
        let cases: [(String, (ShowModel) async -> Void, String, String?)] = [
            ("status", { await $0.pickStatus(.completed) }, "PUT \(listPath)", #"{"status":"completed"}"#),
            ("score", { await $0.pickScore(7) }, "PUT \(listPath)", #"{"score":7}"#),
            ("clear score", { await $0.pickScore(nil) }, "PUT \(listPath)", #"{"score":null}"#),
            ("remove", { await $0.pickStatus(nil) }, "DELETE \(listPath)", nil),
        ]
        for (name, pick, key, body) in cases {
            let server = ShowServer()
            let model = makeModel(server)
            await model.refresh()

            await pick(model)

            #expect(server.writes.count == 1, "\(name)")
            let write = try #require(server.writes.first)
            #expect("\(write.request.httpMethod ?? "") \(write.request.url?.path() ?? "")" == key, "\(name)")
            #expect(server.body(write) == body || (body == nil && server.body(write) == ""), "\(name)")
            #expect(write.header("Origin") == server.server.address.origin, "\(name)")
            #expect(server.keys().last == "GET \(showPath)", "\(name)")
        }
    }

    @Test func aPickOnAShowNotOnTheListAddsItWithTheStatusOnly() async throws {
        let server = ShowServer(["GET \(showPath)": .json(Self.offList())])
        let model = makeModel(server)
        await model.refresh()
        #expect(model.sections?.list.showsScore == false)

        await model.pickStatus(.planned)

        #expect(server.writes.count == 1)
        #expect(server.body(try #require(server.writes.first)) == #"{"status":"planned"}"#)
    }

    /// (c) The value already set, "Not on list" off the list, and a score
    /// with no entry send nothing.
    @Test func pickingTheValueAlreadySetSendsNothing() async {
        let server = ShowServer()
        let model = makeModel(server)
        await model.refresh()
        await model.pickStatus(.watching)
        await model.pickScore(8)
        #expect(server.writes.isEmpty)

        let off = ShowServer(["GET \(showPath)": .json(Self.offList())])
        let offModel = makeModel(off)
        await offModel.refresh()
        await offModel.pickStatus(nil)
        await offModel.pickScore(5)
        #expect(off.writes.isEmpty)
    }

    /// (d) A failed PUT rolls back, says why, and is not retried — not by
    /// itself, and not by a later refresh.
    @Test func aFailedPickRollsBackAndIsNotRetried() async throws {
        let server = ShowServer(["PUT \(listPath)": .json(500, #"{"detail":"boom"}"#)])
        let model = makeModel(server)
        await model.refresh()

        await model.pickStatus(.dropped)

        #expect(model.show?.list_status == .watching)
        #expect(model.sections?.list.status == .watching)
        #expect(model.sections?.list.error == "Could not save that change. Try again.")
        #expect(model.sections?.list.isWriting == false)

        await model.refresh()
        #expect(server.writes.count == 1)
        #expect(server.keys() == ["GET \(showPath)", "PUT \(listPath)", "GET \(showPath)"])
    }

    @Test func aFailedRemovalPutsTheEntryBack() async {
        let server = ShowServer(["DELETE \(listPath)": .json(404, #"{"detail":"not on your list"}"#)])
        let model = makeModel(server)
        await model.refresh()

        await model.pickStatus(nil)

        #expect(model.sections?.list.status == .watching)
        #expect(model.sections?.list.score == 8)
        #expect(model.sections?.list.error == "Not on your list.")
        #expect(server.writes.count == 1)
    }

    /// While a pick is in flight it is shown, the controls are disabled, and
    /// a second pick or a menu sends and opens nothing.
    @Test func isOptimisticAndDisabledWhileThePickIsInFlight() async throws {
        let gate = Gate()
        let server = ShowServer(gate: gate)
        let model = makeModel(server)
        await model.refresh()

        let first = Task { await model.pickStatus(.on_hold) }
        try await gate.arrived()

        #expect(model.sections?.list.status == .on_hold)
        #expect(model.sections?.list.isWriting == true)
        await model.pickStatus(.dropped)
        await model.pickScore(3)
        model.open(.status)
        #expect(model.openMenu == nil)

        gate.open()
        await first.value

        #expect(server.writes.count == 1)
        #expect(server.body(try #require(server.writes.first)) == #"{"status":"on_hold"}"#)
        #expect(model.sections?.list.isWriting == false)
    }

    /// After a pick lands, the page is read again and shows the server's
    /// entry (and its sync state).
    @Test func theReadAfterAPickShowsTheServersEntry() async throws {
        let gate = Gate()
        let server = ShowServer(gate: gate)
        let model = makeModel(server)
        await model.refresh()

        let pick = Task { await model.pickStatus(.on_hold) }
        try await gate.arrived()
        // The server now answers with the changed entry.
        server.answer("GET \(showPath)", .json(ShowFixtures.airing.replacingOccurrences(
            of: #""list_status":"watching""#, with: #""list_status":"on_hold""#)))
        gate.open()
        await pick.value

        #expect(model.sections?.list.status == .on_hold)
        #expect(model.state == .loaded)
    }

    /// The airing fixture, not on the list.
    static func offList() -> String {
        let data = Data(ShowFixtures.airing.utf8)
        var object = (try? JSONSerialization.jsonObject(with: data) as? [String: Any]) ?? [:]
        object["list_entry"] = NSNull()
        object["list_status"] = NSNull()
        let out = (try? JSONSerialization.data(withJSONObject: object)) ?? Data()
        return String(decoding: out, as: UTF8.self)
    }
}
