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

/// An engine the test drives, as asynchronous as AVPlayer:
/// - `load` puts the playhead at 0, or at `loadsAt` (an EVENT playlist opens
///   at its live edge);
/// - `seek` completes only when the test releases it (`completeSeek`), with
///   a success flag; a seek issued while another is pending ends the earlier
///   one unfinished, as AVPlayer does;
/// - `play` and `pause` change the engine at once but their `.playing` /
///   `.paused` events arrive only when the test delivers them (`deliver`,
///   `settle`, or a `tick`);
/// - time moves only through `tick`.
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
    /// Where `load` puts the playhead (a live playlist: its edge).
    var loadsAt: Double = 0
    var bufferedEnd: Double = 0
    /// What `setSubtitles` last said (nil: never called).
    private(set) var subtitles: Bool?
    private(set) var rate: Double = 1

    private struct PendingSeek {
        let target: Double
        let done: (@MainActor @Sendable (Bool) -> Void)?
    }
    private var seeks: [PendingSeek] = []
    private var queued: [EngineEvent] = []

    /// Seeks not yet completed.
    var pendingSeeks: [Double] { seeks.map(\.target) }

    func load(_ stream: PlayerStream) {
        loaded.append(stream)
        calls.append("load")
        playing = false
        currentTime = loadsAt
        seeks = []
        queued = []
    }

    func play() {
        calls.append("play")
        guard !playing, !refusesPlay else { return }
        playing = true
        queued.append(.playing)
    }

    func pause() {
        calls.append("pause")
        guard playing else { return }
        playing = false
        queued.append(.paused)
    }

    /// AVPlayer answers `currentTime` with a seek's target as soon as the
    /// seek starts, long before it lands: on, the fake does the same.
    var seekMovesPlayheadAtOnce = false

    func seek(to seconds: Double, then done: (@MainActor @Sendable (Bool) -> Void)?) {
        calls.append("seek \(seconds)")
        if seekMovesPlayheadAtOnce { currentTime = seconds }
        // AVPlayer ends a seek still in flight, unfinished, when a new one starts.
        let interrupted = seeks
        seeks = []
        for seek in interrupted { seek.done?(false) }
        seeks.append(PendingSeek(target: seconds, done: done))
    }

    func setSubtitles(_ on: Bool) {
        // Not in `calls`, which follow the transport only.
        subtitles = on
    }

    func setRate(_ rate: Double) {
        self.rate = rate
    }

    /// The legible output's cues changed.
    func show(_ cues: [SubtitleCue]) {
        onEvent?(.cues(cues))
    }

    func unload() {
        calls.append("unload")
        unloaded += 1
        playing = false
        seeks = []
        queued = []
    }

    /// Completes the oldest pending seek: the playhead moves and `.seeked`
    /// is sent when it finished; its caller is told either way.
    func completeSeek(finished: Bool = true) {
        guard !seeks.isEmpty else { return }
        let seek = seeks.removeFirst()
        if finished {
            currentTime = seek.target
            onEvent?(.seeked(seek.target))
        }
        seek.done?(finished)
    }

    /// Delivers the queued `.playing` / `.paused` events, in order.
    func deliver() {
        while !queued.isEmpty {
            onEvent?(queued.removeFirst())
        }
    }

    /// Delivers the oldest queued `.playing` / `.paused` event only (a late
    /// status change landing between two view events).
    @discardableResult
    func deliverOne() -> EngineEvent? {
        guard !queued.isEmpty else { return nil }
        let event = queued.removeFirst()
        onEvent?(event)
        return event
    }

    /// `.playing` / `.paused` events not delivered yet.
    var queuedEvents: Int { queued.count }

    /// Completes every pending seek and delivers every event, until quiet.
    func settle() {
        while !seeks.isEmpty || !queued.isEmpty {
            while !seeks.isEmpty { completeSeek() }
            deliver()
        }
    }

    /// The item became ready with this duration (NaN for a live playlist),
    /// the playhead where `load` (or `start`) put it.
    func ready(duration: Double, at start: Double? = nil) {
        self.duration = duration
        if let start { currentTime = start }
        onEvent?(.ready(duration: duration))
    }

    /// Plays on for `seconds` in half-second time updates, moving `clock`
    /// with it; queued events arrive first.
    func tick(_ seconds: Double, clock: ManualClock) {
        deliver()
        var left = seconds
        while left > 0 {
            let step = min(0.5, left)
            // Media time moves at the rate; the clock is wall time.
            if playing { currentTime += step * rate }
            onEvent?(.time(currentTime))
            clock.advance(by: step)
            left -= step
        }
    }

    func end() {
        deliver()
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
    opened: PlayerModel.Opening = .link,
    outbox: any OutboxHandoff = NoOutbox(),
    devicePositions: any DevicePositions = NoDevicePositions(),
    backgroundTime: any BackgroundTime = NoBackgroundTime(),
    subtitlePreference: any SubtitlePreference = UnrememberedSubtitles(),
    source: ((APIPlayerSource) -> any PlayerSource)? = nil
) -> Harness {
    let server = PlayerServer(answers, hold: hold)
    let credentials = FakeCredentials(token: BearerToken(secret))
    let client = APIClient(address: server.server.address, credentials: credentials, configuration: server.server.configuration())
    let engine = FakeEngine()
    let clock = ManualClock()
    let api = APIPlayerSource(client: client, credentials: credentials)
    let model = PlayerModel(
        episodeID: episodeID, title: "Dandadan", number: nil, opened: opened,
        source: source?(api) ?? api,
        engine: engine, clock: clock, outbox: outbox, devicePositions: devicePositions,
        backgroundTime: backgroundTime, subtitlePreference: subtitlePreference
    )
    return Harness(model: model, engine: engine, clock: clock, server: server, credentials: credentials)
}

func playPath(_ id: Int) -> String { "/api/episodes/\(id)/play" }
func demandPath(_ id: Int) -> String { "/api/episodes/\(id)/demand" }
func watchedPath(_ id: Int) -> String { "/api/episodes/\(id)/watched" }
let progressPath = "/api/progress"
