import ArcAPI
import Foundation
import Observation

/// The server's refusal of a Fetch press (FR-A14): its code and sentence.
public struct DemandRefusalNotice: Sendable, Equatable {
    public var code: String
    public var message: String

    public init(code: String, message: String) {
        self.code = code
        self.message = message
    }
}

/// What the waiting view draws (FR-A14; the web's `PendingView`).
public struct WaitingView: Sendable, Equatable {
    public var showTitle: String
    public var episodeLabel: String
    /// "Searching", "Downloading 43 %", "Preparing", or no release yet.
    public var status: String
    /// A spinner, except while no release is found (nothing is moving).
    public var spinning: Bool
    public var seeders: String?
    /// The server's note, or "It plays here as soon as it is ready."
    public var note: String?
    /// The explicit Fetch button (the only thing that demands).
    public var offersFetch: Bool
    public var isFetching: Bool
    /// The cap refusal, said above the wait while the episode is still on
    /// its way for another want.
    public var capped: DemandRefusalNotice?
    public var fetchError: String?
}

/// The player's state (spec FR-N3; the web's client/src/pages/Player.tsx):
/// loads `GET /api/episodes/{id}/play`, shows the waiting view for an
/// episode the server does not have yet, plays a ready (or live) one through
/// a `PlaybackEngine`, and reports progress through `ProgressReporter`.
///
/// **The writes it can send, and the only things that send them**
/// (MAL and acquisition non-negotiables):
/// - `POST /api/progress` — the reporter, from the user's own playback after
///   it started: every 10 s while playing, on pause, on a settled seek, at
///   the end, when the app leaves the screen, and on close;
/// - `POST /api/episodes/{id}/demand` — `pressFetch`, the waiting view's
///   explicit Fetch button; one request per press, none while one is in
///   flight, never repeated by itself after a refusal;
/// - `POST`/`DELETE /api/episodes/{id}/watched` — `toggleWatched`, the
///   explicit mark watched / un-mark button; one request per press.
///
/// Opening (from any route), polling, retrying and returning to the
/// foreground only ever read `/play`. The model never decides completion and
/// never changes a list entry: completion and rewatch are the server's
/// answers, shown as the web shows them.
@MainActor
@Observable
public final class PlayerModel {
    public enum Phase: Sendable, Equatable {
        case loading
        /// Not ready yet: the waiting view (`waiting`).
        case waiting
        /// A Fetch press was refused and nothing is coming: the sentence.
        case refused(DemandRefusalNotice)
        /// The stream is open in the engine.
        case playing
        /// 404: an unknown or un-aired episode.
        case notFound
        /// A trip episode that lives only on this account's devices.
        case offlineOnly
        /// The episode could not be loaded or played; Retry reads again.
        case failed(String)
        case closed
    }

    // The web player's sentences.
    public static let markedWatched = "Marked as watched"
    public static let rewatchFinished = "Rewatch finished. Your list was left as it was."
    public static let markWatchedLabel = "Mark watched"
    public static let markUnwatchedLabel = "Mark unwatched"
    public static let watchedLabel = "Watched"
    public static let watchedByProgressHint = "Unwatch from the latest watched episode down"
    public static let markWatchedFailed = "Could not mark that watched. Try again."
    public static let unmarkWatchedFailed = "Could not unmark that. Try again."
    public static let progressUnsaved = "Progress isn’t being saved — check your connection."
    /// Consecutive failed reports before the warning shows.
    public static let progressFailureLimit = 3
    public static let markedToastSeconds = 4.0
    public static let rewatchFinishedSeconds = 6.0
    public static let resumeNoticeSeconds = 5.0

    public let episodeID: Int
    public let routeTitle: String?
    public let routeNumber: Int?

    public private(set) var phase: Phase = .loading
    /// The last answer from `/play`.
    public private(set) var info: PlayInfo?

    // Demand (the waiting view).
    public private(set) var isFetching = false
    public private(set) var demandAccepted = false
    public private(set) var refusal: DemandRefusalNotice?
    public private(set) var fetchError: String?

