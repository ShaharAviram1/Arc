import Foundation

/// Where `APIClient` gets the device token, and whom it tells when the
/// server refuses it. `ArcAuth.CredentialStore` is the app's implementation.
public protocol CredentialProvider: Sendable {
    /// The stored token, or `nil` when signed out.
    func bearerToken() async -> BearerToken?
    /// The server answered 401 to a request sent with `token`: forget it if
    /// it is still the stored one, and signal sign-out once for it.
    func tokenRejected(_ token: BearerToken) async
}

/// The app's HTTP client for Arc's JSON API (architecture §3 "iOS client
/// (M23)", Networking).
///
/// - `Authorization: Bearer <token>` is set per request, never in
///   `httpAdditionalHeaders`.
/// - Unsafe methods carry `Origin: <server origin>` so the CSRF check passes.
/// - No cookies: the session neither sends nor stores any, so the API is
///   authenticated by the bearer alone (a stray `arc_session` cookie could
///   otherwise reach the server, which ignores it under a bearer anyway).
/// - A 401 to a request sent with the stored token clears it through
///   `CredentialProvider.tokenRejected`.
/// - Redirects are never followed (`RedirectRefuser`): a 3xx ends the
///   request as `APIError.redirected`, so the bearer never travels to another
///   host and a hop that dropped it cannot end the session with a 401.
///
/// Stateless beyond its immutable configuration, hence a `Sendable` final
/// class rather than an actor.
public final class APIClient: Sendable {
    public let address: ServerAddress
    private let credentials: (any CredentialProvider)?
    private let session: URLSession

    /// - Parameter configuration: defaults to `sessionConfiguration()`; tests
    ///   pass one with a stub `URLProtocol` (keep the cookie settings).
    public init(
        address: ServerAddress,
        credentials: (any CredentialProvider)?,
        configuration: URLSessionConfiguration = APIClient.sessionConfiguration()
    ) {
        self.address = address
        self.credentials = credentials
        // The delegate is retained by the session for the client's lifetime.
        self.session = URLSession(configuration: configuration, delegate: RedirectRefuser(), delegateQueue: nil)
    }

    /// Ephemeral, with cookie handling and the response cache off: the API
    /// keeps nothing on disk, and a `Set-Cookie` (there should be none under a
    /// bearer) is neither stored nor sent back.
    public static func sessionConfiguration() -> URLSessionConfiguration {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.httpCookieAcceptPolicy = .never
        configuration.httpShouldSetCookies = false
        configuration.httpCookieStorage = nil
        configuration.urlCache = nil
        configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
        configuration.waitsForConnectivity = false
        return configuration
    }

    // MARK: Requests

    /// Sends `endpoint` and decodes its 2xx body (none for `EmptyResponse`).
    public func send<Response>(_ endpoint: Endpoint<Response>) async throws(APIError) -> Response {
        let (data, _) = try await perform(endpoint)
        if Response.self == EmptyResponse.self, let empty = EmptyResponse() as? Response {
            return empty
        }
        do {
            return try ArcJSON.decoder().decode(Response.self, from: data)
        } catch let error as DecodingError {
            throw .decoding(Self.describe(error))
        } catch {
            throw .decoding("")
        }
    }

    /// The request `endpoint` becomes, with `token` as its bearer. Internal so
    /// tests can check the headers without a network round-trip.
    func makeRequest<Response>(_ endpoint: Endpoint<Response>, token: BearerToken?, accept: String = "application/json") throws(APIError) -> URLRequest {
        guard endpoint.path.hasPrefix("/"),
              var parts = URLComponents(url: address.baseURL, resolvingAgainstBaseURL: false)
        else { throw .invalidRequest }
        parts.path += endpoint.path
        parts.queryItems = endpoint.query.isEmpty ? nil : endpoint.query
        guard let url = parts.url else { throw .invalidRequest }

        var request = URLRequest(url: url)
        request.httpMethod = endpoint.method.rawValue
        request.httpShouldHandleCookies = false
        request.cachePolicy = .reloadIgnoringLocalCacheData
        if let timeout = endpoint.timeout { request.timeoutInterval = timeout }
        request.setValue(accept, forHTTPHeaderField: "Accept")
        if let body = endpoint.body {
            request.httpBody = body
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        }
        if let token {
            request.setValue("Bearer \(token.secret)", forHTTPHeaderField: "Authorization")
        }
        if endpoint.method.isUnsafe {
            request.setValue(address.origin, forHTTPHeaderField: "Origin")
        }
        return request
    }

    /// The token `authorization` calls for; `.unauthorized` for `.session`
    /// while signed out.
    func token(for authorization: RequestAuthorization) async throws(APIError) -> BearerToken? {
        switch authorization {
        case .none:
            return nil
        case .token(let token):
            return token
        case .session:
            guard let token = await credentials?.bearerToken() else { throw .unauthorized }
            return token
        }
    }

