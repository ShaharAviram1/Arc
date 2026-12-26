import AVFoundation
import ArcAPI
import ArcArtwork
import ArcAuth
import ArcHome
import ArcPlayback
import ArcShow
import Foundation
import ArcShared
import Observation
import UIKit
import os

/// The composition root: builds the app's objects once, from configuration,
/// and starts the one consumer of `CredentialStore.signOuts` (the `Session`).
/// What the signed-in screens read through: built once by `AppEnvironment`.
struct AppServices {
    let address: ServerAddress
    let homeSource: any HomeSource
    let showSource: any ShowSource
    let artwork: any ArtworkSource
    /// The player's reads and writes; nil in the DEBUG screenshot launch,
    /// which has no server to stream from.
    var playerSource: (any PlayerSource)?
    /// The DEBUG screenshot launch: fixture data, a fixed clock, no network.
    var preview = false

    /// Home's state for one account (its failure dismissals are per account).
    @MainActor
    func makeHomeModel(userID: Int) -> HomeModel {
        #if DEBUG
        if preview {
            // Fixture time, no live stream to reopen, nothing remembered from
            // an earlier launch.
            let name = "arc.preview.home"
            UserDefaults(suiteName: name)?.removePersistentDomain(forName: name)
            return HomeModel(
                source: homeSource,
                dismissals: FailureDismissals(defaults: UserDefaults(suiteName: name) ?? .standard, userID: userID),
                now: { HomeFixtures.today },
                reconnectDelay: { _ in nil }
            )
        }
        #endif
        return HomeModel(source: homeSource, dismissals: FailureDismissals(userID: userID))
    }

    /// One show page's state; each push of `.show` gets its own.
    @MainActor
    func makeShowModel(animeID: Int, title: String?) -> ShowModel {
        #if DEBUG
        if preview {
            // Fixture time and zone, so "Airs tonight" reads as on the day.
            return ShowModel(
                animeID: animeID, title: title, source: showSource,
                now: { ShowFixtures.today }, timeZone: TimeZone(identifier: "UTC") ?? .current
            )
        }
        #endif
        return ShowModel(animeID: animeID, title: title, source: showSource)
    }

    /// One player: its model over an AVPlayer engine. Each push of
    /// `.player` gets its own, and so does each episode the player moves on
    /// to; nil without a player source. `opened` is the route's origin:
    /// only a Play press may demand (FR-N3 item 5). `userID` keys the
    /// remembered CC choice (FR-S10).
    @MainActor
    func makePlayer(
        episodeID: Int, title: String?, number: Int?, opened: AppRoute.PlayerOrigin, userID: Int?
    ) -> PlayerBundle? {
        guard let parts = playerParts() else { return nil }
        let model = PlayerModel(
            episodeID: episodeID, title: title, number: number, opened: Self.opening(opened),
            source: parts.source, engine: parts.engine, clock: parts.clock,
            backgroundTime: AppBackgroundTime.shared,
            subtitlePreference: userID.map { StoredSubtitlePreference(userID: $0) } ?? UnrememberedSubtitles()
        )
        return PlayerBundle(model: model, engine: parts.engine, player: parts.player)
    }

    /// Whether this build can open a player at all.
    @MainActor
    var canPlay: Bool {
        #if DEBUG
        if preview, PreviewLaunch.playerVariant != nil { return true }
        #endif
        return playerSource != nil
    }

    /// The player's source, engine, clock and picture: Arc's server through
    /// AVPlayer, or — in the DEBUG screenshot launch only — fixtures with no
    /// network and no picture.
    @MainActor
    private func playerParts() -> (
        source: any PlayerSource, engine: any PlaybackEngine, clock: any PlaybackClock, player: AVPlayer?
    )? {
        #if DEBUG
        if preview, let variant = PreviewLaunch.playerVariant {
            return (PreviewPlayerSource(variant), PreviewPlaybackEngine(variant), FrozenPlaybackClock(), nil)
        }
        #endif
        guard let base = playerSource else { return nil }
        let source = Self.devGated(base)
        let engine = AVPlayerEngine()
        return (source, engine, SystemPlaybackClock(), engine.player)
    }

