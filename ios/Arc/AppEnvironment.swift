import ArcAPI
import ArcAuth
import Foundation
import UIKit
import os

/// The composition root: builds the app's objects once, from configuration,
/// and starts the one consumer of `CredentialStore.signOuts` (the `Session`).
@MainActor
final class AppEnvironment {
    enum Setup {
        case ready(Session, ServerAddress)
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
            setup = .ready(preview.session, ServerAddress(string: AppConfig.baseURL) ?? PreviewLaunch.address)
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
        setup = .ready(session, address)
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
@MainActor
struct PreviewLaunch {
    let session: Session

    static var opensAccountSheet: Bool {
        ProcessInfo.processInfo.arguments.contains("-arcPreviewAccountSheet")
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
