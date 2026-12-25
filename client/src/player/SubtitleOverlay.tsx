import {
  Fragment,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from 'react'
import { liveSubtitleTrack } from '@/player/subtitles'

/**
 * Arc draws the subtitle cues itself (spec FR-S11 item 1, architecture §5.4a,
 * M22 T3), so that while the control bar shows no line is ever behind it.
 *
 * The stream's text track is switched to `hidden` (`player/subtitles.ts`): the
 * browser still loads it and fires `cuechange`, but paints nothing. This reads
 * the active cues of that track and renders them in two stacks inside the
 * player — and so inside the fullscreen element:
 *
 * - the **bottom** stack, at its usual height (6 % up, plus the bottom safe
 *   area) while the controls are hidden, and lifted with a 200 ms
 *   `translateY` slide while they show, just far enough that its lowest line
 *   clears `reservedBottom` (the bar's top edge plus a gap, measured by the
 *   caller). Transform only, so nothing reflows; the global reduced-motion
 *   rule turns the slide into a jump.
 * - the **top** stack, for a cue the release positions at the top of the
 *   picture (a sign): it never moves. The top bar never moves subtitles.
 *
 * Cue text is never parsed as HTML. The few WebVTT tags worth keeping (`<i>`,
 * `<b>`, `<u>`) become React elements; every other tag (`<c>`, `<v>`,
 * `<lang>`, `<ruby>`, timestamps, and anything a file made up, `<script>`
 * included) is dropped and its text kept as text, except a ruby annotation
 * (`<rt>`, `<rp>`), whose text is dropped. React escapes what is left.
 *
 * Hidden from assistive technology: the browser's own cues never reached a
 * screen reader either, and a live region reading every line over the
 * episode's audio would be worse than none.
 */

export interface SubtitleOverlayProps {
  /** The element whose text tracks are read. */
  videoRef: RefObject<HTMLVideoElement | null>
  /**
   * Whether Arc draws the cues now. False when subtitles are off, when the
   * stream has none, and while the browser paints them itself (picture in
   * picture, the native fullscreen player): then nothing is rendered.
   */
  enabled: boolean
  /**
   * Pixels above the player's bottom edge the lowest line must clear: the
   * control bar's top plus the gap while the controls show, 0 while they are
   * hidden.
   */
  reservedBottom: number
}

interface ShownCue {
  key: string
  text: string
  top: boolean
}

/** The part of a `VTTCue` read here; a plain `TextTrackCue` has no text. */
interface CueLike {
  text?: unknown
  line?: unknown
  snapToLines?: unknown
}

/**
 * Whether a cue is placed at the top of the picture: a line counted from the
 * top (`line` ≥ 0 with line snapping), or a percentage in the upper half.
 * `auto` and negative lines are the bottom, where nearly every line lives.
 */
function isTopCue(cue: CueLike): boolean {
  const { line } = cue
  if (typeof line !== 'number' || !Number.isFinite(line)) return false
  return cue.snapToLines === false ? line < 50 : line >= 0
}

function shownCues(cues: TextTrackCueList | null | undefined): ShownCue[] {
  if (cues === null || cues === undefined) return []
  const shown: ShownCue[] = []
  Array.from(cues as unknown as Iterable<TextTrackCue>).forEach((cue, index) => {
    const like = cue as CueLike
    if (typeof like.text !== 'string' || like.text.trim() === '') return
    shown.push({ key: `${String(index)}:${like.text}`, text: like.text, top: isTopCue(like) })
  })
  return shown
}

// --- Cue text: WebVTT markup to React nodes, never to HTML. ---

type Styled = 'i' | 'b' | 'u'

interface Span {
  /** `i`/`b`/`u` render as themselves; `pass` keeps its text; `drop` loses it. */
  kind: Styled | 'pass' | 'drop'
  name: string
  children: (string | Span)[]
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: '\u00a0',
  lrm: '\u200e',
  rlm: '\u200f',
}

function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/gi, (whole, body: string) => {
    if (body.startsWith('#')) {
      const hex = body[1] === 'x' || body[1] === 'X'
      const code = Number.parseInt(body.slice(hex ? 2 : 1), hex ? 16 : 10)
      return Number.isInteger(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : whole
    }
    return NAMED_ENTITIES[body.toLowerCase()] ?? whole
  })
}

function spanKind(name: string): Span['kind'] {
  if (name === 'i' || name === 'b' || name === 'u') return name
  if (name === 'rt' || name === 'rp') return 'drop'
  return 'pass'
}