    // Playback.
    public private(set) var isPlaying = false
    public private(set) var position: Double = 0
    public private(set) var hasEnded = false
    /// "Resumed from M:SS" is up for this position.
    public private(set) var resumedAt: Double?
    /// "Marked as watched", or the rewatch pass's end.
    public private(set) var receipt: String?
    /// The server said a report or a mark ended the rewatch pass (FR-W7).
    public private(set) var passEnded = false
    /// A live seek waiting for the download front (FR-P8).
    public private(set) var pendingSeek: Double?
    public private(set) var progressFailures = 0
    public private(set) var progressWarningDismissed = false
    public private(set) var fewSeedersDismissed = false

    // The watched toggle.
    public private(set) var watchedOverride: Bool?
    public private(set) var watchedPending = false
    public private(set) var watchedError: String?

    @ObservationIgnored private let source: any PlayerSource
    @ObservationIgnored private let engine: any PlaybackEngine
    @ObservationIgnored private let clock: any PlaybackClock
    @ObservationIgnored private let outbox: any OutboxHandoff
    @ObservationIgnored private let devicePositions: any DevicePositions

    @ObservationIgnored private var reporter: ProgressReporter?
    @ObservationIgnored private var hasOpened = false
    /// Playback has started at least once: only then are the engine's
    /// events reports (no report before the user is actually watching).
    @ObservationIgnored private var started = false
    /// The opening resume is done (a later `ready` is a rebuilt stream).
    @ObservationIgnored private var resumed = false
    @ObservationIgnored private var pendingIsResume = false
    @ObservationIgnored private var seenExpected: Double?
    @ObservationIgnored private var mediaDuration = Double.nan
    /// The server answered `completed` for this episode on this player.
    @ObservationIgnored private var knownCompleted = false
    @ObservationIgnored private var notFoundRetries = 0
    @ObservationIgnored private var poll: (any ScheduledAction)?
    @ObservationIgnored private var receiptTimer: (any ScheduledAction)?
    @ObservationIgnored private var resumeTimer: (any ScheduledAction)?
    @ObservationIgnored private var tasks: [Int: Task<Void, Never>] = [:]
    @ObservationIgnored private var nextTask = 0
    /// The last report sent, which the next one waits for.
    @ObservationIgnored private var lastReport: Task<Void, Never>?

    public init(
        episodeID: Int,
        title: String? = nil,
        number: Int? = nil,
        source: any PlayerSource,
        engine: any PlaybackEngine,
        clock: any PlaybackClock,
        outbox: any OutboxHandoff = NoOutbox(),
        devicePositions: any DevicePositions = NoDevicePositions()
    ) {
        self.episodeID = episodeID
        self.routeTitle = title
        self.routeNumber = number
        self.source = source
        self.engine = engine
        self.clock = clock
        self.outbox = outbox
        self.devicePositions = devicePositions
    }

    // MARK: Reading

    /// The show's title, or the route's while loading.
    public var title: String? { info?.anime.title.preferred ?? routeTitle }

    /// "Episode 5".
    public var episodeLabel: String? {
        (info?.episode.number ?? routeNumber).map { "Episode \($0)" }
    }

    public var live: LiveInfo? { info?.live }

    /// The download is still going: the clamps, pending seeks, the live line
    /// and the 5 s poll.
    public var liveActive: Bool { phase == .playing && live.map { $0.ended != true } == true }

    /// The episode's length by FR-S4's rule (`DurationRule.measure`).
    public var duration: Double { measured(mediaDuration) }

    /// The line over the picture while the viewer waits on the download.
    public var liveLine: String? {
        guard liveActive, let live else { return nil }
        let front = max(engineFront, live.front_seconds)
        guard pendingSeek != nil || position >= LiveWindow.playableEdge(front) - 1 else { return nil }
        return LiveWindow.statusLabel(downloadProgress: live.download_progress, seeders: live.seeders, pending: pendingSeek)
    }

    public var fewSeedersNote: String? {
        guard liveActive, let live, LiveWindow.isFewSeeders(live.seeders), !fewSeedersDismissed else { return nil }
        return LiveWindow.fewSeedersNote
    }

    public var progressWarning: String? {
        progressFailures >= Self.progressFailureLimit && !progressWarningDismissed ? Self.progressUnsaved : nil
    }

    public var watched: Bool { watchedOverride ?? (info?.episode.watched ?? false) }

    /// Watched by the list's progress below the latest watched episode: the
    /// tick has no undo there (FR-W5), so the control says a fact.
    public var watchedByList: Bool {
        watchedOverride == nil && info?.episode.watched == true && info?.episode.watched_source == .progress
    }

