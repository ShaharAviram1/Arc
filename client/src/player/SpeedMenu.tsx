import { useEffect, useId, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import { cx, FOCUS_RING } from '@/components/ui'

/**
 * The rates the speed menu offers (M22, spec §5 Player): client only, on this
 * device, nothing sent to the server.
 */
const PLAYBACK_RATES = [0.75, 1, 1.25, 1.5, 2] as const

/** "1×", "1.25×", "0.75×": the rate as the pill and the menu write it. */
function rateLabel(rate: number): string {
  return `${String(rate)}×`
}

/**
 * The speed pill and its menu (M22 T9): a menu button (`aria-haspopup`,
 * `aria-expanded`) over a `role="menu"` of `menuitemradio` rates, opening
 * upwards from the bottom block.
 *
 * Opening focuses the chosen rate; arrows, Home and End move; Enter or Space
 * chooses and closes; Escape or Tab closes; a press anywhere else closes.
 * Choosing or Escape returns focus to the pill. Every key the menu handles is
 * `preventDefault`ed, which is what keeps the page's own shortcuts (space to
 * pause, Escape for the end card, the arrows that seek) out of it: they skip
 * an event that was already handled.
 */
export function SpeedMenu({
  rate,
  onChange,
  onOpenChange,
  className,
}: {
  rate: number
  onChange: (rate: number) => void
  /** Told when the menu opens and closes, so the player holds its chrome. */
  onOpenChange?: (open: boolean) => void
  /** The pill's clothes, from the player. */
  className: string
}) {
  const [open, setOpen] = useState(false)
  const wrapRef = useRef<HTMLDivElement | null>(null)
  const buttonRef = useRef<HTMLButtonElement | null>(null)
  const itemRefs = useRef<(HTMLButtonElement | null)[]>([])
  const menuId = useId()

  useEffect(() => {
    onOpenChange?.(open)
  }, [open, onOpenChange])

  // Focus the chosen rate when the menu opens.
  useEffect(() => {
    if (!open) return
    const chosen = PLAYBACK_RATES.findIndex((value) => value === rate)
    itemRefs.current[chosen === -1 ? 1 : chosen]?.focus()
    // Only on opening: a choice closes the menu anyway.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])

  // A press anywhere else puts it away (focus stays where the press put it).
  useEffect(() => {
    if (!open) return undefined
    function onPointerDown(event: PointerEvent) {
      if (event.target instanceof Node && wrapRef.current?.contains(event.target) === true) return
      setOpen(false)
    }
    window.addEventListener('pointerdown', onPointerDown)
    return () => {
      window.removeEventListener('pointerdown', onPointerDown)
    }
  }, [open])

  function close(returnFocus: boolean): void {
    setOpen(false)
    if (returnFocus) buttonRef.current?.focus()
  }

  function choose(value: number): void {
    onChange(value)
    close(true)
  }

  function onMenuKeyDown(event: ReactKeyboardEvent<HTMLDivElement>): void {
    const items = itemRefs.current.filter((item): item is HTMLButtonElement => item !== null)
    const at = items.findIndex((item) => item === document.activeElement)
    const move = (index: number) => {
      items[(index + items.length) % items.length]?.focus()
    }
    switch (event.key) {
      case 'ArrowDown':
        event.preventDefault()
        move(at + 1)
        return
      case 'ArrowUp':
        event.preventDefault()
        move(at - 1)
        return
      case 'Home':
        event.preventDefault()
        move(0)
        return
      case 'End':
        event.preventDefault()
        move(items.length - 1)
        return
      case 'ArrowLeft':
      case 'ArrowRight':
        // Not a seek while the menu has the keys.
        event.preventDefault()
        return
      case 'Escape':
        event.preventDefault()
        close(true)
        return
      case 'Tab':
        close(false)
        return
      case ' ':
      case 'Enter': {
        event.preventDefault()
        const value = PLAYBACK_RATES[at]
        if (value !== undefined) choose(value)
        return
      }
      default:
    }
  }

  return (
    <div ref={wrapRef} className="relative inline-flex shrink-0">
      <button
        ref={buttonRef}
        type="button"
        aria-label={`Speed ${rateLabel(rate)}`}
        title="Playback speed"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        onClick={() => {
          setOpen((was) => !was)
        }}
        onKeyDown={(event) => {
          if (!open && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
            event.preventDefault()
            setOpen(true)
          }
        }}
        className={cx(className, 'tabular-nums')}
      >
        {rateLabel(rate)}
      </button>
      {open ? (
        <div
          id={menuId}
          role="menu"
          aria-label="Playback speed"
          onKeyDown={onMenuKeyDown}
          className={cx(
            'absolute right-0 bottom-full z-30 mb-2 flex w-36 flex-col rounded-card border-[0.5px] p-1.5',
            // Opaque, no second blur over the video (architecture §3).
            'border-hairline-strong bg-[rgba(17,25,22,0.96)] shadow-bar',
          )}
        >
          {PLAYBACK_RATES.map((value, index) => (
            <button
              key={value}
              ref={(node) => {
                itemRefs.current[index] = node
              }}
              type="button"
              role="menuitemradio"
              aria-checked={value === rate}
              tabIndex={-1}
              onClick={() => {
                choose(value)
              }}
              className={cx(
                'flex min-h-11 w-full items-center justify-between rounded-[10px] px-3 text-[14px] tabular-nums',
                'text-[var(--arc-text)] hover:bg-[rgba(255,255,255,0.08)]',
                value === rate && 'font-semibold text-[var(--arc-accent)]',
                FOCUS_RING,
              )}
            >
              {value === 1 ? `${rateLabel(value)} Normal` : rateLabel(value)}
              {value === rate ? <span aria-hidden="true">✓</span> : null}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  )
}
