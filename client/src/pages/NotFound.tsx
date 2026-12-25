import { Link, useLocation } from 'react-router-dom'
import { buttonClass } from '@/components/ui'

/**
 * A dead route, said calmly and once.
 *
 * Centred rather than top-left, and with exactly one way out: a 404 is not a
 * page with content to lay out, it is a sentence and a door.
 */
export function NotFound() {
  const { pathname } = useLocation()

  return (
    <section className="mx-auto flex min-h-[52vh] max-w-[46ch] flex-col items-center justify-center text-center">
      <h1 className="animate-rise font-display text-[clamp(30px,5vw,40px)] leading-[1.06] font-bold tracking-[-0.02em] text-text">
        Page not found
      </h1>
      <p className="mt-3 text-[15px] leading-[1.6] text-soft">
        Nothing is routed at{' '}
        <code className="rounded-[8px] border-[0.5px] border-hairline bg-surface px-1.5 py-0.5 font-mono text-[13px] break-all text-text">
          {pathname}
        </code>
        .
      </p>
      <Link className={buttonClass('primary', 'mt-8')} to="/">
        Back to home
      </Link>
    </section>
  )
}
