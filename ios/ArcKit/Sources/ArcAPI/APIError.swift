import Foundation

/// Why a request failed, typed the way the app reacts to it
/// (`client/src/lib/api.ts` is the web client's equivalent).
public enum APIError: Error, Sendable, Equatable {
    /// 401. For a request sent with the stored credential this also cleared
    /// it (see `CredentialProvider.tokenRejected`).
    case unauthorized
    /// 403: a permission refusal, or `origin not allowed` from the CSRF check.
    case forbidden(ErrorDetail?)
    case notFound(ErrorDetail?)
    /// 409: a typed refusal (`{"detail": …}`).
    case conflict(ErrorDetail?)
    /// 422: the server's own words about what it refused. The server never
    /// echoes input on the credential routes, and `ErrorDetail` never keeps
    /// the `input` member FastAPI adds elsewhere.
    case unprocessable(ErrorDetail?)
    /// 429, with `Retry-After` in seconds when the server sent it.
    case rateLimited(retryAfter: TimeInterval?, detail: ErrorDetail?)
    /// 5xx.
    case server(status: Int, detail: ErrorDetail?)
    /// A 3xx. The client refuses every redirect (the API never sends one), so
    /// the bearer never follows one to another host and a hop that dropped
    /// the header cannot answer 401 and end the session. Never clears the
    /// credential.
    case redirected(status: Int)
    /// Any other non-2xx status.
    case http(status: Int, detail: ErrorDetail?)
    /// The request never got an HTTP answer.
    case transport(URLError.Code)
    /// The answer was not what the endpoint's type expects. Carries the
    /// coding path only, never a value from the body.
    case decoding(String)
    /// The request could not be built (an unencodable body, a bad path).
    case invalidRequest
    /// The task was cancelled.
    case cancelled

    static func from(status: Int, retryAfterHeader: String?, body: Data) -> APIError {
        let detail = ErrorDetail.parse(body)
        switch status {
        case 401: return .unauthorized
        case 403: return .forbidden(detail)
        case 404: return .notFound(detail)
        case 409: return .conflict(detail)
        case 422: return .unprocessable(detail)
        case 429: return .rateLimited(retryAfter: retryAfterHeader.flatMap(parseRetryAfter), detail: detail)
        case 300...399: return .redirected(status: status)
        case 500...599: return .server(status: status, detail: detail)
        default: return .http(status: status, detail: detail)
        }
    }

    static func from(_ error: any Error) -> APIError {
        if let api = error as? APIError { return api }
        if error is CancellationError { return .cancelled }
        if let url = error as? URLError {
            return url.code == .cancelled ? .cancelled : .transport(url.code)
        }
        return .transport(.unknown)
    }

    /// `Retry-After` as delay-seconds (what Arc sends). An HTTP-date is not
    /// used by the server and is read as "not given".
    static func parseRetryAfter(_ value: String) -> TimeInterval? {
        guard let seconds = Int(value.trimmingCharacters(in: .whitespaces)), seconds >= 0 else { return nil }
        return TimeInterval(seconds)
    }
}

/// The `detail` of an error body, in the shapes Arc's server uses.
public enum ErrorDetail: Sendable, Equatable {
    /// `{"detail": "a sentence"}`: most refusals.
    case message(String)
    /// `{"detail": {"code": …, "message": …}}`: review and manual release.
    case coded(code: String, message: String)
    /// `{"detail": [{loc, msg, type}, …]}`: FastAPI's validation error.
    case validation([ValidationIssue])
    /// `{"detail": {"field": "sentence", …}}`: a hand-written field map.
    case fields([String: String])

    /// The sentence to show, where there is one.
    public var message: String? {
        switch self {
        case .message(let text): text
        case .coded(_, let message): message
        case .validation(let issues): issues.first?.message
        case .fields(let map): map.sorted { $0.key < $1.key }.first?.value
        }
    }

    static func parse(_ body: Data) -> ErrorDetail? {
        guard !body.isEmpty else { return nil }
        return (try? JSONDecoder().decode(Envelope.self, from: body))?.detail
    }

    private struct Envelope: Decodable {
        let detail: ErrorDetail?

        enum CodingKeys: String, CodingKey { case detail }

        init(from decoder: any Decoder) throws {
            let container = try decoder.container(keyedBy: CodingKeys.self)
            if let text = try? container.decode(String.self, forKey: .detail) {
                detail = .message(text)
            } else if let issues = try? container.decode([ValidationIssue].self, forKey: .detail) {
                detail = .validation(issues)
            } else if let coded = try? container.decode(Coded.self, forKey: .detail) {
                detail = .coded(code: coded.code, message: coded.message)
            } else if let map = try? container.decode([String: String].self, forKey: .detail) {
                detail = .fields(map)
            } else {
                detail = nil
            }
        }
    }

    private struct Coded: Decodable {
        let code: String
        let message: String
    }
}

/// One entry of a FastAPI validation error. `input` is deliberately not
/// decoded: where the server includes it, it is what the user typed.
public struct ValidationIssue: Sendable, Equatable, Decodable {
    /// The location, e.g. `["body", "device_id"]`; integer indexes as text.
    public let location: [String]
    public let message: String
    public let type: String?

    enum CodingKeys: String, CodingKey {
        case location = "loc"
        case message = "msg"
        case type
    }

    public init(location: [String], message: String, type: String?) {
        self.location = location
        self.message = message
        self.type = type
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        location = try container.decodeIfPresent([LocationPart].self, forKey: .location)?.map(\.text) ?? []
        message = try container.decodeIfPresent(String.self, forKey: .message) ?? ""
        type = try container.decodeIfPresent(String.self, forKey: .type)
    }

    /// The field the issue is about (the location without its `body` prefix).
    public var field: String? {
        let parts = location.first == "body" ? Array(location.dropFirst()) : location
        return parts.isEmpty ? nil : parts.joined(separator: ".")
    }

    private struct LocationPart: Decodable {
        let text: String
        init(from decoder: any Decoder) throws {
            let container = try decoder.singleValueContainer()
            if let int = try? container.decode(Int.self) {
                text = String(int)
            } else {
                text = try container.decode(String.self)
            }
        }
    }
}
