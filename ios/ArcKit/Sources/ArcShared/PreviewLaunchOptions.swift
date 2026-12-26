#if DEBUG
/// The DEBUG screenshot launch arguments, parsed in one place.
///
/// **The gate.** Nothing here has any effect unless the launch also names a
/// fixture session (`-arcPreviewSignedIn`, `-arcPreviewSignedOut`,
/// `-arcPreviewSignInError`, `-arcPreviewSessionEnded`): those start the app
/// on a fake session with fixture data and no network. Without one, the
/// parser returns nil and the app runs against its real server untouched,
/// whatever else was passed. The screen options (`-arcPreviewAccountSheet`,
/// `-arcPreviewHome…`, `-arcPreviewShow…`, `-arcPreviewPlayer`) need the signed-in fixture
/// session and are ignored with any other.
public struct PreviewLaunchOptions: Sendable, Hashable {
    public enum Mode: Sendable, Hashable {
        case signedIn, signedOut, signInError, sessionEnded
    }

    public var mode: Mode
    /// `-arcPreviewAccountSheet`
    public var opensAccountSheet = false
    /// `-arcPreviewHome <variant>`
    public var home: String?
    /// `-arcPreviewHomeAnchor <anchor>`
    public var homeAnchor: String?
    /// `-arcPreviewShow <variant>`
    public var show: String?
    /// `-arcPreviewShowMenu <menu>`
    public var showMenu: String?
    /// `-arcPreviewShowAnchor <anchor>`
    public var showAnchor: String?
    /// `-arcPreviewPlayer <variant>`
    public var player: String?

    public init?(arguments: [String]) {
        if arguments.contains("-arcPreviewSignedIn") {
            mode = .signedIn
        } else if arguments.contains("-arcPreviewSignInError") {
            mode = .signInError
        } else if arguments.contains("-arcPreviewSessionEnded") {
            mode = .sessionEnded
        } else if arguments.contains("-arcPreviewSignedOut") {
            mode = .signedOut
        } else {
            return nil
        }
        guard mode == .signedIn else { return }

        func value(_ name: String) -> String? {
            guard let index = arguments.firstIndex(of: name), index + 1 < arguments.count else { return nil }
            return arguments[index + 1]
        }
        opensAccountSheet = arguments.contains("-arcPreviewAccountSheet")
        home = value("-arcPreviewHome")
        homeAnchor = value("-arcPreviewHomeAnchor")
        show = value("-arcPreviewShow")
        showMenu = value("-arcPreviewShowMenu")
        showAnchor = value("-arcPreviewShowAnchor")
        player = value("-arcPreviewPlayer")
    }
}
#endif
