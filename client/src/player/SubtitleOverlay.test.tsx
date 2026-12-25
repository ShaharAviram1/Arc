import { act, render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { SubtitleOverlay } from '@/player/SubtitleOverlay'

/** A `TextTrack` stand-in that is an event target, as the browser's is. */
class FakeTrack extends EventTarget {
  activeCues: TextTrackCueList | null = null
  readonly kind: TextTrackKind
  mode: TextTrackMode
  constructor(kind: TextTrackKind, mode: TextTrackMode) {
    super()
    this.kind = kind
    this.mode = mode
  }
}

interface FakeCue {
  text: string
  line?: number | 'auto'
  snapToLines?: boolean
}

function setCues(track: FakeTrack, cues: FakeCue[]): void {
  act(() => {
    track.activeCues = cues as unknown as TextTrackCueList
    track.dispatchEvent(new Event('cuechange'))
  })
}

/** A `<video>` whose `textTracks` is a growing list of fakes. */
function videoWith(tracks: FakeTrack[]) {
  const video = document.createElement('video')
  const list = Object.assign(new EventTarget(), {
    get length() {
      return tracks.length
    },
    [Symbol.iterator]: () => tracks[Symbol.iterator](),
  })
  Object.defineProperty(video, 'textTracks', { configurable: true, get: () => list })
  return { video, list, ref: { current: video } }
}

function bottomStack(): HTMLElement {
  return screen.getByTestId('subtitles-bottom')
}

function topStack(): HTMLElement {
  return screen.getByTestId('subtitles-top')
}

describe('SubtitleOverlay (FR-S11)', () => {
  it('renders the active cues of the hidden track, several at once, with line breaks', () => {
    const track = new FakeTrack('subtitles', 'hidden')
    const { ref } = videoWith([track])
    render(<SubtitleOverlay videoRef={ref} enabled reservedBottom={0} />)

    setCues(track, [{ text: 'First line\nsecond line' }, { text: 'Another speaker' }])

    const stack = bottomStack()
    expect(stack).toHaveTextContent('First linesecond line')
    expect(stack).toHaveTextContent('Another speaker')
    expect(stack.querySelectorAll('p')).toHaveLength(2)
    expect(stack.querySelectorAll('br')).toHaveLength(1)
    // Decoration for the eye only: a screen reader is not read every line.
    expect(screen.getByTestId('subtitle-overlay')).toHaveAttribute('aria-hidden', 'true')
  })

  it('lifts the bottom lines above the bar while the chrome shows, and drops them after', () => {
    const track = new FakeTrack('subtitles', 'hidden')
    const { ref } = videoWith([track])
    const view = render(<SubtitleOverlay videoRef={ref} enabled reservedBottom={0} />)
    setCues(track, [{ text: 'Hello' }])
    expect(bottomStack().style.transform).toBe('translateY(0px)')

    view.rerender(<SubtitleOverlay videoRef={ref} enabled reservedBottom={108} />)
    expect(bottomStack().style.transform).toBe('translateY(-108px)')

    view.rerender(<SubtitleOverlay videoRef={ref} enabled reservedBottom={0} />)
    expect(bottomStack().style.transform).toBe('translateY(0px)')
  })

  it('keeps a cue placed at the top of the picture at the top, whatever the bar does', () => {
    const track = new FakeTrack('subtitles', 'hidden')
    const { ref } = videoWith([track])
    const view = render(<SubtitleOverlay videoRef={ref} enabled reservedBottom={108} />)

    setCues(track, [
      { text: 'A sign', line: 0, snapToLines: true },
      { text: 'Up there too', line: 10, snapToLines: false },
      { text: 'Dialogue', line: 'auto' },
      { text: 'From the bottom', line: -1, snapToLines: true },
    ])

    expect(topStack()).toHaveTextContent('A sign')
    expect(topStack()).toHaveTextContent('Up there too')
    expect(topStack()).not.toHaveTextContent('Dialogue')
    expect(bottomStack()).toHaveTextContent('Dialogue')
    expect(bottomStack()).toHaveTextContent('From the bottom')
    expect(topStack().style.transform).toBe('')

    view.rerender(<SubtitleOverlay videoRef={ref} enabled reservedBottom={0} />)
    expect(topStack()).toHaveTextContent('A sign')
    expect(topStack().style.transform).toBe('')
  })

  it('renders nothing when subtitles are off', () => {
    const track = new FakeTrack('subtitles', 'hidden')
    track.activeCues = [{ text: 'Not for now' }] as unknown as TextTrackCueList
    const { ref } = videoWith([track])
    const { container } = render(
      <SubtitleOverlay videoRef={ref} enabled={false} reservedBottom={0} />,
    )

    expect(container).toBeEmptyDOMElement()
    expect(screen.queryByText('Not for now')).toBeNull()
  })

  it('never turns cue text into markup', () => {
    const track = new FakeTrack('subtitles', 'hidden')
    const { ref } = videoWith([track])
    const { container } = render(<SubtitleOverlay videoRef={ref} enabled reservedBottom={0} />)

    setCues(track, [
      { text: '<script>alert(1)</script><img src=x onerror="alert(2)">Safe' },
      { text: '&lt;img src=x onerror=alert(3)&gt; &amp; more' },
    ])

    const overlay = screen.getByTestId('subtitle-overlay')
    expect(container.querySelector('script')).toBeNull()
    expect(container.querySelector('img')).toBeNull()
    expect(container.querySelector('[onerror]')).toBeNull()
    expect(overlay).toHaveTextContent('alert(1)Safe')
    // An escaped tag is shown as the text it is, never parsed.
    expect(overlay).toHaveTextContent('<img src=x onerror=alert(3)> & more')
    expect(container.querySelector('img')).toBeNull()
  })

  it('keeps italic, bold and underline, and strips voice, class, ruby and timestamps', () => {
    const track = new FakeTrack('subtitles', 'hidden')
    const { ref } = videoWith([track])
    render(<SubtitleOverlay videoRef={ref} enabled reservedBottom={0} />)

    setCues(track, [
      { text: '<v Hikari>She <i>said</i> <b>no</b> <u>twice</u></v>' },
      { text: '<c.yellow>Sign</c> <ruby>漢<rt>kan</rt></ruby><00:00:01.000>!' },
    ])

    const stack = bottomStack()
    expect(stack.querySelector('i')).toHaveTextContent('said')
    expect(stack.querySelector('b')).toHaveTextContent('no')
    expect(stack.querySelector('u')).toHaveTextContent('twice')
    expect(stack).toHaveTextContent('She said no twice')
    expect(stack).toHaveTextContent('Sign 漢!')
    expect(stack).not.toHaveTextContent('kan')
    expect(stack).not.toHaveTextContent('Hikari')
    expect(stack.querySelector('v, c, ruby, rt')).toBeNull()
  })

  it('updates as the cues change, and clears when none are active', () => {
    const track = new FakeTrack('subtitles', 'hidden')
    const { ref } = videoWith([track])
    render(<SubtitleOverlay videoRef={ref} enabled reservedBottom={0} />)

    setCues(track, [{ text: 'One' }])
    expect(bottomStack()).toHaveTextContent('One')

    setCues(track, [{ text: 'Two' }])
    expect(bottomStack()).toHaveTextContent('Two')
    expect(bottomStack()).not.toHaveTextContent('One')

    setCues(track, [])
    expect(bottomStack()).toBeEmptyDOMElement()
  })

  it('follows a track switch, and a track that arrives later', () => {
    const english = new FakeTrack('subtitles', 'hidden')
    const french = new FakeTrack('subtitles', 'disabled')
    const chapters = new FakeTrack('chapters', 'hidden')
    const tracks = [chapters, english, french]
    const { ref, list } = videoWith(tracks)
    render(<SubtitleOverlay videoRef={ref} enabled reservedBottom={0} />)
    setCues(english, [{ text: 'Hello' }])
    expect(bottomStack()).toHaveTextContent('Hello')

    act(() => {
      english.mode = 'disabled'
      french.mode = 'hidden'
      french.activeCues = [{ text: 'Bonjour' }] as unknown as TextTrackCueList
      list.dispatchEvent(new Event('change'))
    })
    expect(bottomStack()).toHaveTextContent('Bonjour')
    // The old track is no longer listened to.
    setCues(english, [{ text: 'Stale' }])
    expect(bottomStack()).not.toHaveTextContent('Stale')

    const late = new FakeTrack('captions', 'hidden')
    act(() => {
      french.mode = 'disabled'
      tracks.push(late)
      list.dispatchEvent(new Event('addtrack'))
    })
    setCues(late, [{ text: 'Arrived' }])
    expect(bottomStack()).toHaveTextContent('Arrived')
  })
})
