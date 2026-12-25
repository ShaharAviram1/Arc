import { act, fireEvent, render, waitFor } from '@testing-library/react'
import { createRef, useRef } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest'
import { HlsVideo, LIVE_SYNC_DURATION_S } from '@/player/HlsVideo'
import { Events, instances, resetHls } from '@/test/hlsMock'

vi.mock('hls.js', async () => await import('@/test/hlsMock'))

const SRC = '/media/9001/index.m3u8'

let canPlayTypeSpy: MockInstance<HTMLMediaElement['canPlayType']> | null = null

/** iOS Safari: no Media Source Extensions, and a yes to the HLS mime. */
function stubNativeHls(): void {
  canPlayTypeSpy = vi
    .spyOn(window.HTMLMediaElement.prototype, 'canPlayType')
    .mockReturnValue('probably')
  vi.stubGlobal('MediaSource', undefined)
}

/** A stand-in for a `TextTrack`: jsdom has none. */
function fakeTrack(kind: TextTrackKind, mode: TextTrackMode = 'disabled'): TextTrack {
  return { kind, mode } as TextTrack
}

/**
 * Installs `textTracks` on the element the way Safari would expose the master
 * playlist's subtitle rendition: an iterable list that can grow.
 */
function equipTextTracks(video: HTMLVideoElement, tracks: TextTrack[]): EventTarget {
  const list = Object.assign(new EventTarget(), {
    get length() {
      return tracks.length
    },
    [Symbol.iterator]: () => tracks[Symbol.iterator](),
  })
  Object.defineProperty(video, 'textTracks', { configurable: true, get: () => list })
  return list
}

function renderVideo(props: { startPosition?: number; subtitles?: boolean } = {}) {
  const videoRef = createRef<HTMLVideoElement>()
  const view = render(<HlsVideo src={SRC} videoRef={videoRef} label="Episode 1" {...props} />)
  return {
    ...view,
    rerenderWith: (next: { startPosition?: number; subtitles?: boolean }) => {
      view.rerender(<HlsVideo src={SRC} videoRef={videoRef} label="Episode 1" {...next} />)
    },
  }
}

async function hlsInstance() {
  await waitFor(() => {
    expect(instances).toHaveLength(1)
  })
  const hls = instances[0]
  if (hls === undefined) throw new Error('hls.js was not constructed')
  return hls
}

beforeEach(() => {
  resetHls()
})

afterEach(() => {
  canPlayTypeSpy?.mockRestore()
  canPlayTypeSpy = null
  vi.unstubAllGlobals()
})

describe('HlsVideo — hls.js configuration (M20 T3)', () => {
  it('starts loading at the resume position, with the text track rendered natively', async () => {
    renderVideo({ startPosition: 754 })

    const hls = await hlsInstance()
    expect(hls.config.startPosition).toBe(754)
    expect(hls.config.renderTextTracksNatively).toBe(true)
    // Not a config option in hls.js 1.7: a property of the instance. False
    // since M22 (FR-S11): the selected track is `hidden` and Arc draws it.
    expect(hls.subtitleDisplay).toBe(false)
    // The credentials hook is kept.
    const xhr = { withCredentials: false } as XMLHttpRequest
    hls.config.xhrSetup?.(xhr, SRC)
    expect(xhr.withCredentials).toBe(true)
  })

  it('starts at 0, never at the live edge, when there is nothing to resume', async () => {
    renderVideo()

    const hls = await hlsInstance()
    expect(hls.config.startPosition).toBe(0)
  })
})

