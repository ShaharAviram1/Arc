import type { ReactNode } from 'react'
import { FIELD_ERROR_CLASS } from '@/components/ui'

interface AuthShellProps {
  title: string
  subtitle?: ReactNode
  children: ReactNode
  footer?: ReactNode
}

/**
 * Centred card shared by the chrome-less auth pages (Login, Invite), in the
 * M22 frame: the ground with a faint teal glow behind the card, the logo above
 * it, and the card as a raised surface with 24px corners. The pages' own
 * content is restyled with them (M22 T11), not here.
 *
 * The logo rather than the word "Arc": these are the only screens with no top
 * bar, so the mark is the only thing saying whose sign-in this is — the same
 * 48px lockup, the README's minimum, below which the lightning forks sinter
 * into a single line.
 */
export function AuthShell({ title, subtitle, children, footer }: AuthShellProps) {
  return (
    <div className="relative isolate flex min-h-full items-center justify-center overflow-hidden bg-ground px-6 py-12">
      <div
        aria-hidden
        className="pointer-events-none absolute top-[-20%] left-1/2 -z-10 h-[620px] w-[620px] -translate-x-1/2 rounded-full bg-[radial-gradient(closest-side,rgba(47,214,195,0.13),rgba(47,214,195,0))]"
      />
      <div className="w-full max-w-[400px]">
        <div className="flex justify-center pb-8">
          <img src="/arc-logo.png" alt="Arc" className="h-12 w-auto" />
        </div>

        <div className="rounded-[24px] border-[0.5px] border-hairline-strong bg-surface p-7 shadow-bar">
          <h1 className="font-display text-[24px] leading-tight font-semibold tracking-[-0.02em] text-text">
            {title}
          </h1>
          {subtitle ? (
            <p className="mt-2 text-[14px] leading-[1.55] text-soft">{subtitle}</p>
          ) : null}
          <div className="mt-6">{children}</div>
        </div>

        {footer ? <p className="mt-5 text-center text-[13px] text-muted">{footer}</p> : null}
      </div>
    </div>
  )
}

/** Inline field error / form error, announced to assistive tech. */
export function FormError({ children }: { children: ReactNode }) {
  return (
    <p role="alert" className={`mt-4 ${FIELD_ERROR_CLASS}`}>
      {children}
    </p>
  )
}
