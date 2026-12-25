import { useState, type ReactNode } from 'react'
import { AnimatePresence, m, useIsPresent } from 'motion/react'
import { Link } from 'react-router-dom'
import {
  AspectProbe,
  buttonClass,
  Chip,
  cx,
  FOCUS_RING,
  MAX_BANNER_ASPECT,
  PlayGlyph,
  Stagger,
  useKnownAspect,
  type ChipTone,
} from '@/components/ui'
import { heroArt, keyVisual } from '@/lib/anime'
import { crossFade } from '@/lib/motion'
import { episodeKey, lengthText, playState, type EpisodeItem } from '@/pages/home/episodes'

/** The hero and three more in the strip: a choice, not a second rail. */
export const NEXT_HERO_LIMIT = 4

/** The hero's region name: what the frame is for. */
export const NEXT_HERO_LABEL = 'Your next episode'

/** The thumbnail strip's group name. */
const STRIP_LABEL = 'Up next'

/**
 * The picture a hero layer fills itself with, best first: the show's TMDB
 * backdrop (16:9 by construction), the episode's own still, then a banner
 * whose measured shape fills the frame. Null means the poster treatment.
 *
 * Never a blurred wash: the chips and the secondary pill over the picture are
 * glass, and glass over a blur is the blur-on-blur the iPad cannot afford.
 */
function useWideArt(item: EpisodeItem): { url: string | null; probe: string | null } {
  const art = heroArt(item.anime)
  const measured = useKnownAspect(art.aspect === null ? art.url : null)
  if (art.url !== null && art.aspect !== null) return { url: art.url, probe: null }
  const still = item.episode.still_url ?? null
  if (still !== null) return { url: still, probe: null }
  if (art.url !== null && measured !== null && measured <= MAX_BANNER_ASPECT) {
    return { url: art.url, probe: null }
  }
  // An AniList banner nobody has measured yet: measured off-frame, so the
  // frame can take it the next time it is drawn if it turns out to fit.
  return { url: null, probe: art.url !== null && measured === null ? art.url : null }
}

/** "7.4" from AniList's 0–100 mean, or null when nobody has rated it. */
function scoreText(item: EpisodeItem): string | null {
  const score = item.anime.average_score
  if (score === null || score === undefined || !Number.isFinite(score) || score <= 0) return null
  return (score / 10).toFixed(1)
}

/**
 * The one state chip: where the episode will play from. "Ready" (in 1080p
 * where the rendition says so) on the server, "On this device" for a trip
 * copy, "Arriving" when it is on its way to the viewer, and otherwise the
 * honest note that pressing Play asks Arc to fetch it (FR-A14).
 */
function stateChip(item: EpisodeItem, arriving: boolean): { tone: ChipTone; text: string } {
  if (item.onDevice) return { tone: 'on-device', text: 'On this device' }
  if (item.episode.state === 'ready') {
    const height = item.episode.rendition?.height
    return { tone: 'ready', text: height ? `Ready in ${String(height)}p` : 'Ready' }
  }
  if (arriving) return { tone: 'arriving', text: 'Arriving' }
  return { tone: 'soon', text: 'Fetched when you press play' }
}

/** The kicker over the title: what kind of "next" this is. */
function kicker(item: EpisodeItem): string {
  if (item.inRewatch) return 'Rewatch in progress'
  if (item.position !== null) return 'Pick up where you stopped'
  return 'Next up for you'
}

const STAR = (
  <svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor" className="text-amber">
    <path d="m12 2 3 6.6 7 .8-5.2 4.8 1.5 7L12 17.6 5.7 21.2l1.5-7L2 9.4l7-.8z" />
  </svg>
)

/**
 * A layer that is leaving the frame is still in the DOM for its fade, but it
 * is not the hero any more: hidden from assistive technology and out of the
 * tab order, so the page has one title and one Play while the two cross.
 */
function Layer({ className, children }: { className?: string; children: ReactNode }) {
  const present = useIsPresent()
  return (
    <m.div
      {...crossFade}
      aria-hidden={present ? undefined : true}
      inert={!present}
      className={cx(className, !present && 'pointer-events-none')}
    >
      {children}
    </m.div>
  )
}

