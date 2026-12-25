/**
 * Class-name builders shared by the UI primitives.
 *
 * They live in a `.ts` file rather than beside their components because
 * `react-refresh/only-export-components` (an error here, via
 * `--max-warnings 0`) forbids exporting a function that is not a component
 * from a `.tsx` module. The practical upside is that anything that cannot be
 * a `<button>` — a react-router `<Link>` styled as one, an `<a>` that leaves
 * the app — can still wear the same clothes.
 *
 * The look is M22's (architecture.md §3 "Client shell and design tokens
 * (M22)"; the approved mock in `notes/design/m22-mock/`): pills fully round,
 * cards 16–20px, glass a translucent surface with a backdrop blur of 20px or
 * less and a hairline, the one primary action teal with dark ink, chips 28–30
 * px, every control at least 44px under a finger. Motion follows the spec's
 * three rules: only transform and opacity transition (a hover brightens
 * through an overlay's opacity, a press scales), nothing waits on an
 * animation, and `motion-safe:` keeps the press scale away from a viewer who
 * asked for reduced motion (the global rule in `index.css` stops the rest).
 */

/** Joins class names, dropping the empty and conditional ones. */
export function cx(...parts: (string | false | null | undefined)[]): string {
  return parts.filter((part): part is string => typeof part === 'string' && part !== '').join(' ')
}

/**
 * The one focus ring in Arc: teal (`--arc-focus` aliases the accent), legible
 * over artwork, over the teal pill (the offset puts the ground between them)
 * and over the ground.
 */
export const FOCUS_RING =
  'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent'

/**
 * The one heading scale (Sora): a page's title, then a section's. A hero's
 * title is the only larger type; dialogs and cards use their own smaller
 * line. Callers add margins, never another size.
 */
export const PAGE_TITLE =
  'font-display text-[clamp(30px,5vw,40px)] leading-[1.06] font-bold tracking-[-0.02em] text-text'
export const SECTION_TITLE =
  'font-display text-[22px] leading-tight font-semibold tracking-[-0.01em] text-text'

/**
 * The poster grid (Search's results, and `Skeleton`'s `grid` shape while they
 * load): as many 150px-or-wider columns as fit, 172px from `sm`.
 */
export const POSTER_GRID =
  'grid gap-x-5 gap-y-8 [grid-template-columns:repeat(auto-fill,minmax(150px,1fr))] sm:[grid-template-columns:repeat(auto-fill,minmax(172px,1fr))]'

/**
 * A containing block (and a stacking context) for a host's own absolutely
 * positioned decoration — the hover sheet, a badge, a shimmer — **without
 * touching `position`**. `scale: 100% 100%` is not `none`, so it establishes
 * both (CSS Transforms 2) while drawing nothing. A class builder must never
 * carry `relative`: a caller placing the control with `absolute`, `fixed` or
 * `sticky` would then depend on Tailwind's class order, and `.relative` is
 * emitted after `.absolute` (the M22 T1b rail arrows sat in the flow under
 * every rail). The press scale (`active:scale-[0.97]`) overrides it while held.
 */
export const CONTAINING_BLOCK = 'scale-100'

/**
 * Hover as light, not as colour: a white sheet behind the label whose
 * **opacity** fades in, so the only thing a hover animates is opacity. The
 * host is a containing block through `CONTAINING_BLOCK` (never `relative`, so
 * a caller may position it any way it likes); the sheet sits at `-z-10`
 * inside the host's own stacking context, above its background and below its
 * label.
 */
export const HOVER_SHEEN =
  "isolate scale-100 before:pointer-events-none before:absolute before:inset-0 before:-z-10 before:rounded-[inherit] before:bg-white before:opacity-0 before:transition-opacity before:duration-200 before:content-[''] hover:not-disabled:before:opacity-[0.08]"

/** Press feedback: a 0.97 scale under a finger or a click, only where motion is welcome. */
export const PRESS =
  'transition-transform duration-[120ms] ease-arc motion-safe:active:not-disabled:scale-[0.97]'

/**
 * A 36px glass circle carrying one glyph — the hero's ‹ › controls and the
 * arrows at the ends of a rail. Both are the same gesture ("show me the next
 * one"), so they wear the same clothes: the strong hairline, the glass fill,
 * the blur, and a glyph that inherits `currentColor` rather than arriving as
 * an icon asset. Add `FOCUS_RING` at the call site.
 *
 * 44px under a finger (M18): 36 is a mouse-sized target, and an iPad is a
 * desktop width with a coarse pointer. `IconButton` is the full-size round
 * control; this stays for the compact arrows.
 */
export const GLASS_CIRCLE = cx(
  'flex h-9 w-9 pointer-coarse:h-11 pointer-coarse:w-11 shrink-0 items-center justify-center rounded-full border-[0.5px] border-hairline-strong bg-glass-raised text-[18px] leading-none text-text backdrop-blur-glass',
  HOVER_SHEEN,
)

