/**
 * The one way a page says "that request failed".
 *
 * Every page had grown its own `<p role="alert">`, which meant the same
 * sentence in the same colour six times over and — more to the point — a dead
 * end: a failed load could only be recovered by reloading the whole page. The
 * button here is the same offer `RequireAuth` makes when it cannot reach the
 * server, so "Try again" means the same thing everywhere in Arc.
 *
 * `role="alert"` sits on the wrapper rather than the sentence so that assistive
 * tech announces the message and the way out together; the message keeps its
 * own element so a page can still be matched on the text alone.
 *
 * `onRetry` is optional because not every failure has a second attempt worth
 * making — a 404 is not going to change — and `pending` exists so a query that
 * is already refetching does not collect a queue of clicks.
 */

import { Button } from '@/components/ui/Button'
import { cx } from '@/components/ui/styles'

const RETRY_LABEL = 'Try again'

export interface ErrorStateProps {
  message: string
  /** Usually a query's `refetch`. Omitted when asking again cannot help. */
  onRetry?: () => void
  /** True while the retry is in flight; the button goes quiet. */
  pending?: boolean
  /** Spacing, which belongs to the page around it, not to this component. */
  className?: string
}

/**
 * M22: a calm panel rather than a red box — the surface and hairline every
 * panel wears, the error hue kept to a small mark and a tinted edge, the
 * sentence in body type, and one glass pill as the way out.
 */
export function ErrorState({ message, onRetry, pending = false, className }: ErrorStateProps) {
  return (
    <div
      role="alert"
      className={cx(
        'rounded-card border-[0.5px] border-[color-mix(in_srgb,var(--arc-error)_28%,transparent)] bg-surface p-5',
        className,
      )}
    >
      <p className="flex items-start gap-3 text-[15px] leading-[1.55] text-text">
        <span
          aria-hidden
          className="mt-[7px] h-2 w-2 shrink-0 rounded-full bg-error shadow-[0_0_0_4px_color-mix(in_srgb,var(--arc-error)_18%,transparent)]"
        />
        {message}
      </p>
      {onRetry === undefined ? null : (
        <Button
          variant="secondary"
          size="sm"
          disabled={pending}
          onClick={onRetry}
          className="mt-4 ml-5"
        >
          {RETRY_LABEL}
        </Button>
      )}
    </div>
  )
}
