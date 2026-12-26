#if DEBUG
import ArcAPI
import Foundation

/// A `HomeSource` answering from `HomeFixtures`, with no network: for the
/// app's DEBUG screenshot launch argument and SwiftUI previews. Compiled out
/// of Release.
public struct PreviewHomeSource: HomeSource {
    public enum Variant: String, Sendable, CaseIterable {
        /// Something to resume, ready episodes, the week, arrivals, picks.
        case populated
        /// The same, with four failure rows.
        case failures
        /// A new account: nothing on the list, an empty season.
        case empty
        /// `/api/home` fails (the other calls answer).
        case error
    }

    public let variant: Variant

    public init(_ variant: Variant) {
        self.variant = variant
    }

    private func decode<T: Decodable>(_ text: String) throws(APIError) -> T {
        do {
            return try ArcJSON.decoder().decode(T.self, from: Data(text.utf8))
        } catch {
            throw .decoding("fixture")
        }
    }

    public func home() async throws(APIError) -> HomePage {
        switch variant {
        case .populated: try decode(HomeFixtures.homePopulated)
        case .failures: try decode(HomeFixtures.homeFailures)
        case .empty: try decode(HomeFixtures.homeEmpty)
        case .error: throw .transport(.notConnectedToInternet)
        }
    }

    public func schedule() async throws(APIError) -> SchedulePage {
        try decode(variant == .empty ? HomeFixtures.scheduleEmpty : HomeFixtures.schedule)
    }

    public func recs() async throws(APIError) -> RecsIndex {
        try decode(variant == .empty ? HomeFixtures.recsEmpty : HomeFixtures.recs)
    }

    public func list() async throws(APIError) -> [ListRow] {
        variant == .empty ? [] : try decode(HomeFixtures.list)
    }

    public func health() async throws(APIError) -> Health {
        try decode(HomeFixtures.health)
    }

    public func events() -> AsyncThrowingStream<SSEMessage, any Error> {
        AsyncThrowingStream { $0.finish() }
    }
}
#endif
