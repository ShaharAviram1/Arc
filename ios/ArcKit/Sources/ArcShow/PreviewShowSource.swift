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
        /// Dandadan with a real-length synopsis (two paragraphs, 15+ lines
        /// on an iPhone) and long alternative titles: for the fold.
        case long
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
        case .airing: return try decode(ShowFixtures.airing)
        case .rewatch: return try decode(ShowFixtures.rewatch)
        case .error: throw .transport(.notConnectedToInternet)
        case .long:
            var show: AnimeDetail = try decode(ShowFixtures.airing)
            show.title.romaji = "Dandadan: The Occult Battle Over the Turbo Granny's Cursed Golden Balls, Part One"
            show.title.native = "ダンダダン 第1期 ターボババアの呪いと金の玉をめぐるオカルト大決戦 前編"
            show.synopsis = Self.longSynopsis
            return show
        }
    }

    /// A synopsis as long as the catalogue's real ones (written for the
    /// preview, not a server answer): two paragraphs and a source line.
    static let longSynopsis = """
        Momo Ayase, a high school girl who believes in ghosts but not aliens, and Okarun, a classmate obsessed \
        with aliens who scoffs at ghosts, make a bet to prove each other wrong. Momo heads to a UFO hotspot and \
        Okarun to a haunted tunnel, and both find far more than they bargained for: Momo is abducted by aliens \
        who awaken her latent psychic powers, while Okarun is possessed by the Turbo Granny, a vengeful yokai \
        who steals something very precious from him.

        Now the two must work together against a widening circle of spirits, cryptids and visitors from beyond, \
        recover what was taken, and somehow survive the school term, all while discovering that the line between \
        the occult and the extraterrestrial was never as clear as either of them believed.

        (Source: MAL Rewrite)
        """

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
