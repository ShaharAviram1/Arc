import Foundation
import Testing

// A TRIPWIRE, NOT PROOF (the sibling of ArcShowTests/ViewWriteTripwireTests).
// The app's views are not unit tested, so this reads source text and checks
// that the player's writes stay where the non-negotiables put them:
// - in PlayerModel, `source.demand(` is called only by `requestDemand`,
//   which only `pressFetch` and `demandOnPlayPress` call; `demandOnPlayPress`
//   is guarded by `opened == .playPress` and called only from `apply` for
//   the opening read's answer, which only `open` asks for;
//   `source.setWatched(` only by `toggleWatched`; `source.report(` only by
//   `deliver`, which only `send` calls, which only the ProgressReporter's
//   closure calls;
// - in the app, `pressFetch(` and `toggleWatched(` are called only from
//   Features/Player, each as the body of a `Button {` action, never on a line
//   with `.task`, `onAppear`, `onChange` or a Binding;
// - a `.playPress` player route is built only at the listed play controls,
//   each as a `NavigationLink(value:`, and nowhere in ArcKit's sources but
//   the type itself; every other player route (and the DEBUG dev launch's)
//   is a `.link`; the dev launch's code calls nothing that writes but the
//   sign-in.
// - (T6b) moving to the next episode — the countdown or the end card —
//   builds a `NextPlayer` only in the model's `moveOn`, whose origin is the
//   constant `.link`, and hands it on only there (`onNext`);
// - (T6b review fixes) every player of a screen is built by `PlayerSession`
//   through one `make(` in `build`, asked for the route (`.route`) once and
//   otherwise only for `.link(`; the screen's factory has exactly two
//   builds — `.route` with the route's origin, `.link` with `opened: .link`
//   — and there is no rebuild path.
// It catches a call added somewhere automatic by someone not thinking about
// it; a determined rename or indirection gets past it. Review still has to
// look.
//
// Under `swift test` on the Mac the sources must be readable, so a failure
// to read them FAILS here; only the simulator run (`make ios-test`), whose
// test process may not see the checkout, skips, saying why.

private enum PlayerSources {
    static let ios = URL(filePath: #filePath)
        .deletingLastPathComponent() // ArcPlaybackTests
        .deletingLastPathComponent() // Tests
        .deletingLastPathComponent() // ArcKit
        .deletingLastPathComponent() // ios
    static let app = ios.appending(path: "Arc")
    static let kitSources = ios.appending(path: "ArcKit/Sources")
    static let model = ios.appending(path: "ArcKit/Sources/ArcPlayback/PlayerModel.swift")

    static let readable = FileManager.default.isReadableFile(atPath: model.path(percentEncoded: false))
        && FileManager.default.fileExists(atPath: app.appending(path: "Features/Player/PlayerScreen.swift").path(percentEncoded: false))

    /// Every Swift file under `root`: (path relative to it, code lines),
    /// comment lines blanked so line numbers still hold.
    static func files(under root: URL) throws -> [(name: String, lines: [String])] {
        let enumerator = FileManager.default.enumerator(at: root, includingPropertiesForKeys: nil)
        var files: [(String, [String])] = []
        while let url = enumerator?.nextObject() as? URL {
            guard url.pathExtension == "swift" else { continue }
            let name = String(url.path(percentEncoded: false).dropFirst(root.path(percentEncoded: false).count))
                .trimmingCharacters(in: CharacterSet(charactersIn: "/"))
            files.append((name, try code(url)))
        }
        return files
    }

    static func appFiles() throws -> [(name: String, lines: [String])] { try files(under: app) }

    static func code(_ url: URL) throws -> [String] {
        try String(contentsOf: url, encoding: .utf8)
            .components(separatedBy: "\n")
            .map { $0.trimmingCharacters(in: .whitespaces).hasPrefix("//") ? "" : $0 }
    }

    /// For each line of the model, the function it is in.
    static func modelFunctions() throws -> [(function: String, line: String)] {
        var current = ""
        return try code(model).map { line in
            if let range = line.range(of: #"func (\w+)"#, options: .regularExpression) {
                current = String(line[range].dropFirst("func ".count))
            }
            return (current, line)
        }
    }

    /// The function whose body holds `line` in the model, and that body.
    static func body(of function: String) throws -> [String] {
        try modelFunctions().filter { $0.function == function }.map(\.line)
    }
}

extension Trait where Self == ConditionTrait {
    /// On the Mac the sources are always read (a failure to read them is a
    /// failure); in the simulator run the test process may not see them.
    static var playerSourcesReadable: Self {
        #if os(macOS)
        .enabled("the sources are read under swift test on the Mac; a missing file fails") { true }
        #else
        .enabled(if: PlayerSources.readable, "the app's sources (ios/Arc) are not readable from the simulator's test process")
        #endif
    }
}

@Suite("Player write tripwire", .playerSourcesReadable)
struct PlayerTripwireTests {
    func callers(of token: String) throws -> Set<String> {
        Set(try PlayerSources.modelFunctions().filter { $0.line.contains(token) }.map(\.function))
    }

