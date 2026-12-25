/**
 * Arc's UI primitives (M15, restyled and extended in M22). One import for the
 * page writers:
 *
 *     import { Artwork, Button, Rail } from '@/components/ui'
 *
 * Components that animate with Motion (`Segmented`, `PillTabBar`,
 * `ProgressBar`, `Stagger`) need the app's `MotionProvider` above them; in a
 * test, render inside it and `await flushMotion()` (`test/motionFrames.ts`).
 */

export {
  clearAspectCache,
  knownAspect,
  rememberAspect,
  trustedAspect,
  useKnownAspect,
} from './aspect'
export { Artwork, type ArtworkProps, type ArtworkRadius, type ArtworkShape } from './Artwork'
export { AspectProbe, type AspectProbeProps } from './AspectProbe'
export { Avatar, type AvatarProps } from './Avatar'
export { Button, PlayGlyph, type ButtonProps, type ButtonSize, type ButtonVariant } from './Button'
export {
  Chip,
  type ChipProps,
  type ChipSize,
  type ChipTone,
  type FilterChipProps,
  type StateChipProps,
} from './Chip'
export { EmptyState, type EmptyStateProps } from './EmptyState'
export { Eyebrow, type EyebrowProps } from './Eyebrow'
export { GlassBar, type GlassBarProps } from './GlassBar'
export { HeroFrame, MAX_BANNER_ASPECT, type HeroFrameProps } from './HeroFrame'
export {
  IconButton,
  type IconButtonProps,
  type IconButtonSize,
  type IconButtonVariant,
} from './IconButton'
export { LandscapeCard, type LandscapeCardProps } from './LandscapeCard'
export { MotionProvider } from './motion'
export { PillTabBar, type PillTab, type PillTabBarProps } from './PillTabBar'
export { PosterCard, type PosterBadgeTone, type PosterCardProps } from './PosterCard'
export { PosterWash, type PosterWashProps } from './PosterWash'
export { ProgressBar, type ProgressBarProps } from './ProgressBar'
export { Rail, type RailProps } from './Rail'
export { Row, RowGroup, type RowProps } from './Row'
export { Segmented, type SegmentedOption, type SegmentedProps } from './Segmented'
export { Shelf, type ShelfProps } from './Shelf'
export {
  SideCard,
  type SideCardLinkProps,
  type SideCardPanelProps,
  type SideCardProps,
} from './SideCard'
export { Skeleton, type SkeletonProps, type SkeletonShape } from './Skeleton'
export { SlidingIndicator, INDICATOR_ITEM, type SlidingIndicatorProps } from './SlidingIndicator'
export { Stagger, type StaggerProps } from './Stagger'
export {
  buttonClass,
  chipClass,
  chipToneClass,
  cx,
  iconButtonClass,
  inputClass,
  rowClass,
  BUTTON_PRESSED,
  CARD_CLASS,
  FIELD_ERROR_CLASS,
  FOCUS_RING,
  GLASS_BAR,
  GLASS_CIRCLE,
  HOVER_SHEEN,
  LABEL_CLASS,
  PAGE_TITLE,
  POSTER_GRID,
  PRESS,
  SECTION_TITLE,
} from './styles'
