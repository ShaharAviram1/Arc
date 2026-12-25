/**
 * Burned-in subtitles above the control bar (spec FR-S11 item 2, architecture
 * §5.4a, M22 T3).
 *
 * A device copy (FR-P6) and the burn-in transcode (FR-P7) carry their
 * subtitles in the picture, so nothing can move the text on its own: while
 * the controls show, the *picture* is fitted into the area above the bar —
 * scaled down and moved up just enough that its bottom edge sits at or above
 * the bar, never cropped. When the black band under a contain-fitted picture
 * is already at least as tall as the bar (a 16:9 picture on a 4:3 iPad),
 * nothing moves.
 */

/** A transform for the `<video>`: `translateY(translateY px) scale(scale)`. */
export interface PictureFit {
  scale: number
  /** Pixels; negative is up. */
  translateY: number
}

export const IDENTITY_FIT: PictureFit = { scale: 1, translateY: 0 }

export interface Box {
  width: number
  height: number
}

/**
 * The transform that keeps a contain-fitted picture's bottom edge at or above
 * `reservedBottom` pixels from the container's bottom edge.
 *
 * The `<video>` fills `container` with `object-fit: contain`, and the
 * transform is applied about the element's centre (the CSS default origin),
 * after which it is translated. The picture is scaled only when it is taller
 * than the room above the reserve, and then to exactly that room; it is moved
 * up only as far as its bottom edge has to go. A picture that is scaled to fit
 * the room ends with its top at the container's top, so it is never cropped.
 *
 * Anything that cannot be measured yet — a zero-sized container, an unknown
 * aspect, no reserve, or no room at all above it — is the identity.
 */
export function fitAbove(container: Box, videoAspect: number, reservedBottom: number): PictureFit {
  const { width, height } = container
  if (!(width > 0) || !(height > 0)) return IDENTITY_FIT
  if (!(videoAspect > 0) || !Number.isFinite(videoAspect)) return IDENTITY_FIT
  if (!(reservedBottom > 0)) return IDENTITY_FIT

  const room = height - reservedBottom
  if (room <= 0) return IDENTITY_FIT

  // The picture as `object-fit: contain` draws it, centred.
  const pictureHeight = Math.min(height, width / videoAspect)
  const band = (height - pictureHeight) / 2
  if (band >= reservedBottom) return IDENTITY_FIT

  const scale = Math.min(1, room / pictureHeight)
  // About the centre, the scaled picture's bottom edge is at
  // height / 2 + scale * pictureHeight / 2; it has to end at `room`.
  const translateY = room - height / 2 - (scale * pictureHeight) / 2
  return { scale, translateY: Math.min(0, translateY) }
}

/**
 * The CSS for a fit. The identity is written out too, so the way back to full
 * size is a transition rather than a jump.
 */
export function fitTransform(fit: PictureFit): string {
  return `translateY(${String(fit.translateY)}px) scale(${String(fit.scale)})`
}
