import Foundation
import Testing

// A TRIPWIRE, NOT PROOF (the sibling of ArcShowTests/ViewWriteTripwireTests).
// The app's views are not unit tested, so this reads source text and checks
// that the player's writes stay where the non-negotiables put them:
// - in PlayerModel, `source.demand(` is called only by `pressFetch`,
//   `source.setWatched(` only by `toggleWatched`, `source.report(` only by
//   `deliver`, which only `send` calls, which only the ProgressReporter's
//   closure calls;
// - in the app, `pressFetch(` and `toggleWatched(` are called only from
//   Features/Player, each as the body of a `Button {` action, never on a line
//   with `.task`, `onAppear`, `onChange` or a Binding.
// It catches a call added somewhere automatic by someone not thinking about
// it; a determined rename or indirection gets past it. Review still has to
// look.

private enum PlayerSources {
    static let ios = URL(filePath: #filePath)
        .deletingLastPathComponent() // ArcPlaybackTests
        .deletingLastPathComponent() // Tests
        .deletingLastPathComponent() // ArcKit
        .deletingLastPathComponent() // ios
    static let app = ios.appending(path: "Arc")
    static let model = ios.appending(path: "ArcKit/Sources/ArcPlayback/PlayerModel.swift")

    static let readable = FileManager.default.isReadableFile(atPath: model.path(percentEncoded: false))
        && FileManager.default.fileExists(atPath: app.appending(path: "Features/Player/PlayerScreen.swift").path(percentEncoded: false))

    /// Every app Swift file: (path relative to ios/Arc, code lines), comment
    /// lines blanked so line numbers still hold.
    static func appFiles() throws -> [(name: String, lines: [String])] {
        let enumerator = FileManager.default.enumerator(at: app, includingPropertiesForKeys: nil)
        var files: [(String, [String])] = []
        while let url = enumerator?.nextObject() as? URL {
            guard url.pathExtension == "swift" else { continue }
            let name = String(url.path(percentEncoded: false).dropFirst(app.path(percentEncoded: false).count))
                .trimmingCharacters(in: CharacterSet(charactersIn: "/"))
            files.append((name, try code(url)))
        }
        return files
    }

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
}

@Suite("Player write tripwire", .enabled(if: PlayerSources.readable, "the app's sources (ios/Arc) are not readable from this test process"))
struct PlayerTripwireTests {
    func callers(of token: String) throws -> Set<String> {
        Set(try PlayerSources.modelFunctions().filter { $0.line.contains(token) }.map(\.function))
    }

    @Test func theModelDemandsOnlyFromTheFetchPress() throws {
        #expect(try callers(of: "source.demand(") == ["pressFetch"])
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
}