/** The picture behind the text: the wide art, or the poster on a ground. */
function HeroArt({ item }: { item: EpisodeItem }) {
  const wide = useWideArt(item)
  const poster = keyVisual(item.anime)

  return (
    <>
      {wide.url !== null ? (
        <img
          src={wide.url}
          alt=""
          loading="eager"
          decoding="async"
          className="h-full w-full object-cover"
        />
      ) : (
        <div className="h-full w-full bg-[radial-gradient(120%_90%_at_80%_20%,#0f4a47_0%,#0c2a2b_45%,var(--arc-ground)_100%)]">
          {poster === null ? null : (
            <img
              data-hero-poster
              src={poster}
              alt=""
              loading="eager"
              decoding="async"
              className="ml-auto aspect-[2/3] h-[62%] max-h-[340px] translate-x-[-8%] translate-y-[14%] rounded-art object-cover shadow-tile sm:translate-x-[-18%]"
            />
          )}
        </div>
      )}
      {wide.probe === null ? null : <AspectProbe url={wide.probe} />}
    </>
  )
}

/** The text block: kicker, title, chips, the episode's own title, the two pills. */
function HeroText({
  item,
  arriving,
  enter,
}: {
  item: EpisodeItem
  arriving: boolean
  enter: boolean
}) {
  const resuming = item.position !== null
  const number = String(item.episode.number)
  const score = scoreText(item)
  const length = lengthText(item)
  const state = stateChip(item, arriving)
  const episodeTitle = item.episode.title

  return (
    <Stagger appear={enter} className="flex flex-col gap-3 sm:gap-4">
      <p
        key="kicker"
        className="flex items-center gap-2 text-[12px] font-semibold tracking-[0.12em] text-accent uppercase sm:text-[13px]"
      >
        <span aria-hidden className="h-2 w-2 rounded-full bg-accent" />
        {kicker(item)}
      </p>
      <h1
        key="title"
        className="line-clamp-3 font-display text-[clamp(30px,4vw,52px)] leading-[1.04] font-bold tracking-[-0.02em] text-pretty text-text"
      >
        {item.anime.title.preferred}
      </h1>
      <div key="chips" className="flex flex-wrap gap-1.5 sm:gap-2">
        {score === null ? null : (
          <Chip tone="neutral" size="md" icon={STAR} aria-label={`Score ${score}`}>
            {score}
          </Chip>
        )}
        <Chip tone="neutral" size="md">
          Episode {number}
        </Chip>
        {length === null ? null : (
          <Chip tone="neutral" size="md">
            {length}
          </Chip>
        )}
        <Chip tone={state.tone} size="md">
          {state.text}
        </Chip>
        {item.inRewatch ? (
          <Chip tone="rewatch" size="md">
            Rewatch
          </Chip>
        ) : null}
      </div>
      {episodeTitle === null || episodeTitle === '' ? null : (
        <p
          key="episode"
          className="line-clamp-2 max-w-[480px] text-[15px] text-soft sm:text-[16px]"
        >
          {episodeTitle}
        </p>
      )}
      <div key="actions" className="mt-1 flex flex-wrap gap-2.5">
        <Link
          to={`/watch/${String(item.episode.id)}`}
          state={playState(item)}
          className={buttonClass('primary', 'flex-1 sm:flex-none')}
        >
          <PlayGlyph />
          {resuming ? 'Resume' : 'Play'} episode {number}
        </Link>
        <Link to={`/anime/${String(item.anime.id)}`} className={buttonClass('secondary')}>
          Show page
        </Link>
      </div>
    </Stagger>
  )
}

/** The small art in a strip thumbnail: the still, the backdrop, the poster. */
function thumbArt(item: EpisodeItem): string | null {
  return item.episode.still_url ?? item.anime.backdrop_url ?? keyVisual(item.anime)
}

/**
 * The thumbnail strip: every candidate, the one on screen ringed in teal.
 * Beside the text on a wide screen (xl); below that, small thumbnails at the
 * frame's top right, so a phone or an iPad can still choose.
 * Buttons, so the keyboard reaches each in turn and Enter or Space picks it;
 * `aria-current` says which is showing. Nothing moves on its own.
 */
