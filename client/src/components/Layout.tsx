import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react'
import { createPortal } from 'react-dom'
import {
  Link,
  matchPath,
  Outlet,
  useLocation,
  useNavigate,
  useSearchParams,
} from 'react-router-dom'
import { AnimatePresence, m } from 'motion/react'
import { InstallHint } from '@/components/InstallHint'
import { Avatar } from '@/components/ui/Avatar'
import { PillTabBar, type PillTab } from '@/components/ui/PillTabBar'
import {
  INDICATOR_INK_SWAP,
  INDICATOR_ITEM,
  SlidingIndicator,
} from '@/components/ui/SlidingIndicator'
import { cx, FOCUS_RING, GLASS_BAR, iconButtonClass } from '@/components/ui/styles'
import { useAcquisitionStatus } from '@/lib/acquisition'
import { useLogout, useMe } from '@/lib/auth'
import { useLiveEvents } from '@/lib/events'
import { useIsLarge, useIsPhone } from '@/lib/media'
import { DURATION, EASE_ARC, supportsViewTransitions } from '@/lib/motion'
import { reviewBadge, useReviewSummary } from '@/lib/review'
import { useOffline } from '@/offline/network'
import { canDownloadInApp } from '@/offline/opfs'
import { useDownloadsInFlight } from '@/offline/useDownloads'

/**
 * The app shell (M15, redesigned in M22 from the approved mock — spec §5
 * "Navigation since M22", architecture §3 "Client shell and design tokens
 * (M22)").
 *
 * Wide screens: one **floating glass top bar** — the mark (a link home), a
 * pill search field (Search is also Browse), the segmented nav Home ·
 * Schedule · My list with a light pill that slides to the current place, a
 * downloads icon with a badge while something is on its way to this device,
 * and the avatar, which opens the account sheet. For an admin, an amber chip
 * says when acquisition is paused or held.
 *
 * Phones (below 768px): a compact bar (mark, a search button, the avatar)
 * over a floating pill tab bar Home · Schedule · My list · Offline — Search
 * where the browser cannot keep files (FR-S9). Different elements rather than
 * restyled ones, hence the `useIsPhone` branch instead of `hidden md:flex`:
 * rendering both would put two navs and two search fields in the
 * accessibility tree.
 *
 * Every place the M15 shell reached is still reached: `/`, `/schedule` and
 * `/list` from the nav; `/search` from the search field; `/downloads` from the
 * downloads icon, the Offline tab and the offline line; `/mal`, `/recs`,
 * `/review` and `/admin` from the account sheet, which also holds Log out on
 * every width.
 */

const SEARCH_PATH = '/search'
const DOWNLOADS_PATH = '/downloads'

/** Long enough that a typed word is one navigation, short enough to feel live. */
const SEARCH_DEBOUNCE_MS = 300

/** The shell's places, in the mock's words. */
const NAV: readonly PillTab[] = [
  { to: '/', label: 'Home', end: true },
  { to: '/schedule', label: 'Schedule' },
  { to: '/list', label: 'My list' },
]

function isCurrent(tab: PillTab, pathname: string): boolean {
  if (tab.isActive !== undefined) return tab.isActive(pathname)
  return matchPath({ path: tab.to, end: tab.end ?? tab.to === '/' }, pathname) !== null
}

/* --- Glyphs (the mock's, `currentColor`, decorative) --------------------- */

function SearchGlyph({ size = 18 }: { size?: number }) {
  return (
    <svg
      aria-hidden
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.1"
      strokeLinecap="round"
    >
      <circle cx="11" cy="11" r="7" />
      <path d="m20 20-3.5-3.5" />
    </svg>
  )
}

function DownloadGlyph() {
  return (
    <svg
      aria-hidden
      width="20"
      height="20"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M12 4v11m0 0-4-4m4 4 4-4M5 20h14" />
    </svg>
  )
}

/* --- What the shell knows -------------------------------------------------- */

type Brake = 'paused' | 'held'

interface AccountEntry {
  to: string
  label: string
  /** Rendered on the right of the row: the review count. */
  badge?: ReactNode
}