    @Test func theSourcesAreRead() {
        #expect(PlayerSources.readable, "cannot read \(PlayerSources.model.path(percentEncoded: false))")
    }

    @Test func theModelDemandsOnlyFromTheFetchPressOrThePlayPress() throws {
        #expect(try callers(of: "source.demand(") == ["requestDemand"])
        #expect(try callers(of: "requestDemand(") == ["requestDemand", "pressFetch", "demandOnPlayPress"])
        #expect(try callers(of: "demandOnPlayPress(") == ["demandOnPlayPress", "apply"])
        let guardLine = try PlayerSources.body(of: "demandOnPlayPress").map { $0.trimmingCharacters(in: .whitespaces) }
        #expect(guardLine.contains("guard opened == .playPress, offersFetch else { return }"))
        let call = try PlayerSources.body(of: "apply").filter { $0.contains("demandOnPlayPress(") }
        #expect(call.map { $0.trimmingCharacters(in: .whitespaces) } == ["if opening { await demandOnPlayPress() }"])
        // Only open()'s read is the opening one.
        #expect(try callers(of: "opening: true") == ["open"])
    }

    @Test func theModelMarksOnlyFromTheWatchedPress() throws {
        #expect(try callers(of: "source.setWatched(") == ["toggleWatched"])
    }

    @Test func theModelReportsOnlyFromTheReporter() throws {
        #expect(try callers(of: "source.report(") == ["deliver"])
        #expect(try callers(of: "deliver(") == ["deliver", "send"])
        #expect(try callers(of: "send(position:") == ["send", "startPlayback"])
        let line = try PlayerSources.modelFunctions().first { $0.line.contains(".send(position:") }?.line
        #expect(line?.contains("self?.send(position: position, duration: duration)") == true)
        let reporterLines = try PlayerSources.code(PlayerSources.model).filter { $0.contains("ProgressReporter(clock:") }
        #expect(reporterLines.count == 1)
    }

    @Test func theViewsPressOnlyFromAButtonAction() throws {
        let files = try PlayerSources.appFiles()
        #expect(!files.isEmpty)
        let forbidden = ["onChange", ".task", "onAppear", "Binding(", "set:", "onReceive", "onDisappear"]
        for method in ["pressFetch", "toggleWatched"] {
            var sites: [(file: String, line: Int)] = []
            for file in files {
                for (index, line) in file.lines.enumerated() where line.contains("\(method)(") {
                    sites.append((file.name, index))
                    for token in forbidden {
                        #expect(!line.contains(token), "\(method) on a line with \(token): \(file.name):\(index + 1)")
                    }
                }
            }
            #expect(sites.count == 1, "\(method) is called from \(sites)")
            for site in sites {
                #expect(site.file.hasPrefix("Features/Player/"), "\(method) is called from \(site.file)")
                guard let file = files.first(where: { $0.name == site.file }) else { continue }
                #expect(file.lines[site.line].trimmingCharacters(in: .whitespaces) == "Task { await model.\(method)() }")
                let before = file.lines[..<site.line].last { !$0.trimmingCharacters(in: .whitespaces).isEmpty }
                #expect(before?.trimmingCharacters(in: .whitespaces) == "Button {", "\(method) is not a Button's action")
            }
        }
    }

