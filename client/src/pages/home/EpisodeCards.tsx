import {
  Artwork,
  AspectProbe,
  Chip,
  LandscapeCard,
  PosterCard,
  PosterWash,
  useKnownAspect,
  type PosterBadgeTone,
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
 * Continue watching (mock "Continue watching"): `LandscapeCard` with Home's
 * own art (above) — the round play mark and the progress flush under the
 * still, then the title and one line. The whole card opens the player — with
 * a demand when the files are gone (FR-A14) — and is named "Resume <show>
 * episode <n>"; the bar stays decorative, so the line says the progress in
 * words.
 */
export function ContinueCard({ item, grow }: { item: EpisodeItem; grow: boolean }) {
  return (
    <LandscapeCard
      to={`/watch/${String(item.episode.id)}`}
      state={playState(item)}
      aria-label={playName(item)}
      title={item.anime.title.preferred}
      image={null}
      art={<EpisodeArt item={item} />}
      progress={fractionWatched(item)}
      growProgress={grow}
      width="w-[260px] max-w-[78vw] sm:w-[316px]"
      sub={
        <>
          {item.inRewatch ? <Chip tone="rewatch">{REWATCH_LABEL}</Chip> : null}
          <span className="truncate">{tileLine(item)}</span>
        </>
      }
    />
  )
}

/**
 * Ready to watch (mock "Ready to watch"): the show's 2:3 poster with a badge
 * at its top left — "Rewatch" for a show in an open pass, "E7 new" for an
 * episode that aired this week, "E7" otherwise — the title over the foot of
 * the poster and the episode under it. Opens the player like Continue
 * watching does, demand included, and is named "Play <show> episode <n>".
 */
export function ReadyCard({ item, fresh }: { item: EpisodeItem; fresh: boolean }) {
  const number = `E${String(item.episode.number)}`
  const [badge, tone]: [string, PosterBadgeTone] = item.inRewatch
    ? [REWATCH_LABEL, 'amber']
    : fresh
      ? [`${number} new`, 'accent']
      : [number, 'dark']

  return (
    <PosterCard
      to={`/watch/${String(item.episode.id)}`}
      state={playState(item)}
      aria-label={playName(item)}
      title={item.anime.title.preferred}
      image={keyVisual(item.anime)}
      badge={badge}
      badgeTone={tone}
      sub={tileLine(item)}
    />
  )
}