    public var watchedButtonLabel: String {
        if watchedByList { return Self.watchedLabel }
        return watched ? Self.markUnwatchedLabel : Self.markWatchedLabel
    }

    /// The explicit Fetch button is offered: an episode the server lacks,
    /// with no open demand of the viewer's, no refusal, nothing in flight.
    public var offersFetch: Bool {
        guard phase == .waiting, let pending = info?.pending else { return false }
        return pending.demanded != true && !demandAccepted && refusal == nil && !isFetching
    }

    public var waiting: WaitingView? {
        guard phase == .waiting, let info, let pending = info.pending else { return nil }
        let resting = pending.state == .unavailable
        let capped = refusal?.code == PendingRules.capCode ? refusal : nil
        return WaitingView(
            showTitle: info.anime.title.preferred,
            episodeLabel: "Episode \(info.episode.number)",
            status: PendingRules.label(pending),
            spinning: !resting,
            seeders: PendingRules.seedersLine(pending.seeders),
            note: resting ? nil : (pending.note ?? PendingRules.playsWhenReady),
            offersFetch: offersFetch,
            isFetching: isFetching,
            capped: capped,
            fetchError: fetchError
        )
    }

    // MARK: Opening (reads only)

    /// Loads `/play` once. Opening the player from any route comes here, and
    /// it never demands: an episode the server lacks gets the waiting view.
    public func open() async {
        guard !hasOpened else { return }
        hasOpened = true
        await load()
    }

    /// The Retry on a failure or a "not ready": reads `/play` again.
    public func retry() async {
        switch phase {
        case .failed, .notFound: break
        default: return
        }
        phase = .loading
        await load()
    }

    /// Back on screen: a waiting episode is read again (it may have become
    /// ready meanwhile). Never a demand, never a write.
    public func enterForeground() async {
        guard phase == .waiting else { return }
        await load()
    }

    // MARK: The explicit Fetch press (the only demand)

    /// The waiting view's Fetch button (FR-A14, FR-N3 item 5): one
    /// `POST /api/episodes/{id}/demand` per press. A press while one is in
    /// flight, after the server accepted one, or after a refusal sends
    /// nothing. A refusal is said and never retried by itself.
    public func pressFetch() async {
        guard offersFetch else { return }
        isFetching = true
        fetchError = nil
        let accepted: Bool
        do {
            _ = try await source.demand(episodeID)
            accepted = true
        } catch {
            accepted = false
            demandFailed(error)
        }
        isFetching = false
        guard accepted, phase != .closed else { return }
        demandAccepted = true
        cancelPoll()
        await load()
    }

    // MARK: Transport (no request of its own; the reporter reports)

    public func togglePlay() {
        guard phase == .playing else { return }
        if isPlaying {
            engine.pause()
        } else {
            engine.play()
        }
    }

    /// ± seconds from the playhead.
    public func skip(by seconds: Double) {
        guard phase == .playing else { return }
        seekTo(engine.currentTime + seconds, fromResume: false)
    }

    /// A seek the user asked for (the scrubber).
    public func seek(to seconds: Double) {
        guard phase == .playing else { return }
        seekTo(seconds, fromResume: false)
    }

    public func dismissReceipt() {
        receiptTimer?.cancel()
        receipt = nil
    }

    public func dismissResume() {
        resumeTimer?.cancel()
        resumedAt = nil
    }

    public func dismissProgressWarning() { progressWarningDismissed = true }

    public func dismissFewSeeders() { fewSeedersDismissed = true }

    /// The app left the screen (FR-N3 item 6): playback pauses, and the
    /// position goes out once if the server does not have it yet.
    public func enterBackground() {
        guard phase == .playing else { return }
        if isPlaying {
            isPlaying = false
            reporter?.pause(reported(engine.currentTime), duration)
        } else if started {
            reporter?.update(reported(engine.currentTime), duration)
        }
        engine.pause()
        reporter?.flush()
    }

    /// The player closes: the last unsaved position goes out, then nothing.
    public func close() {
        guard phase != .closed else { return }
        cancelPoll()
        receiptTimer?.cancel()
        resumeTimer?.cancel()
        if phase == .playing, started {
            reporter?.update(reported(engine.currentTime), duration)
        }
        reporter?.close()
        engine.onEvent = nil
        engine.unload()
        isPlaying = false
        phase = .closed
    }

