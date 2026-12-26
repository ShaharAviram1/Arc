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
    /// A token the server refused whose Keychain delete failed: never sent
    /// again and never signalled twice.
    private var rejected: BearerToken?
    private let continuation: AsyncStream<SignOutReason>.Continuation

    public nonisolated let signOuts: AsyncStream<SignOutReason>

    private static let log = Logger(subsystem: "dev.atomworks.arc", category: "auth")

    public init(secrets: any SecretStore) {
        self.secrets = secrets
        (signOuts, continuation) = AsyncStream.makeStream(bufferingPolicy: .bufferingNewest(8))
    }

    // MARK: Credential

    /// The stored credential; `nil` when signed out or unreadable.
    public func credential() -> Credential? {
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
        guard let token = credential()?.token, token != rejected else { return nil }
        return token
    }

    public func tokenRejected(_ token: BearerToken) {
        guard let current = credential()?.token, current == token, rejected != token else { return }
        remove(token: token)
        Self.log.notice("the server refused the device token; signed out")
        continuation.yield(.sessionEnded)
    }

    /// Forgets the credential (sign-out). Keeps the device id. Signals
    /// `.signedOut` if there was one.
    public func clear() {
        guard let token = credential()?.token, token != rejected else {
            try? secrets.delete(.credential)
            return
        }
        remove(token: token)
        continuation.yield(.signedOut)
    }

    private func remove(token: BearerToken) {
        do {
            try secrets.delete(.credential)
        } catch {
            rejected = token
            Self.log.error("credential delete failed: \(error.status, privacy: .public)")
        }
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
