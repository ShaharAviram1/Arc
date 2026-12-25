import { useState } from 'react'
import { cx } from '@/components/ui/styles'

export interface AvatarProps {
  /** Whose: a display name or an email. Its first letter is drawn when there is no picture. */
  name: string
  /** A picture; falls back to the initial if it fails to load. */
  src?: string | null
  /** `sm` 32px, `md` 44px (default, the top bar), `lg` 56px (the account sheet). */
  size?: 'sm' | 'md' | 'lg'
  /**
   * Decorative by default: an avatar sits inside a button or beside a name
   * that already says whose it is. Pass `labelled` where the avatar is the
   * only thing naming the person; it becomes an image named `name`.
   */
  labelled?: boolean
  className?: string
}

const SIZE: Record<NonNullable<AvatarProps['size']>, string> = {
  sm: 'h-8 w-8 text-[13px]',
  md: 'h-11 w-11 text-[16px]',
  lg: 'h-14 w-14 text-[20px]',
}

/** The first letter (or symbol) of a name, uppercased; `?` for an empty one. */
function initialOf(name: string): string {
  const first = [...name.trim()][0]
  return first === undefined ? '?' : first.toLocaleUpperCase()
}

/** A person as a deep-teal circle with their initial, or their picture. */
export function Avatar({ name, src, size = 'md', labelled = false, className }: AvatarProps) {
  // The picture that failed, not a flag: a new `src` gets its own chance.
  const [failedSrc, setFailedSrc] = useState<string | null>(null)
  const showImage = typeof src === 'string' && src !== '' && src !== failedSrc
  return (
    <span
      {...(labelled ? { role: 'img', 'aria-label': name } : { 'aria-hidden': true })}
      className={cx(
        'inline-flex shrink-0 items-center justify-center overflow-hidden rounded-full bg-deep font-semibold text-[#f2fffd] select-none',
        SIZE[size],
        className,
      )}
    >
      {showImage ? (
        <img
          src={src}
          alt=""
          className="h-full w-full object-cover"
          onError={() => {
            setFailedSrc(src)
          }}
        />
      ) : (
        initialOf(name)
      )}
    </span>
  )
}
