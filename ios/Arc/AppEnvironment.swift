import ArcAPI
import ArcArtwork
import ArcAuth
import ArcHome
import Foundation
import UIKit
import os

/// The composition root: builds the app's objects once, from configuration,
/// and starts the one consumer of `CredentialStore.signOuts` (the `Session`).
/// What the signed-in screens read through: built once by `AppEnvironment`.
struct AppServices {
    let address: ServerAddress
    let homeSource: any HomeSource
    let artwork: any ArtworkSource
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

    private static let log = Logger(subsystem: "dev.atomworks.arc", category: "app")

    init(arguments: [String] = ProcessInfo.processInfo.arguments) {
        #if DEBUG
        if let preview = PreviewLaunch(arguments: arguments) {
            // Screenshots and design checks: no Keychain, no network.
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
            artwork: ArtworkLoader(address: address, credentials: store)
        )
        setup = .ready(session, address, services)
        sessionTask = Task { await session.run() }
    }
}

#if DEBUG
/// DEBUG-only launch arguments that start the app in a fixed state with a
/// fake user, for screenshots: never compiled into Release, never touching
/// the Keychain or the network.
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
@MainActor
struct PreviewLaunch {
    let session: Session

    static var opensAccountSheet: Bool {
        ProcessInfo.processInfo.arguments.contains("-arcPreviewAccountSheet")
    }

    /// Where Home opens scrolled to (`-arcPreviewHomeAnchor continue|week|picks`).
    static var homeAnchor: String? {
        let arguments = ProcessInfo.processInfo.arguments
        guard let index = arguments.firstIndex(of: "-arcPreviewHomeAnchor"), index + 1 < arguments.count else { return nil }
        return arguments[index + 1]
    }

    /// The fixture Home to show (`-arcPreviewHome <variant>`).
    static var homeVariant: PreviewHomeSource.Variant {
        let arguments = ProcessInfo.processInfo.arguments
        guard let index = arguments.firstIndex(of: "-arcPreviewHome"), index + 1 < arguments.count else { return .populated }
        return PreviewHomeSource.Variant(rawValue: arguments[index + 1]) ?? .populated
    }

    func services(address: ServerAddress) -> AppServices {
        AppServices(
            address: address,
            homeSource: PreviewHomeSource(Self.homeVariant),
            artwork: PlaceholderArtwork(),
            preview: true
        )
    }

    static let address = ServerAddress(string: "https://arc.example")!
    static let account = Account(
        userID: 1, profile: Account.Profile(email: "viewer@example.com", role: .admin))

    init?(arguments: [String]) {
        let name = "Preview iPad"
        if arguments.contains("-arcPreviewSignedIn") {
            session = .preview(.signedIn(Self.account), deviceName: name)
        } else if arguments.contains("-arcPreviewSignInError") {
            session = .preview(.signedOut(nil), signInError: "Wrong email or password.", deviceName: name)
        } else if arguments.contains("-arcPreviewSessionEnded") {
            session = .preview(.signedOut(.sessionEnded), deviceName: name)
        } else if arguments.contains("-arcPreviewSignedOut") {
            session = .preview(.signedOut(nil), deviceName: name)
        } else {
            return nil
        }
    }
}
#endif
