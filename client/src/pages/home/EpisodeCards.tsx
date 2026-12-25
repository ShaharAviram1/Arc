import { Link } from 'react-router-dom'
import {
  Artwork,
  AspectProbe,
  Chip,
  cx,
  FOCUS_RING,
  PosterWash,
  ProgressBar,
  useKnownAspect,
} from '@/components/ui'
import { heroArt, keyVisual } from '@/lib/anime'
import {
  fractionWatched,
  playName,
  playState,
  tileLine,
  type EpisodeItem,
} from '@/pages/home/episodes'

/**
 * Wider than this and a picture is a strip: an AniList banner is 1900 × 400,
 * around 4.75:1, and `object-cover` in a 316 × 178 card shows a 3× zoom of a
 * sliver of it — the "continue watching posters need adjustment" the owner
 * reported on 2026-09-12. A TMDB backdrop is 16:9 and passes untouched.
 */
const MAX_TILE_ASPECT = 2.2

/** The art sits flush in the card, which owns the corners and the hairline. */
const CARD_ART = 'w-full border-0'

/**
 * The 16:9 art for an episode, in the order it is worth showing:
 *
 * 1. the episode's own still, which is what the card is for;
 * 2. the show's banner, **only if** it is no wider than
 *    {@link MAX_TILE_ASPECT} — a TMDB backdrop, not an AniList strip;
 * 3. otherwise the key visual, blurred into a wash with the crisp poster
 *    framed inside it, the same treatment a hero with no banner gets.
 *
 * Until the banner's shape is known the poster treatment is what shows, so a
 * card never flashes a zoomed strip on its way to the right answer. A show
 * with no poster at all keeps the old behaviour — a cropped banner is still
 * the show's own artwork, and beats a striped box on a rail people press play
 * from.
 *
 * "Known" is the hero's three sources, for the hero's reason (owner,
 * 2026-09-13): the catalogue says a `backdrop_url` is 16:9, so a card whose
 * art is a backdrop draws it on the first render instead of washing a poster
 * for one paint, and everything any probe has measured is remembered for the
 * tab, so a card scrolled past and back does not ask twice.
 */
function EpisodeArt({ item }: { item: EpisodeItem }) {
  const still = item.episode.still_url ?? null
  const art = heroArt(item.anime)
  const banner = art.url
  const measured = useKnownAspect(banner)
  const aspect = art.aspect ?? measured
  const poster = keyVisual(item.anime)

  if (still !== null)
    return <Artwork url={still} shape="still" radius="none" className={CARD_ART} />
  if (poster === null)
    return <Artwork url={banner} shape="still" radius="none" className={CARD_ART} />
  if (banner !== null && aspect !== null && aspect <= MAX_TILE_ASPECT) {
    return <Artwork url={banner} shape="still" radius="none" className={CARD_ART} />
  }

  return (
    <>
      <PosterWash
        poster={poster}
        shape="still"
        radius="none"
        padding="p-3"
        align="center"
        className={CARD_ART}
      />
      {banner !== null && aspect === null ? <AspectProbe url={banner} /> : null}
    </>
  )
}

/**
 * The label on a card whose show is in an open rewatch pass (FR-W7, M21): the
 * episode plays as any other, but finishing it moves the pass, not the list.
 */
const REWATCH_LABEL = 'Rewatch'

/**
 * Continue watching (mock "Continue watching"): a 16:9 card with the round
 * play mark and the progress drawn flush under the still, then the title and
 * one line. The whole card opens the player — with a demand when the files
 * are gone (FR-A14) — and is named "Resume <show> episode <n>".
 *
 * The bar is decorative here (`aria-hidden`): inside a link it would be read
 * into the link's name, so the line says the progress in words.
 */
export function ContinueCard({ item, grow }: { item: EpisodeItem; grow: boolean }) {
  const progress = fractionWatched(item)

  return (
    <Link
      to={`/watch/${String(item.episode.id)}`}
      state={playState(item)}
      aria-label={playName(item)}
      className={cx('lift block w-[260px] max-w-[78vw] rounded-card sm:w-[316px]', FOCUS_RING)}
    >
      <span className="flex flex-col overflow-hidden rounded-card border-[0.5px] border-hairline bg-surface">
        <span className="relative block">
          <EpisodeArt item={item} />
          <span
            aria-hidden
            data-play-mark
            className="absolute bottom-3.5 left-3 flex h-10 w-10 items-center justify-center rounded-full bg-[rgba(10,15,13,0.7)] text-text"
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor">
              <path d="M6 3.5v17l14-8.5z" />
            </svg>
          </span>
          {progress === null || progress <= 0 ? null : (
            <span aria-hidden className="absolute inset-x-0 bottom-0">
              <ProgressBar value={progress} grow={grow} />
            </span>
          )}
        </span>
        <span className="flex flex-col gap-1 px-3.5 pt-3 pb-3.5">
          <span className="truncate font-semibold text-text">{item.anime.title.preferred}</span>
          <span className="flex min-w-0 items-center gap-2 text-[13px] text-muted">
            {item.inRewatch ? <Chip tone="rewatch">{REWATCH_LABEL}</Chip> : null}
            <span className="truncate">{tileLine(item)}</span>
          </span>
        </span>
      </span>
    </Link>
  )
}

/** The poster badge's look, by what it says. */
const BADGE = {
  rewatch: 'bg-amber text-[#2a1d00]',
  fresh: 'bg-accent text-on-accent',
  plain: 'bg-[rgba(10,15,13,0.78)] text-text',
} as const

/**
 * Ready to watch (mock "Ready to watch"): the show's 2:3 poster with a badge
 * at its top left — "Rewatch" for a show in an open pass, "E7 new" for an
 * episode that aired this week, "E7" otherwise — the title over the foot of
 * the poster and the episode under it. Opens the player like Continue
 * watching does, demand included, and is named "Play <show> episode <n>".
 *
 * Not `PosterCard`: that one is a show link with no router state and a name
 * made of its text, and this card is a play button with a name of its own.
 * The badge is a solid fill, not glass, so nothing on the poster blurs.
 */
export function ReadyCard({ item, fresh }: { item: EpisodeItem; fresh: boolean }) {
  const number = `E${String(item.episode.number)}`
  const [badge, tone] = item.inRewatch
    ? [REWATCH_LABEL, BADGE.rewatch]
    : fresh
      ? [`${number} new`, BADGE.fresh]
      : [number, BADGE.plain]

  return (
    <Link
      to={`/watch/${String(item.episode.id)}`}
      state={playState(item)}
      aria-label={playName(item)}
      className={cx('flex w-[156px] flex-col gap-2.5 rounded-card sm:w-[176px]', FOCUS_RING)}
    >
      <span className="lift block rounded-card">
        <Artwork url={keyVisual(item.anime)} shape="key" radius="card" scrim className="w-full">
          <span
            className={cx(
              'absolute top-2.5 left-2.5 inline-flex h-[26px] items-center rounded-full px-2.5 text-[12px] font-semibold',
              tone,
            )}
          >
            {badge}
          </span>
          <span className="absolute inset-x-3 bottom-3 line-clamp-3 font-display text-[17px] leading-[1.15] font-bold text-[#f4f8f6]">
            {item.anime.title.preferred}
          </span>
        </Artwork>
      </span>
      <span className="truncate px-0.5 text-[13px] text-muted">{tileLine(item)}</span>
    </Link>
  )
}
