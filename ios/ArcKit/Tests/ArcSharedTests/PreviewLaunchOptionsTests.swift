#if DEBUG
import Testing
@testable import ArcShared

// The screenshot launch arguments must do nothing on a real, signed-in
// launch: only a fixture session turns them on.
@Suite("Preview launch arguments")
struct PreviewLaunchOptionsTests {
    static let screenOptions = [
        "-arcPreviewShow", "airing", "-arcPreviewShowMenu", "status", "-arcPreviewShowAnchor", "episodes",
        "-arcPreviewHome", "failures", "-arcPreviewHomeAnchor", "week", "-arcPreviewAccountSheet", "-arcPreviewPlayer", "cues",
    ]

    @Test func screenOptionsAloneAreIgnored() {
        #expect(PreviewLaunchOptions(arguments: ["Arc"] + Self.screenOptions) == nil)
        for option in ["-arcPreviewShow", "-arcPreviewShowMenu", "-arcPreviewShowAnchor",
                       "-arcPreviewHomeAnchor", "-arcPreviewAccountSheet", "-arcPreviewHome", "-arcPreviewPlayer"] {
            #expect(PreviewLaunchOptions(arguments: ["Arc", option, "x"]) == nil, "\(option)")
        }
    }

    @Test func theSignedInFixtureSessionTurnsThemOn() throws {
        let options = try #require(PreviewLaunchOptions(arguments: ["Arc", "-arcPreviewSignedIn"] + Self.screenOptions))
        #expect(options.mode == .signedIn)
        #expect(options.opensAccountSheet)
        #expect(options.show == "airing")
        #expect(options.showMenu == "status")
        #expect(options.showAnchor == "episodes")
        #expect(options.home == "failures")
        #expect(options.homeAnchor == "week")
        #expect(options.player == "cues")
    }

    @Test func signedOutFixturesIgnoreTheScreenOptions() throws {
        for (flag, mode) in [("-arcPreviewSignedOut", PreviewLaunchOptions.Mode.signedOut),
                             ("-arcPreviewSignInError", .signInError),
                             ("-arcPreviewSessionEnded", .sessionEnded)] {
            let options = try #require(PreviewLaunchOptions(arguments: ["Arc", flag] + Self.screenOptions))
            #expect(options.mode == mode)
            #expect(!options.opensAccountSheet)
            #expect(options.show == nil && options.showMenu == nil && options.showAnchor == nil)
            #expect(options.home == nil && options.homeAnchor == nil)
            #expect(options.player == nil)
        }
    }

    @Test func aFlagWithNoValueIsNil() throws {
        let options = try #require(PreviewLaunchOptions(arguments: ["Arc", "-arcPreviewSignedIn", "-arcPreviewShow"]))
        #expect(options.show == nil)
    }
}
#endif
