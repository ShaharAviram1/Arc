import ArcAPI
import Foundation
import ImageIO
import Synchronization
import os

/// A decoded picture, ready to draw. Immutable once made.
public struct Artwork: @unchecked Sendable {
    public let image: CGImage
    public var width: Int { image.width }
    public var height: Int { image.height }
    /// Width over height.
    public var aspect: Double { height > 0 ? Double(width) / Double(height) : 0 }
}

/// What the app's artwork views ask for pictures. `ArtworkLoader` is the real
/// one; the DEBUG screenshot launch uses one that fetches nothing.
public protocol ArtworkSource: Sendable {
    /// The picture at `url` (absolute, or a path under the server's address),
    /// decoded no larger than `maxPixelSize` on its longer side. Throws when
    /// it cannot be had; cancelling the calling task cancels the download.
    func artwork(for url: String, maxPixelSize: Int) async throws -> Artwork
}

public enum ArtworkError: Error, Sendable, Equatable {
    case invalidURL
    case http(Int)
    case undecodable
}

/// Loads show and episode artwork (architecture §3 "iOS client (M23)").
///
/// - Its **own** `URLSession`, with a disk cache (the API session has none
///   and keeps nothing on disk) and no cookies.
/// - Today every picture is on another host (AniList's and TMDB's CDNs), and
///   the server has no artwork route, so these requests carry no credential.
///   A picture under the Arc server's own origin gets the device token as a
///   bearer, as an API call does; **no other host ever sees it**, including
///   one a same-origin request is redirected to (the header is dropped on
///   any redirect that leaves the origin).
/// - Decoded pictures are kept in memory (`memoryLimit` of them, oldest
///   dropped first), downsampled to the size asked for.
public final class ArtworkLoader: ArtworkSource {
    public let address: ServerAddress
    private let credentials: (any CredentialProvider)?
    private let session: URLSession
    private let memory: Mutex<MemoryCache>

    private static let log = Logger(subsystem: "dev.atomworks.arc", category: "artwork")

    public init(
        address: ServerAddress,
        credentials: (any CredentialProvider)?,
        configuration: URLSessionConfiguration = ArtworkLoader.sessionConfiguration(),
        memoryLimit: Int = 160
    ) {
        self.address = address
        self.credentials = credentials
        self.session = URLSession(configuration: configuration, delegate: OriginKeeper(origin: address.origin), delegateQueue: nil)
        self.memory = Mutex(MemoryCache(limit: memoryLimit))
    }

    /// Default configuration with a 200 MB disk cache under Caches/Artwork,
    /// cookies off, and the server's cache headers obeyed.
    public static func sessionConfiguration() -> URLSessionConfiguration {
        let configuration = URLSessionConfiguration.default
        configuration.httpCookieAcceptPolicy = .never
        configuration.httpShouldSetCookies = false
        configuration.httpCookieStorage = nil
        let directory = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first?
            .appendingPathComponent("Artwork", isDirectory: true)
        configuration.urlCache = URLCache(memoryCapacity: 0, diskCapacity: 200 * 1024 * 1024, directory: directory)
        configuration.requestCachePolicy = .useProtocolCachePolicy
        configuration.httpMaximumConnectionsPerHost = 6
        return configuration
    }

    /// `string` as an absolute http(s) URL: an absolute one as it is, a
    /// path resolved under the server's address. nil for anything else.
    public func resolve(_ string: String) -> URL? {
        guard !string.isEmpty else { return nil }
        let url: URL?
        if string.hasPrefix("/") && !string.hasPrefix("//") {
            url = URL(string: address.baseURL.absoluteString + string)
        } else {
            url = URL(string: string)
        }
        guard let url, let scheme = url.scheme?.lowercased(), scheme == "https" || scheme == "http", url.host() != nil
        else { return nil }
        return url
    }

    /// Whether `url` is on the Arc server's own origin.
    public func isSameOrigin(_ url: URL) -> Bool {
        OriginKeeper.origin(of: url) == address.origin
    }

    /// The request for `url`: a bearer only for the server's own origin.
    func makeRequest(_ url: URL, token: BearerToken?) -> URLRequest {
        var request = URLRequest(url: url)
        request.httpShouldHandleCookies = false
        request.setValue("image/*", forHTTPHeaderField: "Accept")
        if let token, isSameOrigin(url) {
            request.setValue("Bearer \(token.secret)", forHTTPHeaderField: "Authorization")
        }
        return request
    }

    public func artwork(for string: String, maxPixelSize: Int) async throws -> Artwork {
        guard let url = resolve(string) else { throw ArtworkError.invalidURL }
        let key = "\(maxPixelSize)|\(url.absoluteString)"
        if let cached = memory.withLock({ $0.get(key) }) { return cached }

        let token = isSameOrigin(url) ? await credentials?.bearerToken() : nil
        let (data, response) = try await session.data(for: makeRequest(url, token: token))
        if let http = response as? HTTPURLResponse, !(200..<300).contains(http.statusCode) {
            throw ArtworkError.http(http.statusCode)
        }
        try Task.checkCancellation()
        guard let artwork = Self.decode(data, maxPixelSize: maxPixelSize) else {
            Self.log.debug("could not decode artwork")
            throw ArtworkError.undecodable
        }
        memory.withLock { $0.set(key, artwork) }
        return artwork
    }

    /// Decodes and downsamples in one pass (ImageIO's thumbnail path).
    static func decode(_ data: Data, maxPixelSize: Int) -> Artwork? {
        guard let source = CGImageSourceCreateWithData(data as CFData, nil) else { return nil }
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceShouldCacheImmediately: true,
            kCGImageSourceThumbnailMaxPixelSize: max(1, maxPixelSize),
        ]
        guard let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) else { return nil }
        return Artwork(image: image)
    }

    /// How many decoded pictures are held (for tests).
    var memoryCount: Int { memory.withLock { $0.count } }
}

/// A small insertion-ordered cache: the oldest entry goes first.
struct MemoryCache {
    let limit: Int
    private var entries: [String: Artwork] = [:]
    private var order: [String] = []

    init(limit: Int) { self.limit = max(1, limit) }

    var count: Int { entries.count }

    func get(_ key: String) -> Artwork? { entries[key] }

    mutating func set(_ key: String, _ value: Artwork) {
        if entries.updateValue(value, forKey: key) == nil { order.append(key) }
        while order.count > limit {
            entries.removeValue(forKey: order.removeFirst())
        }
    }
}

/// Follows redirects, but drops `Authorization` from any hop that leaves the
/// server's origin, so the token never reaches another host.
final class OriginKeeper: NSObject, URLSessionTaskDelegate, Sendable {
    let origin: String

    init(origin: String) { self.origin = origin }

    static func origin(of url: URL) -> String? {
        guard var parts = URLComponents(url: url, resolvingAgainstBaseURL: true),
              let scheme = parts.scheme?.lowercased(), let host = parts.host?.lowercased()
        else { return nil }
        let defaults = ["http": 80, "https": 443]
        if parts.port == defaults[scheme] { parts.port = nil }
        let originHost = host.contains(":") && !host.hasPrefix("[") ? "[\(host)]" : host
        var text = "\(scheme)://\(originHost)"
        if let port = parts.port { text += ":\(port)" }
        return text
    }

    func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest
    ) async -> URLRequest? {
        guard let url = request.url, Self.origin(of: url) != origin else { return request }
        var stripped = request
        stripped.setValue(nil, forHTTPHeaderField: "Authorization")
        return stripped
    }
}
