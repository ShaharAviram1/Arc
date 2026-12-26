import ArcAPI
import Foundation
import Observation
import os

/// The app's sign-in state, which the root view switches on (spec FR-N1).
///
/// `launching → signedOut | signedIn`. At launch a stored credential is
/// confirmed with `GET /api/auth/me`: a 401 signs out (through the store's
/// normal path, so the credential is cleared and `.sessionEnded` is
/// signalled once); no answer, or any other refusal, keeps the app signed in
/// with the profile unknown, so the device's downloads stay reachable
/// offline, and `refreshProfile()` fills it in later.
///
/// The session is the **one consumer** of `CredentialStore.signOuts`
/// (`listen()`); the composition root starts it once with `run()`.
@MainActor
@Observable
public final class Session {
    public enum State: Sendable, Equatable {
        case launching
        /// With the note Sign in shows, if any.
        case signedOut(SessionNotice?)
        case signedIn(Account)
    }

    public private(set) var state: State
    /// The last sign-in's refusal, as a sentence for the Sign in screen.
    public private(set) var signInError: String?
    public private(set) var isSigningIn = false

    /// This device's name; the server stores it (cleaned) as the session label.
    public let deviceName: String
    /// The label the server was given for this device, for the account sheet.
    public var deviceLabel: String? { DeviceLabel.make(deviceName) }

    private let auth: DeviceAuth?
    private var hasStarted = false
    private var isListening = false
    /// Bumped by every successful sign-in, so a sign-out finishing late never
    /// overwrites a newer session.
    private var epoch = 0
    /// Every signal `listen()` acted on; for tests.
    private(set) var handledSignals: [SignOutReason] = []

    private static let log = Logger(subsystem: "dev.atomworks.arc", category: "session")

    public init(auth: DeviceAuth, deviceName: String) {
        self.auth = auth
        self.deviceName = deviceName
        self.state = .launching
    }

    private init(previewState: State, deviceName: String) {
        self.auth = nil
        self.deviceName = deviceName
        self.state = previewState
        self.hasStarted = true
    }

    #if DEBUG
    /// A session fixed in `state`, with no store, no Keychain and no network:
    /// for SwiftUI previews and the app's DEBUG-only screenshot launch
    /// argument. Signing in or out of it only changes the state.
    public static func preview(_ state: State, signInError: String? = nil, deviceName: String = "Preview iPad") -> Session {
        let session = Session(previewState: state, deviceName: deviceName)
        session.signInError = signInError
        return session
    }
    #endif

    // MARK: Lifecycle

    /// Listens for sign-out signals and confirms the stored credential, until
    /// the calling task is cancelled. Call once, from the composition root;
    /// later calls return at once.
    public func run() async {
        guard !hasStarted else { return }
        hasStarted = true
        await withDiscardingTaskGroup { group in
            group.addTask { await self.listen() }
            group.addTask { await self.launch() }
        }
    }

    /// Reads the stored credential and confirms it with the server. Does
    /// nothing unless the state is still `launching`.
    func launch() async {
        guard case .launching = state, let auth else { return }
        guard let credential = await auth.store.credential() else {
            state = .signedOut(nil)
            return
        }
        do {
            let user = try await auth.client.send(Self.me)
            // A sign-in or sign-out may have happened while waiting.
            guard case .launching = state else { return }
            state = .signedIn(Account(user))
        } catch {
            guard case .launching = state else { return }
            if error == .unauthorized {
                // The client has already cleared the credential, and the
                // store signalled `.sessionEnded` (`listen()` sees it too).
                state = .signedOut(.sessionEnded)
            } else {
                Self.log.notice("could not confirm the stored sign-in (\(String(describing: error), privacy: .public)); staying signed in")
                state = .signedIn(Account(userID: credential.userID, profile: nil))
            }
        }
    }

    /// Acts on `CredentialStore.signOuts` until the stream ends or the task
    /// is cancelled. `.sessionEnded` shows Sign in with its note.
    /// `.signedOut` changes nothing here: it only comes from `signOut()`,
    /// which sets the state itself.
    func listen() async {
        guard let auth, !isListening else { return }
        isListening = true
        defer { isListening = false }
        for await reason in auth.store.signOuts {
            handledSignals.append(reason)
            switch reason {
            case .sessionEnded:
                state = .signedOut(.sessionEnded)
            case .signedOut:
                break
            }
        }
    }

    /// Asks the server who this is when the profile is unknown (the launch
    /// could not reach it). A 401 ends the session through the store.
    public func refreshProfile() async {
        guard case .signedIn(let account) = state, account.profile == nil, let auth else { return }
        let epochAtStart = epoch
        guard let user = try? await auth.client.send(Self.me) else { return }
        guard epoch == epochAtStart, case .signedIn(let current) = state, current.userID == account.userID else { return }
        state = .signedIn(Account(user))
    }

    // MARK: Sign in and out

    /// Signs this device in. On a refusal, `signInError` holds the sentence
    /// to show; what was typed is never kept or logged.
    public func signIn(email: String, password: String) async {
        let email = email.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !isSigningIn, !email.isEmpty, !password.isEmpty else { return }
        guard let auth else {
            state = .signedIn(Account(userID: 1, profile: Account.Profile(email: email, role: .user)))
            return
        }
        isSigningIn = true
        signInError = nil
        defer { isSigningIn = false }
        do {
            let user = try await auth.signIn(email: email, password: password, deviceName: deviceName)
            epoch += 1
            state = .signedIn(Account(user))
        } catch {
            signInError = SignInMessage.text(for: error)
        }
    }

    /// Signs this device out. Sign in shows at once; the server is told
    /// afterwards (bounded, and its answer changes nothing). If the Keychain
    /// refused to delete the token, Sign in carries a note saying so.
    public func signOut() async {
        guard case .signedIn = state else { return }
        signInError = nil
        state = .signedOut(nil)
        guard let auth else { return }
        let epochAtStart = epoch
        do {
            try await auth.signOut()
        } catch {
            guard epoch == epochAtStart else { return }
            state = .signedOut(.signOutNotForgotten)
        }
    }

    /// Hides the last sign-in error (the user is typing again). The
    /// session's note stays until the next sign-in.
    public func clearSignInError() {
        signInError = nil
    }

    static var me: Endpoint<Components.Schemas.UserOut> {
        Endpoint(.get, "/api/auth/me")
    }
}
