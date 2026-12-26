import Foundation

public enum HTTPMethod: String, Sendable {
    case get = "GET"
    case post = "POST"
    case put = "PUT"
    case patch = "PATCH"
    case delete = "DELETE"

    /// The methods the server's CSRF check guards (`csrf.UNSAFE_METHODS`).
    public var isUnsafe: Bool { self != .get }
}

/// Which credential a request carries.
public enum RequestAuthorization: Sendable {
    /// None (sign-in itself, public routes).
    case none
    /// The stored device token. A 401 answer clears it (once) and signals
    /// sign-out; with no stored token the request fails as `.unauthorized`
    /// without being sent.
    case session
    /// This token, with no effect on the store if it is refused (sign-out
    /// uses it so its own DELETE cannot race the store it is clearing).
    case token(BearerToken)
}

/// The answer type of an endpoint that returns no body (204).
public struct EmptyResponse: Decodable, Sendable, Equatable {
    public init() {}
}

/// One API call: method, path under the base URL, query, JSON body, and the
/// type its 2xx body decodes to.
public struct Endpoint<Response: Decodable & Sendable>: Sendable {
    public var method: HTTPMethod
    /// Starts with `/api/`. Built from ids, never from free user text.
    public var path: String
    public var query: [URLQueryItem]
    public var body: Data?
    public var authorization: RequestAuthorization
    /// Per-request timeout; `nil` keeps the session's.
    public var timeout: TimeInterval?

    public init(
        _ method: HTTPMethod,
        _ path: String,
        query: [URLQueryItem] = [],
        body: Data? = nil,
        authorization: RequestAuthorization = .session,
        timeout: TimeInterval? = nil
    ) {
        self.method = method
        self.path = path
        self.query = query
        self.body = body
        self.authorization = authorization
        self.timeout = timeout
    }

    /// An endpoint with `value` encoded as its JSON body.
    public static func json(
        _ method: HTTPMethod,
        _ path: String,
        body value: some Encodable,
        authorization: RequestAuthorization = .session,
        timeout: TimeInterval? = nil
    ) throws(APIError) -> Endpoint {
        let data: Data
        do {
            data = try ArcJSON.encoder().encode(value)
        } catch {
            throw .invalidRequest
        }
        return Endpoint(method, path, body: data, authorization: authorization, timeout: timeout)
    }
}