function Strip({
  items,
  current,
  onPick,
}: {
  items: EpisodeItem[]
  current: number
  onPick: (id: number) => void
}) {
  return (
    <div
      role="group"
      aria-label={STRIP_LABEL}
      className="flex items-end gap-2 max-xl:absolute max-xl:top-4 max-xl:right-4 sm:max-xl:top-6 sm:max-xl:right-6 xl:gap-2.5"
    >
      {items.map((item) => {
        const on = item.episode.id === current
        const art = thumbArt(item)
        return (
          <button
            key={item.episode.id}
            type="button"
            aria-label={`${item.anime.title.preferred}, episode ${String(item.episode.number)}`}
            aria-current={on ? 'true' : undefined}
            onClick={() => {
              onPick(item.episode.id)
            }}
            className={cx(
              'press w-16 overflow-hidden rounded-[10px] border-2 bg-surface text-left text-text transition-opacity duration-300 sm:w-24 xl:w-[148px] xl:rounded-[14px]',
              on
                ? 'border-accent opacity-100'
                : 'border-hairline-strong opacity-70 hover:opacity-100',
              FOCUS_RING,
            )}
          >
            {art === null ? (
              <span aria-hidden className="art-placeholder block h-10 sm:h-[54px] xl:h-[80px]" />
            ) : (
              <img
                src={art}
                alt=""
                loading="lazy"
                decoding="async"
                className="block h-10 w-full object-cover sm:h-[54px] xl:h-[80px]"
              />
            )}
            <span className="block truncate px-2.5 pt-2 pb-2.5 text-[12px] font-semibold max-xl:hidden">
              {item.anime.title.preferred} · E{String(item.episode.number)}
            </span>
          </button>
        )
      })}
    </div>
  )
}

export interface NextHeroProps {
  /** The candidates, best first: Continue watching, then Ready to watch. */
  items: EpisodeItem[]
  /** Episodes on their way to the viewer, by `episodeKey`. */
  arriving: ReadonlySet<string>
  /** Whether the text rises in (`useEntrance`): never on a cached first paint. */
  enter: boolean
}

/**
 * The hero (M22, FR-W1): the viewer's next episode, banner-height, with the
 * picture filling the frame, the kicker, the title in Sora, chips for score,
 * episode, length and state, a teal Play pill and a glass "Show page", and —
 * when there is more than one candidate — a thumbnail strip that brings
 * another into the frame.
 *
 * Picking one cross-fades two stacked layers keyed by the episode (opacity
 * only, `crossFade`), picture and text alike; the new text rises in with the
 * entrance wave. Nothing rotates by itself: the hero is the thing you were
 * about to press, and it does not move out from under you. Reduced motion:
 * the swap is instant (`MotionProvider`).
 *
 * The picture is in the frame from the first paint; only the text enters, and
 * only when the data arrived after it (`enter`).
 */
export function NextHero({ items, arriving, enter }: NextHeroProps) {
  const [chosen, setChosen] = useState<number | null>(null)
  // After the first pick every new text block rises in, cached or not: the
  // viewer asked for it.
  const [picked, setPicked] = useState(false)

  const item = items.find((candidate) => candidate.episode.id === chosen) ?? items[0]
  if (item === undefined) return null

  const id = item.episode.id
  const key = episodeKey(item.anime.id, item.episode.number)

  return (
    <section
      aria-label={NEXT_HERO_LABEL}
      className="relative isolate h-[468px] overflow-hidden rounded-hero border-[0.5px] border-hairline bg-surface sm:h-[520px] lg:h-[560px]"
    >
      <AnimatePresence initial={false}>
        <Layer key={`art-${String(id)}`} className="absolute inset-0">
          <HeroArt item={item} />
        </Layer>
      </AnimatePresence>

      {/* The scrims, under the text and over every layer: dark from the left
          on a wide screen, and from the foot everywhere, so white type reads
          on any picture. */}
      <div
        aria-hidden
        className="absolute inset-0 bg-[linear-gradient(90deg,var(--arc-ground)_0%,rgba(10,15,13,0.86)_34%,rgba(10,15,13,0)_68%)] max-md:hidden"
      />
      <div
        aria-hidden
        className="absolute inset-x-0 bottom-0 h-[70%] bg-[linear-gradient(180deg,rgba(10,15,13,0)_0%,rgba(10,15,13,0.82)_52%,var(--arc-ground)_100%)] md:h-[45%]"
      />

      <div className="absolute inset-0 flex items-end justify-between gap-8 p-4 sm:p-8 lg:p-10">
        <div className="grid min-w-0 max-w-[560px] flex-1 grid-cols-[minmax(0,1fr)]">
          <AnimatePresence initial={false}>
            <Layer key={`text-${String(id)}`} className="[grid-area:1/1] self-end">
              <HeroText item={item} arriving={arriving.has(key)} enter={enter || picked} />
            </Layer>
          </AnimatePresence>
        </div>

        {items.length > 1 ? (
          <Strip
            items={items}
            current={id}
            onPick={(next) => {
              setPicked(true)
              setChosen(next)
            }}
          />
        ) : null}
      </div>
    </section>
  )
}