/**
 * `primary` — the teal pill, one per screen: the thing the screen is for.
 * `secondary` — the glass pill: a real control, not the one being offered.
 * `ghost` — no fill until hovered: a quiet action beside louder ones.
 * `chip` — a 44px toolbar control (M15 name, kept for the pages using it).
 * `danger` — destructive, and it says so in its own colour.
 */
export type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'chip' | 'danger'

/**
 * `sm` 36px (44 under a finger), `md` 44px, `lg` 48px. Each variant has its
 * own default (`primary`/`secondary`: `lg`; the rest `md`), so pages written
 * before sizes existed keep theirs.
 */
export type ButtonSize = 'sm' | 'md' | 'lg'

const BUTTON_BASE = cx(
  'inline-flex shrink-0 items-center justify-center whitespace-nowrap rounded-full font-semibold disabled:cursor-not-allowed disabled:opacity-60',
  HOVER_SHEEN,
  PRESS,
)

const BUTTON_SIZE: Record<ButtonSize, string> = {
  sm: 'h-9 pointer-coarse:h-11 gap-2 px-4 text-[14px]',
  md: 'h-11 gap-2 px-[18px] text-[15px]',
  lg: 'h-12 gap-[10px] px-[26px] text-[16px]',
}

const BUTTON_DEFAULT_SIZE: Record<ButtonVariant, ButtonSize> = {
  primary: 'lg',
  secondary: 'lg',
  ghost: 'md',
  chip: 'md',
  danger: 'md',
}

const BUTTON_VARIANT: Record<ButtonVariant, string> = {
  primary: 'bg-accent text-on-accent',
  secondary: 'border-[0.5px] border-hairline-strong bg-glass-raised text-text backdrop-blur-glass',
  ghost: 'bg-transparent font-medium text-soft hover:text-text',
  chip: 'border-[0.5px] border-hairline-strong bg-[rgba(255,255,255,0.05)] font-medium text-soft hover:text-text',
  danger: 'border-[0.5px] border-error/40 bg-error/12 text-error',
}

/**
 * A toggle that is currently **on** — `aria-pressed="true"`.
 *
 * The glass variants read as "a control you may use"; this reads as "a
 * control you have used": the accent's wash and a teal hairline, brighter than
 * its neighbours without becoming the primary action.
 */
export const BUTTON_PRESSED =
  'border-[0.5px] border-[rgba(47,214,195,0.45)] bg-accent-wash text-accent-bright'

/** The classes for a button variant, for anything that cannot be a `Button`. */
export function buttonClass(
  variant: ButtonVariant = 'secondary',
  className?: string,
  options?: { pressed?: boolean; size?: ButtonSize },
): string {
  return cx(
    BUTTON_BASE,
    BUTTON_SIZE[options?.size ?? BUTTON_DEFAULT_SIZE[variant]],
    BUTTON_VARIANT[variant],
    options?.pressed === true && BUTTON_PRESSED,
    FOCUS_RING,
    className,
  )
}

/** `glass` (default), `solid` (the raised surface), `ghost`, `primary` (teal). */
export type IconButtonVariant = 'glass' | 'solid' | 'ghost' | 'primary'

/** `md` 44px, `lg` 48px (the player's top bar), `xl` 60px (its transport). */
export type IconButtonSize = 'md' | 'lg' | 'xl'

const ICON_BUTTON_SIZE: Record<IconButtonSize, string> = {
  md: 'h-11 w-11',
  lg: 'h-12 w-12',
  xl: 'h-[60px] w-[60px]',
}

const ICON_BUTTON_VARIANT: Record<IconButtonVariant, string> = {
  glass: 'border-[0.5px] border-hairline-strong bg-glass-raised text-text backdrop-blur-glass',
  solid: 'border-[0.5px] border-hairline bg-raised text-text',
  ghost: 'bg-transparent text-soft hover:text-text',
  primary: 'bg-accent text-on-accent',
}

/** The round control's classes, for a `<Link>` or `<a>` that wears it. */
export function iconButtonClass(
  variant: IconButtonVariant = 'glass',
  size: IconButtonSize = 'md',
  className?: string,
  options?: { pressed?: boolean },
): string {
  return cx(
    'inline-flex shrink-0 items-center justify-center rounded-full disabled:cursor-not-allowed disabled:opacity-60',
    HOVER_SHEEN,
    PRESS,
    ICON_BUTTON_SIZE[size],
    ICON_BUTTON_VARIANT[variant],
    options?.pressed === true && BUTTON_PRESSED,
    FOCUS_RING,
    className,
  )
}

/**
 * A filter chip: 44px, pill, quiet until it is the one that is on — then the
 * light pill of the mock's nav (light fill, ground ink).
 */
