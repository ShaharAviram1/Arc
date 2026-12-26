import ArcAPI
import ArcAuth
import Foundation

/// One progress report: `POST /api/progress`'s body (FR-S3), the web's
/// `ReportProgressInput`. The server reads the body raw (the schema has no
/// request model for it), so it is encoded here, field for field.
public struct ProgressReport: Sendable, Equatable, Encodable {
    public var episodeID: Int
    public var position: Double
    public var duration: Double

    public init(episodeID: Int, position: Double, duration: Double) {
        self.episodeID = episodeID
        self.position = position
        self.duration = duration
    }

    enum CodingKeys: String, CodingKey {
        case episodeID = "episode_id"
        case position = "position_s"
        case duration = "duration_s"
    }

    /// `{"duration_s":…,"episode_id":…,"position_s":…}`.
    public func body() throws(APIError) -> Data {
        guard position.isFinite, position >= 0, duration.isFinite, duration > 0 else { throw .invalidRequest }
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        do {
            return try encoder.encode(self)
        } catch {
            throw .invalidRequest
        }
    }
}

/// What the player hands AVPlayer: the stream's URL on Arc's server and the
/// session cookie that authenticates every request it makes (architecture
/// §3 "iOS client (M23)": `AVURLAssetHTTPCookiesKey`, never a shared jar).
public struct PlayerStream: @unchecked Sendable {
    public var url: URL
    public var cookies: [HTTPCookie]

    public init(url: URL, cookies: [HTTPCookie]) {
        self.url = url
        self.cookies = cookies
    }
}

/// Everything the player reads and writes: the web player's calls.
///
/// **The writes, and who may call them** (MAL and acquisition
/// non-negotiables):
/// - `report`: only `ProgressReporter`, from the user's own playback;
/// - `demand`: only the waiting view's explicit Fetch press, or once on the
///   opening `/play` answer of a player opened by an explicit Play press
///   (`PlayerModel.Opening.playPress`) for an episode the server lacks;
/// - `setWatched`: only the explicit mark-watched / un-mark button.
public protocol PlayerSource: Sendable {
    /// `GET /api/episodes/{id}/play`.
    func play(_ episodeID: Int) async throws(APIError) -> PlayInfo
    /// `POST /api/progress`.
    func report(_ report: ProgressReport) async throws(APIError) -> ProgressResult
    /// `POST /api/episodes/{id}/demand`, no body.
    func demand(_ episodeID: Int) async throws(APIError) -> DemandResult
    /// `POST` (mark) or `DELETE` (un-mark) `/api/episodes/{id}/watched`, no body.
    func setWatched(_ episodeID: Int, _ watched: Bool) async throws(APIError) -> ProgressResult
    /// The stream for a `playlist_url` the server sent, or nil when the path
    /// is not one of Arc's media paths or there is no session to carry.
    func stream(for playlistPath: String) async -> PlayerStream?
}

/// `PlayerSource` over the app's `APIClient`. Paths are built from ids only.
public struct APIPlayerSource: PlayerSource {
    public let client: APIClient
    private let credentials: any CredentialProvider

    public init(client: APIClient, credentials: any CredentialProvider) {
        self.client = client
        self.credentials = credentials
    }

    public static let progressPath = "/api/progress"

    public func play(_ episodeID: Int) async throws(APIError) -> PlayInfo {
        try await client.send(Endpoint<PlayInfo>(.get, "/api/episodes/\(episodeID)/play"))
    }

    public func report(_ report: ProgressReport) async throws(APIError) -> ProgressResult {
        try await client.send(Endpoint<ProgressResult>(.post, Self.progressPath, body: report.body()))
    }

    public func demand(_ episodeID: Int) async throws(APIError) -> DemandResult {
        try await client.send(Endpoint<DemandResult>(.post, "/api/episodes/\(episodeID)/demand"))
    }

    public func setWatched(_ episodeID: Int, _ watched: Bool) async throws(APIError) -> ProgressResult {
        try await client.send(Endpoint<ProgressResult>(watched ? .post : .delete, "/api/episodes/\(episodeID)/watched"))
    }

    public func stream(for playlistPath: String) async -> PlayerStream? {
        guard let url = Self.mediaURL(playlistPath, on: client.address),
              let token = await credentials.bearerToken(),
              let cookie = PlayerCookie.make(for: client.address, token: token)
        else { return nil }
        return PlayerStream(url: url, cookies: [cookie])
    }

    /// `playlist_url` resolved on the server's address: only a path under
    /// `/media/` with no `..`, query or other host is accepted (spec §7:
    /// media paths come from ids, never from anything else).
    public static func mediaURL(_ path: String, on address: ServerAddress) -> URL? {
        guard path.hasPrefix("/media/"), !path.contains(".."), !path.contains("?"), !path.contains("#"),
              !path.contains("//"),
              var parts = URLComponents(url: address.baseURL, resolvingAgainstBaseURL: false)
        else { return nil }
        parts.path += path
        return parts.url
    }
}

#if DEBUG
import os
import Synchronization

/// DEBUG only: a `PlayerSource` that reads through `base` and sends no
/// write. A dev launch that opens or times the player
/// (`DevSignIn.playerIsReadOnly`) builds every player over it, so an
/// automated open against the local server, which may hold a real
/// MyAnimeList link, can never report progress, demand, mark or un-mark.
/// Each write fails as an invalid request (never queued, never retried) and
/// the first one is logged.
public final class ReadOnlyPlayerSource: PlayerSource {
    private let base: any PlayerSource
    private let logged = Mutex(false)
    private static let log = Logger(subsystem: "dev.atomworks.arc", category: "player")

    public init(base: any PlayerSource) {
        self.base = base
    }

    public func play(_ episodeID: Int) async throws(APIError) -> PlayInfo {
        try await base.play(episodeID)
    }

    public func stream(for playlistPath: String) async -> PlayerStream? {
        await base.stream(for: playlistPath)
    }

    public func report(_ report: ProgressReport) async throws(APIError) -> ProgressResult {
        throw refuse("progress report")
    }

    public func demand(_ episodeID: Int) async throws(APIError) -> DemandResult {
        throw refuse("demand")
    }

    public func setWatched(_ episodeID: Int, _ watched: Bool) async throws(APIError) -> ProgressResult {
        throw refuse(watched ? "mark watched" : "un-mark")
    }

    private func refuse(_ what: String) -> APIError {
        let first = logged.withLock { done in
            defer { done = true }
            return !done
        }
        if first {
            Self.log.notice("dev launch: the player is read-only; a \(what, privacy: .public) and every later write is not sent")
        }
        return .invalidRequest
    }
}
#endif