describe('HlsVideo — the subtitle switch on hls.js (FR-S10)', () => {
  it('leaves hls.js its default track when subtitles are on', async () => {
    renderVideo({ subtitles: true })
    const hls = await hlsInstance()
    hls.subtitleTracks = [{ default: true }]

    act(() => {
      hls.emit(Events.SUBTITLE_TRACKS_UPDATED, {})
    })

    expect(hls.subtitleTrack).toBe(0)
    // Selected (loading, firing cuechange) but hidden: Arc paints it (FR-S11).
    expect(hls.subtitleDisplay).toBe(false)
  })

  it('disables the track hls.js selects when the viewer turned subtitles off', async () => {
    renderVideo({ subtitles: false })
    const hls = await hlsInstance()
    hls.subtitleTracks = [{ default: true }]

    // hls.js auto-selects the DEFAULT=YES track; the switch undoes it.
    act(() => {
      hls.subtitleTrack = 0
      hls.emit(Events.SUBTITLE_TRACK_SWITCH, { id: 0 })
    })

    expect(hls.subtitleTrack).toBe(-1)
    expect(hls.subtitleDisplay).toBe(false)
  })

  it('follows the prop both ways without recreating the stream', async () => {
    const { rerenderWith } = renderVideo({ subtitles: true, startPosition: 10 })
    const hls = await hlsInstance()
    hls.subtitleTracks = [{ default: false }, { default: true }]
    act(() => {
      hls.emit(Events.SUBTITLE_TRACKS_UPDATED, {})
    })
    expect(hls.subtitleTrack).toBe(1)

    rerenderWith({ subtitles: false, startPosition: 99 })
    expect(hls.subtitleTrack).toBe(-1)

    rerenderWith({ subtitles: true, startPosition: 99 })
    expect(hls.subtitleTrack).toBe(1)
    expect(hls.subtitleDisplay).toBe(false)
    expect(instances).toHaveLength(1)
  })
})

describe('HlsVideo — the subtitle switch on native HLS (FR-S10)', () => {
  it('sets the text track mode after loadedmetadata', () => {
    stubNativeHls()
    const { container } = renderVideo({ subtitles: true })
    const video = container.querySelector('video')
    if (video === null) throw new Error('no video')
    expect(video).toHaveAttribute('src', SRC)

    const subs = fakeTrack('subtitles')
    const chapters = fakeTrack('chapters')
    equipTextTracks(video, [subs, chapters])
    fireEvent.loadedMetadata(video)

    // On is `hidden` since M22: Arc draws the cues (FR-S11).
    expect(subs.mode).toBe('hidden')
    expect(chapters.mode).toBe('disabled')
    expect(instances).toHaveLength(0)
  })

  it('keeps the track disabled when the viewer turned subtitles off', () => {
    stubNativeHls()
    const { container } = renderVideo({ subtitles: false })
    const video = container.querySelector('video')
    if (video === null) throw new Error('no video')
    const subs = fakeTrack('subtitles', 'showing')
    equipTextTracks(video, [subs])

    fireEvent.loadedMetadata(video)

    expect(subs.mode).toBe('disabled')
  })

  it('toggles the native track when the prop changes', () => {
    stubNativeHls()
    const { container, rerenderWith } = renderVideo({ subtitles: true })
    const video = container.querySelector('video')
    if (video === null) throw new Error('no video')
    const subs = fakeTrack('subtitles')
    equipTextTracks(video, [subs])
    fireEvent.loadedMetadata(video)
    expect(subs.mode).toBe('hidden')

    rerenderWith({ subtitles: false })
    expect(subs.mode).toBe('disabled')

    rerenderWith({ subtitles: true })
    expect(subs.mode).toBe('hidden')
  })

  it('applies the choice to a track Safari adds after the metadata', () => {
    stubNativeHls()
    const tracks: TextTrack[] = []
    const list = Object.assign(new EventTarget(), {
      get length() {
        return tracks.length
      },
      [Symbol.iterator]: () => tracks[Symbol.iterator](),
    })
    const descriptor = Object.getOwnPropertyDescriptor(
      window.HTMLMediaElement.prototype,
      'textTracks',
    )
    Object.defineProperty(window.HTMLMediaElement.prototype, 'textTracks', {
      configurable: true,
      get: () => list,
    })
    try {
      const { container } = renderVideo({ subtitles: false })
      const video = container.querySelector('video')
      if (video === null) throw new Error('no video')
      fireEvent.loadedMetadata(video)

      const late = fakeTrack('subtitles', 'showing')
      tracks.push(late)
      list.dispatchEvent(new Event('addtrack'))

      expect(late.mode).toBe('disabled')
    } finally {
      if (descriptor === undefined) {
        Reflect.deleteProperty(window.HTMLMediaElement.prototype, 'textTracks')
      } else {
        Object.defineProperty(window.HTMLMediaElement.prototype, 'textTracks', descriptor)
      }
    }
  })

  it('leaves the tracks alone when the stream has no subtitle switch', () => {
    stubNativeHls()
    const { container } = renderVideo()
    const video = container.querySelector('video')
    if (video === null) throw new Error('no video')
    const subs = fakeTrack('subtitles', 'showing')
    equipTextTracks(video, [subs])

    fireEvent.loadedMetadata(video)

    expect(subs.mode).toBe('showing')
  })
})