    /// Nothing in the app reaches the player source's writes directly.
    @Test func theAppNeverCallsTheSourcesWrites() throws {
        for file in try PlayerSources.appFiles() {
            for (index, line) in file.lines.enumerated() {
                for token in [".demand(", ".setWatched(", ".report("] {
                    #expect(!line.contains(token), "\(token) in \(file.name):\(index + 1)")
                }
            }
        }
    }

    /// Every `.playPress` in the app, file by file: the play controls (each a
    /// `NavigationLink(value:` whose label is that control), and the one
    /// line that hands the origin to the player model.
    static let playPressSites: [String: [String]] = [
        // Continue watching card, Ready to watch card.
        "Features/Home/HomeCards.swift": [
            "NavigationLink(value: item.player.route(.playPress)) {",
            "NavigationLink(value: item.player.route(.playPress)) {",
        ],
        // The hero's Play / Resume button.
        "Features/Home/HomeBlocks.swift": ["NavigationLink(value: item.player.route(.playPress)) {"],
        // The Show header's Play.
        "Features/Show/ShowHeaderView.swift": ["NavigationLink(value: play.player.route(.playPress)) { label(play) }"],
        // A Show episode row's Play.
        "Features/Show/EpisodeRowView.swift": ["NavigationLink(value: player.route(.playPress)) { label }"],
        // The route's origin, mapped one to one onto the model's.
        "AppEnvironment.swift": ["case .playPress: .playPress"],
    ]

    @Test func aPlayPressRouteIsBuiltOnlyAtAPlayControl() throws {
        var found: [String: [String]] = [:]
        for file in try PlayerSources.appFiles() {
            for line in file.lines where line.contains(".playPress") {
                found[file.name, default: []].append(line.trimmingCharacters(in: .whitespaces))
            }
        }
        #expect(found == Self.playPressSites)
    }

    /// In ArcKit's sources a Play press exists only as the type and the
    /// model's guard: Home and Show hand the views a `PlayerTarget`.
    @Test func arcKitBuildsNoPlayPressRoute() throws {
        var found: [String] = []
        for file in try PlayerSources.files(under: PlayerSources.kitSources) {
            for line in file.lines where line.contains(".playPress") {
                found.append("\(file.name): \(line.trimmingCharacters(in: .whitespaces))")
            }
        }
        #expect(found == ["ArcPlayback/PlayerModel.swift: guard opened == .playPress, offersFetch else { return }"])
    }

    /// Any other player route the app builds is a link: every
    /// `AppRoute.player(` and `.route(` names its origin, and only the play
    /// controls above name a press.
    @Test func everyOtherPlayerRouteIsALink() throws {
        for file in try PlayerSources.appFiles() {
            for (index, line) in file.lines.enumerated() {
                let builds = line.contains(".player(episodeID:") || line.contains(".route(")
                guard builds, !line.contains(".playPress") else { continue }
                #expect(line.contains("opened: .link") || line.contains(".route(.link)"),
                        "a player route that is not a link: \(file.name):\(index + 1)")
            }
        }
    }

