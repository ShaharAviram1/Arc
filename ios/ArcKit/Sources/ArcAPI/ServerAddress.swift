import Foundation

/// The Arc server the app talks to (`ARC_BASE_URL`), validated once.
///
/// `origin` is the value the app sends as `Origin` on every write, so the
/// server's `OriginCheckMiddleware` (server/arc/api/csrf.py) passes it
/// unchanged. It is spelled the way `arc.core.security.origin_of` canonicalises
/// one: scheme and host lower-cased, a default port dropped, no path.
public struct ServerAddress: Sendable, Hashable {
    /// The base URL with no trailing slash, query or fragment.
    public let baseURL: URL
    /// `scheme://host[:port]`.
    public let origin: String
    /// The host alone (lower-cased; IPv6 without brackets), as a cookie's domain.
    public let host: String
    /// Whether the server is reached over https (the cookie's `Secure` flag).
    public let isSecure: Bool

    private static let defaultPorts = ["http": 80, "https": 443]

    /// `nil` unless `url` is an absolute http(s) URL with a host and no
    /// credentials, query or fragment.
    public init?(_ url: URL) {
        guard var parts = URLComponents(url: url, resolvingAgainstBaseURL: false),
              let scheme = parts.scheme?.lowercased(),
              let defaultPort = Self.defaultPorts[scheme],
              let rawHost = parts.host, !rawHost.isEmpty,
              parts.user == nil, parts.password == nil,
              parts.query == nil, parts.fragment == nil
        else { return nil }

        let host = rawHost.lowercased()
        var path = parts.path
        while path.hasSuffix("/") { path.removeLast() }
        parts.scheme = scheme
        parts.host = host
        parts.path = path
        if parts.port == defaultPort { parts.port = nil }
        guard let base = parts.url else { return nil }

        let originHost = host.contains(":") && !host.hasPrefix("[") ? "[\(host)]" : host
        var origin = "\(scheme)://\(originHost)"
        if let port = parts.port { origin += ":\(port)" }

        self.baseURL = base
        self.origin = origin
        self.host = host.trimmingCharacters(in: CharacterSet(charactersIn: "[]"))
        self.isSecure = scheme == "https"
    }

    public init?(string: String) {
        guard let url = URL(string: string) else { return nil }
        self.init(url)
    }
}
