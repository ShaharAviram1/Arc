import ArcAPI
import Foundation
import os

/// Why sign-in did not succeed. No case carries what the user typed.
public enum SignInError: Error, Sendable, Equatable {
    /// 401: wrong address or password, or a deactivated account (the server
    /// does not say which).
    case invalidCredentials
    /// 429: too many attempts; `Retry-After` seconds when sent.
    case rateLimited(retryAfter: TimeInterval?)
    /// 422: the server refused the request's shape. `fields` names the
    /// fields (`email`, `device_id`, `label`), never their values.
    case rejected(fields: [String])
    /// No answer from the server.
    case network(URLError.Code)
    /// Any other status (a 403 `origin not allowed` would land here).
    case server(status: Int)
    /// A 2xx whose body was not a token.
    case unexpectedResponse
    /// The Keychain refused to give the device id or keep the token.
    case storage(SecretStoreError)
    case cancelled
}

/// Device sign-in and sign-out against `/api/auth/token` (architecture §5.10,
/// spec FR-N1).
public struct DeviceAuth: Sendable {
    public let client: APIClient
    public let store: CredentialStore

    private static let log = Logger(subsystem: "dev.atomworks.arc", category: "auth")
    /// Sign-out does not wait long for a server it may not reach.
    static let signOutTimeout: TimeInterval = 10

    public init(client: APIClient, store: CredentialStore) {
        self.client = client
        self.store = store
    }

    /// Signs this device in and stores its token. `deviceName` becomes the
    /// session's label (`DeviceLabel.make`).
    public func signIn(email: String, password: String, deviceName: String) async throws(SignInError) -> Components.Schemas.UserOut {
        let deviceID: String
        do {
            deviceID = try await store.deviceID()
        } catch {
            throw .storage(error)
        }
        let body = TokenRequest(email: email, password: password, deviceID: deviceID, label: DeviceLabel.make(deviceName))

        let answer: TokenResponse
        do {
            let endpoint = try Endpoint<TokenResponse>.json(.post, "/api/auth/token", body: body, authorization: .none)
            answer = try await client.send(endpoint)
        } catch {
            Self.log.notice("sign-in refused: \(String(describing: Self.summary(error)), privacy: .public)")
            throw Self.map(error)
        }

        do {
            try await store.save(Credential(token: answer.token, userID: answer.user.id, expiresAt: answer.expiresAt))
        } catch {
            throw .storage(error)
        }
        return answer.user
    }

    /// Signs this device out: forgets the token locally first (so nothing
    /// else is sent with it and `signOuts` yields `.signedOut`, whatever 401s
    /// in-flight requests get afterwards), then ends the session on the
    /// server with `DELETE /api/auth/token`, that token passed explicitly and
    /// bounded by `signOutTimeout`. The server's answer, a network failure or
    /// cancellation change nothing locally. The device id is kept.
    ///
    /// Throws only when the Keychain refused to delete the token (see
    /// `CredentialStore.clear()`): the app is signed out all the same, but
    /// the token would be found again at the next launch, so the UI should
    /// say so.
    public func signOut() async throws(SecretStoreError) {
        let (token, deleteError) = await store.signOutLocally()
        if let token {
            let endpoint = Endpoint<EmptyResponse>(
                .delete, "/api/auth/token", authorization: .token(token), timeout: Self.signOutTimeout)
            do {
                _ = try await client.send(endpoint)
            } catch {
                Self.log.notice("sign-out request failed (\(Self.summary(error), privacy: .public)); signed out locally")
            }
        }
        if let deleteError { throw deleteError }
    }

    static func map(_ error: APIError) -> SignInError {
        switch error {
        case .unauthorized: .invalidCredentials
        case .rateLimited(let retryAfter, _): .rateLimited(retryAfter: retryAfter)
        case .unprocessable(let detail): .rejected(fields: fields(of: detail))
        case .transport(let code): .network(code)
        case .cancelled: .cancelled
        case .decoding, .invalidRequest: .unexpectedResponse
        case .forbidden: .server(status: 403)
        case .notFound: .server(status: 404)
        case .conflict: .server(status: 409)
        case .server(let status, _), .http(let status, _), .redirected(let status): .server(status: status)
        }
    }

    private static func fields(of detail: ErrorDetail?) -> [String] {
        guard case .validation(let issues) = detail else { return [] }
        var seen: [String] = []
        for field in issues.compactMap(\.field) where !seen.contains(field) { seen.append(field) }
        return seen
    }

    /// The status-level summary that is safe to log.
    private static func summary(_ error: APIError) -> String {
        switch error {
        case .unauthorized: "401"
        case .rateLimited: "429"
        case .unprocessable: "422"
        case .transport(let code): "transport \(code.rawValue)"
        case .forbidden: "403"
        case .notFound: "404"
        case .conflict: "409"
        case .server(let status, _), .http(let status, _), .redirected(let status): "\(status)"
        case .decoding: "decoding"
        case .invalidRequest: "invalid request"
        case .cancelled: "cancelled"
        }
    }
}

/// `POST /api/auth/token`'s body. Never printed: its description and mirror
/// leave the password and address out.
struct TokenRequest: Encodable, Sendable, CustomStringConvertible, CustomDebugStringConvertible, CustomReflectable {
    let email: String
    let password: String
    let deviceID: String
    /// Omitted from the JSON when `nil`.
    let label: String?

    enum CodingKeys: String, CodingKey {
        case email, password, label
        case deviceID = "device_id"
    }

    var description: String { "TokenRequest(redacted)" }
    var debugDescription: String { description }
    var customMirror: Mirror { Mirror(self, children: [], displayStyle: .struct) }
}

/// `POST /api/auth/token`'s answer (`TokenOut`), decoded into a
/// `BearerToken` so the token is redacted from here on. The generated
/// `Components.Schemas.TokenOut` is deliberately not used: it would hold the
/// token as a plain, printable `String`.
struct TokenResponse: Decodable, Sendable {
    let token: BearerToken
    let expiresAt: Date
    let user: Components.Schemas.UserOut

    enum CodingKeys: String, CodingKey {
        case token, user
        case expiresAt = "expires_at"
    }
}
