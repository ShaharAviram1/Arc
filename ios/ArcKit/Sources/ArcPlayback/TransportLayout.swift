import CoreGraphics
import Foundation

/// Where the centre transport (back 10 s, play/pause, forward 10 s) goes
/// while the chrome shows, so that it never covers a subtitle (FR-S11, the
/// owner's rule that subtitles are never behind a control; M23 T6b layout
/// fixes).
///
/// - It is centred vertically on the part of the **picture** (as drawn now,
///   fitted above the bar for a burned-in picture) that lies in its room;
///   on the whole room when the picture leaves it none.
/// - Its **room** runs from under the top bar (and under the sign band
///   when Arc draws text cues) to above the bar, the bottom cue stack's
///   reserved two-line band, and — for a burned-in picture — the picture's
///   **subtitle band**, its bottom 22 %, each with an 8 pt gap.
/// - When the room is shorter than the transport, the transport shrinks to
///   it, its buttons never under 44 pt; with no room even for that, it
///   sits at 44 pt at the top of the room (no screen Arc runs on is that
///   short).
///
/// 22 %: a burned-in line is drawn about 5 % up from the picture's bottom,
/// at 5–6 % of its height a line; two lines and their spacing reach about
/// 18 %, and 22 % keeps a margin over a release that sets its lines higher.
public enum TransportLayout {
    /// The burned-in subtitle band, as a share of the picture's height.
    public static let burnedBandFraction = 0.22
    /// Between the transport and anything it keeps clear of.
    public static let gap = 8.0
    /// The smallest a transport button gets.
    public static let minimumTarget = 44.0

    /// The buttons' sizes: play's disc, the two round buttons, the spacing
    /// between them (`PlayerControls`).
    public struct Metrics: Sendable, Equatable {
        public var play: Double
        public var round: Double
        public var spacing: Double

        public init(play: Double, round: Double, spacing: Double) {
            self.play = play
            self.round = round
            self.spacing = spacing
        }

        public static let compact = Metrics(play: 72, round: 52, spacing: 16)
        public static let regular = Metrics(play: 88, round: 60, spacing: 44)

        public var width: Double { play + 2 * round + 2 * spacing }
        public var height: Double { max(play, round) }
    }

    /// What the transport keeps clear of, in the player's coordinates.
    public struct Scene: Sendable {
        public var container: CueLayout.Container
        public var topBarBottom: Double
        public var barTop: Double
        public var metrics: Metrics
        public var picture: CGRect?
        public var burnedIn: Bool
        public var topCueBand: CGRect?
        public var bottomCueBand: CGRect?

        public init(
            container: CueLayout.Container, topBarBottom: Double, barTop: Double, metrics: Metrics,
            picture: CGRect?, burnedIn: Bool, topCueBand: CGRect?, bottomCueBand: CGRect?
        ) {
            self.container = container
            self.topBarBottom = topBarBottom
            self.barTop = barTop
            self.metrics = metrics
            self.picture = picture
            self.burnedIn = burnedIn
            self.topCueBand = topCueBand
            self.bottomCueBand = bottomCueBand
        }
    }

    public struct Frame: Sendable, Equatable {
        public var rect: CGRect
        public var metrics: Metrics
    }

    /// The transport's room, from the scene: see the type's notes.
    public static func scene(
        container: CueLayout.Container, topBarBottom: Double, barTop: Double, regular: Bool,
        picture: CGRect, burnedIn: Bool, drawsCues: Bool, reservedBottom: Double, obstacles: [CGRect]
    ) -> Scene {
        Scene(
            container: container, topBarBottom: topBarBottom, barTop: barTop, metrics: regular ? .regular : .compact,
            picture: picture, burnedIn: burnedIn,
            topCueBand: drawsCues ? CueLayout.topBand(in: container) : nil,
            bottomCueBand: drawsCues
                ? CueLayout.bottomBand(in: container, reservedBottom: reservedBottom, obstacles: obstacles) : nil)
    }

    /// The picture as drawn: aspect-fit in the container, then `fit`
    /// applied about its centre (`PictureFit`).
    public static func pictureRect(width: Double, height: Double, videoAspect: Double, fit: PictureFit) -> CGRect {
        guard width > 0, height > 0, videoAspect > 0, videoAspect.isFinite else {
            return CGRect(x: 0, y: 0, width: width, height: height)
        }
        let w = min(width, height * videoAspect) * fit.scale
        let h = min(height, width / videoAspect) * fit.scale
        let cy = height / 2 + fit.translateY
        return CGRect(x: (width - w) / 2, y: cy - h / 2, width: w, height: h)
    }

    /// The bottom 22 % of the picture, where a burned-in line lives.
    public static func burnedBand(_ picture: CGRect) -> CGRect {
        let h = picture.height * burnedBandFraction
        return CGRect(x: picture.minX, y: picture.maxY - h, width: picture.width, height: h)
    }

    /// The transport's frame and button sizes for this scene.
    public static func place(_ scene: Scene) -> Frame {
        let c = scene.container
        var top = scene.topBarBottom
        if let band = scene.topCueBand { top = max(top, Double(band.maxY)) }
        top += gap
        var bottom = scene.barTop > 0 ? scene.barTop : c.height - c.safeBottom
        if let band = scene.bottomCueBand { bottom = min(bottom, Double(band.minY)) }
        if scene.burnedIn, let picture = scene.picture, picture.height > 0 {
            bottom = min(bottom, Double(burnedBand(picture).minY))
        }
        bottom -= gap
        let room = bottom - top

        var metrics = scene.metrics
        if room < metrics.height {
            let side = max(minimumTarget, room)
            let ratio = side / metrics.play
            metrics = Metrics(
                play: side, round: max(minimumTarget, min(metrics.round, side)),
                spacing: max(8, (metrics.spacing * ratio).rounded()))
        }
        let height = metrics.height

        // Centred on the picture's part of the room, kept inside the room.
        var centre = (top + bottom) / 2
        if let picture = scene.picture {
            let lo = max(top, Double(picture.minY)), hi = min(bottom, Double(picture.maxY))
            if hi > lo { centre = (lo + hi) / 2 }
        }
        if room >= height {
            centre = min(max(centre, top + height / 2), bottom - height / 2)
        } else {
            centre = top + height / 2
        }
        return Frame(
            rect: CGRect(x: (c.width - metrics.width) / 2, y: centre - height / 2, width: metrics.width, height: height),
            metrics: metrics)
    }
}