/**
 * A growing (EVENT) playlist (M20 T7, architecture §5.4a): hls.js must not
 * chase the download front, and Safari is put at the start position by hand,
 * whatever its `duration` says.
 */
describe('HlsVideo — a live stream (M20 T7)', () => {
  /** Safari's element after it read an EVENT playlist: at the edge, no end. */
  function atTheEdge(video: HTMLVideoElement, edge: number): void {
    let currentTime = edge
    Object.defineProperties(video, {
      currentTime: {
        configurable: true,
        get: () => currentTime,
        set: (value: number) => {
          currentTime = value
        },
      },
      duration: { configurable: true, get: () => Number.POSITIVE_INFINITY },
    })
  }

  it('configures hls.js never to chase the edge', async () => {
    const videoRef = createRef<HTMLVideoElement>()
    render(<HlsVideo src={SRC} videoRef={videoRef} label="Episode 1" startPosition={0} live />)

    const hls = await hlsInstance()
    expect(hls.config.startPosition).toBe(0)
    expect(hls.config.liveSyncDuration).toBe(LIVE_SYNC_DURATION_S)
    expect(hls.config.liveSyncDuration).toBeGreaterThanOrEqual(24 * 3600)
    expect('liveMaxLatencyDuration' in hls.config).toBe(true)
    expect(hls.config.liveMaxLatencyDuration).toBeUndefined()
    expect(hls.config.maxLiveSyncPlaybackRate).toBe(1)
  })

  it('leaves hls.js its defaults for a whole episode', async () => {
    renderVideo({ startPosition: 12 })

    const hls = await hlsInstance()
    expect(hls.config.liveSyncDuration).toBeUndefined()
    expect('maxLiveSyncPlaybackRate' in hls.config).toBe(false)
  })

  it('on Safari, seeks to the start after loadedmetadata, ignoring an Infinity duration', () => {
    stubNativeHls()
    const onReady = vi.fn()
    const videoRef = createRef<HTMLVideoElement>()
    const { container } = render(
      <HlsVideo
        src={SRC}
        videoRef={videoRef}
        label="Episode 1"
        startPosition={0}
        live
        onReady={onReady}
      />,
    )
    const video = container.querySelector('video')
    if (video === null) throw new Error('no video')
    atTheEdge(video, 300)

    fireEvent.loadedMetadata(video)

    expect(video.currentTime).toBe(0)
    expect(instances).toHaveLength(0)
    // The duration is handed on as it is; the page decides not to trust it.
    expect(onReady).toHaveBeenCalledWith(Number.POSITIVE_INFINITY)

    // Safari reloading the playlist must not send the viewer back again.
    video.currentTime = 120
    fireEvent.loadedMetadata(video)
    expect(video.currentTime).toBe(120)
  })

  it('on Safari, seeks to the start when the metadata arrives before the native render', () => {
    stubNativeHls()
    // The element answers as soon as it has a source: `loadedmetadata` fires
    // before React has rendered the component with its native mode.
    const setSrc = vi
      .spyOn(window.HTMLMediaElement.prototype, 'src', 'set')
      .mockImplementation(function (this: HTMLMediaElement, value: string) {
        this.setAttribute('src', value)
        atTheEdge(this as HTMLVideoElement, 300)
        fireEvent.loadedMetadata(this)
      })
    const videoRef = createRef<HTMLVideoElement>()
    try {
      const { container } = render(
        <HlsVideo src={SRC} videoRef={videoRef} label="Episode 1" startPosition={0} live />,
      )
      const video = container.querySelector('video')
      if (video === null) throw new Error('no video')

      expect(setSrc).toHaveBeenCalledWith(SRC)
      expect(video.currentTime).toBe(0)
    } finally {
      setSrc.mockRestore()
    }
  })

  it('on Safari, seeks to a resume start even though the duration is Infinity', () => {
    stubNativeHls()
    const videoRef = createRef<HTMLVideoElement>()
    const { container } = render(
      <HlsVideo src={SRC} videoRef={videoRef} label="Episode 1" startPosition={299} live />,
    )
    const video = container.querySelector('video')
    if (video === null) throw new Error('no video')
    atTheEdge(video, 0)

    fireEvent.loadedMetadata(video)

    expect(video.currentTime).toBe(299)
  })
})

/**
 * Subtitles above the control bar (M22 T3, FR-S11): the overlay mounted in
 * the player draws the hidden track's cues, lifted over the measured bar while
 * the chrome shows; the browser paints them only in picture-in-picture; a
 * burned-in picture is fitted above the bar instead.
 */