    /// The player's source: in a DEBUG dev launch that opens or times the
    /// player, a read-only one (`DevSignIn.playerIsReadOnly`).
    @MainActor
    private static func devGated(_ base: any PlayerSource) -> any PlayerSource {
        #if DEBUG
        if DevLaunch.playerIsReadOnly { return ReadOnlyPlayerSource(base: base) }
        #endif
        return base
    }

    /// The route's origin, as the player takes it (one to one).
    private static func opening(_ origin: AppRoute.PlayerOrigin) -> PlayerModel.Opening {
        switch origin {
        case .playPress: .playPress
        case .link: .link
        }
    }
}

/// `UIApplication.beginBackgroundTask` for the player's last report when the
/// app leaves the screen (FR-N3 items 3 and 6). Each grant is ended once:
/// by the player when its report chain has drained, or by iOS's expiry
/// handler, whichever comes first.
@MainActor
final class AppBackgroundTime: BackgroundTime {
    static let shared = AppBackgroundTime()

    private var open: [Int: UIBackgroundTaskIdentifier] = [:]
    private var next = 0

    func begin(name: String) -> BackgroundTimeToken? {
        next += 1
        let key = next
        let id = UIApplication.shared.beginBackgroundTask(withName: name) { [weak self] in
            // Out of time: give it back now (the report may still land).
            self?.finish(key)
        }
        guard id != .invalid else { return nil }
        open[key] = id
        return BackgroundTimeToken(key)
    }

    func end(_ token: BackgroundTimeToken) {
        finish(token.raw)
    }

    private func finish(_ key: Int) {
        guard let id = open.removeValue(forKey: key) else { return }
        UIApplication.shared.endBackgroundTask(id)
    }
}

/// A player's model, the engine it drives, and the `AVPlayer` the picture
/// shows (nil only in the DEBUG screenshot launch, which draws a stand-in).
@MainActor
final class PlayerBundle: PlayerHandle {
    let model: PlayerModel
    let engine: any PlaybackEngine
    let player: AVPlayer?

    init(model: PlayerModel, engine: any PlaybackEngine, player: AVPlayer?) {
        self.model = model
        self.engine = engine
        self.player = player
    }
}

@MainActor
final class AppEnvironment {
    enum Setup {
        case ready(Session, ServerAddress, AppServices)
        /// The build's `ARC_BASE_URL` is not a usable server address.
        case misconfigured(String)
    }

    let setup: Setup
    /// Runs `Session.run()` for the life of the process: owned here, not by
    /// a view, so closing one of several iPad windows does not stop it.
    private var sessionTask: Task<Void, Never>?
    #if DEBUG
    private var devSignInTask: Task<Void, Never>?
    #endif

    private static let log = Logger(subsystem: "dev.atomworks.arc", category: "app")

    init(arguments: [String] = ProcessInfo.processInfo.arguments) {
        #if DEBUG
        if let preview = PreviewLaunch(arguments: arguments) {
            // Screenshots and design checks: no Keychain, no network. Only
            // now do the screen options take effect.
            PreviewLaunch.active = preview.options
            let address = ServerAddress(string: AppConfig.baseURL) ?? PreviewLaunch.address
            setup = .ready(preview.session, address, preview.services(address: address))
            return
        }
        #endif

        guard let address = ServerAddress(string: AppConfig.baseURL) else {
            Self.log.fault("ARC_BASE_URL is not a usable server address")
            setup = .misconfigured(AppConfig.baseURL)
            return
        }
        let accessGroup = AppConfig.keychainAccessGroup
        if accessGroup == nil {
            Self.log.notice("no Keychain Sharing group (unsigned build?); using the app's default Keychain group")
        }
        let store = CredentialStore(secrets: KeychainStore(accessGroup: accessGroup))
        let client = APIClient(address: address, credentials: store)
        let auth = DeviceAuth(client: client, store: store)
        let session = Session(auth: auth, deviceName: UIDevice.current.name)
        let services = AppServices(
            address: address,
            homeSource: APIHomeSource(client: client),
            showSource: APIShowSource(client: client),
            artwork: ArtworkLoader(address: address, credentials: store),
            playerSource: APIPlayerSource(client: client, credentials: store)
        )
        setup = .ready(session, address, services)
        sessionTask = Task { await session.run() }
        #if DEBUG
        startDevSignIn(session: session, arguments: arguments)
        #endif
    }

