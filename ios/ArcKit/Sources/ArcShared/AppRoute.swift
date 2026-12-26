/// Where a tap inside a tab takes the user: the app's navigation-stack
/// destinations, defined once so every screen pushes the same values and the
/// task that builds a destination replaces only its view (M23: Show is T5c,
/// the Player T6a).
///
/// A route carries ids and, at most, a title to show while the destination
/// loads. **Opening a route never writes anything by itself.** The player's
/// route says how it was opened (`PlayerOrigin`, FR-N3 item 5): only a route
/// built by a control whose purpose is to play that episode is a
/// `.playPress`, and only then may the player ask the server to fetch an
/// episode it lacks (once, as the web's Play does). Everything else — a
/// widget or notification link, a DEBUG launch, any programmatic
/// navigation — is a `.link`, which only reads and offers the waiting view's
/// own Fetch button (spec FR-A14, FR-N3).
public enum AppRoute: Hashable, Sendable {
    /// How the player was opened. No default: every site that builds a
    /// player route chooses.
    public enum PlayerOrigin: Hashable, Sendable {
        /// The user pressed a Play control for this episode.
        case playPress
        /// Anything else.
        case link
    }

    /// A show's page.
    case show(animeID: Int, title: String? = nil)
    /// The player for one episode.
    case player(episodeID: Int, title: String?, number: Int?, opened: PlayerOrigin)
}

/// An episode a screen offers to play, before it is a route: the view's
/// Play control turns it into one (`route(.playPress)`), so the origin is
/// chosen where the press is.
public struct PlayerTarget: Hashable, Sendable {
    public var episodeID: Int
    public var title: String?
    public var number: Int?

    public init(episodeID: Int, title: String?, number: Int?) {
        self.episodeID = episodeID
        self.title = title
        self.number = number
    }

    /// The player's route, opened as `opened` says.
    public func route(_ opened: AppRoute.PlayerOrigin) -> AppRoute {
        .player(episodeID: episodeID, title: title, number: number, opened: opened)
    }
}
