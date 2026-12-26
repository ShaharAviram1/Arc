import CoreGraphics
import Foundation

/// Where the end card goes and how it is drawn (FR-S5, FR-S11; M23 T6b
/// review fixes, L1), as a pure rule `PlayerPlayingView` places the card by.
///
/// - While the card shows, the **centre transport is hidden**
///   (`ChromeRule.transportShown`): the card has its own actions; the bar and
///   scrubber stay.
/// - On a **short** screen (an iPhone held sideways) the card is one row —
///   ring, the heading, Next, Keep watching and "Back to the show" as a text
///   button — `rowHeight` tall, in the **top-trailing** area under the top
///   bar, so the bottom cue stack keeps the bar's line and a burned-in line
///   (the picture's bottom 22 %) is never under it.
/// - Elsewhere it is two rows (`stackedHeight`): above the bar on the
///   trailing side where that is clear of the burned-in band; where it is
///   not, in the top-trailing area (the top letterbox when there is one).
/// - Every action stays at least 44 pt tall; the card stays inside the side
///   safe areas, below the top bar and above the bar. Text cues treat it as
///   an obstacle (`CueLayout.frames`), so no cue is under it either.
public enum EndCardLayout {
    public enum Style: Sendable, Equatable {
        /// One row: ring, heading, the actions.
        case row
        /// Two rows: ring and heading (and "Back to the show"), then Next
        /// and Keep watching.
        case stacked
    }

    public struct Placement: Sendable, Equatable {
        public var rect: CGRect
        public var style: Style
        /// In the top-trailing area (notices then go below it).
        public var atTop: Bool
    }

    /// Shorter than this, the screen is short: the one-row card, at the top.
    public static let shortHeight = 600.0
    /// 12 pt padding around one 44 pt row.
    public static let rowHeight = 68.0
    /// 14 pt padding, two 44 pt rows, 10 pt between.
    public static let stackedHeight = 126.0
    public static let rowMaxWidth = 760.0
    public static let stackedMaxWidth = 480.0
    /// Above the bar, as the web's card sits.
    public static let barGap = 16.0
    /// Below the top bar.
    public static let topGap = 8.0
    /// The bar's clearance assumed before it has been measured.
    public static let unmeasuredBar = 116.0

    public static func place(
        container c: CueLayout.Container, topBarBottom: Double, barTop: Double, regular: Bool,
        picture: CGRect, burnedIn: Bool
    ) -> Placement {
        let bar = barTop > 0 ? barTop : c.height - c.safeBottom - unmeasuredBar
        let short = c.height < shortHeight
        let style: Style = short ? .row : .stacked
        let height = short ? rowHeight : stackedHeight
        let edge = regular ? 28.0 : 12.0
        let leading = max(edge, c.safeLeading), trailing = max(edge, c.safeTrailing)
        let width = max(0, min(short ? rowMaxWidth : stackedMaxWidth, c.width - leading - trailing))
        let x = c.width - trailing - width
        let top = topBarBottom + topGap
        let floor = bar - barGap
        let atTop = CGRect(x: x, y: top, width: width, height: height)
        let aboveBar = CGRect(x: x, y: floor - height, width: width, height: height)
        let band = burnedIn && picture.height > 0 ? TransportLayout.burnedBand(picture) : nil

        func fits(_ rect: CGRect) -> Bool {
            guard rect.minY >= top - 1e-9, rect.maxY <= floor + 1e-9 else { return false }
            guard let band else { return true }
            return !CueLayout.overlaps(rect, band)
        }
        let candidates: [(CGRect, Bool)] = short ? [(atTop, true), (aboveBar, false)] : [(aboveBar, false), (atTop, true)]
        let chosen = candidates.first { fits($0.0) } ?? (atTop, true)
        return Placement(rect: chosen.0, style: style, atTop: chosen.1)
    }
}
