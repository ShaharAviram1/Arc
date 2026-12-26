import ArcAPI
import Foundation

public typealias Health = Components.Schemas.Health

/// What Home reads: the same five calls the web Home makes, and the event
/// stream it listens to. **Read only**: every call is a GET (spec FR-N2;
/// `HomeModel` never writes).
public protocol HomeSource: Sendable {
    /// `GET /api/home`: the shelves, failures, arriving list and counts.
    func home() async throws(APIError) -> HomePage
    /// `GET /api/schedule`: the current season's dated week (Airing this
    /// week, and the season the recommendations are drawn from).
    func schedule() async throws(APIError) -> SchedulePage
    /// `GET /api/recs`: the latest recommendation run (Picked for you).
    func recs() async throws(APIError) -> RecsIndex
    /// `GET /api/list`: the viewer's list (the genres the season is ranked by).
    func list() async throws(APIError) -> [ListRow]
    /// `GET /api/health`: the footer's API line and TMDB's attribution.
    func health() async throws(APIError) -> Health
    /// `GET /api/events`: the live episode-state events.
    func events() -> AsyncThrowingStream<SSEMessage, any Error>
}

/// `HomeSource` over the app's `APIClient`.
public struct APIHomeSource: HomeSource {
    public let client: APIClient

    public init(client: APIClient) {
        self.client = client
    }

    public func home() async throws(APIError) -> HomePage {
        try await client.send(Endpoint<HomePage>(.get, "/api/home"))
    }

    public func schedule() async throws(APIError) -> SchedulePage {
        try await client.send(Endpoint<SchedulePage>(.get, "/api/schedule"))
    }

    public func recs() async throws(APIError) -> RecsIndex {
        try await client.send(Endpoint<RecsIndex>(.get, "/api/recs"))
    }

    public func list() async throws(APIError) -> [ListRow] {
        try await client.send(Endpoint<[ListRow]>(.get, "/api/list"))
    }

    public func health() async throws(APIError) -> Health {
        // A public route: no credential, so it can say "unreachable" without
        // ever ending the session.
        try await client.send(Endpoint<Health>(.get, "/api/health", authorization: .none))
    }

    public func events() -> AsyncThrowingStream<SSEMessage, any Error> {
        client.events()
    }
}

/// What a live event means for Home: a port of `staleKeys` in
/// client/src/lib/events.ts, for the one query Home owns. An episode state
/// change makes Home stale; artwork, offline copies and unknown kinds do not.
public enum HomeEvents {
    public static let episodeState = "episode_state"

    /// True when `event` is an Arc event (`kind` a string, `anime_id` a
    /// number) that makes Home stale.
    public static func makesHomeStale(_ event: SSEEvent) -> Bool {
        guard let data = event.data.data(using: .utf8),
              let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let kind = object["kind"] as? String,
              let animeID = object["anime_id"] as? NSNumber,
              CFGetTypeID(animeID) != CFBooleanGetTypeID()
        else { return false }
        return kind == episodeState
    }
}
