import ArcAPI
import Foundation
import Security
import os

/// Why the app is no longer signed in.
public enum SignOutReason: Sendable, Equatable {
    /// The user signed out in the app.
    case signedOut
    /// The server refused the token (revoked, expired, password changed).
    case sessionEnded
}

/// The device's credential and id, over a `SecretStore` (the Keychain).
///
/// Reads through to the store on every call rather than caching, so the app
/// and its widget, which share the Keychain group, never act on a stale copy.
/// `signOuts` yields once each time a stored credential is cleared; it has
/// one consumer (the app's root).
public actor CredentialStore: CredentialProvider {
    private let secrets: any SecretStore
    /// A token the server refused or the user signed out of whose Keychain
    /// delete failed: never sent again and never signalled twice.
    private var rejected: BearerToken?
    private let continuation: AsyncStream<SignOutReason>.Continuation

    public nonisolated let signOuts: AsyncStream<SignOutReason>

    private static let log = Logger(subsystem: "dev.atomworks.arc", category: "auth")

    public init(secrets: any SecretStore) {
        self.secrets = secrets
        (signOuts, continuation) = AsyncStream.makeStream(bufferingPolicy: .bufferingNewest(8))
    }

    // MARK: Credential

    /// The stored credential; `nil` when signed out, unreadable, or holding
    /// the token the server refused or the user signed out of (whose Keychain
    /// delete failed: it is never handed out again in this process).
    public func credential() -> Credential? {
        guard let credential = storedCredential(), credential.token != rejected else { return nil }
        return credential
    }

    /// What the Keychain holds, refused or not.
    private func storedCredential() -> Credential? {
        let data: Data?
        do {
            data = try secrets.read(.credential)
        } catch {
            Self.log.error("credential read failed: \(error.status, privacy: .public)")
            return nil
        }
        guard let data else { return nil }
        guard let credential = try? ArcJSON.decoder().decode(Credential.self, from: data) else {
            Self.log.error("stored credential is unreadable; ignoring it")
            return nil
        }
        return credential
    }

    public func save(_ credential: Credential) throws(SecretStoreError) {
        let data: Data
        do {
            data = try ArcJSON.encoder().encode(credential)
        } catch {
            throw SecretStoreError(status: errSecParam)
        }
        try secrets.write(data, for: .credential)
        rejected = nil
        Self.log.info("signed in as user \(credential.userID, privacy: .private)")
    }

    public var isSignedIn: Bool { bearerToken() != nil }

    // MARK: CredentialProvider

    public func bearerToken() -> BearerToken? {
        credential()?.token
    }

    public func tokenRejected(_ token: BearerToken) {
        guard credential()?.token == token else { return }
        if let error = remove(token: token) {
            Self.log.error("credential delete failed after a 401: \(error.status, privacy: .public); the token is not used again")
        }
        Self.log.notice("the server refused the device token; signed out")
        continuation.yield(.sessionEnded)
    }

    /// Forgets the credential (sign-out). Keeps the device id. Signals
    /// `.signedOut` if there was one.
    ///
    /// Throws when the Keychain refused the delete. The device is signed out
    /// in this process all the same (the token is never sent again and the
    /// signal is sent), but the item is still in the Keychain, so the next
    /// launch would find it: the caller should tell the user.
    public func clear() throws(SecretStoreError) {
        if let error = signOutLocally().deleteError { throw error }
    }

    /// `clear()`'s work, also handing back the token it signed out of so
    /// `DeviceAuth.signOut` can end that session on the server afterwards.
    func signOutLocally() -> (token: BearerToken?, deleteError: SecretStoreError?) {
        guard let token = credential()?.token else {
            // Nothing in use; still make sure a refused leftover goes.
            do {
                try secrets.delete(.credential)
                return (nil, nil)
            } catch {
                Self.log.error("credential delete failed: \(error.status, privacy: .public)")
                return (nil, error)
            }
        }
        let error = remove(token: token)
        Self.log.info("signed out")
        continuation.yield(.signedOut)
        return (token, error)
    }

    /// Deletes the stored credential. If the Keychain refuses, `token` is
    /// marked rejected so it is never handed out again in this process.
    private func remove(token: BearerToken) -> SecretStoreError? {
        do {
            try secrets.delete(.credential)
            return nil
        } catch {
            rejected = token
            Self.log.error("credential delete failed: \(error.status, privacy: .public)")
            return error
        }
    }

    /// Ends `signOuts`. For tests: once every action under test has returned,
    /// draining the finished stream shows every signal they sent and proves
    /// no more is coming, without waiting on a clock.
    func finishSignOuts() {
        continuation.finish()
    }

    // MARK: Device id

    /// This install's device UUID, minted and stored on first use.
    public func deviceID() throws(SecretStoreError) -> String {
        if let data = try secrets.read(.deviceID),
           let text = String(data: data, encoding: .utf8),
           let id = DeviceIdentity.canonical(text) {
            return id
        }
        let id = DeviceIdentity.mint()
        try secrets.write(Data(id.utf8), for: .deviceID)
        return id
    }
}