interface Account {
  email: string
  entries: AccountEntry[]
  /**
   * What, if anything, is stopping acquisition: the admin's pause, or the
   * storage guard (spec §4.9 FR-T6). Admins only; `null` when nothing is.
   */
  brake: Brake | null
  logout: () => void
  loggingOut: boolean
}

/**
 * The pending-review count beside the Review entry — files to match, and for
 * an admin the season packs waiting for a file pick (M21). Only ever rendered
 * for a positive count; the label spells out what the number means, since a
 * bare "3" tells a screen reader nothing.
 */
function ReviewCountPill({ count, label }: { count: number; label: string }) {
  return (
    <span
      aria-label={label}
      className="inline-flex h-6 min-w-6 items-center justify-center rounded-full bg-amber px-2 text-[12px] font-bold text-on-accent tabular-nums"
    >
      {count}
    </span>
  )
}

/**
 * Everything behind the avatar, gathered once in the shell: the queries run
 * whether or not the sheet is open (the review count is the reason it is
 * worth opening, and the brake shows in the bar).
 */
function useAccount(): Account | null {
  const { data: me } = useMe()
  const logout = useLogout()
  // No count while it loads, none if the poll failed: an absent pill reads as
  // "nothing waiting", the safer thing to say when we do not know.
  const { data: review } = useReviewSummary()
  // Likewise: no chip reads as "acquisition is running".
  const { data: acquisition } = useAcquisitionStatus()

  if (!me) return null

  const badge = reviewBadge(review)
  const entries: AccountEntry[] = [
    { to: '/mal', label: 'MyAnimeList' },
    { to: '/recs', label: 'Recommendations' },
    {
      to: '/review',
      label: 'Review',
      badge:
        badge.count > 0 ? <ReviewCountPill count={badge.count} label={badge.label} /> : undefined,
    },
  ]
  if (me.role === 'admin') entries.push({ to: '/admin', label: 'Admin' })
  entries.push({ to: '/account', label: 'Account' })

  return {
    email: me.email,
    entries,
    brake:
      acquisition?.paused === true ? 'paused' : acquisition?.storage_held === true ? 'held' : null,
    logout: () => {
      logout.mutate()
    },
    loggingOut: logout.isPending,
  }
}

/* --- Acquisition brake ----------------------------------------------------- */

/** The two brakes, in full, named for their cause because the remedy differs (FR-T6). */
const BRAKE_LABELS: Record<Brake, string> = {
  paused: 'Acquisition paused',
  held: 'Acquisition held (disk)',
}
/** What a narrow bar has room for. */
const BRAKE_SHORT: Record<Brake, string> = { paused: 'Paused', held: 'Held' }

const BRAKE_CHIP =
  'inline-flex h-[30px] shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full bg-amber-wash px-3 text-[13px] font-semibold text-amber'

function BrakeDot() {
  return <span aria-hidden className="h-1.5 w-1.5 rounded-full bg-amber" />
}

/**
 * The amber chip in the top bar for an admin while acquisition is stopped.
 * Either brake is invisible from everywhere else — episodes just stop moving
 * — so the one thing this does is stop that being a mystery. `role="status"`
 * so a screen reader hears it appear mid-session. Narrow bars show "Paused"
 * or "Held"; a screen reader always hears the whole phrase.
 */
function BrakeChip({ brake }: { brake: Brake }) {
  return (
    <p role="status" data-brake={brake} className={BRAKE_CHIP}>
      <BrakeDot />
      <span className="sr-only xl:not-sr-only">{BRAKE_LABELS[brake]}</span>
      <span aria-hidden className="xl:hidden">
        {BRAKE_SHORT[brake]}
      </span>
    </p>
  )
}

/* --- Account sheet --------------------------------------------------------- */

const MENU_ITEM =
  'flex min-h-11 w-full items-center justify-between gap-3 rounded-[14px] px-3 text-left text-[15px] font-medium text-text transition-colors duration-200 hover:bg-[rgba(255,255,255,0.06)]'

/** Focusable rows inside an open sheet, in document order. */
function menuItemsIn(root: HTMLElement | null): HTMLElement[] {
  if (root === null) return []
  return Array.from(root.querySelectorAll<HTMLElement>('[data-menu-item]'))
}