    // MARK: The explicit mark watched / un-mark press

    /// The watched toggle (FR-W3, FR-S4): one `POST` (mark) or `DELETE`
    /// (un-mark) `/api/episodes/{id}/watched` per press; nothing while one
    /// is in flight, nothing where the tick has no undo.
    public func toggleWatched() async {
        guard phase == .playing, info != nil, !watchedPending, !watchedByList else { return }
        let marking = !watched
        watchedPending = true
        watchedError = nil
        let answer: ProgressResult?
        let failure: APIError?
        do {
            answer = try await source.setWatched(episodeID, marking)
            failure = nil
        } catch {
            answer = nil
            failure = error
        }
        watchedPending = false
        if let answer {
            watchedOverride = marking
            knownCompleted = answer.completed
            // Marking a pass's last episode by hand ends the pass too (FR-W7).
            if marking, answer.rewatch_ended == true {
                showReceipt(Self.rewatchFinished)
                passEnded = true
            }
        } else if let failure {
            if Self.shouldQueue(failure), outbox.keep(.watched(episodeID: episodeID, watched: marking)) {
                watchedOverride = marking
            } else {
                watchedError = marking ? Self.markWatchedFailed : Self.unmarkWatchedFailed
            }
        }
    }

    // MARK: Loading

    private func load() async {
        let answer: PlayInfo
        do {
            answer = try await source.play(episodeID)
        } catch {
            loadFailed(error)
            return
        }
        guard phase != .closed else { return }
        await apply(answer)
    }

    private func apply(_ answer: PlayInfo) async {
        if let live = answer.live, live.expected_duration > 0 { seenExpected = live.expected_duration }
        if phase == .playing {
            // The live poll: the download's numbers behind a playing video.
            info = answer
            scheduleLivePoll()
            return
        }
        info = answer
        if let path = answer.playlist_url {
            cancelPoll()
            await startPlayback(path)
        } else if answer.offline_only == true {
            cancelPoll()
            phase = .offlineOnly
        } else if let pending = answer.pending {
            phase = .waiting
            if shouldPoll(pending) {
                schedulePoll(after: PendingRules.pollInterval)
            } else {
                cancelPoll()
            }
        } else {
            cancelPoll()
            phase = .notFound
        }
    }

    /// Whether the waiting view keeps asking (GET only): while the episode
    /// is on its way, or after an accepted press; after a refusal only at the
    /// cap, and only while a window or walk is still bringing it.
    private func shouldPoll(_ pending: PendingInfo) -> Bool {
        if let refusal {
            return refusal.code == PendingRules.capCode && PendingRules.stillComing(pending)
        }
        return pending.demanded == true || demandAccepted || PendingRules.stillComing(pending)
    }

    private func loadFailed(_ error: APIError) {
        guard phase != .closed else { return }
        switch error {
        case .cancelled:
            return
        case .notFound:
            if demandAccepted, notFoundRetries < PendingRules.demandNotFoundRetries {
                // The reconciler may not have made the want visible yet.
                notFoundRetries += 1
                schedulePoll(after: PendingRules.pollInterval)
                return
            }
            cancelPoll()
            if phase != .playing { phase = .notFound }
        case .unauthorized:
            // The session is over (the client told the credential store).
            cancelPoll()
            if phase != .playing { phase = .failed(PendingRules.loadFailedBody) }
        default:
            switch phase {
            case .playing:
                // A live poll failed: the video keeps playing; ask again later.
                scheduleLivePoll()
            case .waiting:
                schedulePoll(after: PendingRules.pollInterval)
            default:
                phase = .failed(PendingRules.loadFailedBody)
            }
        }
    }

    private func demandFailed(_ error: APIError) {
        guard case .conflict(.some(.coded(let code, let message))) = error else {
            if error != .cancelled { fetchError = PendingRules.demandFailed }
            return
        }
        let notice = DemandRefusalNotice(code: code, message: message)
        refusal = notice
        if code == PendingRules.capCode, let pending = info?.pending, PendingRules.stillComing(pending) {
            // At the cap, an episode a window is already bringing waits as
            // usual, with the refusal said above it.
            schedulePoll(after: PendingRules.pollInterval)
            return
        }
        cancelPoll()
        phase = .refused(notice)
    }