export function chipClass(active: boolean, className?: string): string {
  return cx(
    'inline-flex h-11 shrink-0 items-center justify-center whitespace-nowrap rounded-full border-[0.5px] px-[18px] text-[15px]',
    HOVER_SHEEN,
    PRESS,
    active
      ? 'border-transparent bg-text font-semibold text-ground'
      : 'border-hairline-strong bg-[rgba(255,255,255,0.05)] text-soft hover:text-text',
    FOCUS_RING,
    className,
  )
}

/**
 * The states an episode, a show or a job can be in, each with its own
 * colour **and** its own words: a state chip always carries a text label, so
 * no state is told by colour alone.
 *
 * - `ready` — on the server, plays now (teal)
 * - `arriving` — being fetched or prepared (amber, with a shimmer)
 * - `airing` — airs today (amber, still)
 * - `soon` — airs later (quiet)
 * - `watched` — done (quiet, soft)
 * - `failed` — something went wrong (the error hue)
 * - `on-device` — kept on this device (teal, brighter)
 * - `demand` — asked for on demand (an amber outline)
 * - `rewatch` — part of a rewatch pass (solid amber)
 * - `neutral` — a fact: a score, a length, a genre (glass)
 */
export type ChipTone =
  | 'ready'
  | 'arriving'
  | 'airing'
  | 'soon'
  | 'watched'
  | 'failed'
  | 'on-device'
  | 'demand'
  | 'rewatch'
  | 'neutral'

/** 28px (rows, rails) or 30px (heroes, headers). State chips are labels, not targets. */
export type ChipSize = 'sm' | 'md'

const CHIP_TONE: Record<ChipTone, string> = {
  ready: 'bg-accent-wash text-accent-bright',
  arriving: 'bg-amber-wash text-amber',
  airing: 'bg-amber-wash text-amber',
  soon: 'bg-[rgba(255,255,255,0.05)] text-muted',
  watched: 'bg-[rgba(255,255,255,0.08)] text-soft',
  failed: 'bg-error/16 text-error',
  'on-device': 'bg-[rgba(47,214,195,0.18)] text-accent-bright',
  demand: 'border-[0.5px] border-[rgba(245,196,81,0.55)] text-amber',
  rewatch: 'bg-amber text-[#2a1d00]',
  neutral: 'bg-[rgba(255,255,255,0.1)] font-medium text-text backdrop-blur-chip',
}

const CHIP_SIZE: Record<ChipSize, string> = {
  sm: 'h-7 gap-1.5 px-3 text-[12px]',
  md: 'h-[30px] gap-1.5 px-3 text-[13px]',
}

/** A state chip's classes, for a link or a cell that wears one. */
export function chipToneClass(tone: ChipTone, size: ChipSize = 'sm', className?: string): string {
  return cx(
    'isolate inline-flex shrink-0 items-center overflow-hidden whitespace-nowrap rounded-full font-semibold',
    CONTAINING_BLOCK,
    CHIP_SIZE[size],
    CHIP_TONE[tone],
    className,
  )
}

/**
 * A form field — text input, number, search, select, textarea.
 *
 * 44px tall like every other control in this design, on a translucent fill
 * rather than the window colour, because a field that is *darker* than the
 * page reads as a hole punched in it. The focus ring is the shared one;
 * `outline-offset-0` so it hugs the field.
 *
 * A `<textarea>` must pass `h-auto` and its own vertical padding: the fixed
 * height is right for one line of input and wrong for several, and no text
 * container in this design may have a fixed height (Dynamic Type).
 */
export function inputClass(className?: string): string {
  return cx(
    'h-11 rounded-[12px] border-[0.5px] border-hairline-strong bg-white/6 px-3.5 text-[15px] text-text',
    'placeholder:text-muted disabled:cursor-not-allowed disabled:opacity-60 read-only:text-soft',
    'focus-visible:outline-2 focus-visible:outline-offset-0 focus-visible:outline-accent',
    className,
  )
}

/** A field label: 14px, the same on every form in Arc. */
export const LABEL_CLASS = 'block text-[14px] font-medium text-text'

/** A field-level complaint: 13px, in the error hue, never larger. */
export const FIELD_ERROR_CLASS = 'text-[13px] text-error'

/**
 * The grouped row: the full width is the target, and the only thing that
 * happens on hover is that the fill arrives.
 */
export function rowClass(className?: string): string {
  return cx(
    'flex w-full items-center gap-5 rounded-row px-[14px] py-3 text-left transition-colors duration-200 hover:bg-white/6',
    FOCUS_RING,
    className,
  )
}

/** A card on the ground: the surface, a hairline, 20px corners (the mock's panels and side cards). */
export const CARD_CLASS = 'rounded-[20px] border-[0.5px] border-hairline bg-surface'

/**
 * Glass for a floating bar: the see-through surface, a 20px blur (the iPad's
 * budget), the strong hairline and the bar's shadow. `backdrop-filter` only
 * on floating bars and the player's pills, never two stacked over video.
 */
export const GLASS_BAR =
  'border-[0.5px] border-hairline-strong bg-glass shadow-bar backdrop-blur-bar'