    /// A 401 to a request sent with the stored token: tell the store.
    func handleUnauthorized(_ authorization: RequestAuthorization, token: BearerToken?) async {
        if case .session = authorization, let token {
            await credentials?.tokenRejected(token)
        }
    }

    private func perform<Response>(_ endpoint: Endpoint<Response>) async throws(APIError) -> (Data, HTTPURLResponse) {
        let token = try await token(for: endpoint.authorization)
        let request = try makeRequest(endpoint, token: token)

        let data: Data
        let response: URLResponse
        do {
            (data, response) = try await session.data(for: request)
        } catch {
            let mapped = APIError.from(error)
            Log.api.error("\(endpoint.method.rawValue, privacy: .public) \(endpoint.path, privacy: .private) failed: \(String(describing: mapped), privacy: .public)")
            throw mapped
        }
        guard let http = response as? HTTPURLResponse else { throw .transport(.badServerResponse) }
        Log.api.debug("\(endpoint.method.rawValue, privacy: .public) \(endpoint.path, privacy: .private) -> \(http.statusCode, privacy: .public)")

        if (200..<300).contains(http.statusCode) {
            return (data, http)
        }
        if http.statusCode == 401 {
            await handleUnauthorized(endpoint.authorization, token: token)
        }
        throw APIError.from(
            status: http.statusCode,
            retryAfterHeader: http.value(forHTTPHeaderField: "Retry-After"),
            body: data
        )
    }

    private static func describe(_ error: DecodingError) -> String {
        let path: [any CodingKey]
        switch error {
        case .typeMismatch(_, let context), .valueNotFound(_, let context),
             .keyNotFound(_, let context), .dataCorrupted(let context):
            path = context.codingPath
            if case .keyNotFound(let key, _) = error {
                return (path + [key]).map(\.stringValue).joined(separator: ".")
            }
        @unknown default:
            return ""
        }
        return path.map(\.stringValue).joined(separator: ".")
    }

    // MARK: Event stream

    /// The server's live event stream (`GET /api/events`, architecture
    /// §5.9) as parsed messages, authenticated with the stored token.
    ///
    /// Ends when the server closes the stream; throws `APIError` for a non-2xx
    /// answer (a 401 clears the credential as for any request) or a transport
    /// failure. Cancelling the consuming task cancels the request. It does not
    /// reconnect: the caller decides when to open a new one (the server's
    /// `retry` field, if it ever sends one, arrives as `.retry`).
    public func events(path: String = "/api/events") -> AsyncThrowingStream<SSEMessage, any Error> {
        AsyncThrowingStream { continuation in
            let task = Task {
                do {
                    try await self.streamEvents(path: path) { continuation.yield($0) }
                    continuation.finish()
                } catch {
                    continuation.finish(throwing: APIError.from(error))
                }
            }
            continuation.onTermination = { _ in task.cancel() }
        }
    }

    /// The most of a non-2xx event-stream body read for its `detail`.
    static let errorBodyLimit = 65_536

    private func streamEvents(path: String, yield: (SSEMessage) -> Void) async throws {
        let endpoint = Endpoint<EmptyResponse>(.get, path)
        let token = try await token(for: endpoint.authorization)
        var request = try makeRequest(endpoint, token: token, accept: "text/event-stream")
        request.timeoutInterval = 60  // the server sends a comment every 25 s

        let (bytes, response) = try await session.bytes(for: request)
        guard let http = response as? HTTPURLResponse else { throw APIError.transport(.badServerResponse) }
        guard (200..<300).contains(http.statusCode) else {
            // Read at most `errorBodyLimit` bytes, then stop: a body that never
            // ends must not keep the call open.
            var body = Data()
            for try await byte in bytes {
                body.append(byte)
                if body.count >= Self.errorBodyLimit { break }
            }
            if http.statusCode == 401 { await handleUnauthorized(endpoint.authorization, token: token) }
            throw APIError.from(
                status: http.statusCode,
                retryAfterHeader: http.value(forHTTPHeaderField: "Retry-After"),
                body: body
            )
        }
        Log.events.debug("event stream open")

        var parser = SSEParser()
        for try await byte in bytes {
            if let message = parser.push(byte) { yield(message) }
        }
        Log.events.debug("event stream closed by the server")
    }
}

/// Refuses every HTTP redirect, for requests and the event stream alike: the
/// session then completes with the 3xx itself. Arc's API never redirects.
final class RedirectRefuser: NSObject, URLSessionTaskDelegate, Sendable {
    func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest
    ) async -> URLRequest? {
        Log.api.notice("refused a \(response.statusCode, privacy: .public) redirect")
        return nil
    }
}