    private func schedulePoll(after seconds: Double) {
        cancelPoll()
        poll = clock.schedule(after: seconds) { [weak self] in
            guard let self else { return }
            self.poll = nil
            self.track { await self.load() }
        }
    }

    private func scheduleLivePoll() {
        if liveActive {
            schedulePoll(after: PendingRules.livePollInterval)
        } else {
            cancelPoll()
        }
    }

    private func cancelPoll() {
        poll?.cancel()
        poll = nil
    }

    // MARK: Playback

    private func startPlayback(_ path: String) async {
        guard let stream = await source.stream(for: path) else {
            phase = .failed(PendingRules.loadFailedBody)
            return
        }
        guard phase != .closed else { return }
        if reporter == nil {
            reporter = ProgressReporter(clock: clock) { [weak self] position, duration in
                self?.send(position: position, duration: duration)
            }
        }
        hasEnded = false
        isPlaying = false
        phase = .playing
        engine.onEvent = { [weak self] event in self?.handle(event) }
        engine.load(stream)
        scheduleLivePoll()
    }

    private func handle(_ event: EngineEvent) {
        guard phase == .playing else { return }
        switch event {
        case .ready(let duration):
            mediaDuration = duration
            onReady()
        case .time(let seconds):
            position = seconds
            mediaDuration = engine.duration
            if started { reporter?.update(reported(seconds), duration) }
            settleLive()
        case .playing:
            guard !isPlaying else { return }
            isPlaying = true
            hasEnded = false
            started = true
            reporter?.play(reported(engine.currentTime), duration)
        case .paused:
            guard isPlaying else { return }
            isPlaying = false
            reporter?.pause(reported(engine.currentTime), duration)
        case .seeked(let seconds):
            position = seconds
            if started { reporter?.seek(reported(seconds), duration) }
        case .ended:
            isPlaying = false
            hasEnded = true
            if started { reporter?.end(reported(engine.currentTime), duration) }
        case .failed:
            isPlaying = false
            cancelPoll()
            phase = .failed(PendingRules.loadFailedBody)
        }
    }

    /// The item can play: the resume (or, live, the start: AVPlayer opens
    /// an EVENT playlist at the live edge), then playback starts on its own
    /// (FR-S1).
    private func onReady() {
        if resumed {
            // A rebuilt stream (Retry after a failure) goes back to where the
            // reporter last was, with no notice.
            if let last = reporter?.lastPosition, last > 0 {
                engine.seek(to: last)
                position = last
            }
            engine.play()
            return
        }
        resumed = true
        guard let info else { return }
        let start = ResumeRule.start(
            info: info, device: devicePositions.position(for: episodeID), queued: devicePositions.isQueued(episodeID))
        let resume = ResumeRule.shouldResume(start, duration: duration) ? start : nil
        if liveActive {
            seekTo(resume ?? 0, fromResume: resume != nil)
            if let resume, pendingSeek == nil { showResume(resume) }
        } else if let resume {
            engine.seek(to: resume)
            position = resume
            showResume(resume)
        }
        engine.play()
    }

    /// The web's `seekTo`: held to the episode's length, and while live to
    /// what the player can reach, with a pending seek past it.
    private func seekTo(_ seconds: Double, fromResume: Bool) {
        let limit = duration
        let clamped = max(0, limit > 0 ? min(seconds, limit) : seconds)
        if liveActive {
            let current = engine.currentTime
            let plan = LiveWindow.planSeek(clamped, front: engineFront, current: current)
            if let pending = plan.pending {
                setPending(pending, resume: fromResume)
                // A playhead already in the last second is left there.
                if current < plan.now { engine.seek(to: plan.now) }
                position = max(current, plan.now)
                return
            }
            setPending(nil, resume: false)
            engine.seek(to: plan.now)
            position = plan.now
            return
        }
        setPending(nil, resume: false)
        engine.seek(to: clamped)
        position = clamped
    }

    private func setPending(_ target: Double?, resume: Bool) {
        pendingSeek = target
        pendingIsResume = target != nil && resume
    }

