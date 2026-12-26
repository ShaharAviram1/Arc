import Foundation
import Observation

/// What the screen holds for one player: its model and, in the app, the
/// `AVPlayer` its picture shows (`PlayerBundle`).
@MainActor
public protocol PlayerHandle: AnyObject {
    var model: PlayerModel { get }
}

/// The player screen's coordinator (M23 T6b review fixes): which player is
/// current, and when one is built, opened, hidden, shown, advanced and
/// ended. `PlayerScreen` is a thin view over it: it reports appearing and
/// disappearing, the scene's activity, and its dismissals (`end`).
///
/// **The rule it enforces: an episode nobody is watching never plays,
/// reports or advances** (the MAL and acquisition non-negotiables; FR-N3
/// items 4–6).
/// - Players are built only through the injected factory: the route's own
///   (`.route`, with the route's origin — a Play press may demand) at most
///   once, on the first appearance; **every other one is `.link`**, which
///   reads `/play` and never demands.
/// - A disappearance that is not a dismissal **hides** the player
///   (`PlayerModel.screenHidden`: paused, the position out once, no
///   countdown, no polling, nothing starting) and the return shows it again
///   (`PlayerModel.screenShown`); it is never closed or rebuilt for that, so
///   a Play press's demand is not lost. **Both are synchronous**: the
///   model's on-screen flag flips in the same call that changes the
///   session's own (`onScreen`), so there is no instant at which the
///   session says "not on screen" and the model plays. The only later part
///   of a return is the model's one `/play` re-read, which checks again
///   when it runs.
///   Whether the shown player plays is the model's: the user's intent
///   (`PlayerModel.wantsPlay`), never the engine's late events.
/// - Moving on (the end card's tap or the countdown) waits for the finished
///   player's reports to be answered. An automatic advance then goes ahead
///   only while the screen is on (`onScreen`) and `mayAdvanceAutomatically`
///   still holds (the end report answered, the pass not ended, the next
///   episode still ready); otherwise it is declined and the finished player
///   stays open with its card and Next button. When it goes ahead the
///   finished player is closed and the next one built in one synchronous
///   step, so an automatic advance is never stored for later. A tapped
///   next is built while the screen is visible; if it is not, it is
///   remembered and built, as a link, when the screen is back.
/// - After `end()` (the ✕, Back to the show, a pop, the view's teardown)
///   nothing is ever built, opened or advanced again.
/// - A player built while the app is in the background starts backgrounded
///   (no autoplay, no reports) before it opens.
@MainActor
@Observable
public final class PlayerSession<Handle: PlayerHandle> {
    /// What the factory is asked to build.
    public enum Build: Sendable, Equatable {
        /// The screen's own route, with its own origin: the first player only.
        case route
        /// Any later player (the next episode): always a link.
        case link(episodeID: Int, title: String?, number: Int?)
    }

    public typealias Factory = @MainActor (Build) -> Handle?

    /// The player the screen shows.
    public private(set) var current: Handle?

    /// `current`'s model, unobserved: what `end()` closes, also from
    /// `deinit`, which must not read an observed property.
    @ObservationIgnored private var currentModel: PlayerModel?
    @ObservationIgnored private let make: Factory
    @ObservationIgnored private var visible = false
    /// After a real trip to the background, until the scene is active again.
    @ObservationIgnored private var away: Bool
    @ObservationIgnored public private(set) var ended = false
    @ObservationIgnored private var routeBuilt = false
    /// A tapped next episode, decided while the screen was not visible
    /// (never an automatic one).
    @ObservationIgnored private var pending: PlayerModel.NextPlayer?
    /// The finished player whose advance is being decided.
    @ObservationIgnored private var deciding: ObjectIdentifier?
    @ObservationIgnored private var tasks: [Int: Task<Void, Never>] = [:]
    @ObservationIgnored private var nextTask = 0

    /// - Parameter activity: the scene's activity now.
    public init(activity: PlayerModel.Activity = .active, make: @escaping Factory) {
        self.make = make
        away = activity == .background
    }

    isolated deinit {
        end()
    }

    /// The screen is visible and the app active: the only state in which a
    /// player plays, reports or advances.
    public var onScreen: Bool { visible && !away }

    // MARK: What the view reports

