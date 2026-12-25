import { useEffect, useState, type RefObject } from 'react'

/**
 * The gap between the control bar's top edge and the subtitles above it
 * (FR-S11): the bar's height plus this plus the bottom safe area is what the
 * lowest line, or the bottom of a picture with burned-in subtitles, clears.
 */
export const SUBTITLE_GAP_PX = 12

export interface PlayerBox {
  width: number
  height: number
  /**
   * Pixels from the player's bottom edge up to the control bar's top edge:
   * the bar's height, its inset and the safe area under it, together. 0 with
   * no bar.
   */
  clearance: number
}

const EMPTY: PlayerBox = { width: 0, height: 0, clearance: 0 }

/**
 * The element's top in its outermost positioned ancestor, from layout offsets.
 * Offsets ignore transforms, so a bar that slides out of view (or in, half
 * way through) measures where it sits, not where it is being drawn.
 */
function layoutTop(element: HTMLElement): number {
  let top = 0
  let node: HTMLElement | null = element
  while (node !== null) {
    top += node.offsetTop
    node = node.offsetParent instanceof HTMLElement ? node.offsetParent : null
  }
  return top
}

/**
 * The player's size and how far its control bar reaches up from the bottom
 * edge (FR-S11), kept current by a `ResizeObserver` on both and by window
 * resizes (an iPad turning round). `root` fills the player; `bar` is the
 * control bar, which stays mounted (and so measurable) while it is hidden.
 */
export function useBarClearance(
  rootRef: RefObject<HTMLElement | null>,
  barRef: RefObject<HTMLElement | null> | undefined,
): PlayerBox {
  const [box, setBox] = useState<PlayerBox>(EMPTY)

  // A passive effect, not a layout one: the bar is usually a later sibling
  // of the element that calls this, and its ref is attached only once the
  // whole commit is.
  useEffect(() => {
    const root = rootRef.current
    if (root === null) return
    const bar = barRef?.current ?? null
    const measure = () => {
      const width = root.clientWidth
      const height = root.clientHeight
      const clearance =
        bar === null ? 0 : Math.max(0, layoutTop(root) + root.offsetHeight - layoutTop(bar))
      setBox((previous) =>
        previous.width === width && previous.height === height && previous.clearance === clearance
          ? previous
          : { width, height, clearance },
      )
    }
    measure()
    window.addEventListener('resize', measure)
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(measure) : null
    observer?.observe(root)
    if (bar !== null) observer?.observe(bar)
    return () => {
      window.removeEventListener('resize', measure)
      observer?.disconnect()
    }
  }, [rootRef, barRef])

  return box
}
