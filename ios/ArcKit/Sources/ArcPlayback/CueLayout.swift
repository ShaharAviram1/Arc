import CoreGraphics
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
/// - No cue is under a control drawn over the picture (the end card, the
///   centre transport, the close button; M23 T6b layout fixes): `frames`
///   moves the bottom stack beside or above it, and the top stack beside
///   it. The side margins never reach into the side safe areas.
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
        public var safeLeading: Double
        public var safeTrailing: Double

        public init(
            width: Double, height: Double, safeTop: Double = 0, safeBottom: Double = 0,
            safeLeading: Double = 0, safeTrailing: Double = 0
        ) {
            self.width = width
            self.height = height
            self.safeTop = safeTop
            self.safeBottom = safeBottom
            self.safeLeading = safeLeading
            self.safeTrailing = safeTrailing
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

    // MARK: Around the controls (M23 T6b layout fixes)

    /// A line's height in the reserved bands, as a multiple of the font
    /// size: a little over the system face's 1.19.
    public static let lineHeightFactor = 1.25
    /// The bottom stack's reserved band while the chrome shows: two lines
    /// (two cues of one line, or one of two), which the centre transport
    /// keeps clear of, so the commonest cues never move it.
    public static let reservedBottomLines = 2
    /// The top stack's reserved band: one sign line.
    public static let reservedTopLines = 1
    /// The narrowest column a stack is laid out in beside a control, in
    /// font sizes.
    public static let minimumColumnFonts = 8.0
    /// Beside a control is preferred to a lift when the room beside it is
    /// at least this share of the usual column.
    public static let besidePreference = 0.5

    /// The stacks' usual column: the web's 5 % side margins, or the side
    /// safe areas where they are wider (an iPhone held sideways), so no
    /// line runs under the sensor housing or the rounded corners.
    public static func column(_ container: Container) -> (minX: Double, maxX: Double) {
        let side = sideFraction * container.width
        return (max(side, container.safeLeading), container.width - max(side, container.safeTrailing))
    }

    /// The height `lines` lines of cue text take, stacked as one cue or as
    /// one-line cues (whichever is taller), with their box padding.
    public static func reservedHeight(lines: Int, in container: Container) -> Double {
        let font = fontSize(container)
        let n = Double(max(lines, 1))
        return n * lineHeightFactor * font + (n - 1) * (0.12 * font + stackGap(container)) + 0.1 * font * n
    }

    /// The frame of each cue (`tops` saying which stack each is in, each
    /// stack in its `split` order), kept out of every obstacle — the end
    /// card, the centre transport, any control drawn over the picture.
    /// `measure(index, width)` is the cue's height at a column width.
    ///
    /// - The **top** stack never moves down: where an obstacle is in its
    ///   way it is laid out beside it, in the wider free part of its column.
    /// - The **bottom** stack sits where `place` puts it (on the bar's line
    ///   while the chrome shows). Where an obstacle is in its way it goes
    ///   **beside** it when the room there is at least half the usual
    ///   column, else it is **lifted** above it (above every obstacle it
    ///   meets on the way) as long as it stays under the top stack, else it
    ///   goes beside it in whatever room there is (at least eight font sizes
    ///   wide), and only as a last resort lifted regardless.
    ///
    /// A frame is the column the cue is centred in, so the cue's box is
    /// never wider than it.
    public static func frames(
        tops: [Bool], measure: (Int, Double) -> Double, in container: Container,
        reservedBottom: Double, obstacles: [CGRect]
    ) -> [CGRect] {
        let full = column(container)
        let gap = stackGap(container)
        var frames = Array(repeating: CGRect.zero, count: tops.count)
        let topIndices = tops.indices.filter { tops[$0] }
        let bottomIndices = tops.indices.filter { !tops[$0] }

        // Top stack: grows down from its inset, beside anything in its way.
        func stackDown(from y0: Double, in col: (minX: Double, maxX: Double)) -> [Int: CGRect] {
            var out: [Int: CGRect] = [:]
            var y = y0
            for index in topIndices {
                let height = measure(index, col.maxX - col.minX)
                out[index] = CGRect(x: col.minX, y: y, width: col.maxX - col.minX, height: height)
                y += height + gap
            }
            return out
        }
        let topY = restFraction * container.height + container.safeTop
        var topStack = stackDown(from: topY, in: full)
        var col = full
        for _ in 0..<4 {
            let hit = blockers(Array(topStack.values), obstacles)
            guard !hit.isEmpty, let free = widestFree(in: col, around: hit) else { break }
            col = free
            topStack = stackDown(from: topY, in: col)
        }
        for (index, rect) in topStack { frames[index] = rect }

        // Bottom stack: grows up from its floor.
        func stackUp(from floor: Double, in col: (minX: Double, maxX: Double)) -> [Int: CGRect] {
            var out: [Int: CGRect] = [:]
            var bottom = floor
            for index in bottomIndices.reversed() {
                let height = measure(index, col.maxX - col.minX)
                out[index] = CGRect(x: col.minX, y: bottom - height, width: col.maxX - col.minX, height: height)
                bottom -= height + gap
            }
            return out
        }
        let floor = container.height - rest(container) - lift(container, reservedBottom: reservedBottom)
        let usual = stackUp(from: floor, in: full)
        let chosen: [Int: CGRect]
        if bottomIndices.isEmpty || blockers(Array(usual.values), obstacles).isEmpty {
            chosen = usual
        } else {
            let ceiling = (topStack.values.map { Double($0.maxY) }.max() ?? topY) + barGap
            let fullWidth = full.maxX - full.minX
            let beside = besideStack(usual, from: floor, column: full, obstacles: obstacles, stackUp: stackUp)
            let lifted = liftedStack(usual, column: full, obstacles: obstacles, stackUp: stackUp)
            let besideWidth = beside.map { $0.values.first.map { Double($0.width) } ?? 0 } ?? 0
            let liftOK = (lifted.values.map { Double($0.minY) }.min() ?? 0) >= ceiling
                && blockers(Array(lifted.values), obstacles).isEmpty
            if let beside, besideWidth >= besidePreference * fullWidth {
                chosen = beside
            } else if liftOK {
                chosen = lifted
            } else if let beside, besideWidth >= minimumColumnFonts * fontSize(container) {
                chosen = beside
            } else {
                chosen = lifted
            }
        }
        for (index, rect) in chosen { frames[index] = rect }
        return frames
    }

    /// The bottom stack in the widest room beside the obstacles in its way,
    /// re-measured there; nil when there is no such room or the stack,
    /// grown taller, meets something else.
    private static func besideStack(
        _ start: [Int: CGRect], from floor: Double, column full: (minX: Double, maxX: Double), obstacles: [CGRect],
        stackUp: (Double, (minX: Double, maxX: Double)) -> [Int: CGRect]
    ) -> [Int: CGRect]? {
        var stack = start
        var col = full
        for _ in 0..<4 {
            let hit = blockers(Array(stack.values), obstacles)
            if hit.isEmpty { return stack }
            guard let free = widestFree(in: col, around: hit) else { return nil }
            col = free
            stack = stackUp(floor, col)
        }
        return blockers(Array(stack.values), obstacles).isEmpty ? stack : nil
    }

    /// The bottom stack lifted, in its usual column, until its lowest line
    /// is `barGap` above every obstacle it met.
    private static func liftedStack(
        _ start: [Int: CGRect], column full: (minX: Double, maxX: Double), obstacles: [CGRect],
        stackUp: (Double, (minX: Double, maxX: Double)) -> [Int: CGRect]
    ) -> [Int: CGRect] {
        var stack = start
        for _ in 0..<(obstacles.count + 1) {
            let hit = blockers(Array(stack.values), obstacles)
            guard let top = hit.map(\.minY).min() else { break }
            stack = stackUp(Double(top) - barGap, full)
        }
        return stack
    }

    /// The obstacles any of these frames overlaps (touching is not overlap).
    private static func blockers(_ frames: [CGRect], _ obstacles: [CGRect]) -> [CGRect] {
        obstacles.filter { obstacle in frames.contains { overlaps($0, obstacle) } }
    }

    static func overlaps(_ a: CGRect, _ b: CGRect) -> Bool {
        guard a.width > 0, a.height > 0, b.width > 0, b.height > 0 else { return false }
        return a.minX < b.maxX && b.minX < a.maxX && a.minY < b.maxY && b.minY < a.maxY
    }

    /// The widest part of `col` that none of `around` covers, each widened
    /// by `barGap`; nil when nothing is left.
    private static func widestFree(
        in col: (minX: Double, maxX: Double), around: [CGRect]
    ) -> (minX: Double, maxX: Double)? {
        var free = [col]
        for obstacle in around {
            let lo = Double(obstacle.minX) - barGap, hi = Double(obstacle.maxX) + barGap
            free = free.flatMap { part -> [(minX: Double, maxX: Double)] in
                guard lo < part.maxX, hi > part.minX else { return [part] }
                var parts: [(minX: Double, maxX: Double)] = []
                if lo > part.minX { parts.append((part.minX, lo)) }
                if hi < part.maxX { parts.append((hi, part.maxX)) }
                return parts
            }
        }
        return free.filter { $0.maxX > $0.minX }.max { ($0.maxX - $0.minX) < ($1.maxX - $1.minX) }
    }

    /// The top stack's reserved band: one sign line at its inset.
    public static func topBand(in container: Container) -> CGRect {
        let (minX, maxX) = column(container)
        let y = restFraction * container.height + container.safeTop
        return CGRect(x: minX, y: y, width: maxX - minX, height: reservedHeight(lines: reservedTopLines, in: container))
    }

    /// The bottom stack's reserved band — two lines on its floor, moved
    /// with the stack where an obstacle (the end card) moves it: what the
    /// centre transport keeps clear of.
    public static func bottomBand(in container: Container, reservedBottom: Double, obstacles: [CGRect]) -> CGRect {
        let height = reservedHeight(lines: reservedBottomLines, in: container)
        let frame = frames(
            tops: [false], measure: { _, _ in height }, in: container, reservedBottom: reservedBottom,
            obstacles: obstacles)[0]
        return frame
    }
}
