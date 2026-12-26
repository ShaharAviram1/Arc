#if DEBUG
import ArcAPI
import Foundation

/// A `ShowSource` answering from `ShowFixtures`, with no network: for the
/// app's DEBUG screenshot launch argument and SwiftUI previews. A list pick
/// is answered locally (nothing leaves the device). Compiled out of Release.
public struct PreviewShowSource: ShowSource {
    public enum Variant: String, Sendable, CaseIterable {
        /// Dandadan, airing, mid-watch, with every kind of episode row.
        case airing
        /// Frieren, finished, in a rewatch pass.
        case rewatch
        /// The show cannot be loaded.
        case error
    }

    public let variant: Variant

    public init(_ variant: Variant) {
        self.variant = variant
    }

    /// The anime id each variant shows, for opening it directly.
    public var animeID: Int { variant == .rewatch ? 11 : 13 }

    private func decode<T: Decodable>(_ text: String) throws(APIError) -> T {
        do {
            return try ArcJSON.decoder().decode(T.self, from: Data(text.utf8))
        } catch {
            throw .decoding("fixture")
        }
    }

    public func show(_ animeID: Int) async throws(APIError) -> AnimeDetail {
        switch variant {
        case .airing: try decode(ShowFixtures.airing)
        case .rewatch: try decode(ShowFixtures.rewatch)
        case .error: throw .transport(.notConnectedToInternet)
        }
    }

    public func write(_ change: ListChange, animeID: Int) async throws(APIError) -> ListEntryOut? {
        var entry = (try await show(animeID)).list_entry
            ?? ListEntryOut(anime_id: animeID, progress: 0, status: .planned, updated_at: ShowFixtures.today)
        switch change {
        case .remove: return nil
        case .status(let status): entry.status = status
        case .score(let value): entry.score = value.number
        }
        return entry
    }
}
#endif
