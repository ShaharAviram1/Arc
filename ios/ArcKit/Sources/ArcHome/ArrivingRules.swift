import ArcAPI
import Foundation

// Arriving now (M22, FR-W1, FR-A14, FR-A17): the one place on Home that says
// what Arc is doing about a file. A port of client/src/pages/home/
// ArrivingPanel.tsx and `arrivingPhase` / `hasMovingArrival` from
// client/src/lib/schedule.ts.

public typealias ArrivingEntry = Components.Schemas.ArrivingEntry
public typealias OpenCount = Components.Schemas.OpenCount

public enum ArrivingPhase: Sendable, Hashable {
    case downloading, preparing, searching
}

public enum ArrivingRules {
    /// How often Home asks again while a bar on the panel is moving: the
    /// events say when a state changes, not how far a download has got.
    public static let refreshInterval: Duration = .seconds(30)

    /// Where an arriving episode is. Any other state reads as searching: the
    /// one phase that promises no number.
    public static func phase(_ state: Components.Schemas.EpisodeState) -> ArrivingPhase {
        switch state {
        case .downloading: .downloading
        case .downloaded, .matching, .matched, .preparing: .preparing
        default: .searching
        }
    }

    /// True when a row on the panel has a number that moves.
    public static func hasMovingArrival(_ home: HomePage?) -> Bool {
        (home?.arriving ?? []).contains { phase($0.state) != .searching }
    }

    /// "62%" from 0–1.
    static func percent(_ value: Double) -> String {
        "\(Int((min(max(value, 0), 1) * 100).rounded()))%"
    }

    /// What a row says at its right: "62% · 12 seeders", "Preparing · 40%",
    /// "Searching". The phase is always in words.
    public static func note(_ entry: ArrivingEntry) -> String {
        let phase = phase(entry.state)
        if phase == .searching { return "Searching" }
        var parts: [String] = []
        if phase == .preparing {
            parts.append("Preparing")
            if let progress = entry.progress { parts.append(percent(progress)) }
        } else {
            parts.append(entry.progress.map(percent) ?? "Downloading")
            if let seeders = entry.seeders { parts.append("\(seeders) seeder\(seeders == 1 ? "" : "s")") }
        }
        return parts.joined(separator: " · ")
    }

    /// The bar's value, 0–1; nil for an indeterminate bar. No bar at all
    /// while searching (`showsBar`).
    public static func barValue(_ entry: ArrivingEntry) -> Double? {
        entry.progress.map { min(max($0, 0), 1) }
    }

    public static func showsBar(_ entry: ArrivingEntry) -> Bool {
        phase(entry.state) != .searching
    }

    /// "2 of 3 on demand", or "2 on demand" with no cap (max 0).
    static func countText(_ count: OpenCount, _ noun: String) -> String {
        count.max > 0 ? "\(count.open) of \(count.max) \(noun)" : "\(count.open) \(noun)"
    }

    /// The open demands and keeps against their caps; a count of nothing is left out.
    public static func counts(demand: OpenCount?, keep: OpenCount?) -> [String] {
        var texts: [String] = []
        if let demand, demand.open > 0 { texts.append(countText(demand, "on demand")) }
        if let keep, keep.open > 0 { texts.append(countText(keep, "kept")) }
        return texts
    }

    /// The small chips under a row: the viewer's own demand and keep.
    public static func chips(_ entry: ArrivingEntry) -> [Chip] {
        var chips: [Chip] = []
        if entry.demanded == true { chips.append(Chip(.demand, "On demand")) }
        if entry.kept == true { chips.append(Chip(.onDevice, "Kept")) }
        return chips
    }
}
