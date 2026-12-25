import type { ChipTone } from '@/components/ui'
import type { JobStatus } from '@/lib/admin'

/**
 * A job status as a state chip, in the redesign's tones: waiting is quiet,
 * running is the arriving shimmer, done is ready, failed is failed, and a
 * cancelled job reads like something watched — over, not wrong.
 */
export const JOB_STATUS_TONES: Record<JobStatus, ChipTone> = {
  pending: 'soon',
  running: 'arriving',
  done: 'ready',
  failed: 'failed',
  cancelled: 'watched',
}