    /// The screen appeared: the first time, the route's player is built and
    /// opened; after a disappearance, a next episode decided meanwhile is
    /// built (a link), or the hidden player is shown again.
    public func appear() {
        guard !ended else { return }
        let was = onScreen
        visible = true
        if current == nil, !routeBuilt {
            build(.route)
            return
        }
        if let next = pending {
            pending = nil
            build(.link(episodeID: next.episodeID, title: next.title, number: next.number))
            return
        }
        if !was, onScreen { currentModel?.screenShown() }
    }

    /// The screen went away without a dismissal: the player is hidden.
    public func disappear() {
        let was = onScreen
        visible = false
        guard was, !ended else { return }
        currentModel?.screenHidden()
    }

    /// The scene's activity changed (`scenePhase`). Leaving for the
    /// background hides the player as the app leaving does (no resume);
    /// becoming active after it is the return. Inactive alone is neither.
    public func activityChanged(from old: PlayerModel.Activity, to new: PlayerModel.Activity) {
        let was = onScreen
        switch new {
        case .background: away = true
        case .active: away = false
        case .inactive: break
        }
        guard !ended, let model = currentModel else { return }
        if was, !onScreen {
            model.enterBackground()
        } else if !was, onScreen {
            model.screenShown()
        }
    }

    /// A real dismissal (✕, Back to the show, a pop, the view's teardown):
    /// the player closes — its last unsaved position goes out — and nothing
    /// is built, opened or advanced again.
    public func end() {
        guard !ended else { return }
        ended = true
        pending = nil
        currentModel?.close()
    }

    // MARK: Building

    /// The one place a player is made (the screen's factory, which in the
    /// app builds through the DEBUG dev gate).
    private func build(_ request: Build) {
        guard !ended else { return }
        if request == .route {
            guard !routeBuilt else { return }
            routeBuilt = true
        }
        guard let made = make(request) else { return }
        let model = made.model
        model.onNext = { [weak self, weak model] next in
            guard let self, let model else { return }
            self.advance(from: model, to: next)
        }
        // Born off the screen: no autoplay and no reports until it is on.
        if !onScreen { model.enterBackground() }
        current = made
        currentModel = model
        // Reads `/play` once; only the route's own origin may demand. A
        // dismissal before it runs opens nothing; a hidden model's answer
        // plays nothing (and a ready stream waits for the return).
        track { [weak self] in
            // Checked without keeping the session alive across the read.
            guard self?.ended == false, self?.currentModel === model else { return }
            await model.open()
        }
    }

    // MARK: Moving on

    private func advance(from finished: PlayerModel, to next: PlayerModel.NextPlayer) {
        guard !ended, currentModel === finished else { return }
        let id = ObjectIdentifier(finished)
        guard deciding != id else { return }
        deciding = id
        track { [weak self] in
            await finished.drained()
            await self?.decide(finished)
        }
    }

    /// Once the finished player's reports are answered. Decided first,
    /// closed second: an automatic advance goes ahead only on screen and
    /// while it still holds, and then the finished player closes and the
    /// next is built in one synchronous step (its end report is answered
    /// and its reporter stopped, so the close has nothing left to send);
    /// otherwise it is declined and the finished player stays open. A tap
    /// (already closed by the model) waits for its last report, then builds
    /// the next — now if the screen is visible, else when it is back.
    private func decide(_ finished: PlayerModel) async {
        defer { if deciding == ObjectIdentifier(finished) { deciding = nil } }
        guard !ended, currentModel === finished, let next = finished.nextPlayer else { return }
        if next.automatic {
            guard onScreen, finished.mayAdvanceAutomatically else {
                finished.declineAdvance()
                return
            }
            finished.close()
        } else {
            finished.close()
            await finished.drained()
            guard !ended, currentModel === finished else { return }
            guard visible else {
                pending = next
                return
            }
        }
        build(.link(episodeID: next.episodeID, title: next.title, number: next.number))
    }

    // MARK: Tasks

    private func track(_ work: @escaping @MainActor () async -> Void) {
        nextTask += 1
        let id = nextTask
        tasks[id] = Task { @MainActor [weak self] in
            await work()
            self?.tasks[id] = nil
        }
    }

    /// Waits for the session's own work (tests).
    func settled() async {
        while let task = tasks.values.first {
            await task.value
        }
    }
}