/** Moves focus within an open sheet; wraps, so the last item is one key from the first. */
function focusMenuItem(root: HTMLElement | null, index: number): void {
  const items = menuItemsIn(root)
  if (items.length === 0) return
  const wrapped = ((index % items.length) + items.length) % items.length
  items[wrapped]?.focus()
}

/** Arrow keys, Home and End inside an open sheet. True when it handled the key. */
function moveFocus(root: HTMLElement | null, key: string): boolean {
  const items = menuItemsIn(root)
  const current = items.findIndex((item) => item === document.activeElement)
  switch (key) {
    case 'ArrowDown':
      focusMenuItem(root, current + 1)
      return true
    case 'ArrowUp':
      focusMenuItem(root, current <= 0 ? items.length - 1 : current - 1)
      return true
    case 'Home':
      focusMenuItem(root, 0)
      return true
    case 'End':
      focusMenuItem(root, items.length - 1)
      return true
    default:
      return false
  }
}

/** The rows: who is signed in, the places, the brake, Log out. Shared by both shapes. */
function AccountItems({
  account,
  onNavigate,
  roomy,
}: {
  account: Account
  onNavigate: () => void
  /** Phone rows: 48px under a thumb. */
  roomy?: boolean
}) {
  const itemClass = cx(MENU_ITEM, FOCUS_RING, roomy === true && 'min-h-12')
  return (
    <>
      <div className="flex items-center gap-3 px-3 pt-1.5 pb-3">
        <Avatar name={account.email} size="sm" />
        <p className="min-w-0 truncate text-[13px] text-muted" title={account.email}>
          {account.email}
        </p>
      </div>

      {account.entries.map((entry) => (
        <Link
          key={entry.to}
          to={entry.to}
          data-menu-item
          onClick={onNavigate}
          className={itemClass}
        >
          <span>{entry.label}</span>
          {entry.badge}
        </Link>
      ))}

      <div aria-hidden className="mx-3 my-1.5 h-[0.5px] bg-hairline-strong" />

      {account.brake === null ? null : (
        <p data-brake-note className={cx(BRAKE_CHIP, 'mx-3 my-1.5')}>
          <BrakeDot />
          {BRAKE_LABELS[account.brake]}
        </p>
      )}

      <button
        type="button"
        data-menu-item
        onClick={account.logout}
        disabled={account.loggingOut}
        className={cx(itemClass, 'text-soft disabled:opacity-60')}
      >
        {account.loggingOut ? 'Logging out…' : 'Log out'}
      </button>
    </>
  )
}

/** Focusable things inside the phone sheet, for its focus trap. */
function focusablesIn(root: HTMLElement | null): HTMLElement[] {
  if (root === null) return []
  return Array.from(
    root.querySelectorAll<HTMLElement>('a[href], button:not([disabled]), [tabindex="0"]'),
  )
}

/** A click on something that takes focus itself keeps it; anything else hands it back. */
function takesFocus(target: EventTarget | null): boolean {
  return (
    target instanceof Element &&
    target.closest('a[href], button, input, select, textarea, [tabindex]') !== null
  )
}

const POPOVER_MOTION = {
  initial: { opacity: 0, y: -6, scale: 0.97 },
  animate: { opacity: 1, y: 0, scale: 1 },
  exit: { opacity: 0, y: -4, scale: 0.98, transition: { duration: DURATION[1], ease: EASE_ARC } },
  transition: { duration: DURATION[2], ease: EASE_ARC },
} as const

const SHEET_MOTION = {
  initial: { y: '100%' },
  animate: { y: 0 },
  exit: { y: '100%', transition: { duration: DURATION[2], ease: EASE_ARC } },
  transition: { duration: DURATION[3], ease: EASE_ARC },
} as const

const SCRIM_MOTION = {
  initial: { opacity: 0 },
  animate: { opacity: 1 },
  exit: { opacity: 0 },
  transition: { duration: DURATION[2], ease: EASE_ARC },
} as const

