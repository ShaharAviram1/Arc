import { describe, expect, it } from 'vitest'
import { IDENTITY_FIT, fitAbove, fitTransform } from '@/player/pictureFit'

const WIDE = 16 / 9

/** The picture's top and bottom edges after the fit, in container pixels. */
function edges(container: { width: number; height: number }, aspect: number, reserve: number) {
  const fit = fitAbove(container, aspect, reserve)
  const picture = Math.min(container.height, container.width / aspect)
  const centre = container.height / 2 + fit.translateY
  return {
    fit,
    top: centre - (fit.scale * picture) / 2,
    bottom: centre + (fit.scale * picture) / 2,
  }
}

describe('fitAbove (FR-S11 burned-in subtitles)', () => {
  it('is the identity when the letterbox under the picture already clears the bar', () => {
    // A 16:9 picture on a 4:3 iPad: 1024×576 in 1024×768 leaves a 96 px band.
    expect(fitAbove({ width: 1024, height: 768 }, WIDE, 90)).toEqual(IDENTITY_FIT)
    expect(fitAbove({ width: 1024, height: 768 }, WIDE, 96)).toEqual(IDENTITY_FIT)
  })

  it('scales and moves the picture up just enough on a 16:9 desktop', () => {
    const container = { width: 1440, height: 900 }
    // 1440×810, a 45 px band; the bar needs 96.
    const { fit, top, bottom } = edges(container, WIDE, 96)
    expect(fit.scale).toBeCloseTo(804 / 810, 6)
    expect(fit.translateY).toBeLessThan(0)
    expect(bottom).toBeCloseTo(900 - 96, 6)
    expect(top).toBeGreaterThanOrEqual(-1e-9)
  })

  it('only moves (no scale) a picture shorter than the room but centred too low', () => {
    // A 16:9 picture in a taller window: 1000×562.5 in 1000×700 leaves a
    // 68.75 px band; the bar needs 100, and the room above it (600) is taller
    // than the picture.
    const { fit, bottom, top } = edges({ width: 1000, height: 700 }, WIDE, 100)
    expect(fit.scale).toBe(1)
    expect(fit.translateY).toBeCloseTo(-31.25, 6)
    expect(bottom).toBeCloseTo(600, 6)
    expect(top).toBeGreaterThan(0)
  })

  it('fits a phone held sideways, where the picture fills the height', () => {
    // An iPhone in landscape: 844×390, a 16:9 picture 693×390 with no band.
    const container = { width: 844, height: 390 }
    const { fit, top, bottom } = edges(container, WIDE, 80)
    expect(fit.scale).toBeCloseTo(310 / 390, 6)
    expect(bottom).toBeCloseTo(310, 6)
    expect(top).toBeCloseTo(0, 6)
  })

  it('is the identity for anything that cannot be measured yet', () => {
    expect(fitAbove({ width: 0, height: 0 }, WIDE, 80)).toEqual(IDENTITY_FIT)
    expect(fitAbove({ width: 800, height: 450 }, Number.NaN, 80)).toEqual(IDENTITY_FIT)
    expect(fitAbove({ width: 800, height: 450 }, 0, 80)).toEqual(IDENTITY_FIT)
    expect(fitAbove({ width: 800, height: 450 }, WIDE, 0)).toEqual(IDENTITY_FIT)
    // A reserve taller than the screen leaves no room: leave the picture be.
    expect(fitAbove({ width: 800, height: 450 }, WIDE, 500)).toEqual(IDENTITY_FIT)
  })

  it('writes the transform as translate then scale', () => {
    expect(fitTransform({ scale: 0.5, translateY: -40 })).toBe('translateY(-40px) scale(0.5)')
    expect(fitTransform(IDENTITY_FIT)).toBe('translateY(0px) scale(1)')
  })
})
