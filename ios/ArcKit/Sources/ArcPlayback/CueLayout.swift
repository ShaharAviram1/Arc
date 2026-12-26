import Foundation

/// Where Arc draws text subtitles (spec FR-S11 item 1, FR-N3 item 1): the
/// placement rules of the web's overlay (client/src/player/SubtitleOverlay.tsx
/// and useBarClearance.ts), as pure functions the app's `SubtitleOverlay`
/// lays its cues out with.
///
/// - The **bottom** stack rests 6 % of the player's height above its bottom
///   edge, plus the bottom safe area. While the controls show it is lifted
///   just far enough that its lowest line clears the control bar's top edge
///   plus a 12 pt gap (`reservedBottom`); when they hide it goes back.
/// - The **top** stack, for a cue the release places at the top of the
///   picture (a sign), sits 6 % below the top edge plus the top safe area and
///   never moves: the top bar never moves subtitles (FR-S11).
/// - Several cues at once stack, one under the other, 0.4 % of the height
///   apart, and never overlap.
public enum CueLayout {
    /// The bottom stack's resting height and the top stack's inset, as a
    /// fraction of the player's height (the web's 6 %).
    public static let restFraction = 0.06
    /// The gap between the control bar's top edge and the lowest line
    /// (the web's `SUBTITLE_GAP_PX`).
    public static let barGap = 12.0
    /// Between two cues of one stack (the web's 0.4vh).
    public static let stackGapFraction = 0.004
    /// The side margins (the web's 5 %).
    public static let sideFraction = 0.05
    /// The cue text size (the web's 4.5vh). Of the player's shorter side, so
    /// in landscape it is the web's figure exactly, and a phone held upright
    /// does not get lines a sixth of its width tall.
    public static let fontFraction = 0.045
    /// The smallest cue text, in points.
    public static let minimumFont = 15.0

    /// The player's box: its size and the safe areas at its top and bottom.
    public struct Container: Sendable, Equatable {
        public var width: Double
        public var height: Double
        public var safeTop: Double
        public var safeBottom: Double

        public init(width: Double, height: Double, safeTop: Double = 0, safeBottom: Double = 0) {
            self.width = width
            self.height = height
            self.safeTop = safeTop
            self.safeBottom = safeBottom
        }
    }

    /// Whether a cue is placed at the top of the picture: a line position in
    /// the upper half. A cue with no position (`auto`) is the bottom, where
    /// nearly every line lives.
    public static func isTop(_ cue: SubtitleCue) -> Bool {
        guard let line = cue.linePercent, line.isFinite else { return false }
        return line < 50
    }

    /// The cues worth drawing, in their two stacks, each from the top of the
    /// screen down: a cue with no text is dropped; within a stack, a higher
    /// line comes first, and cues on the same line keep their order.
    public static func split(_ cues: [SubtitleCue]) -> (top: [SubtitleCue], bottom: [SubtitleCue]) {
        let shown = cues.enumerated().filter { !$0.element.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
        func ordered(_ list: [(offset: Int, element: SubtitleCue)]) -> [SubtitleCue] {
            list.sorted { a, b in
                let la = a.element.linePercent ?? 100, lb = b.element.linePercent ?? 100
                return la == lb ? a.offset < b.offset : la < lb
            }.map(\.element)
        }
        return (ordered(shown.filter { isTop($0.element) }), ordered(shown.filter { !isTop($0.element) }))
    }

    /// What the lowest line must clear, in points above the player's bottom
    /// edge: the bar's clearance (its height, its inset and the safe area
    /// under it) plus the gap while the controls show, 0 while they hide or
    /// before the bar has been measured.
    public static func reservedBottom(chromeShown: Bool, barClearance: Double) -> Double {
        chromeShown && barClearance > 0 ? barClearance + barGap : 0
    }

    /// How far above the player's bottom edge the bottom stack rests.
    public static func rest(_ container: Container) -> Double {
        restFraction * container.height + container.safeBottom
    }

    /// How far the bottom stack is lifted from its rest: just enough that
    /// its lowest line clears `reservedBottom`, never down.
    public static func lift(_ container: Container, reservedBottom: Double) -> Double {
        reservedBottom > 0 ? max(0, reservedBottom - rest(container)) : 0
    }

    public static func fontSize(_ container: Container) -> Double {
        max(minimumFont, fontFraction * min(container.width, container.height))
    }

    public static func stackGap(_ container: Container) -> Double {
        stackGapFraction * container.height
    }

    /// The top edge of each cue, in points from the player's top, for cues
    /// of these heights in this order (`top` saying which stack each is in;
    /// each stack in its `split` order). The top stack grows down from its
    /// inset; the bottom stack grows up from its rest plus the lift.
    public static func place(
        _ items: [(top: Bool, height: Double)], in container: Container, reservedBottom: Double
    ) -> [Double] {
        let gap = stackGap(container)
        var ys = Array(repeating: 0.0, count: items.count)
        var y = restFraction * container.height + container.safeTop
        for (index, item) in items.enumerated() where item.top {
            ys[index] = y
            y += item.height + gap
        }
        var bottom = container.height - rest(container) - lift(container, reservedBottom: reservedBottom)
        for (index, item) in items.enumerated().reversed() where !item.top {
            ys[index] = bottom - item.height
            bottom = ys[index] - gap
        }
        return ys
    }
}