/**
 * The avatar and the account sheet behind it.
 *
 * A dialog named "Account", opened by the avatar (`aria-haspopup="dialog"`,
 * `aria-expanded`). Not an ARIA menu: every row but one is a link, and
 * `role="menuitem"` would take the link role away from them. The keys people
 * expect of a menu are there on top: opening focuses the first row, the
 * arrows (Home, End) move and wrap, Escape closes and hands focus back to the
 * avatar, and so does a click outside on something that does not take focus
 * itself.
 *
 * Wide screens: a popover under the avatar; focus leaving it closes it.
 * Phones: a modal bottom sheet over a scrim, with a focus trap and a Close
 * button, so Log out is reachable at 390px. Both enter and leave with Motion
 * (`AnimatePresence`), and not at all under reduced motion (`MotionProvider`).
 *
 * The phone sheet is portalled to `<body>`: the bar it is opened from has a
 * `backdrop-filter`, which makes it the containing block of any `fixed`
 * descendant.
 */
function AccountControl({ account, isPhone }: { account: Account; isPhone: boolean }) {
  const [open, setOpen] = useState(false)
  const panelId = useId()
  const rootRef = useRef<HTMLDivElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const buttonRef = useRef<HTMLButtonElement>(null)
  const location = useLocation()

  const close = useCallback((returnFocus: boolean) => {
    setOpen(false)
    if (returnFocus) buttonRef.current?.focus()
  }, [])

  // From a pointer: the press's own default action (focus whatever was
  // pressed, or nothing) runs after this handler, so focus goes back to the
  // avatar once that has happened.
  const closeFromPointer = useCallback((returnFocus: boolean) => {
    setOpen(false)
    if (returnFocus) {
      setTimeout(() => {
        buttonRef.current?.focus()
      }, 0)
    }
  }, [])

  // A sheet that survives the page it was opened from, or a switch between
  // the phone and the wide chrome, is a trapdoor. Adjusted during render so it
  // is never painted over the page it no longer belongs to.
  const chrome = `${location.pathname}|${String(isPhone)}`
  const [seenChrome, setSeenChrome] = useState(chrome)
  if (chrome !== seenChrome) {
    setSeenChrome(chrome)
    setOpen(false)
  }

  // The first row, once the panel exists: a sheet that opens with focus left
  // on the avatar makes the first arrow press go nowhere.
  useEffect(() => {
    if (open) focusMenuItem(panelRef.current, 0)
  }, [open])

  // Escape from anywhere while open; a pointer outside closes it.
  useEffect(() => {
    if (!open) return
    function onKeyDown(event: KeyboardEvent) {
      if (event.key !== 'Escape') return
      event.preventDefault()
      close(true)
    }
    function onPointerDown(event: MouseEvent) {
      const target = event.target
      if (!(target instanceof Node)) return
      if (rootRef.current?.contains(target) === true) return
      if (panelRef.current?.contains(target) === true) return
      closeFromPointer(!takesFocus(target))
    }
    document.addEventListener('keydown', onKeyDown)
    document.addEventListener('mousedown', onPointerDown)
    return () => {
      document.removeEventListener('keydown', onKeyDown)
      document.removeEventListener('mousedown', onPointerDown)
    }
  }, [open, close, closeFromPointer])

  function onPanelKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (moveFocus(panelRef.current, event.key)) {
      event.preventDefault()
      return
    }
    // The phone sheet is modal: Tab cycles inside it.
    if (isPhone && event.key === 'Tab') {
      const items = focusablesIn(panelRef.current)
      const first = items[0]
      const last = items[items.length - 1]
      if (first === undefined || last === undefined) return
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault()
        last.focus()
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault()
        first.focus()
      }
    }
  }

  const items = (
    <AccountItems
      account={account}
      roomy={isPhone}
      onNavigate={() => {
        close(false)
      }}
    />
  )

  const popover = (
    <m.div
      key="popover"
      id={panelId}
      ref={panelRef}
      role="dialog"
      aria-label="Account"
      onKeyDown={onPanelKeyDown}
      {...POPOVER_MOTION}
      style={{ transformOrigin: 'top right' }}
      className="absolute top-[calc(100%+12px)] right-0 z-40 w-72 rounded-[20px] border-[0.5px] border-hairline-strong bg-surface p-2 shadow-bar"
    >
      {items}
    </m.div>
  )

  const sheet = (
    <div key="sheet" className="fixed inset-0 z-50 flex items-end">
      <m.div
        aria-hidden
        data-testid="account-scrim"
        {...SCRIM_MOTION}
        className="absolute inset-0 bg-[rgba(4,7,6,0.62)]"
        onMouseDown={() => {
          closeFromPointer(true)
        }}
      />
      <m.div
        id={panelId}
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-label="Account"
        onKeyDown={onPanelKeyDown}
        {...SHEET_MOTION}
        className="relative w-full rounded-t-[28px] border-t-[0.5px] border-hairline-strong bg-surface px-3 pt-2.5 pb-[calc(18px+env(safe-area-inset-bottom))] pr-[max(12px,env(safe-area-inset-right))] pl-[max(12px,env(safe-area-inset-left))]"
      >
        <div
          aria-hidden
          className="mx-auto mb-3 h-1 w-9 rounded-full bg-[rgba(255,255,255,0.22)]"
        />
        {items}
        <button
          type="button"
          onClick={() => {
            close(true)
          }}
          className={cx(
            'mt-3 h-12 w-full rounded-full border-[0.5px] border-hairline-strong bg-raised text-[15px] font-medium text-soft',
            FOCUS_RING,
          )}
        >
          Close
        </button>
      </m.div>
    </div>
  )

  return (
    <div
      ref={rootRef}
      className="relative shrink-0"
      onBlur={(event) => {
        // Wide screens: tabbing out of the popover closes it. (The phone
        // sheet traps focus, and lives outside this element.)
        if (isPhone || !open) return
        const next = event.relatedTarget
        if (next instanceof Node && rootRef.current?.contains(next) !== true) setOpen(false)
      }}
    >
      <button
        ref={buttonRef}
        type="button"
        aria-label="Account"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        onClick={() => {
          setOpen((current) => !current)
        }}
        onKeyDown={(event) => {
          if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
          event.preventDefault()
          setOpen(true)
        }}
        className={cx(
          'flex shrink-0 rounded-full transition-transform duration-[120ms] motion-safe:active:scale-[0.96]',
          FOCUS_RING,
        )}
      >
        <Avatar name={account.email} />
      </button>

      {isPhone ? (
        createPortal(<AnimatePresence>{open ? sheet : null}</AnimatePresence>, document.body)
      ) : (
        <AnimatePresence>{open ? popover : null}</AnimatePresence>
      )}
    </div>
  )
}