    /// The front check: settles a pending seek once the front allows.
    private func settleLive() {
        guard let target = pendingSeek else { return }
        let ended = live.map { $0.ended == true } ?? true
        let verdict = LiveWindow.settlePending(
            target, front: engineFront, position: engine.currentTime, ended: ended,
            finalFront: ended ? live?.front_seconds : nil)
        switch verdict {
        case .wait:
            break
        case .drop:
            setPending(nil, resume: false)
        case .jump(let at):
            let wasResume = pendingIsResume
            setPending(nil, resume: false)
            engine.seek(to: at)
            position = at
            if wasResume { showResume(at) }
        }
    }

    private var engineFront: Double { LiveWindow.readFront(engine.seekableEnds, fallback: 0) }

    /// While a resume waits on the download, its target is where the viewer
    /// is, not the playhead parked at the front (FR-S2).
    private func reported(_ position: Double) -> Double {
        if let pendingSeek, pendingIsResume { return pendingSeek }
        return position
    }

    private func measured(_ media: Double) -> Double {
        let live = info?.live
        let server = (live?.expected_duration ?? 0) > 0 ? live?.expected_duration ?? 0 : (info?.duration ?? 0)
        return DurationRule.measure(media: media, fallback: server, live: live != nil, seenExpected: seenExpected)
    }

    // MARK: Reports

    /// One report, from the reporter only.
    private func send(position: Double, duration: Double) {
        let report = ProgressReport(episodeID: episodeID, position: position, duration: duration)
        // One at a time, in order: a pause report must not be overtaken on
        // the wire by the tick sent just before it, or the server would keep
        // the older position.
        let previous = lastReport
        let mine = Task { @MainActor [self] in
            await previous?.value
            await deliver(report)
        }
        lastReport = mine
        track { await mine.value }
    }

    private func deliver(_ report: ProgressReport) async {
        let answer: ProgressResult
        do {
            answer = try await source.report(report)
        } catch {
            reportFailed(error, report)
            return
        }
        reportLanded(answer)
    }

    private func reportLanded(_ answer: ProgressResult) {
        progressFailures = 0
        progressWarningDismissed = false
        if answer.completed { knownCompleted = true }
        // A receipt only; the list is the server's business (FR-S4, FR-W7).
        if let said = Self.receipt(for: answer) { showReceipt(said) }
        if answer.rewatch_ended == true { passEnded = true }
    }

    private func reportFailed(_ error: APIError, _ report: ProgressReport) {
        progressFailures += 1
        guard Self.shouldQueue(error) else { return }
        // Past the mark on an episode the server already said is completed,
        // there is nothing the outbox could add (B1).
        if knownCompleted, DurationRule.crossesCompletion(position: report.position, duration: report.duration) { return }
        _ = outbox.keep(.position(
            episodeID: report.episodeID, position: report.position, duration: report.duration, allowCompletion: true))
    }

    /// `receiptFor`: the pass's end; else "Marked as watched" for a
    /// completion outside a pass (a pass touches no list); else none.
    public static func receipt(for answer: ProgressResult) -> String? {
        if answer.rewatch_ended == true { return rewatchFinished }
        if answer.newly_completed, answer.rewatching != true { return markedWatched }
        return nil
    }

    /// `shouldQueue`: no answer, a server error, an expired session, a
    /// timeout or a rate limit are "not now"; anything else is final.
    public static func shouldQueue(_ error: APIError) -> Bool {
        switch error {
        case .transport, .server, .unauthorized, .rateLimited: true
        case .http(let status, _): status == 408
        default: false
        }
    }

    private func showReceipt(_ text: String) {
        receiptTimer?.cancel()
        receipt = text
        let seconds = text == Self.rewatchFinished ? Self.rewatchFinishedSeconds : Self.markedToastSeconds
        receiptTimer = clock.schedule(after: seconds) { [weak self] in self?.receipt = nil }
    }

    private func showResume(_ at: Double) {
        resumeTimer?.cancel()
        resumedAt = at
        resumeTimer = clock.schedule(after: Self.resumeNoticeSeconds) { [weak self] in self?.resumedAt = nil }
    }

    // MARK: Tasks

    /// Runs `work` as a main-actor task the model keeps track of.
    private func track(_ work: @escaping @MainActor () async -> Void) {
        nextTask += 1
        let id = nextTask
        tasks[id] = Task { @MainActor [weak self] in
            await work()
            self?.tasks[id] = nil
        }
    }

    /// Waits for every request the model started (tests).
    func settled() async {
        while let task = tasks.values.first {
            await task.value
        }
    }
}