describe('HlsVideo — subtitles above the bar (FR-S11)', () => {
  /** A `TextTrack` that is an event target, as the browser's is. */
  class EventTrack extends EventTarget {
    activeCues: TextTrackCueList | null = null
    readonly kind: TextTrackKind
    mode: TextTrackMode
    constructor(kind: TextTrackKind, mode: TextTrackMode) {
      super()
      this.kind = kind
      this.mode = mode
    }
  }

  /**
   * The list on the prototype, so it is there before the element mounts (a
   * real element always has one; jsdom has none).
   */
  function withTrackList(tracks: EventTrack[], run: (list: EventTarget) => void): void {
    const list = Object.assign(new EventTarget(), {
      get length() {
        return tracks.length
      },
      [Symbol.iterator]: () => tracks[Symbol.iterator](),
    })
    const descriptor = Object.getOwnPropertyDescriptor(
      window.HTMLMediaElement.prototype,
      'textTracks',
    )
    Object.defineProperty(window.HTMLMediaElement.prototype, 'textTracks', {
      configurable: true,
      get: () => list,
    })
    try {
      run(list)
    } finally {
      if (descriptor === undefined) {
        Reflect.deleteProperty(window.HTMLMediaElement.prototype, 'textTracks')
      } else {
        Object.defineProperty(window.HTMLMediaElement.prototype, 'textTracks', descriptor)
      }
    }
  }

  interface FramedProps {
    subtitles?: boolean
    chromeShown?: boolean
    burnedIn?: boolean
    kind?: 'hls' | 'file'
  }

  /** The player as the page lays it out: the video, and a bar beside it. */
  function Framed({ subtitles, chromeShown = true, burnedIn = false, kind = 'hls' }: FramedProps) {
    const videoRef = useRef<HTMLVideoElement | null>(null)
    const barRef = useRef<HTMLDivElement | null>(null)
    return (
      <div>
        <HlsVideo
          src={SRC}
          kind={kind}
          videoRef={videoRef}
          label="Episode 1"
          subtitles={subtitles}
          barRef={barRef}
          chromeShown={chromeShown}
          burnedIn={burnedIn}
        />
        <div ref={barRef} data-testid="bar" />
      </div>
    )
  }

  /**
   * Lays the player out by hand (jsdom has no layout): a `width`×`height`
   * player whose bar's top edge is `clearance` px above its bottom edge.
   */
  function layOut(container: HTMLElement, width: number, height: number, clearance: number) {
    const root = container.querySelector('video')?.parentElement
    const bar = container.querySelector('[data-testid="bar"]')
    if (!(root instanceof HTMLElement) || !(bar instanceof HTMLElement))
      throw new Error('no layout')
    const fixed = (element: HTMLElement, values: Record<string, number>) => {
      for (const [name, value] of Object.entries(values)) {
        Object.defineProperty(element, name, { configurable: true, get: () => value })
      }
    }
    fixed(root, { clientWidth: width, clientHeight: height, offsetHeight: height, offsetTop: 0 })
    fixed(bar, { offsetTop: height - clearance })
    act(() => {
      window.dispatchEvent(new Event('resize'))
    })
  }

  function bottomStack(container: HTMLElement): HTMLElement {
    const stack = container.querySelector('[data-testid="subtitles-bottom"]')
    if (!(stack instanceof HTMLElement)) throw new Error('no subtitle overlay')
    return stack
  }

  it('draws the native track’s cues itself, above the bar while the chrome shows', () => {
    stubNativeHls()
    const subs = new EventTrack('subtitles', 'disabled')
    withTrackList([subs], (list) => {
      const { container, rerender } = render(<Framed subtitles />)
      const video = container.querySelector('video')
      if (video === null) throw new Error('no video')
      fireEvent.loadedMetadata(video)
      expect(subs.mode).toBe('hidden')
      act(() => {
        list.dispatchEvent(new Event('change'))
        subs.activeCues = [{ text: 'Hello there' }] as unknown as TextTrackCueList
        subs.dispatchEvent(new Event('cuechange'))
      })
      layOut(container, 1440, 900, 84)

      const stack = bottomStack(container)
      expect(stack).toHaveTextContent('Hello there')
      // The bar's 84 px plus the 12 px gap.
      expect(stack.style.transform).toBe('translateY(-96px)')

      rerender(<Framed subtitles chromeShown={false} />)
      expect(bottomStack(container).style.transform).toBe('translateY(0px)')

      rerender(<Framed subtitles={false} chromeShown={false} />)
      expect(subs.mode).toBe('disabled')
      expect(container.querySelector('[data-testid="subtitle-overlay"]')).toBeNull()
    })
  })

  it('hands the cues to the browser in picture-in-picture, and takes them back', () => {
    stubNativeHls()
    const subs = new EventTrack('subtitles', 'disabled')
    withTrackList([subs], () => {
      const { container } = render(<Framed subtitles />)
      const video = container.querySelector('video')
      if (video === null) throw new Error('no video')
      fireEvent.loadedMetadata(video)
      expect(subs.mode).toBe('hidden')

      Object.defineProperty(document, 'pictureInPictureElement', {
        configurable: true,
        get: () => video,
      })
      try {
        act(() => {
          video.dispatchEvent(new Event('enterpictureinpicture'))
        })
        expect(subs.mode).toBe('showing')
        expect(container.querySelector('[data-testid="subtitle-overlay"]')).toBeNull()
      } finally {
        Reflect.deleteProperty(document, 'pictureInPictureElement')
      }

      act(() => {
        video.dispatchEvent(new Event('leavepictureinpicture'))
      })
      expect(subs.mode).toBe('hidden')
      expect(container.querySelector('[data-testid="subtitle-overlay"]')).not.toBeNull()
    })
  })

  it('lets hls.js display the track only while Safari’s own fullscreen player shows', async () => {
    const { container } = render(<Framed subtitles />)
    const hls = await hlsInstance()
    hls.subtitleTracks = [{ default: true }]
    act(() => {
      hls.emit(Events.SUBTITLE_TRACKS_UPDATED, {})
    })
    expect(hls.subtitleDisplay).toBe(false)

    const video = container.querySelector('video')
    if (video === null) throw new Error('no video')
    let presentation = 'fullscreen'
    Object.defineProperty(video, 'webkitPresentationMode', {
      configurable: true,
      get: () => presentation,
    })
    act(() => {
      video.dispatchEvent(new Event('webkitpresentationmodechanged'))
    })
    expect(hls.subtitleDisplay).toBe(true)
    expect(hls.subtitleTrack).toBe(0)

    presentation = 'inline'
    act(() => {
      video.dispatchEvent(new Event('webkitpresentationmodechanged'))
    })
    expect(hls.subtitleDisplay).toBe(false)
  })

  it('fits a burned-in picture above the bar while the chrome shows', () => {
    const { container, rerender } = render(<Framed kind="file" burnedIn />)
    const video = container.querySelector('video')
    if (video === null) throw new Error('no video')
    Object.defineProperty(video, 'videoWidth', { configurable: true, get: () => 1920 })
    Object.defineProperty(video, 'videoHeight', { configurable: true, get: () => 1080 })
    fireEvent.loadedMetadata(video)
    // An iPhone held sideways: 844×390, the bar 68 px tall with its inset.
    layOut(container, 844, 390, 68)

    // 80 px reserved: the picture scales to the 310 px above it, top at 0.
    const scale = 310 / 390
    const translate = 310 - 195 - (scale * 390) / 2
    expect(video.style.transform).toBe(`translateY(${String(translate)}px) scale(${String(scale)})`)
    // Burned-in: there is nothing for Arc to draw.
    expect(container.querySelector('[data-testid="subtitle-overlay"]')).toBeNull()

    rerender(<Framed kind="file" burnedIn chromeShown={false} />)
    expect(video.style.transform).toBe('translateY(0px) scale(1)')
  })

  it('leaves a picture alone when its letterbox already clears the bar', () => {
    const { container } = render(<Framed kind="file" burnedIn />)
    const video = container.querySelector('video')
    if (video === null) throw new Error('no video')
    Object.defineProperty(video, 'videoWidth', { configurable: true, get: () => 1920 })
    Object.defineProperty(video, 'videoHeight', { configurable: true, get: () => 1080 })
    fireEvent.loadedMetadata(video)
    // A 4:3 iPad: a 96 px band under a 16:9 picture; the bar needs 84 + 12.
    layOut(container, 1024, 768, 84)

    expect(video.style.transform).toBe('translateY(0px) scale(1)')
  })

  it('puts no transform on a stream whose subtitles Arc draws', () => {
    const { container } = render(<Framed subtitles />)
    layOut(container, 1440, 900, 84)
    expect(container.querySelector('video')?.style.transform).toBe('')
  })
})