/* --- Search ---------------------------------------------------------------- */

/**
 * The bar's search field.
 *
 * Search (`/search`, also Browse) has no box of its own — this is it — so
 * typing here navigates to `/search?q=…` after a short pause and the page
 * filters. The query stays in the URL, so a search is shareable and survives
 * a refresh, and the field follows the URL rather than owning it: arriving on
 * Search from a link fills the box, leaving Search empties it.
 */
function SearchField({
  className,
  autoFocus,
  onEscape,
}: {
  className?: string
  autoFocus?: boolean
  /** Escape in the field: the collapsed search closes itself. */
  onEscape?: () => void
}) {
  const location = useLocation()
  const navigate = useNavigate()
  const [searchParams] = useSearchParams()
  const onSearch = location.pathname === SEARCH_PATH
  const urlQuery = onSearch ? (searchParams.get('q') ?? '') : ''
  const [value, setValue] = useState(urlQuery)

  // Adjusted during render rather than in an effect: a mirror that updates a
  // paint late shows the previous search for a frame.
  const [seenQuery, setSeenQuery] = useState(urlQuery)
  if (urlQuery !== seenQuery) {
    setSeenQuery(urlQuery)
    setValue(urlQuery)
  }

  const go = useCallback(
    (next: string, replace: boolean) => {
      void navigate(next === '' ? SEARCH_PATH : `${SEARCH_PATH}?q=${encodeURIComponent(next)}`, {
        replace,
      })
    },
    [navigate],
  )

  useEffect(() => {
    if (value === urlQuery) return
    const timer = setTimeout(() => {
      // Replace only while already on Search: refining a search should not
      // fill the back button with every prefix of the word.
      go(value, onSearch)
    }, SEARCH_DEBOUNCE_MS)
    return () => {
      clearTimeout(timer)
    }
  }, [value, urlQuery, onSearch, go])

  return (
    <form
      role="search"
      className={cx('min-w-0', className)}
      onSubmit={(event) => {
        event.preventDefault()
        go(value, onSearch)
      }}
    >
      <label
        className={cx(
          'flex h-11 items-center gap-2.5 rounded-full border-[0.5px] border-[rgba(255,255,255,0.09)] bg-[rgba(255,255,255,0.07)] px-4 text-muted',
          'focus-within:outline-2 focus-within:-outline-offset-1 focus-within:outline-accent',
        )}
      >
        <SearchGlyph />
        <input
          type="search"
          aria-label="Search"
          placeholder="Search every show"
          autoComplete="off"
          autoFocus={autoFocus}
          onKeyDown={(event) => {
            if (event.key !== 'Escape' || onEscape === undefined) return
            event.preventDefault()
            onEscape()
          }}
          // The catalogue endpoint rejects anything longer with a 422.
          maxLength={100}
          value={value}
          onChange={(event) => {
            setValue(event.target.value)
          }}
          className="h-full min-w-0 flex-1 bg-transparent text-[14px] text-text outline-none placeholder:text-muted"
        />
      </label>
    </form>
  )
}

