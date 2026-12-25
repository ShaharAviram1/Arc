import { Link, useRouteError } from 'react-router-dom'
import { buttonClass } from '@/components/ui'

function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === 'string') return error
  return 'Unknown error'
}

/**
 * Last-resort boundary for a route that threw during render or loading.
 *
 * Same shape as `NotFound`: centred, one sentence, one door. The thrown
 * message is shown because it is the only thing anyone can act on, but it is
 * secondary type — the page is not an error console.
 */
export function RouteError() {
  const error = useRouteError()

  return (
    <section className="mx-auto flex min-h-[52vh] max-w-[52ch] flex-col items-center justify-center text-center">
      <h1 className="animate-rise font-display text-[clamp(30px,5vw,40px)] leading-[1.06] font-bold tracking-[-0.02em] text-text">
        Something went wrong
      </h1>
      <p className="mt-3 text-[15px] leading-[1.6] break-words text-soft">{messageOf(error)}</p>
      <Link className={buttonClass('primary', 'mt-8')} to="/">
        Back to home
      </Link>
    </section>
  )
}
