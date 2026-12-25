/**
 * The Jobs tab's one modal (M22 T12a): a centred confirmation or a drawer from
 * the right, with the dialog semantics the rest of the tab relies on.
 *
 * - `role="dialog"`, `aria-modal`, labelled by its own heading and described
 *   by its body, so a screen reader reads the question with the policy's
 *   sentence under it.
 * - Focus moves in when it opens (to `initialFocus`, else the panel), Tab and
 *   Shift+Tab stay inside, Escape and a click on the backdrop close it, and
 *   focus goes back to whatever had it before — the row's button — once it
 *   has gone.
 * - It is portalled to `document.body`: a dialog opened from a table cell
 *   would otherwise sit inside a scrolling container.
 * - Enter and exit go through Motion (`fade` for the backdrop, a short rise or
 *   slide for the panel); under reduced motion `MotionProvider` skips them.
 */

import { useEffect, useId, useRef, type ReactNode, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { AnimatePresence, m, type Variants } from 'motion/react'
import { Button, cx } from '@/components/ui'
import { DURATION, EASE_ARC, fade, rise, tween } from '@/lib/motion'

export type DialogPlacement = 'center' | 'drawer'

const slide: Variants = {
  hidden: { opacity: 0, x: 32 },
  visible: { opacity: 1, x: 0, transition: tween },
  exit: { opacity: 0, x: 32, transition: { duration: DURATION[2], ease: EASE_ARC } },
}

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'

export interface DialogProps {
  open: boolean
  onClose: () => void
  /** The heading; also the dialog's accessible name. */
  title: ReactNode
  placement?: DialogPlacement
  /** The element to focus when it opens; the panel itself otherwise. */
  initialFocus?: RefObject<HTMLElement | null>
  /** A Close button in the header (the drawer); a confirmation has its own Cancel. */
  closeButton?: boolean
  children: ReactNode
}

export function Dialog(props: DialogProps) {
  return createPortal(
    <AnimatePresence>{props.open ? <Panel key="dialog" {...props} /> : null}</AnimatePresence>,
    document.body,
  )
}

function Panel({
  onClose,
  title,
  placement = 'center',
  initialFocus,
  closeButton = false,
  children,
}: DialogProps) {
  const headingId = useId()
  const bodyId = useId()
  const panelRef = useRef<HTMLDivElement>(null)
  // `onClose` changes identity on every render of the caller; the effect
  // below must run once per opening, so it reads the latest through a ref.
  const closeRef = useRef(onClose)
  useEffect(() => {
    closeRef.current = onClose
  }, [onClose])

  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null
    ;(initialFocus?.current ?? panelRef.current)?.focus()
    return () => {
      // Back to the control that opened it, if it is still on the page (a
      // row may have re-rendered without it — a stopped job has no Stop).
      if (previous?.isConnected === true) previous.focus()
    }
    // Once per opening: `initialFocus` is a ref, stable for the dialog's life.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  function trapTab(event: React.KeyboardEvent<HTMLDivElement>) {
    const panel = panelRef.current
    if (panel === null) return
    const focusable = [...panel.querySelectorAll<HTMLElement>(FOCUSABLE)]
    const first = focusable.at(0)
    const last = focusable.at(-1)
    if (first === undefined || last === undefined) {
      event.preventDefault()
      return
    }
    const active = document.activeElement
    if (event.shiftKey && (active === first || active === panel)) {
      event.preventDefault()
      last.focus()
    } else if (!event.shiftKey && active === last) {
      event.preventDefault()
      first.focus()
    }
  }

  const drawer = placement === 'drawer'

  return (
    <m.div
      className={cx(
        'fixed inset-0 z-50 flex bg-[rgba(0,0,0,0.55)]',
        drawer ? 'justify-end' : 'items-end justify-center p-3 sm:items-center sm:p-6',
      )}
      variants={fade}
      initial="hidden"
      animate="visible"
      exit="exit"
      onClick={(event) => {
        if (event.target === event.currentTarget) closeRef.current()
      }}
    >
      <m.div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={headingId}
        aria-describedby={bodyId}
        tabIndex={-1}
        variants={drawer ? slide : rise}
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            event.preventDefault()
            event.stopPropagation()
            closeRef.current()
          } else if (event.key === 'Tab') {
            trapTab(event)
          }
        }}
        className={cx(
          'flex flex-col border-[0.5px] border-[var(--arc-border-strong)] bg-[var(--arc-bg)] shadow-bar outline-none',
          drawer
            ? 'h-full w-full max-w-[560px] border-y-0 border-r-0'
            : 'max-h-[90vh] w-full max-w-[520px] rounded-card',
        )}
      >
        <div className="flex items-start justify-between gap-3 border-b-[0.5px] border-[var(--arc-border)] p-4 sm:p-5">
          <h2
            id={headingId}
            className="min-w-0 text-[18px] font-semibold tracking-[-0.01em] break-words text-[var(--arc-text)]"
          >
            {title}
          </h2>
          {closeButton ? (
            <Button
              variant="chip"
              className="h-9 shrink-0 px-4 text-[13px]"
              onClick={() => {
                closeRef.current()
              }}
            >
              Close
            </Button>
          ) : null}
        </div>
        <div id={bodyId} className="min-h-0 flex-1 overflow-y-auto p-4 sm:p-5">
          {children}
        </div>
      </m.div>
    </m.div>
  )
}
