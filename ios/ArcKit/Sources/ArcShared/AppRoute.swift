/// Where a tap inside a tab takes the user: the app's navigation-stack
/// destinations, defined once so every screen pushes the same values and the
/// task that builds a destination replaces only its view (M23: Show is T5c,
/// the Player T6a).
///
/// A route carries ids and, at most, a title to show while the destination
/// loads. **Opening a route never writes anything**: pushing `.player` opens
/// the player, and only an explicit Play press there may ask the server to
/// fetch an episode (spec FR-A14, FR-N3).
public enum AppRoute: Hashable, Sendable {
    /// A show's page.
    case show(animeID: Int, title: String? = nil)
    /// The player for one episode.
    case player(episodeID: Int, title: String? = nil, number: Int? = nil)
}
