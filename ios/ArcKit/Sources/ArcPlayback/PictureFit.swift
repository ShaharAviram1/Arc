/// Burned-in subtitles above the control bar (spec FR-S11 item 2, FR-N3
/// item 1): a straight port of client/src/player/pictureFit.ts.
///
/// A burn-in transcode (FR-P7) and every device copy (FR-P6) carry their
/// subtitles in the picture, so nothing can move the text on its own: while
/// the controls show, the **picture** is fitted into the area above the bar —
/// scaled down and moved up just enough that its bottom edge sits at or above
/// the bar, never cropped. When the black band under an aspect-fitted picture
/// is already at least as tall as the bar (a 16:9 picture on a 4:3 iPad),
/// nothing moves. When the controls hide, the picture returns to full size.
public struct PictureFit: Sendable, Equatable {
    /// Applied about the picture's centre.
    public var scale: Double
    /// Points; negative is up. Applied after the scale.
    public var translateY: Double

    public init(scale: Double, translateY: Double) {
        self.scale = scale
        self.translateY = translateY
    }

    public static let identity = PictureFit(scale: 1, translateY: 0)

    /// The fit that keeps an aspect-fitted picture's bottom edge at or above
    /// `reservedBottom` points from the container's bottom edge.
    ///
    /// The picture fills the container aspect-fit (`AVLayerVideoGravity
    /// .resizeAspect`, the web's `object-fit: contain`), and the transform is
    /// applied about its centre, then translated. It is scaled only when it
    /// is taller than the room above the reserve, and then to exactly that
    /// room; it is moved up only as far as its bottom edge has to go. A
    /// picture scaled to the room ends with its top at the container's top,
    /// so it is never cropped.
    ///
    /// Anything that cannot be measured yet — a zero-sized container, an
    /// unknown aspect, no reserve, or no room at all above it — is the
    /// identity.
    public static func fitAbove(width: Double, height: Double, videoAspect: Double, reservedBottom: Double) -> PictureFit {
        guard width > 0, height > 0 else { return .identity }
        guard videoAspect > 0, videoAspect.isFinite else { return .identity }
        guard reservedBottom > 0 else { return .identity }

        let room = height - reservedBottom
        guard room > 0 else { return .identity }

        // The picture as aspect-fit draws it, centred.
        let pictureHeight = min(height, width / videoAspect)
        let band = (height - pictureHeight) / 2
        if band >= reservedBottom { return .identity }

        let scale = min(1, room / pictureHeight)
        // About the centre, the scaled picture's bottom edge is at
        // height / 2 + scale * pictureHeight / 2; it has to end at `room`.
        let translateY = room - height / 2 - (scale * pictureHeight) / 2
        return PictureFit(scale: scale, translateY: min(0, translateY))
    }
}
