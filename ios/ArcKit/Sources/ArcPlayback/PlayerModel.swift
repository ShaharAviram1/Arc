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
    /// The explicit Fetch button (the waiting view's only write).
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
///   it started on the current stream (after the opening seek landed): every
///   10 s while playing, on pause, on a settled seek, at the end, when the
///   app leaves the screen, and on close;
/// - `POST /api/episodes/{id}/demand` — the waiting view's explicit Fetch
///   press (`pressFetch`), or, once, the first `/play` answer of a player
///   opened by an explicit Play press (`opened == .playPress`) on an episode
///   the server lacks and the viewer has not asked for (FR-N3 item 5, as the
///   web player demands on open). One request per press, none while one is
///   in flight, never repeated by itself after a refusal;
/// - `POST`/`DELETE /api/episodes/{id}/watched` — `toggleWatched`, the
///   explicit mark watched / un-mark button; one request per press.
///
/// Opening from a link (`.link`: a widget or notification, a DEBUG launch,
/// anything that is not a Play press), polling, retrying and returning to
/// the foreground only ever read `/play`. The chrome (T6b) adds no request:
/// subtitles on or off, the speed, the end card and Skip 1:25 are local; a
/// skip is an ordinary seek; and moving to the next episode — the countdown
/// reaching zero or the card's button — closes this player and hands the
/// screen a `NextPlayer`, which is always opened as a link (`GET /play`
/// only, never a demand; FR-N3 items 4 and 5). The model never decides completion
/// and never changes a list entry: completion and rewatch are the server's
/// answers, shown as the web shows them.
///
/// **The opening seek.** AVPlayer opens an EVENT playlist at its live edge
/// and a VOD at 0, and its seeks complete later. So a stream starts playing,
/// and its reports start, only after the seek to where the viewer is (the
/// resume, or the start) has completed; until then the model's `position` is
/// that target and nothing the engine says about its playhead is read. An
/// opening seek that fails plays and reports nothing: the stream is failed,
/// with Retry.
///
/// **Whether it plays when it is on screen again** follows the user's
/// intent (`wantsPlay`), never the engine's status events, which arrive a
/// hop late: a hidden player always resumes what the user was playing and
/// never what the user paused. After the **app** was in the background
/// nothing autoplays on the return (the user taps play), with one
/// exception: a stream that has never started playing (the app went away
/// before its first frame) starts, because the Play press, or Retry, that
/// loaded it is still the user's latest intent. Whatever the intent, a
/// hidden or backgrounded player never plays, reports, completes or
/// advances.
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

    /// How the player was opened (FR-N3 item 5).
    public enum Opening: Sendable, Equatable {
        /// An explicit Play press on that episode: may demand once.
        case playPress
        /// Anything else: never demands.
        case link
    }

    /// The app's scene activity, as `HomeModel` takes it.
    public enum Activity: Sendable, Equatable {
        case active, inactive, background
    }

    /// The episode to open next, handed to the screen when this player
    /// moves on (the countdown, or the end card's button). Always a link:
    /// it reads `/play` and never demands (FR-N3 items 4 and 5); an episode
    /// that is not ready shows the waiting view with its own Fetch button.
    public struct NextPlayer: Sendable, Equatable {
        public let episodeID: Int
        public let number: Int?
        public let title: String?
        /// The countdown reached zero (not a press): the screen opens it
        /// only once the finished player's reports are answered and
        /// `mayAdvanceAutomatically` still holds; else it declines.
        public let automatic: Bool

        /// Never a Play press: nothing automatic, and no button but an
        /// episode's own Play control, may demand.
        public var opened: Opening { .link }
    }

    public let episodeID: Int
    public let routeTitle: String?
    public let routeNumber: Int?
    public let opened: Opening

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

    // Subtitles (FR-S10, FR-S11): drawn by the app, above the controls.
    /// The text cues showing now; empty while subtitles are off.
    public private(set) var cues: [SubtitleCue] = []
    /// The viewer's CC choice (remembered per account on this device).
    public private(set) var subtitlesOn: Bool
    /// The picture's width over its height; NaN until known.
    public private(set) var videoAspect = Double.nan
    /// How far the media is loaded (the scrubber's buffered range).
    public private(set) var bufferedTo: Double = 0
    /// The speed (M22: on this device and this playback only).
    public private(set) var rate: Double = 1

    // The end of the episode (FR-S5 items 2 and 3).
    /// "Keep watching": the card stays away for the rest of this playback.
    public private(set) var endDismissed = false
    /// Played again after the end: no countdown for the rest of it.
    public private(set) var countdownCancelled = false
    /// Seconds left while the countdown runs.
    public private(set) var countdownLeft: Int?
    /// Set when this player moves on; the screen opens it (or, for an
    /// automatic one, may decline it: `declineAdvance`).
    public private(set) var nextPlayer: NextPlayer?
    /// Told of every `nextPlayer` as it is set (the screen's
    /// `PlayerSession`). Never a request of its own.
    @ObservationIgnored public var onNext: (@MainActor (NextPlayer) -> Void)?

    // The watched toggle.
    public private(set) var watchedOverride: Bool?
    public private(set) var watchedPending = false
    public private(set) var watchedError: String?

    @ObservationIgnored private let source: any PlayerSource
    @ObservationIgnored private let engine: any PlaybackEngine
    @ObservationIgnored private let clock: any PlaybackClock
    @ObservationIgnored private let outbox: any OutboxHandoff
    @ObservationIgnored private let devicePositions: any DevicePositions

    @ObservationIgnored private let background: any BackgroundTime
    @ObservationIgnored private let subtitlePreference: any SubtitlePreference
    @ObservationIgnored private var countdownTimer: (any ScheduledAction)?

    /// One stream loaded into the engine: whether it became ready, its
    /// opening seek, and whether its playback started. Each load is a new
    /// one, so a stream rebuilt by Retry starts over.
    private struct Item {
        enum Opening: Equatable {
            /// Not ready yet.
            case notYet
            /// The seek to the opening position is in flight.
            case seeking
            /// Landed (or none was needed): the engine's playhead is real.
            case done
            case failed
        }

        let id: Int
        var ready = false
        var opening = Opening.notYet
        /// Playback of this stream started: only then are its events reports.
        var started = false
        /// A user seek (or a live jump) is in flight: until it completes the
        /// engine's playhead may already say its target (AVPlayer does), so
        /// neither `.time` nor the playhead is read (M3). Its number, so an
        /// interrupted seek's late "unfinished" clears nothing.
        var seeking: Int?
        /// Where the playhead last really was: before a seek in flight.
        var landed: Double = 0
    }

    /// The end report's fate (S2): an automatic advance needs its answer.
    private enum EndReport {
        case none, inFlight, answered, failed
    }

    @ObservationIgnored private var reporter: ProgressReporter?
    @ObservationIgnored private var hasOpened = false
    @ObservationIgnored private var item: Item?
    @ObservationIgnored private var items = 0
    /// A stream is being started (`startPlayback` awaits its URL): a second
    /// `/play` answer with a playlist starts nothing.
    @ObservationIgnored private var isStarting = false
    /// The app is off the screen (FR-N3 item 6): nothing starts playing.
    @ObservationIgnored private var backgrounded = false
    /// The user's intent: this player should be playing whenever it is on
    /// screen. Set only by the user's acts that start playback (opening the
    /// player or Retry, which load a stream; a play tap) and cleared only by
    /// the acts that stop it (a pause tap), by the app leaving the screen
    /// once playback has started (no resume after the app's background),
    /// and by the ends: the media's end, a failure, a close. Engine events
    /// change only what is shown (`isPlaying`), never this.
    @ObservationIgnored private(set) var wantsPlay = false
    /// A read was due while hidden (a poll, a live poll, an answer put
    /// off): the return reads `/play` once (S1).
    @ObservationIgnored private var readOnReturn = false
    @ObservationIgnored private var pendingIsResume = false
    @ObservationIgnored private var pendingShowsNotice = false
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
    @ObservationIgnored private var endReport = EndReport.none
    /// The report the reporter is about to send is the end report.
    @ObservationIgnored private var sendingEnd = false
    @ObservationIgnored private var seeks = 0
    /// Reports handed to the wire so far, counted as they are asked for
    /// (tests: what was said while off the screen).
    @ObservationIgnored private(set) var reportsSent = 0

    public init(
        episodeID: Int,
        title: String? = nil,
        number: Int? = nil,
        opened: Opening,
        source: any PlayerSource,
        engine: any PlaybackEngine,
        clock: any PlaybackClock,
        outbox: any OutboxHandoff = NoOutbox(),
        devicePositions: any DevicePositions = NoDevicePositions(),
        backgroundTime: any BackgroundTime = NoBackgroundTime(),
        subtitlePreference: any SubtitlePreference = UnrememberedSubtitles()
    ) {
        self.episodeID = episodeID
        self.routeTitle = title
        self.routeNumber = number
        self.opened = opened
        self.source = source
        self.engine = engine
        self.clock = clock
        self.outbox = outbox
        self.devicePositions = devicePositions
        self.background = backgroundTime
        self.subtitlePreference = subtitlePreference
        subtitlesOn = subtitlePreference.isOn()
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

    // MARK: Reading the chrome (T6b)

    /// The stream has a text track (FR-S10): the CC control exists.
    public var hasTextTrack: Bool { info?.subtitles != nil }

    /// The text track's language code ("en"), if the server named one.
    public var subtitlesLanguage: String? {
        guard let lang = info?.subtitles?.lang, !lang.isEmpty else { return nil }
        return lang
    }

    /// The subtitles are in the picture (FR-S11 item 2, the web's
    /// `burnedIn`): no text track, a subtitle language on the rendition,
    /// and not a remux. The picture is then fitted above the bar while the
    /// controls show (`PictureFit`).
    public var burnedIn: Bool {
        guard !hasTextTrack, let rendition = info?.episode.rendition,
              let lang = rendition.subtitle_lang, !lang.isEmpty
        else { return false }
        return rendition.kind != "remux"
    }

    /// Arc draws text cues now.
    public var drawsCues: Bool { phase == .playing && hasTextTrack && subtitlesOn }

    /// Skip 1:25 is offered (`SkipRule`).
    public var skipAheadOffered: Bool {
        phase == .playing && isOpen && SkipRule.offered(position: position, total: duration)
    }

    /// While the download is going, how far a seek can reach now (the
    /// scrubber draws it as the limit, FR-P8).
    public var playableFront: Double? {
        guard liveActive, let live else { return nil }
        return LiveWindow.playableEdge(max(engineFront, live.front_seconds))
    }

    /// The end card is up (FR-S5 item 2).
    public var endCardShown: Bool {
        phase == .playing && isOpen
            && EndCardRule.shown(ended: hasEnded, dismissed: endDismissed, position: position, duration: duration)
    }

    /// What the end card says and offers, while it is up.
    public var endCard: EndCard? {
        guard endCardShown, let info else { return nil }
        return EndCardRule.card(next: info.next, season: info.next == nil ? info.next_season : nil, secondsLeft: countdownLeft)
    }

    /// Watched by the list's progress below the latest watched episode: the
    /// tick has no undo there (FR-W5), so the control says a fact.
    public var watchedByList: Bool {
        watchedOverride == nil && info?.episode.watched == true && info?.episode.watched_source == .progress
    }

    public var watchedButtonLabel: String {
        if watchedByList { return Self.watchedLabel }
        return watched ? Self.markUnwatchedLabel : Self.markWatchedLabel
    }

    /// The current stream's opening seek has landed: transport works and the
    /// engine's playhead is the viewer's.
    private var isOpen: Bool { item?.opening == .done }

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

    // MARK: Opening

    /// Loads `/play` once. Its answer is the only one that may demand, and
    /// only for a Play press (`demandOnPlayPress`); a link only reads.
    public func open() async {
        guard !hasOpened else { return }
        hasOpened = true
        await load(opening: true)
    }

    /// The Retry on a failure or a "not ready": reads `/play` again. Never a
    /// demand.
    public func retry() async {
        switch phase {
        case .failed, .notFound: break
        default: return
        }
        phase = .loading
        await load()
    }

    /// The scene's activity changed (the view passes `scenePhase`): leaving
    /// for the background pauses and saves; becoming active after a real
    /// trip to the background (it passes through inactive both ways) is the
    /// return. An inactive moment alone (a notification banner, the app
    /// switcher) is neither.
    public func activityChanged(from old: Activity, to new: Activity) async {
        switch new {
        case .background:
            enterBackground()
        case .active:
            guard backgrounded else { return }
            await enterForeground()
        case .inactive:
            break
        }
    }

    /// Back on screen, awaiting the return's `/play` re-read (the model's
    /// own tests and `activityChanged`). As `screenShown`.
    public func enterForeground() async {
        guard comeBack() else { return }
        await returnRead()
    }

    /// Back on screen (`PlayerSession`, synchronously in the same call that
    /// puts its screen back): the flag flips now, playback that was going
    /// when the screen hid resumes now, and a player whose reads stopped
    /// while hidden (waiting, live, or an answer put off) reads `/play`
    /// once — the only part that runs later, and it checks again that the
    /// player is still on screen when it does. Never a demand, never a write.
    public func screenShown() {
        guard comeBack() else { return }
        track { [weak self] in await self?.returnRead() }
    }

    /// The synchronous half of the return: whether a re-read is due.
    private func comeBack() -> Bool {
        backgrounded = false
        guard phase != .closed else { return false }
        if phase == .playing, wantsPlay, isOpen { startEngine() }
        let due = readOnReturn || phase == .waiting
        readOnReturn = false
        return due
    }

    /// The return's one read, when it runs: only for a player still on
    /// screen and open (else the next return reads).
    private func returnRead() async {
        guard phase != .closed else { return }
        guard !backgrounded else {
            readOnReturn = true
            return
        }
        await load()
    }

    // MARK: Demand (the Fetch press, or the Play press that opened the player)

    /// The waiting view's Fetch button (FR-A14, FR-N3 item 5): one
    /// `POST /api/episodes/{id}/demand` per press. A press while one is in
    /// flight, after the server accepted one, or after a refusal sends
    /// nothing. A refusal is said and never retried by itself.
    public func pressFetch() async {
        guard offersFetch else { return }
        await requestDemand()
    }

    /// The first `/play` answer of a player opened by a Play press: the press
    /// is the demand (FR-N3 item 5; the web's "pressing play is the demand"),
    /// with the Fetch button's guards — an episode the server lacks, that
    /// the viewer has not asked for, nothing in flight, no refusal — and its
    /// state, so a Fetch press cannot double it.
    private func demandOnPlayPress() async {
        guard opened == .playPress, offersFetch else { return }
        await requestDemand()
    }

    /// The one demand request (`pressFetch` and `demandOnPlayPress` only).
    private func requestDemand() async {
        isFetching = true
        fetchError = nil
        let failure: APIError?
        do {
            _ = try await source.demand(episodeID)
            failure = nil
        } catch {
            failure = error
        }
        isFetching = false
        // Answered once the player is no longer waiting (a poll already
        // started the stream, or it closed): the answer changes nothing,
        // and neither the phase nor a running poll is touched.
        guard phase == .waiting else { return }
        if let failure {
            demandFailed(failure)
            return
        }
        demandAccepted = true
        cancelPoll()
        // Off the screen nothing reads: the return does (S1).
        guard !backgrounded else {
            readOnReturn = true
            return
        }
        await load()
    }

    // MARK: Transport (no request of its own; the reporter reports)

    /// The play/pause button, by what it shows (`isPlaying`): the user's
    /// intent follows the tap.
    public func togglePlay() {
        guard phase == .playing, isOpen else { return }
        wantsPlay = !isPlaying
        if wantsPlay {
            startEngine()
        } else {
            stopEngine()
        }
    }

    /// ± seconds from the playhead.
    public func skip(by seconds: Double) {
        guard phase == .playing, isOpen else { return }
        seekTo(engine.currentTime + seconds, fromResume: false)
    }

    /// A seek the user asked for (the scrubber).
    public func seek(to seconds: Double) {
        guard phase == .playing, isOpen else { return }
        seekTo(seconds, fromResume: false)
    }

    /// Skip 1:25: 85 s ahead, an ordinary seek (reported once it settles).
    public func skipAhead() {
        guard skipAheadOffered else { return }
        skip(by: SkipRule.aheadSeconds)
    }

    /// The CC control (FR-S10): the overlay and the engine's text track
    /// together, and the choice remembered for this account on this device.
    public func setSubtitles(_ on: Bool) {
        subtitlesOn = on
        subtitlePreference.remember(on)
        engine.setSubtitles(on && hasTextTrack)
        if !on { cues = [] }
    }

    /// The speed menu (M22). Media time is still what the reporter reports.
    public func setRate(_ rate: Double) {
        guard SpeedRule.rates.contains(rate) else { return }
        self.rate = rate
        engine.setRate(rate)
    }

    /// "Keep watching": the card goes away for the rest of this playback,
    /// and with it any countdown.
    public func keepWatching() {
        endDismissed = true
        stopCountdown()
    }

    /// The end card's primary button (a press by the viewer): opens its
    /// episode as a link — never a demand, even for one the server would
    /// have to fetch; that player's waiting view has its own Fetch button.
    public func playNext() {
        guard let primary = endCard?.primary else { return }
        moveOn(to: primary.episodeID, number: primary.number, automatic: false)
    }

    /// Whether the automatic advance this player handed over may still go
    /// ahead, read by the screen once the reports are answered (S2): on
    /// screen, the card up, no Keep watching or replay, the end report
    /// answered (a failed one leaves the answer unknown), and the next
    /// episode still a ready one with the pass not ended.
    public var mayAdvanceAutomatically: Bool {
        guard let next = nextPlayer, next.automatic, phase == .playing, !backgrounded, endCardShown,
              !countdownCancelled, endReport == .answered
        else { return false }
        return NextEpisodeRule.autoAdvance(info?.next, passEnded: passEnded) == next.episodeID
    }

    /// The screen will not open the automatic advance: the card stays up
    /// with its Next button and no countdown.
    public func declineAdvance() {
        guard nextPlayer?.automatic == true else { return }
        nextPlayer = nil
        countdownCancelled = true
        stopCountdown()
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
    /// position goes out once if the server does not have it yet, inside
    /// background time that lasts until the report chain has drained.
    public func enterBackground() {
        leaveScreen(resumeOnReturn: false)
    }

    /// The screen went away while the app stayed (an iPad tab, anything
    /// pushed over it; M2): as leaving the app — paused, the position out
    /// once, no countdown, nothing starting — but the user's intent stays,
    /// so playback they wanted resumes when the screen comes back.
    public func screenHidden() {
        leaveScreen(resumeOnReturn: true)
    }

    private func leaveScreen(resumeOnReturn: Bool) {
        guard !backgrounded else { return }
        backgrounded = true
        // Leaving the app: no resume, unless this stream never started (M2).
        if !resumeOnReturn, item?.started == true { wantsPlay = false }
        // No countdown off the screen, and none restarted on the return:
        // the card stays, and Next is a tap (S1).
        if countdownLeft != nil { countdownCancelled = true }
        stopCountdown()
        // Nothing polls off the screen (S1): the waiting poll and the live
        // poll stop, and the return reads `/play` once instead.
        if poll != nil || phase == .waiting || liveActive { readOnReturn = true }
        cancelPoll()
        guard phase == .playing else { return }
        let token = background.begin(name: "Arc progress")
        if isPlaying {
            isPlaying = false
            reporter?.pause(reported(playhead), duration)
        } else if let item, item.started, isOpen {
            reporter?.update(reported(playhead), duration)
        }
        stopEngine()
        reporter?.flush()
        guard let token else { return }
        let chain = lastReport
        track { [background] in
            await chain?.value
            background.end(token)
        }
    }

    /// The player closes: the last unsaved position goes out, then nothing.
    /// The engine's playhead is read only from a stream whose playback
    /// started; otherwise the reporter's last sample stands.
    public func close() {
        guard phase != .closed else { return }
        cancelPoll()
        stopCountdown()
        receiptTimer?.cancel()
        resumeTimer?.cancel()
        if phase == .playing, let item, item.started, isOpen {
            reporter?.update(reported(playhead), duration)
        }
        reporter?.close()
        engine.onEvent = nil
        wantsPlay = false
        engine.unload()
        isPlaying = false
        cues = []
        phase = .closed
    }

    /// Waits until every report this player started has been answered (or
    /// failed): the screen waits on it before the next episode's player
    /// starts, so the last report of this one is on the wire first.
    public func drained() async {
        await lastReport?.value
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

    /// Reads `/play`. `opening`: the answer to `open()`'s read, the only
    /// one a Play press may demand on.
    private func load(opening: Bool = false) async {
        let answer: PlayInfo
        do {
            answer = try await source.play(episodeID)
        } catch {
            loadFailed(error)
            return
        }
        guard phase != .closed else { return }
        await apply(answer, opening: opening)
    }

    private func apply(_ answer: PlayInfo, opening: Bool) async {
        if let live = answer.live, live.expected_duration > 0 { seenExpected = live.expected_duration }
        if phase == .playing {
            // The live poll: the download's numbers behind a playing video.
            info = answer
            scheduleLivePoll()
            return
        }
        if backgrounded, answer.playlist_url != nil {
            // Ready while nobody is there: loaded only on the return,
            // which reads again (S1).
            cancelPoll()
            readOnReturn = true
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
            if opening { await demandOnPlayPress() }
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
        // Answered after the player closed: nothing to say, nothing to poll.
        guard phase != .closed else { return }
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
        // Off the screen nothing polls: the return reads once (S1).
        guard !backgrounded else {
            readOnReturn = true
            return
        }
        poll = clock.schedule(after: seconds) { [weak self] in
            guard let self else { return }
            self.poll = nil
            self.track { [weak self] in
                guard let self, !self.backgrounded else {
                    self?.readOnReturn = true
                    return
                }
                await self.load()
            }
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
        // A poll and a press (or the return) can both answer with the
        // playlist: one stream only.
        guard !isStarting else { return }
        isStarting = true
        defer { isStarting = false }
        guard let stream = await source.stream(for: path) else {
            if phase != .closed { phase = .failed(PendingRules.loadFailedBody) }
            return
        }
        guard phase != .closed, phase != .playing else { return }
        // Hidden while the URL was made: loaded on the return (S1).
        guard !backgrounded else {
            readOnReturn = true
            return
        }
        if reporter == nil {
            reporter = ProgressReporter(clock: clock) { [weak self] position, duration in
                self?.send(position: position, duration: duration)
            }
        }
        items += 1
        item = Item(id: items)
        cues = []
        hasEnded = false
        isPlaying = false
        // Loading a stream is the user's: the player they opened, or Retry.
        wantsPlay = true
        setPending(nil, resume: false)
        phase = .playing
        engine.onEvent = { [weak self] event in self?.handle(event) }
        engine.setSubtitles(subtitlesOn && hasTextTrack)
        engine.setRate(rate)
        engine.load(stream)
        scheduleLivePoll()
    }

    private func handle(_ event: EngineEvent) {
        guard phase == .playing, var current = item else { return }
        switch event {
        case .ready(let duration):
            guard !current.ready else { return }
            current.ready = true
            item = current
            mediaDuration = duration
            beginOpening()
        case .time(let seconds):
            // Before the opening seek lands the playhead is AVPlayer's (the
            // live edge, or 0), not the viewer's; during a seek in flight it
            // may be the target that has not landed (M3).
            guard isOpen, current.seeking == nil else { return }
            current.landed = seconds
            item = current
            position = seconds
            mediaDuration = engine.duration
            bufferedTo = engine.bufferedEnd
            if current.started { reporter?.update(reported(seconds), duration) }
            settleLive()
        case .playing:
            guard isOpen, !backgrounded, wantsPlay else {
                // Not ours to play yet, off the screen, or a late answer to
                // a play the user has since paused: stop it, say nothing.
                stopEngine()
                return
            }
            guard !isPlaying else { return }
            isPlaying = true
            if hasEnded {
                // Watching again after the end: no countdown pulls them away.
                countdownCancelled = true
                stopCountdown()
            }
            hasEnded = false
            current.started = true
            item = current
            reporter?.play(reported(playhead), duration)
        case .paused:
            // What is shown only: a late `.paused` never touches the intent.
            guard isPlaying else { return }
            isPlaying = false
            reporter?.pause(reported(playhead), duration)
        case .seeked(let seconds):
            // The opening seek's own `.seeked` arrives before it is done.
            guard isOpen else { return }
            current.landed = seconds
            item = current
            position = seconds
            // Off the screen a landed seek is kept, not reported.
            if current.started {
                if backgrounded {
                    reporter?.update(reported(seconds), duration)
                } else {
                    reporter?.seek(reported(seconds), duration)
                }
            }
        case .ended:
            // A hidden player is paused, so a real engine cannot reach the
            // end; an end that arrives anyway sends nothing and counts
            // nothing down (T1).
            guard isOpen, !backgrounded else { return }
            isPlaying = false
            wantsPlay = false
            hasEnded = true
            if current.started {
                sendingEnd = true
                reporter?.end(reported(engine.currentTime), duration)
                sendingEnd = false
            }
            startCountdown()
        case .failed:
            streamFailed()
        case .cues(let list):
            // Only the current stream's, once it is ready: a batch the
            // earlier item queued before it was let go draws nothing (M1).
            cues = drawsCues && current.ready ? list : []
        case .presentationSize(let width, let height):
            videoAspect = width > 0 && height > 0 ? width / height : .nan
        }
    }

    /// The stream (or its opening seek) failed: nothing more is reported
    /// from it, the reporter's timer stops, Retry builds a new one.
    private func streamFailed() {
        isPlaying = false
        wantsPlay = false
        cues = []
        if var current = item, current.opening != .done {
            current.opening = .failed
            item = current
        }
        cancelPoll()
        reporter?.suspend()
        stopEngine()
        phase = .failed(PendingRules.loadFailedBody)
    }

    /// The item can play: the seek to where the viewer is — the resume, or
    /// for a live stream the start (AVPlayer opens an EVENT playlist at the
    /// live edge) — and only once it lands, playback (FR-S1, FR-S2, FR-N3
    /// item 2). A stream rebuilt by Retry goes back to where the reporter
    /// last was, with no notice.
    private func beginOpening() {
        guard let info, var current = item else { return }
        let target: Double?
        let notice: Bool
        if let last = reporter?.lastPosition, last > 0 {
            target = last
            notice = false
        } else {
            let start = ResumeRule.start(
                info: info, device: devicePositions.position(for: episodeID), queued: devicePositions.isQueued(episodeID))
            target = ResumeRule.shouldResume(start, duration: duration) ? start : nil
            notice = target != nil
        }
        let seekTo: Double
        if liveActive {
            // Planned from the start, never from the edge AVPlayer opened at.
            let plan = LiveWindow.planSeek(target ?? 0, front: engineFront, current: 0)
            setPending(plan.pending, resume: plan.pending != nil, notice: notice)
            seekTo = plan.now
        } else if let target {
            setPending(nil, resume: false)
            seekTo = target
        } else {
            // A VOD opens at 0, which is where it starts: nothing to wait for.
            position = 0
            current.opening = .done
            item = current
            openingLanded(notice: nil)
            return
        }
        position = seekTo
        current.opening = .seeking
        item = current
        let id = current.id
        let noticeAt = notice && pendingSeek == nil ? seekTo : nil
        engine.seek(to: seekTo) { [weak self] finished in
            self?.openingSeekEnded(item: id, finished: finished, notice: noticeAt)
        }
    }

    private func openingSeekEnded(item id: Int, finished: Bool, notice: Double?) {
        guard phase == .playing, var current = item, current.id == id, current.opening == .seeking else { return }
        guard finished else {
            streamFailed()
            return
        }
        current.opening = .done
        current.landed = engine.currentTime
        item = current
        openingLanded(notice: notice)
    }

    /// The playhead is where the viewer is: playback starts, unless the app
    /// is off the screen (then on the return, by `wantsPlay`).
    private func openingLanded(notice: Double?) {
        if let notice { showResume(notice) }
        if wantsPlay { startEngine() }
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
                setPending(pending, resume: fromResume, notice: fromResume)
                // A playhead already in the last second is left there.
                if current < plan.now { userSeek(to: plan.now) }
                position = max(current, plan.now)
                return
            }
            setPending(nil, resume: false)
            userSeek(to: plan.now)
            position = plan.now
            return
        }
        setPending(nil, resume: false)
        userSeek(to: clamped)
        position = clamped
    }

    /// Every seek but the opening one: while it is in flight the engine's
    /// playhead is not read (M3); it ends, landed or not, when the engine
    /// says so. One that never lands leaves the last landed sample.
    private func userSeek(to seconds: Double) {
        guard var current = item else { return }
        seeks += 1
        let mine = seeks
        let id = current.id
        current.seeking = mine
        item = current
        engine.seek(to: seconds) { [weak self] _ in
            guard let self, var now = self.item, now.id == id, now.seeking == mine else { return }
            now.seeking = nil
            self.item = now
        }
    }

    /// The engine's playhead, or where it last landed while a seek is in
    /// flight.
    private var playhead: Double {
        guard let item, item.seeking != nil else { return engine.currentTime }
        return item.landed
    }

    /// `resume`: the target is where the viewer is (reports carry it while
    /// the playhead waits at the front); `notice`: its jump says "Resumed".
    private func setPending(_ target: Double?, resume: Bool, notice: Bool = false) {
        pendingSeek = target
        pendingIsResume = target != nil && resume
        pendingShowsNotice = target != nil && notice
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
            let showsNotice = pendingShowsNotice
            setPending(nil, resume: false)
            userSeek(to: at)
            position = at
            if showsNotice { showResume(at) }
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

    // MARK: The next episode (FR-S5 item 2, FR-N3 item 4)

    /// The media ended: with the card up, nothing ruling it out and a
    /// **ready** next episode (`NextEpisodeRule.autoAdvance`), ten seconds
    /// and then it opens. Not at a season's end (no `next`), not after the
    /// last episode of a rewatch pass, never to an episode that would have
    /// to be fetched: the countdown is not a press.
    private func startCountdown() {
        guard countdownLeft == nil, !countdownCancelled, !backgrounded, endCardShown,
              NextEpisodeRule.autoAdvance(info?.next, passEnded: passEnded) != nil
        else { return }
        countdownLeft = EndCardRule.countdownSeconds
        scheduleCountdownTick()
    }

    private func scheduleCountdownTick() {
        countdownTimer?.cancel()
        countdownTimer = clock.schedule(after: 1) { [weak self] in self?.countdownTick() }
    }

    private func countdownTick() {
        countdownTimer = nil
        guard let left = countdownLeft else { return }
        // Read again at every second: the end report's answer may say the
        // pass ended, and the card may have gone.
        guard endCardShown, !countdownCancelled, !backgrounded, endReport != .failed,
              let id = NextEpisodeRule.autoAdvance(info?.next, passEnded: passEnded)
        else {
            stopCountdown()
            return
        }
        if left > 1 {
            countdownLeft = left - 1
            scheduleCountdownTick()
        } else {
            countdownLeft = 0
            moveOn(to: id, number: info?.next?.number, automatic: true)
        }
    }

    private func stopCountdown() {
        countdownTimer?.cancel()
        countdownTimer = nil
        countdownLeft = nil
    }

    /// Hands the screen the next player, a link. A press closes this one
    /// at once (its last unsaved position goes out once, as on any close),
    /// and replaces an automatic advance still being decided; the countdown
    /// leaves it open until the screen decides (`mayAdvanceAutomatically`).
    private func moveOn(to episodeID: Int, number: Int?, automatic: Bool) {
        guard phase == .playing else { return }
        if let pending = nextPlayer {
            guard pending.automatic, !automatic else { return }
        }
        let title = info?.anime.title.preferred
        if !automatic { close() }
        let next = NextPlayer(episodeID: episodeID, number: number, title: title, automatic: automatic)
        nextPlayer = next
        onNext?(next)
    }

    // MARK: Reports

    /// One report, from the reporter only.
    private func send(position: Double, duration: Double) {
        let report = ProgressReport(episodeID: episodeID, position: position, duration: duration)
        reportsSent += 1
        let isEnd = sendingEnd
        if isEnd { endReport = .inFlight }
        // One at a time, in order: a pause report must not be overtaken on
        // the wire by the tick sent just before it, or the server would keep
        // the older position.
        let previous = lastReport
        let mine = Task { @MainActor [self] in
            await previous?.value
            await deliver(report, isEnd: isEnd)
        }
        lastReport = mine
        track { await mine.value }
    }

    private func deliver(_ report: ProgressReport, isEnd: Bool) async {
        let answer: ProgressResult
        do {
            answer = try await source.report(report)
        } catch {
            if isEnd { endReportFailed() }
            reportFailed(error, report)
            return
        }
        if isEnd { endReport = .answered }
        reportLanded(answer)
    }

    /// The end report failed: whether it ended a rewatch pass is unknown,
    /// so nothing counts down (S2); the card's Next is still a tap.
    private func endReportFailed() {
        endReport = .failed
        stopCountdown()
    }

    private func reportLanded(_ answer: ProgressResult) {
        progressFailures = 0
        progressWarningDismissed = false
        if answer.completed { knownCompleted = true }
        // The server counted it watched: the control offers the un-mark (no
        // request of its own). Not in a rewatch pass, which touches no list.
        if answer.newly_completed, answer.rewatching != true { watchedOverride = true }
        // A receipt only; the list is the server's business (FR-S4, FR-W7).
        if let said = Self.receipt(for: answer) { showReceipt(said) }
        if answer.rewatch_ended == true {
            passEnded = true
            // The pass's last episode: nothing counts down (FR-S5, FR-W7).
            stopCountdown()
        }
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

    /// The only `engine.play()`: never while off the screen.
    private func startEngine() {
        guard !backgrounded, phase == .playing else { return }
        engine.play()
    }

    private func stopEngine() {
        engine.pause()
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
