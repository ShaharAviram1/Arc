import ArcAPI
import Foundation

/// What the show page reads and writes: the same calls the web Show page
/// makes for the parts built so far. One read, and the two list writes that
/// only an explicit pick in the list controls may call (spec FR-N2).
public protocol ShowSource: Sendable {
    /// `GET /api/anime/{id}`: the show, its episodes and the viewer's entry.
    func show(_ animeID: Int) async throws(APIError) -> AnimeDetail
    /// `PUT /api/list/{id}` (status or score) or `DELETE /api/list/{id}`
    /// (`.remove`). Returns the entry as the server now holds it, nil after
    /// a removal.
    func write(_ change: ListChange, animeID: Int) async throws(APIError) -> ListEntryOut?
}

/// `ShowSource` over the app's `APIClient`. Paths are built from ids only.
public struct APIShowSource: ShowSource {
    public let client: APIClient

    public init(client: APIClient) {
        self.client = client
    }

    public func show(_ animeID: Int) async throws(APIError) -> AnimeDetail {
        try await client.send(Endpoint<AnimeDetail>(.get, "/api/anime/\(animeID)"))
    }

    public func write(_ change: ListChange, animeID: Int) async throws(APIError) -> ListEntryOut? {
        let path = "/api/list/\(animeID)"
        if case .remove = change {
            _ = try await client.send(Endpoint<EmptyResponse>(.delete, path))
            return nil
        }
        return try await client.send(Endpoint<ListEntryOut>(.put, path, body: change.body))
    }
}