    /// The DEBUG dev launch opens the player as a link, builds read-only
    /// players, and calls nothing that writes but the sign-in.
    @Test func theDevLaunchOnlyReadsButForTheSignIn() throws {
        let lines = try PlayerSources.code(PlayerSources.app.appending(path: "AppEnvironment.swift"))
        let start = try #require(lines.firstIndex { $0.contains("private func startDevSignIn(") })
        let end = try #require(lines[start...].firstIndex { $0.hasPrefix("    #endif") })
        let dev = lines[start..<end].map { $0.trimmingCharacters(in: .whitespaces) }
        #expect(dev.contains("DevLaunch.playerRoute = dev.playerRoute"))
        #expect(dev.contains("DevLaunch.playerIsReadOnly = dev.playerIsReadOnly"))
        let awaits = dev.filter { $0.contains("await ") }
        #expect(awaits == [
            "for await state in Observations({ session.state }) {",
            "await session.signIn(email: dev.email, password: dev.password)",
        ])
        for token in [".playPress", ".demand(", ".report(", ".setWatched(", "pressFetch", "toggleWatched", "open()"] {
            #expect(!dev.contains { $0.contains(token) }, "\(token) in the dev launch")
        }
        // Every player is built through the dev gate.
        let all = lines.map { $0.trimmingCharacters(in: .whitespaces) }
        #expect(all.contains("let source = Self.devGated(base)"))
        #expect(all.contains("if DevLaunch.playerIsReadOnly { return ReadOnlyPlayerSource(base: base) }"))
        #expect(all.filter { $0.contains("PlayerModel(") }.count == 1)
    }

    /// The countdown and the end card hand over a `NextPlayer`, built only in
    /// `moveOn`, whose origin is always a link.
    @Test func theAdvanceBuildsOnlyALink() throws {
        #expect(try callers(of: "NextPlayer(") == ["moveOn"])
        #expect(try callers(of: "moveOn(") == ["playNext", "countdownTick", "moveOn"])
        #expect(try callers(of: "onNext?(") == ["moveOn"])
        let lines = try PlayerSources.code(PlayerSources.model).map { $0.trimmingCharacters(in: .whitespaces) }
        #expect(lines.contains("public var opened: Opening { .link }"))
    }

    /// The screen's factory builds the route's player with the route's
    /// origin and every other player as a link; nothing else builds one.
    @Test func theScreenBuildsEveryOtherPlayerAsALink() throws {
        let screen = try PlayerSources.code(PlayerSources.app.appending(path: "Features/Player/PlayerScreen.swift"))
        let builds = screen.filter { $0.contains("opened:") && $0.contains("episodeID:") }
        #expect(builds.count == 2)
        #expect(builds.filter { $0.contains("opened: opened,") }.count == 1)
        #expect(builds.filter { $0.contains("opened: .link,") }.count == 1)
        let trimmed = screen.map { $0.trimmingCharacters(in: .whitespaces) }
        #expect(trimmed.filter { $0.hasPrefix("case .route:") }.count == 1)
        #expect(trimmed.filter { $0.hasPrefix("case .link(") }.count == 1)
        var calls = 0
        for file in try PlayerSources.appFiles() {
            calls += file.lines.filter { $0.contains("makePlayer(") && !$0.contains("func makePlayer(") }.count
        }
        #expect(calls == 2)
        #expect(!screen.contains { $0.contains("rebuild") })
    }

    /// The session asks its factory for the route at most once, guarded,
    /// and otherwise only for links.
    @Test func theSessionBuildsTheRouteOnceAndOtherwiseLinks() throws {
        let lines = try PlayerSources.code(PlayerSources.kitSources.appending(path: "ArcPlayback/PlayerSession.swift"))
            .map { $0.trimmingCharacters(in: .whitespaces) }
        #expect(lines.filter { $0.contains("make(") }.map { $0 } == ["guard let made = make(request) else { return }"])
        let builds = lines.filter { $0.contains("build(") && !$0.contains("func build(") }
        #expect(builds.filter { $0 == "build(.route)" }.count == 1)
        #expect(builds.filter { $0.hasPrefix("build(.link(episodeID:") }.count == 2)
        #expect(builds.count == 3)
        #expect(lines.contains("guard !routeBuilt else { return }"))
    }
}