/* --- Wide chrome ----------------------------------------------------------- */

/**
 * The segmented nav: real links, `aria-current="page"` on the current place,
 * under one light pill that slides between them (`SlidingIndicator`). One tab
 * stop, like the phone's tab bar: the arrows (Home, End) move focus along it
 * and Enter follows the link — an arrow never navigates by itself.
 */
function SegmentedNav() {
  const { pathname } = useLocation()
  const track = useRef<HTMLDivElement | null>(null)
  const active = NAV.findIndex((tab) => isCurrent(tab, pathname))
  const tabStop = active === -1 ? 0 : active

  function onKeyDown(event: ReactKeyboardEvent<HTMLAnchorElement>, index: number) {
    let next: number | null = null
    if (event.key === 'ArrowRight') next = (index + 1) % NAV.length
    else if (event.key === 'ArrowLeft') next = (index - 1 + NAV.length) % NAV.length
    else if (event.key === 'Home') next = 0
    else if (event.key === 'End') next = NAV.length - 1
    if (next === null) return
    event.preventDefault()
    track.current?.querySelectorAll<HTMLAnchorElement>(`[${INDICATOR_ITEM}]`)[next]?.focus()
  }

  return (
    <nav
      aria-label="Main"
      className="shrink-0 rounded-full border-[0.5px] border-[rgba(255,255,255,0.08)] bg-[rgba(10,15,13,0.45)] p-1"
    >
      <div ref={track} className="group/nav relative flex gap-1">
        <SlidingIndicator
          container={track}
          active={active}
          className="rounded-full bg-text shadow-[0_2px_10px_rgba(0,0,0,0.25)]"
        />
        {NAV.map((tab, index) => {
          const current = index === active
          return (
            <Link
              key={tab.to}
              to={tab.to}
              aria-current={current ? 'page' : undefined}
              tabIndex={index === tabStop ? 0 : -1}
              data-indicator-item=""
              onKeyDown={(event) => {
                onKeyDown(event, index)
              }}
              className={cx(
                'relative flex h-11 items-center whitespace-nowrap rounded-full px-4 text-[15px] lg:px-[18px]',
                INDICATOR_INK_SWAP,
                current
                  ? 'bg-text font-semibold text-ground group-data-[indicator-measured]/nav:bg-transparent'
                  : 'font-medium text-soft hover:text-text',
                'focus-visible:outline-2 focus-visible:-outline-offset-2',
                // Teal on the light pill is 1.5:1; the deep teal is 5.1:1 there.
                current ? 'focus-visible:outline-deep' : 'focus-visible:outline-accent',
              )}
            >
              {tab.label}
            </Link>
          )
        })}
      </div>
    </nav>
  )
}

/**
 * The downloads icon (FR-S9): a link to the episodes on this device, with a
 * count badge while any is still on its way. The badge is decorative; the
 * name carries the count.
 */
function DownloadsLink() {
  const count = useDownloadsInFlight()
  const label =
    count === 0
      ? 'Downloads on this device'
      : `Downloads on this device, ${String(count)} in progress`
  return (
    <Link to={DOWNLOADS_PATH} aria-label={label} className={iconButtonClass('solid')}>
      <span aria-hidden className="flex items-center justify-center">
        <DownloadGlyph />
      </span>
      {count === 0 ? null : (
        <span
          aria-hidden
          data-badge
          className="absolute -top-0.5 -right-0.5 flex h-[18px] min-w-[18px] items-center justify-center rounded-full bg-accent px-1 text-[11px] font-bold text-on-accent tabular-nums ring-2 ring-ground"
        >
          {count}
        </span>
      )}
    </Link>
  )
}