    #if DEBUG
    /// `-arcDevSignIn` (DEBUG only): once the stored sign-in has been
    /// checked, signs in with `ARC_DEV_EMAIL`/`ARC_DEV_PASSWORD` through the
    /// ordinary path if the app is signed out, and only for a server on this
    /// machine (`DevSignIn` is the gate). Logs one line, never the values.
    private func startDevSignIn(session: Session, arguments: [String]) {
        guard arguments.contains(DevSignIn.argument) else { return }
        guard let dev = DevSignIn(
            arguments: arguments, environment: ProcessInfo.processInfo.environment, baseURL: AppConfig.baseURL
        ) else {
            Self.log.notice("dev sign-in refused: needs a localhost server and both ARC_DEV_ variables")
            return
        }
        DevLaunch.showRoute = dev.openShowID.map { .show(animeID: $0) }
        DevLaunch.playerRoute = dev.playerRoute
        DevLaunch.autoplaySeconds = dev.autoplaySeconds
        DevLaunch.playerIsReadOnly = dev.playerIsReadOnly
        devSignInTask = Task {
            for await state in Observations({ session.state }) {
                guard state != .launching else { continue }
                if case .signedOut = state {
                    Self.log.notice("dev sign-in: signing in to the local server")
                    await session.signIn(email: dev.email, password: dev.password)
                } else {
                    Self.log.notice("dev sign-in: already signed in; nothing to do")
                }
                return
            }
        }
    }
    #endif
}

#if DEBUG
/// What an allowed `-arcDevSignIn` launch asked the shell to open.
@MainActor
enum DevLaunch {
    /// `-arcDevOpenShow <anime id>`: the Show route Home opens on.
    static var showRoute: AppRoute?
    /// `-arcDevOpenPlayer <episode id>`: the Player route Home opens on (on
    /// top of the show, if one is named too), a `.link`: never a demand.
    static var playerRoute: AppRoute?
    /// `-arcDevAutoplaySeconds <n>`: the player closes n seconds after
    /// playback first starts.
    static var autoplaySeconds: Int?
    /// Either player argument was given: every player of this launch is
    /// read-only (`ReadOnlyPlayerSource`).
    static var playerIsReadOnly = false
}
#endif

#if DEBUG
/// DEBUG-only launch arguments that start the app in a fixed state with a
/// fake user, for screenshots: never compiled into Release, never touching
/// the Keychain or the network. Parsed by `PreviewLaunchOptions` (ArcShared),
/// which is the gate: the screen options below do nothing unless a fixture
/// session is named too, so they cannot act on a real signed-in server.
///
/// - `-arcPreviewSignedIn`: the shell, signed in as a fake admin.
/// - `-arcPreviewSignedOut`: Sign in, empty.
/// - `-arcPreviewSignInError`: Sign in showing a refusal.
/// - `-arcPreviewSessionEnded`: Sign in with the "You were signed out" note.
/// - `-arcPreviewAccountSheet` (with `-arcPreviewSignedIn`): the account
///   sheet open.
/// - `-arcPreviewHome <populated|failures|empty|error>` (with
///   `-arcPreviewSignedIn`): Home from the fixtures in `HomeFixtures`
///   (default `populated`), dated as on Saturday 26 Dec 2026; artwork is
///   drawn as placeholders and nothing is fetched.
///   `-arcPreviewHomeAnchor <continue|week|picks>` opens it scrolled there.
/// - `-arcPreviewShow <airing|rewatch|error>` (with `-arcPreviewSignedIn`):
///   opens a Show page from the fixtures in `ShowFixtures` on top of Home,
///   dated as on Saturday 26 Dec 2026 in UTC; a list pick is answered
///   locally. `-arcPreviewShowMenu <status|score>` opens that list menu;
///   `-arcPreviewShowAnchor episodes` opens it scrolled to the episodes.
/// - `-arcPreviewPlayer <cues|cues-hidden|sign|stacked|countdown|skip|speed|burned|countdown-burned>`
///   (with `-arcPreviewSignedIn`): opens the player on fixtures
///   (`PreviewPlayerVariant`): a still stand-in for the picture, fixed cues,
///   a clock that never moves. `-arcPreviewLandscape` turns it sideways.
@MainActor
struct PreviewLaunch {
    let session: Session
    let options: PreviewLaunchOptions

