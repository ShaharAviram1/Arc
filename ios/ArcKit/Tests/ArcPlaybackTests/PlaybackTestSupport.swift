import ArcAPI
import ArcAuth
import ArcTestSupport
import Foundation
import Synchronization
@testable import ArcPlayback

// Test doubles for the player: a manual clock (no test sleeps), a fake
// engine the test drives, and a stub Arc server answering with fixtures the
// server's own models produced (PlaybackFixtures).

/// A clock that moves only when the test says so; due timers fire in order.
@MainActor
final class ManualClock: PlaybackClock {
    private(set) var now: Double = 0
    private var timers: [Timer] = []
    private var nextID = 0

    final class Timer: ScheduledAction {
        let id: Int
        let due: Double
        let action: @MainActor () -> Void
        var cancelled = false

        init(id: Int, due: Double, action: @escaping @MainActor () -> Void) {
            self.id = id
            self.due = due
            self.action = action
        }

        func cancel() { cancelled = true }
    }

    func schedule(after seconds: Double, _ action: @escaping @MainActor () -> Void) -> any ScheduledAction {
        nextID += 1
        let timer = Timer(id: nextID, due: now + seconds, action: action)
        timers.append(timer)
        return timer
    }

    /// Moves time on by `seconds`, firing every timer that falls due on the
    /// way (including ones scheduled by a timer that fired).
    func advance(by seconds: Double) {
        let end = now + seconds
        while let next = timers.filter({ !$0.cancelled && $0.due <= end }).min(by: { ($0.due, $0.id) < ($1.due, $1.id) }) {
            timers.removeAll { $0 === next }
            now = next.due
            next.action()
        }
        timers.removeAll { $0.cancelled }
        now = end
    }

    var pending: Int { timers.filter { !$0.cancelled }.count }
}

/// An engine the test drives. `play`, `pause` and `seek` answer at once with
/// the event a real player would send; time moves only through `tick`.
@MainActor
final class FakeEngine: PlaybackEngine {
    var onEvent: (@MainActor (EngineEvent) -> Void)?
    private(set) var loaded: [PlayerStream] = []
    private(set) var calls: [String] = []
    private(set) var unloaded = 0
    var currentTime: Double = 0
    var duration: Double = .nan
    var seekableEnds: [Double] = []
    private(set) var playing = false
    /// Autoplay refused: `play` starts nothing.
    var refusesPlay = false

    func load(_ stream: PlayerStream) {
        loaded.append(stream)
        calls.append("load")
        playing = false
    }

    func play() {
        calls.append("play")
        guard !playing, !refusesPlay else { return }
        playing = true
        onEvent?(.playing)
    }

    func pause() {
        calls.append("pause")
        guard playing else { return }
        playing = false
        onEvent?(.paused)
    }

    func seek(to seconds: Double) {
        calls.append("seek \(seconds)")
        currentTime = seconds
        onEvent?(.seeked(seconds))
    }

    func unload() {
        calls.append("unload")
        unloaded += 1
        playing = false
    }

    /// The item became ready with this duration (NaN for a live playlist).
    func ready(duration: Double, at start: Double = 0) {
        self.duration = duration
        currentTime = start
        onEvent?(.ready(duration: duration))
    }

    /// Plays on for `seconds` in half-second time updates, moving `clock`
    /// with it.
    func tick(_ seconds: Double, clock: ManualClock) {
        var left = seconds
        while left > 0 {
            let step = min(0.5, left)
            if playing { currentTime += step }
            onEvent?(.time(currentTime))
            clock.advance(by: step)
            left -= step
        }
    }

    func end() {
        playing = false
        onEvent?(.paused)
        onEvent?(.ended)
    }
}

let secret = "device-token-for-tests"

/// A stub Arc server for the player, keyed "METHOD /path"; answers can be
/// changed between calls.
final class PlayerServer: Sendable {
    final class Table: Sendable {
        let map: Mutex<[String: StubServer.Reply]>
        init(_ answers: [String: StubServer.Reply]) { map = Mutex(answers) }
    }

    let replies: Table
    let server: StubServer

    /// - Parameter hold: requests whose "METHOD /path" is `hold.key` wait at
    ///   `hold.gate` until the test opens it.
    init(_ answers: [String: StubServer.Reply], hold: (key: String, gate: Gate)? = nil) {
        let replies = Table(answers)
        self.replies = replies
        server = StubServer { request, _ in
            let key = "\(request.httpMethod ?? "") \(request.url?.path() ?? "")"
            if let hold, hold.key == key { hold.gate.pass() }
            return replies.map.withLock { $0[key] } ?? StubServer.Reply.json(404, #"{"detail":"Not Found"}"#)
        }
    }

    func answer(_ key: String, _ reply: StubServer.Reply) {
        replies.map.withLock { $0[key] = reply }
    }

    var requests: [StubServer.Recorded] { server.requests }
    func keys() -> [String] { requests.map { "\($0.request.httpMethod ?? "") \($0.request.url?.path() ?? "")" } }
    /// Every request that is not a GET, as "METHOD /path".
    func writes() -> [String] { keys().filter { !$0.hasPrefix("GET ") } }
    func reports() -> [[String: Double]] {
        requests.filter { $0.request.url?.path() == "/api/progress" }.compactMap { recorded in
            guard let body = recorded.body,
                  let object = try? JSONSerialization.jsonObject(with: body) as? [String: NSNumber]
            else { return nil }
            return object.mapValues(\.doubleValue)
        }
    }
}

/// An outbox that records what it is handed.
final class RecordingOutbox: OutboxHandoff, Sendable {
    let records = Mutex<[OutboxRecord]>([])
    let accepts: Bool

    init(accepts: Bool = true) { self.accepts = accepts }

    func keep(_ record: OutboxRecord) -> Bool {
        records.withLock { $0.append(record) }
        return accepts
    }

    var kept: [OutboxRecord] { records.withLock { $0 } }
}

struct Harness {
    let model: PlayerModel
    let engine: FakeEngine
    let clock: ManualClock
    let server: PlayerServer
    let credentials: FakeCredentials
}

@MainActor
func makePlayer(
    episodeID: Int = 1305,
    _ answers: [String: StubServer.Reply],
    hold: (key: String, gate: Gate)? = nil,
    outbox: any OutboxHandoff = NoOutbox(),
    devicePositions: any DevicePositions = NoDevicePositions()
) -> Harness {
    let server = PlayerServer(answers, hold: hold)
    let credentials = FakeCredentials(token: BearerToken(secret))
    let client = APIClient(address: server.server.address, credentials: credentials, configuration: server.server.configuration())
    let engine = FakeEngine()
    let clock = ManualClock()
    let model = PlayerModel(
        episodeID: episodeID, title: "Dandadan", number: nil,
        source: APIPlayerSource(client: client, credentials: credentials),
        engine: engine, clock: clock, outbox: outbox, devicePositions: devicePositions
    )
    return Harness(model: model, engine: engine, clock: clock, server: server, credentials: credentials)
}

func playPath(_ id: Int) -> String { "/api/episodes/\(id)/play" }
func demandPath(_ id: Int) -> String { "/api/episodes/\(id)/demand" }
func watchedPath(_ id: Int) -> String { "/api/episodes/\(id)/watched" }
let progressPath = "/api/progress"