/** The mark: a way home on both chromes; the image is decorative, the link is named. */
function HomeMark({ compact }: { compact?: boolean }) {
  return (
    <Link
      to="/"
      aria-label="Arc — Home"
      className={cx('flex h-11 shrink-0 items-center rounded-full', FOCUS_RING)}
    >
      <img src="/arc-logo.png" alt="" className={cx('w-auto', compact === true ? 'h-9' : 'h-10')} />
    </Link>
  )
}

/**
 * The shell's width and gutters: 16px on a phone, 24px from `md`, 40px from
 * `lg`, or the safe-area inset where that is wider (M18) — it matters once
 * the installed app draws edge to edge on a phone held sideways.
 */
const SAFE_GUTTER = cx(
  'pr-[max(16px,env(safe-area-inset-right))] pl-[max(16px,env(safe-area-inset-left))]',
  'md:pr-[max(24px,env(safe-area-inset-right))] md:pl-[max(24px,env(safe-area-inset-left))]',
  'lg:pr-[max(40px,env(safe-area-inset-right))] lg:pl-[max(40px,env(safe-area-inset-left))]',
)
/** Every page's width: the one `--container-page` token (index.css). */
const SHELL_WIDTH = 'mx-auto w-full max-w-page'

/**
 * The floating bar's frame: sticky, clear of the notch, and transparent to
 * the pointer around the glass so the page under its margin stays clickable.
 * Named for the route cross-fade, so the bar holds still while the page
 * under it changes.
 */
function BarFrame({ children }: { children: ReactNode }) {
  return (
    <header
      className={cx(
        'pointer-events-none sticky top-0 z-30 pt-[calc(env(safe-area-inset-top)+12px)] [view-transition-name:arc-top-bar]',
        SAFE_GUTTER,
      )}
    >
      <div
        className={cx(
          'pointer-events-auto flex h-16 items-center gap-2.5 rounded-full py-2.5 pr-2.5 pl-4 md:gap-3',
          GLASS_BAR,
          SHELL_WIDTH,
        )}
      >
        {children}
      </div>
    </header>
  )
}

/**
 * A search that starts as a 44px button and opens the field over the bar:
 * the phone's, and the wide bar's below 1024px, where the pill would crowd
 * the nav (and an admin's brake chip). Opening moves focus into the field;
 * Cancel or Escape closes it and hands focus back to the button.
 */
function useCollapsedSearch() {
  const [open, setOpen] = useState(false)
  const buttonRef = useRef<HTMLButtonElement>(null)
  const returnFocus = useRef(false)

  useEffect(() => {
    if (open || !returnFocus.current) return
    returnFocus.current = false
    buttonRef.current?.focus()
  }, [open])

  const close = useCallback(() => {
    returnFocus.current = true
    setOpen(false)
  }, [])

  const field = (
    <>
      <SearchField className="flex-1" autoFocus onEscape={close} />
      <button
        type="button"
        onClick={close}
        className={cx('h-11 shrink-0 rounded-full px-3 text-[15px] text-soft', FOCUS_RING)}
      >
        Cancel
      </button>
    </>
  )

  const button = (
    <button
      ref={buttonRef}
      type="button"
      aria-label="Search"
      onClick={() => {
        setOpen(true)
      }}
      className={iconButtonClass('solid')}
    >
      <SearchGlyph size={19} />
    </button>
  )

  return { open, setOpen, field, button }
}

function WideBar({ account }: { account: Account | null }) {
  const large = useIsLarge()
  const search = useCollapsedSearch()

  // From 1024px the pill is back; a field left open below that is closed.
  if (large && search.open) search.setOpen(false)

  return (
    <BarFrame>
      {!large && search.open ? (
        search.field
      ) : (
        <>
          <HomeMark />
          {large ? <SearchField className="ml-1 max-w-[420px] min-w-[160px] flex-1" /> : null}
          <div className="ml-auto flex items-center gap-2.5 md:gap-3">
            <SegmentedNav />
            {account?.brake == null ? null : <BrakeChip brake={account.brake} />}
            {large ? null : search.button}
            {canDownloadInApp() ? <DownloadsLink /> : null}
            {account === null ? null : <AccountControl account={account} isPhone={false} />}
          </div>
        </>
      )}
    </BarFrame>
  )
}