    /// The options of a launch that entered fixture preview mode; nil on
    /// every other launch. Set by `AppEnvironment` only.
    static var active: PreviewLaunchOptions?

    static var opensAccountSheet: Bool { active?.opensAccountSheet == true }

    /// Where Home opens scrolled to (`-arcPreviewHomeAnchor continue|week|picks`).
    static var homeAnchor: String? { active?.homeAnchor }

    /// `-arcPreviewShow <variant>`: the fixture Show to open, if any.
    static var showVariant: PreviewShowSource.Variant? {
        active?.show.flatMap(PreviewShowSource.Variant.init(rawValue:))
    }

    /// `-arcPreviewShowMenu status|score`: the list menu to open.
    static var showMenu: String? { active?.showMenu }

    /// `-arcPreviewShowAnchor episodes`: open the Show scrolled there.
    static var showAnchor: String? { active?.showAnchor }

    /// `-arcPreviewPlayer <variant>`: the fixture player to open, if any.
    static var playerVariant: PreviewPlayerVariant? {
        active?.player.flatMap(PreviewPlayerVariant.init(rawValue:))
    }

    /// `-arcPreviewLandscape` (with a fixture session): the player asks to
    /// be turned sideways, since `simctl` cannot rotate a simulator.
    static var landscape: Bool {
        active != nil && ProcessInfo.processInfo.arguments.contains("-arcPreviewLandscape")
    }

    /// The Player route the Home tab opens on, for `-arcPreviewPlayer`: a
    /// link, as every route but a Play control's.
    static var playerRoute: AppRoute? {
        playerVariant.map { _ in .player(episodeID: 1305, title: "Dandadan", number: 5, opened: .link) }
    }

    /// The Show route the Home tab opens on, for `-arcPreviewShow`.
    static var showRoute: AppRoute? {
        showVariant.map { variant in
            let source = PreviewShowSource(variant)
            return .show(animeID: source.animeID, title: variant == .rewatch ? "Frieren: Beyond Journey's End" : "Dandadan")
        }
    }

    func services(address: ServerAddress) -> AppServices {
        AppServices(
            address: address,
            homeSource: PreviewHomeSource(options.home.flatMap(PreviewHomeSource.Variant.init(rawValue:)) ?? .populated),
            showSource: PreviewShowSource(options.show.flatMap(PreviewShowSource.Variant.init(rawValue:)) ?? .airing),
            artwork: PlaceholderArtwork(),
            preview: true
        )
    }

    static let address = ServerAddress(string: "https://arc.example")!
    static let account = Account(
        userID: 1, profile: Account.Profile(email: "viewer@example.com", role: .admin))

    init?(arguments: [String]) {
        guard let options = PreviewLaunchOptions(arguments: arguments) else { return nil }
        self.options = options
        let name = "Preview iPad"
        switch options.mode {
        case .signedIn:
            session = .preview(.signedIn(Self.account), deviceName: name)
        case .signInError:
            session = .preview(.signedOut(nil), signInError: "Wrong email or password.", deviceName: name)
        case .sessionEnded:
            session = .preview(.signedOut(.sessionEnded), deviceName: name)
        case .signedOut:
            session = .preview(.signedOut(nil), deviceName: name)
        }
    }
}
#endif