/** The tag's name: `c.yellow` → `c`, `v Hikari` → `v`, `/i` → `i`. */
function tagName(tag: string): string {
  return tag.replace(/^\//, '').trim().split(/[\s.]/)[0]?.toLowerCase() ?? ''
}

/** Parses a cue's text into a tree of plain strings and the spans above. */
function parseCueText(text: string): (string | Span)[] {
  const root: Span = { kind: 'pass', name: '', children: [] }
  const stack: Span[] = [root]
  const top = () => stack[stack.length - 1] ?? root
  const pattern = /<([^<>]*)>/g
  let last = 0
  for (const match of text.matchAll(pattern)) {
    if (match.index > last) top().children.push(decodeEntities(text.slice(last, match.index)))
    last = match.index + match[0].length
    const tag = match[1] ?? ''
    const name = tagName(tag)
    // A timestamp tag (`<00:00:01.000>`) or an empty one carries no text.
    if (name === '' || /^\d/.test(name)) continue
    if (tag.trimStart().startsWith('/')) {
      // Closes the innermost open span of that name, and anything left open
      // inside it; a stray closing tag closes nothing.
      for (let depth = stack.length - 1; depth > 0; depth -= 1) {
        if (stack[depth]?.name === name) {
          stack.length = depth
          break
        }
      }
      continue
    }
    const span: Span = { kind: spanKind(name), name, children: [] }
    top().children.push(span)
    stack.push(span)
  }
  if (last < text.length) top().children.push(decodeEntities(text.slice(last)))
  return root.children
}

function renderText(text: string, key: string): ReactNode {
  const lines = text.split(/\r?\n/)
  return lines.map((line, index) => (
    <Fragment key={`${key}.${String(index)}`}>
      {index > 0 ? <br /> : null}
      {line}
    </Fragment>
  ))
}

function renderNodes(nodes: (string | Span)[], key: string): ReactNode {
  return nodes.map((node, index) => {
    const at = `${key}.${String(index)}`
    if (typeof node === 'string') return renderText(node, at)
    if (node.kind === 'drop') return null
    const children = renderNodes(node.children, at)
    if (node.kind === 'pass') return <Fragment key={at}>{children}</Fragment>
    const Tag = node.kind
    return <Tag key={at}>{children}</Tag>
  })
}

/** One cue as Arc draws it: FR-S10's look (white on a 60 % black box, 4.5vh). */
function Cue({ text }: { text: string }) {
  return (
    <p className="m-0 max-w-full text-center">
      <span className="rounded-[0.2em] bg-[rgba(0,0,0,0.6)] px-[0.35em] py-[0.05em] text-[4.5vh] leading-[1.3] font-medium text-white [box-decoration-break:clone] [-webkit-box-decoration-break:clone] [text-shadow:0_1px_2px_rgba(0,0,0,0.6)]">
        {renderNodes(parseCueText(text), 'cue')}
      </span>
    </p>
  )
}

/** Whether an event target can be listened to (a test DOM's fakes may not). */
function listens(target: unknown): target is EventTarget {
  return (
    typeof target === 'object' &&
    target !== null &&
    typeof (target as Partial<EventTarget>).addEventListener === 'function' &&
    typeof (target as Partial<EventTarget>).removeEventListener === 'function'
  )
}

export function SubtitleOverlay({ videoRef, enabled, reservedBottom }: SubtitleOverlayProps) {
  const [cues, setCues] = useState<ShownCue[]>([])
  const rootRef = useRef<HTMLDivElement | null>(null)
  const bottomRef = useRef<HTMLDivElement | null>(null)
  /** How far above the player's bottom edge the bottom stack rests, in px. */
  const [rest, setRest] = useState(0)

  // Follow the live subtitle track: whichever one is on, through track
  // switches, added tracks and mode changes, and its active cues.
  useEffect(() => {
    if (!enabled) return
    const video = videoRef.current
    const tracks = video?.textTracks
    if (tracks === undefined) return
    let track: TextTrack | null = null
    const read = () => {
      setCues(shownCues(track?.activeCues))
    }
    const pick = () => {
      const next = liveSubtitleTrack(Array.from(tracks as unknown as Iterable<TextTrack>))
      if (next !== track) {
        if (listens(track)) track.removeEventListener('cuechange', read)
        track = next
        if (listens(track)) track.addEventListener('cuechange', read)
      }
      read()
    }
    pick()
    const listList = listens(tracks)
    if (listList) {
      tracks.addEventListener('addtrack', pick)
      tracks.addEventListener('removetrack', pick)
      tracks.addEventListener('change', pick)
    }
    return () => {
      if (listList) {
        tracks.removeEventListener('addtrack', pick)
        tracks.removeEventListener('removetrack', pick)
        tracks.removeEventListener('change', pick)
      }
      if (listens(track)) track.removeEventListener('cuechange', read)
      // Nothing left over to flash up when subtitles come back on.
      setCues([])
    }
  }, [enabled, videoRef])

  // Where the bottom stack rests, from layout (offsets ignore the transform):
  // the 6 % and the safe area are CSS, so the lift is worked out against them.
  useLayoutEffect(() => {
    if (!enabled) return
    const root = rootRef.current
    const stack = bottomRef.current
    if (root === null || stack === null) return
    const measure = () => {
      setRest(Math.max(0, root.clientHeight - (stack.offsetTop + stack.offsetHeight)))
    }
    measure()
    if (typeof ResizeObserver !== 'function') return
    const observer = new ResizeObserver(measure)
    observer.observe(root)
    observer.observe(stack)
    return () => {
      observer.disconnect()
    }
  }, [enabled])

  if (!enabled) return null

  const lift = reservedBottom > 0 ? Math.max(0, reservedBottom - rest) : 0
  const bottom = cues.filter((cue) => !cue.top)
  const top = cues.filter((cue) => cue.top)

  return (
    <div
      ref={rootRef}
      aria-hidden="true"
      data-testid="subtitle-overlay"
      className="pointer-events-none absolute inset-0 overflow-hidden select-none"
    >
      <div
        data-testid="subtitles-top"
        className="absolute inset-x-0 top-[calc(6%+env(safe-area-inset-top))] flex flex-col items-center gap-[0.4vh] px-[5%]"
      >
        {top.map((cue) => (
          <Cue key={cue.key} text={cue.text} />
        ))}
      </div>
      <div
        ref={bottomRef}
        data-testid="subtitles-bottom"
        style={{ transform: `translateY(${String(-lift)}px)` }}
        className="absolute inset-x-0 bottom-[calc(6%+env(safe-area-inset-bottom))] flex flex-col items-center gap-[0.4vh] px-[5%] transition-transform duration-200 ease-out will-change-transform"
      >
        {bottom.map((cue) => (
          <Cue key={cue.key} text={cue.text} />
        ))}
      </div>
    </div>
  )
}
