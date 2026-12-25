/**
 * The admin page's class strings.
 *
 * Separate from `ui.tsx` because these are built by calling the shared
 * `buttonClass` / `inputClass` rather than written out as literals, and
 * `react-refresh/only-export-components` (an error here, via
 * `--max-warnings 0`) will not let a `.tsx` module export a computed constant
 * beside its components.
 *
 * The design is M22's: 44px pill controls everywhere, the teal primary for
 * the one action a tab is for, a quiet hairline pill for everything else, and
 * the error hue only on the controls that remove something.
 */

import { buttonClass, inputClass as fieldClass } from '@/components/ui'

/** The one teal action a tab is allowed: Save rules, Create invite, Sweep. */
export const primaryButtonClass = buttonClass('primary', undefined, { size: 'md' })

/** A quiet 44px pill: everything that acts but is not the action. */
export const subtleButtonClass = buttonClass('chip', 'px-4 text-[13px]')

/** Removes something. Says so in its own colour rather than in red-on-red. */
export const dangerButtonClass = buttonClass('danger', 'px-4 text-[13px]')

/** A form field. 44px, `--arc-surface-input`, the shared focus ring. */
export const inputClass = fieldClass()
