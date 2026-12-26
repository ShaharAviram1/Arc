import Foundation
import Testing

// A TRIPWIRE, NOT PROOF. The app's views are not unit tested, so this reads
// their source text and checks that the Show model's writing methods (MAL
// non-negotiable: a list write only from an explicit pick) are called from
// one place: a choice's Button action in ListControls.swift. It catches a
// call added to `.task`, `onAppear`, `onChange` or a Binding setter by
// someone not thinking about it; it does not understand Swift, and a
// determined rename or indirection gets past it. Review still has to look.

/// The app's sources, found from this file's path (ios/ArcKit/Tests/…).
enum AppSources {
    static let ios = URL(filePath: #filePath)
        .deletingLastPathComponent() // ArcShowTests
        .deletingLastPathComponent() // Tests
        .deletingLastPathComponent() // ArcKit
        .deletingLastPathComponent() // ios
    static let app = ios.appending(path: "Arc")
    static let model = ios.appending(path: "ArcKit/Sources/ArcShow/ShowModel.swift")

    /// The source tree is on disk (true under `swift test` on the Mac and
    /// for the simulator, which shares the Mac's file system).
    static let readable = FileManager.default.isReadableFile(atPath: model.path(percentEncoded: false))
        && FileManager.default.fileExists(atPath: app.appending(path: "Features/Show/ListControls.swift").path(percentEncoded: false))

    /// Every app Swift file: (path relative to ios/Arc, code lines). Comment
    /// lines are blanked so the line numbers still hold.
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
}

@Suite("Show view write tripwire", .enabled(if: AppSources.readable, "the app's sources (ios/Arc) are not readable from this test process"))
struct ViewWriteTripwireTests {
    /// The model's writing methods: those that call `perform(`, which is
    /// the only caller of `source.write(`.
    static func writers() throws -> Set<String> {
        var current = ""
        var writers: Set<String> = []
        var callers: Set<String> = []
        for line in try AppSources.code(AppSources.model) {
            if let range = line.range(of: #"func (\w+)"#, options: .regularExpression) {
                current = String(line[range].dropFirst("func ".count))
            }
            if line.contains("await perform(") { writers.insert(current) }
            if line.contains("source.write(") { callers.insert(current) }
        }
        #expect(callers == ["perform"], "only perform may call source.write")
        return writers
    }

    @Test func theModelWritesOnlyFromTheTwoPicks() throws {
        #expect(try Self.writers() == ["pickStatus", "pickScore"])
    }

    @Test func theViewsCallAWriterOnlyFromAChoiceButton() throws {
        let files = try AppSources.appFiles()
        #expect(!files.isEmpty)
        let forbidden = ["onChange", ".task", "onAppear", "Binding(", "set:"]

        for writer in try Self.writers() {
            var sites: [(file: String, line: Int)] = []
            for file in files {
                for (index, line) in file.lines.enumerated() where line.contains("\(writer)(") {
                    sites.append((file.name, index))
                    for token in forbidden {
                        #expect(!line.contains(token), "\(writer) on a line with \(token): \(file.name):\(index + 1)")
                    }
                }
            }
            // Exactly one call, in ListControls.swift, as the body of the
            // choice list's `pick` closure (`{ choice in`).
            #expect(sites.map(\.file) == ["Features/Show/ListControls.swift"], "\(writer) is called from \(sites)")
            if let site = sites.first, let file = files.first(where: { $0.name == site.file }) {
                let before = file.lines[..<site.line].last { !$0.trimmingCharacters(in: .whitespaces).isEmpty }
                #expect(before?.hasSuffix("{ choice in") == true, "\(writer) is not inside a choice's pick closure")
            }
        }
    }

    /// The choice list calls its `pick` closure only from a choice's Button.
    @Test func theChoiceListPicksOnlyFromAButtonAction() throws {
        let lines = try AppSources.code(AppSources.app.appending(path: "Features/Show/ListControls.swift"))
        let calls = lines.indices.filter { lines[$0].contains("pick(") }
        #expect(calls.count == 1)
        if let call = calls.first {
            #expect(lines[call].trimmingCharacters(in: .whitespaces) == "pick(choice.value)")
            #expect(lines[call - 1].trimmingCharacters(in: .whitespaces) == "Button {")
        }
    }
}