/* --- Phone chrome ---------------------------------------------------------- */

function PhoneBar({ account }: { account: Account | null }) {
  // The field would leave no room for the mark, so it starts as a 44px
  // control and opens over the bar when asked for.
  const search = useCollapsedSearch()

  return (
    <BarFrame>
      {search.open ? (
        search.field
      ) : (
        <>
          <HomeMark compact />
          <div className="ml-auto flex items-center gap-2">
            {account?.brake == null ? null : <BrakeChip brake={account.brake} />}
            {search.button}
            {account === null ? null : <AccountControl account={account} isPhone />}
          </div>
        </>
      )}
    </BarFrame>
  )
}

/** The phone's tabs: Offline where the browser can keep files, Search where it cannot. */
function phoneTabs(): PillTab[] {
  return [
    ...NAV,
    canDownloadInApp()
      ? { to: DOWNLOADS_PATH, label: 'Offline' }
      : { to: SEARCH_PATH, label: 'Search' },
  ]
}

/* --- Shell ----------------------------------------------------------------- */

/**
 * The one line every page carries while Arc cannot reach its server (FR-S9).
 * Pages with a remembered payload render it underneath; either way the way
 * out is the same: the episodes on this device, which need no network.
 */
function OfflineStrip() {
  return (
    <p
      role="status"
      className="mb-5 flex flex-wrap items-center gap-x-3 gap-y-1 rounded-[20px] border-[0.5px] border-hairline bg-surface px-4 py-3 text-[14px] text-soft"
    >
      <span>You’re offline — your downloads are here.</span>
      <Link
        to={DOWNLOADS_PATH}
        className={cx(
          'inline-flex min-h-11 items-center font-semibold text-accent underline-offset-4 hover:underline',
          FOCUS_RING,
        )}
      >
        Go to Downloads
      </Link>
    </p>
  )
}

/**
 * Where the browser has view transitions the router cross-fades the page
 * (`withRouteTransitions`, `app/router.tsx`); elsewhere each new route plays
 * the CSS `rise` once instead. The reduced-motion rule turns both off.
 */
const RISE_ON_ROUTE = !supportsViewTransitions()

export function Layout() {
  const isPhone = useIsPhone()
  const account = useAccount()
  const location = useLocation()
  const offline = useOffline()

  // One `EventSource` for the tab, here because this is the one component that
  // is mounted exactly once for the whole signed-in app (§5.9).
  useLiveEvents()

  return (
    <div className="flex min-h-full flex-col">
      {isPhone ? <PhoneBar account={account} /> : <WideBar account={account} />}

      <main
        className={cx(
          'flex-1 pt-6 md:pt-8',
          SAFE_GUTTER,
          // Clear of the floating tab bar (46px tabs, 5px padding, 14px off
          // the home indicator) with room to spare, so it never covers the
          // last row.
          isPhone
            ? 'pb-[calc(104px+env(safe-area-inset-bottom))]'
            : 'pb-[calc(96px+env(safe-area-inset-bottom))]',
        )}
      >
        <div
          key={RISE_ON_ROUTE ? location.pathname : undefined}
          className={cx(SHELL_WIDTH, RISE_ON_ROUTE && 'animate-rise')}
        >
          {/*
           * The install hint (M18) sits under the bar on Home and nowhere
           * else: it renders nothing outside Safari or Chrome on an iPad or
           * iPhone, once Arc is on the Home Screen, or once dismissed.
           */}
          {location.pathname === '/' ? <InstallHint /> : null}
          {offline && location.pathname !== DOWNLOADS_PATH ? <OfflineStrip /> : null}
          <Outlet />
        </div>
      </main>

      {isPhone ? (
        <PillTabBar
          label="Main"
          tabs={phoneTabs()}
          className="[view-transition-name:arc-tab-bar]"
        />
      ) : null}
    </div>
  )
}
