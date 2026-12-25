/**
 * The handful of pieces every admin tab is built from.
 *
 * The admin page is five tables and four forms, and without something like
 * this each tab grows its own button, its own "that failed" line and its own
 * idea of what a confirmation looks like. Nothing here is clever: class
 * strings so the tabs agree with each other and with the rest of Arc, plus the
 * two behaviours that would otherwise be copied five times — a destructive
 * button that asks first, and a table that scrolls instead of pushing the page
 * sideways on a narrow screen.
 *
 * The design language is M22's (architecture.md §3 "Client shell and design
 * tokens (M22)"): surface panels on the ground with a hairline and 20px
 * corners, Sora headings, pill buttons, and state chips that always carry
 * words. Tables stay tables — every column load-bearing — but at 13–14px with
 * hairline row rules instead of boxes, and each scrolls inside itself rather
 * than pushing the page sideways at 390px.
 */

import { useState, type ReactNode } from 'react'
import { dangerButtonClass, subtleButtonClass } from '@/components/admin/styles'
import { CARD_CLASS, chipToneClass, cx, type ChipTone } from '@/components/ui'

/** `CARD_CLASS` (the surface, a hairline, 20px corners) with the panel's padding. */
export const panelClass = 'rounded-[20px] border-[0.5px] border-hairline bg-surface p-[18px] sm:p-5'

/** The header row reads as an eyebrow, not as a second set of labels. */
export const thClass =
  'px-3.5 py-3 text-left text-[11px] font-semibold tracking-[0.1em] whitespace-nowrap text-muted uppercase'

export const tdClass = 'px-3.5 py-3 align-top text-[14px] text-text'

/** A section heading, so every tab's headings are the same size and weight. */
export function SectionHeading({ children }: { children: ReactNode }) {
  return (
    <h2 className="font-display text-[22px] leading-tight font-semibold tracking-[-0.02em] text-text sm:text-[24px]">
      {children}
    </h2>
  )
}

/**
 * A table that scrolls inside itself.
 *
 * Every admin table has more columns than a phone has room for, and a page
 * that scrolls sideways as a whole is the one outcome worse than a table that
 * does. `min-w-full` on the table inside keeps it filling the space when there
 * is room.
 */
export function TableScroll({ children }: { children: ReactNode }) {
  return <div className={cx(CARD_CLASS, 'overflow-x-auto')}>{children}</div>
}

export type Tone = 'ok' | 'warn' | 'bad' | 'muted' | 'busy'

/**
 * The admin tones as the redesign's state chips: fine is the teal `ready`,
 * worth a look is the amber `airing`, wrong is `failed`, in flight or a role
 * worth noticing is the brighter teal `on-device`, and a plain fact is the
 * quiet `soon`. Every chip carries its words; no state is told by colour.
 */
const TONE_CHIPS: Record<Tone, ChipTone> = {
  ok: 'ready',
  warn: 'airing',
  bad: 'failed',
  busy: 'on-device',
  muted: 'soon',
}

/** A small coloured label: a status, a count, a state. */
export function Pill({ tone = 'muted', children }: { tone?: Tone; children: ReactNode }) {
  return <span className={chipToneClass(TONE_CHIPS[tone])}>{children}</span>
}

/** One failed action, said next to the control that caused it. */
export function InlineError({ message, className = '' }: { message: string; className?: string }) {
  return (
    <p role="alert" className={`text-[13px] text-error ${className}`}>
      {message}
    </p>
  )
}

/** One thing that worked, said the same way in every tab. */
export function Notice({ children, className = '' }: { children: ReactNode; className?: string }) {
  return (
    <p role="status" className={`text-[13px] text-ok ${className}`}>
      {children}
    </p>
  )
}

export interface ConfirmButtonProps {
  /** The button as it reads before anything is armed, e.g. "Deactivate". */
  label: string
  /** The question, e.g. "Deactivate leah@example.com?" */
  question: string
  /** The button that does it, e.g. "Yes, deactivate". */
  confirmLabel: string
  onConfirm: () => void
  /** True while the confirmed action is in flight; the button goes quiet. */
  pending?: boolean
}

/**
 * A destructive action that asks first, in place.
 *
 * In place rather than in a dialog because the row is the context: "Deactivate
 * leah@example.com?" beside Leah's row needs no more explaining, and a modal
 * over a table is a heavier thing to build, to make accessible, and to escape
 * from than this page warrants. Arming is local state, so two rows can never
 * be armed by accident and navigating away disarms everything.
 */
export function ConfirmButton({
  label,
  question,
  confirmLabel,
  onConfirm,
  pending = false,
}: ConfirmButtonProps) {
  const [armed, setArmed] = useState(false)

  if (!armed) {
    return (
      <button
        type="button"
        className={dangerButtonClass}
        onClick={() => {
          setArmed(true)
        }}
      >
        {label}
      </button>
    )
  }

  return (
    <span className="inline-flex flex-wrap items-center gap-2">
      <span className="text-[13px] text-soft">{question}</span>
      <button
        type="button"
        className={dangerButtonClass}
        disabled={pending}
        onClick={() => {
          setArmed(false)
          onConfirm()
        }}
      >
        {confirmLabel}
      </button>
      <button
        type="button"
        className={subtleButtonClass}
        onClick={() => {
          setArmed(false)
        }}
      >
        Cancel
      </button>
    </span>
  )
}
