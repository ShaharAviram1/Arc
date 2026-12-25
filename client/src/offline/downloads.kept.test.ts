import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '@/lib/api'
import type { OfflineCopyOut } from '@/lib/anime'
import { keepRefusal, type KeepOut } from '@/lib/playback'
import {
  fetchingLine,
  KEEP_POLL_MS,
  MESSAGES,
  NOTHING_FOUND,
  POLL_MS,
  STOP_FAILED,
  type DownloadRecord,
} from '@/offline/downloads'
import { PLAY_INFO_EPISODE_2 } from '@/test/animeFixtures'
import {
  managerHarness,
  recordEntry,
  smallCopy,
  type ManagerHarness,
} from '@/test/downloadFixtures'

/**
 * Keep one episode the server lacks (FR-A17, M22; architecture §5.4d): a
 * press on Download is the one `POST …/keep`; the record is `fetching`, read
 * with `GET …/keep` only, until the server has it; then the ordinary
 * small-copy path. Refusals leave nothing behind; a keep that ended on the
 * server is not pressed again by the device.
 */

const ALICE = 1
const SMALL = 'episode-9001-o.mp4'
const SMALL_URL = '/media/9001/offline.mp4'

function fetching(patch: Partial<KeepOut> = {}): KeepOut {
  return { state: 'fetching', episode_state: 'searching', progress: null, seeders: null, ...patch }
}

const READY: KeepOut = { state: 'ready', episode_state: 'ready', progress: null, seeders: null }

/** A function answering each call with the next answer; the last one repeats. */
function answers<T>(...replies: (T | Error)[]) {
  let index = 0
  return vi.fn((): Promise<T> => {
    const reply = replies[Math.min(index, replies.length - 1)]
    index += 1
    if (reply === undefined) return Promise.reject(new Error('no answer configured'))
    return reply instanceof Error ? Promise.reject(reply) : Promise.resolve(reply)
  })
}

function refusal(code: string, message: string, open: unknown[] = []): ApiError {
  return new ApiError(409, { detail: { code, message, open } })
}

async function alice(options: Parameters<typeof managerHarness>[0] = {}): Promise<ManagerHarness> {
  const harness = managerHarness({
    // Nothing reaches the keep routes unless a test says so.
    postKeep: answers<KeepOut>(new Error('POST /keep not expected')),
    getKeep: answers<KeepOut>(new Error('GET /keep not expected')),
    deleteKeep: answers<unknown>(null),
    requestCopy: answers<OfflineCopyOut>(new Error('POST /offline not expected')),
    pollCopy: answers<OfflineCopyOut>(new Error('GET /offline not expected')),
    ...options,
  })
  harness.manager.setOwner(ALICE)
  await harness.manager.hydrate()
  return harness
}

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('the press', () => {
  it('posts once, waits with GET only, then takes the small copy and downloads it', async () => {
    const postKeep = answers(fetching())
    const getKeep = answers(
      fetching({ episode_state: 'downloading', progress: 0.43, seeders: 12 }),
      READY,
    )
    const requestCopy = answers(smallCopy(9001))
    const pollCopy = answers<OfflineCopyOut>(new Error('not polled'))
    const { manager, worker } = await alice({ postKeep, getKeep, requestCopy, pollCopy })

    await expect(manager.keep({ episodeId: 9001 })).resolves.toBe('fetching')
    expect(postKeep).toHaveBeenCalledTimes(1)
    const record = manager.record(9001)
    expect(record).toMatchObject({
      state: 'fetching',
      url: null,
      serverFetch: { episode_state: 'searching' },
    })
    expect(fetchingLine(record as DownloadRecord)).toBe(
      'Arc is fetching it on the server: searching for a release.',
    )
    expect(worker.commands).toEqual([])

    await vi.advanceTimersByTimeAsync(KEEP_POLL_MS - 1)
    expect(getKeep).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(getKeep).toHaveBeenCalledTimes(1)
    expect(fetchingLine(manager.record(9001) as DownloadRecord)).toBe(
      'Arc is fetching it on the server: downloading · 43% · 12 seeders.',
    )

    await vi.advanceTimersByTimeAsync(KEEP_POLL_MS)
    expect(getKeep).toHaveBeenCalledTimes(2)
    expect(requestCopy).toHaveBeenCalledTimes(1)
    expect(manager.record(9001)).toMatchObject({ state: 'downloading', name: SMALL })
    expect(manager.record(9001)?.serverFetch).toBeUndefined()
    expect(worker.lastCommand()).toMatchObject({ name: SMALL, url: SMALL_URL })

    worker.emit({ type: 'done', name: SMALL, offset: 210, total: 210, etag: '"o"' })
    expect(manager.record(9001)).toMatchObject({ state: 'downloaded', variant: 'small' })

    await vi.advanceTimersByTimeAsync(KEEP_POLL_MS * 5)
    expect(getKeep).toHaveBeenCalledTimes(2)
    expect(postKeep).toHaveBeenCalledTimes(1)
  })

  it('goes straight to the copy when the press answers ready (200)', async () => {
    const postKeep = answers(READY)
    const getKeep = answers<KeepOut>(new Error('not read'))
    const requestCopy = answers(smallCopy(9001))
    const { manager, worker } = await alice({ postKeep, getKeep, requestCopy })

    await expect(manager.keep({ episodeId: 9001 })).resolves.toBe('ready')
    expect(requestCopy).toHaveBeenCalledTimes(1)
    expect(getKeep).not.toHaveBeenCalled()
    expect(manager.record(9001)).toMatchObject({ state: 'downloading', name: SMALL })
    expect(worker.lastCommand()).toMatchObject({ url: SMALL_URL })
  })

  it('says that a search found nothing, and that a new press searches now', async () => {
    const { manager } = await alice({
      postKeep: answers(fetching({ episode_state: 'unavailable' })),
    })
    await manager.keep({ episodeId: 9001 })
    expect(fetchingLine(manager.record(9001) as DownloadRecord)).toBe(NOTHING_FOUND)
  })

  it.each([
    ['not_aired', 'This episode has not aired yet.'],
    ['acquisition_paused', 'Arc is not fetching anything right now.'],
    ['storage_held', 'Arc is short of disk space.'],
  ])('leaves no record when refused (%s), and the sentence is the server’s', async (code, text) => {
    const postKeep = answers<KeepOut>(refusal(code, text))
    const { manager, store } = await alice({ postKeep })

    const error: unknown = await manager.keep({ episodeId: 9001 }).catch((e: unknown) => e)
    expect(keepRefusal(error)).toEqual({ code, message: text, open: [] })
    expect(manager.record(9001)).toBeUndefined()
    expect(await store.entries()).toEqual([])
    await vi.advanceTimersByTimeAsync(KEEP_POLL_MS * 3)
    expect(postKeep).toHaveBeenCalledTimes(1)
  })

  it('lists the open keeps when refused at the cap', async () => {
    const open = [{ episode_id: 7, anime_id: 3, title: 'Mushishi', number: 2 }]
    const postKeep = answers<KeepOut>(refusal('keep_cap', 'You already have 5 episodes…', open))
    const { manager } = await alice({ postKeep })

    const error: unknown = await manager.keep({ episodeId: 9001 }).catch((e: unknown) => e)
    expect(keepRefusal(error)).toMatchObject({ code: 'keep_cap', open })
    expect(manager.record(9001)).toBeUndefined()
  })

  it('leaves no record when the press finds no connection', async () => {
    const postKeep = answers<KeepOut>(new TypeError('Failed to fetch'))
    const { manager } = await alice({ postKeep })
    await expect(manager.keep({ episodeId: 9001 })).rejects.toThrow('Failed to fetch')
    expect(manager.record(9001)).toBeUndefined()
  })
})

describe('waiting', () => {
  it('stop waiting withdraws the keep and removes the record', async () => {
    const deleteKeep = answers<unknown>(null)
    const getKeep = answers(fetching())
    const { manager } = await alice({ postKeep: answers(fetching()), getKeep, deleteKeep })
    await manager.keep({ episodeId: 9001 })

    await expect(manager.stopWaiting(9001)).resolves.toBe(true)
    expect(deleteKeep).toHaveBeenCalledWith(9001)
    expect(manager.record(9001)).toBeUndefined()
    await vi.advanceTimersByTimeAsync(KEEP_POLL_MS * 3)
    expect(getKeep).not.toHaveBeenCalled()
  })

  it('keeps the record, and says so, when the stop cannot reach the server', async () => {
    const deleteKeep = answers<unknown>(new TypeError('Failed to fetch'))
    const { manager } = await alice({ postKeep: answers(fetching()), deleteKeep })
    await manager.keep({ episodeId: 9001 })

    await expect(manager.stopWaiting(9001)).resolves.toBe(false)
    expect(manager.record(9001)).toMatchObject({ state: 'fetching', message: STOP_FAILED })
  })

  it('resumes with GET only when Arc is reopened', async () => {
    const first = await alice({ postKeep: answers(fetching()) })
    await first.manager.keep({ episodeId: 9001 })
    first.manager.setOwner(null)

    const postKeep = answers<KeepOut>(new Error('never'))
    const getKeep = answers(fetching({ episode_state: 'downloading', progress: 0.5 }))
    const second = await alice({ store: first.store, postKeep, getKeep })
    await vi.advanceTimersByTimeAsync(0)
    expect(getKeep).toHaveBeenCalledTimes(1)
    expect(second.manager.record(9001)).toMatchObject({
      state: 'fetching',
      serverFetch: { progress: 0.5 },
    })
    await vi.advanceTimersByTimeAsync(KEEP_POLL_MS)
    expect(getKeep).toHaveBeenCalledTimes(2)
    expect(postKeep).not.toHaveBeenCalled()
  })

  it('waits for a connection, never dropped and never pressed again', async () => {
    let online = true
    const getKeep = answers<KeepOut>(new TypeError('Failed to fetch'), fetching())
    const postKeep = answers(fetching())
    const { manager } = await alice({ postKeep, getKeep, isOnline: () => online })
    await manager.keep({ episodeId: 9001 })

    await vi.advanceTimersByTimeAsync(KEEP_POLL_MS)
    expect(manager.record(9001)).toMatchObject({ state: 'fetching', reason: 'network' })
    expect(fetchingLine(manager.record(9001) as DownloadRecord)).toContain(MESSAGES.network)

    online = false
    await vi.advanceTimersByTimeAsync(KEEP_POLL_MS * 10)
    // No reads while offline, and the record stays.
    expect(getKeep).toHaveBeenCalledTimes(1)
    expect(manager.record(9001)?.state).toBe('fetching')

    online = true
    manager.nudge()
    await vi.advanceTimersByTimeAsync(0)
    expect(getKeep).toHaveBeenCalledTimes(2)
    expect(manager.record(9001)).toMatchObject({ state: 'fetching', reason: null })
    expect(postKeep).toHaveBeenCalledTimes(1)
  })

  it('ends with a sentence when the keep ended on the server (404), and asks nothing again', async () => {
    const postKeep = answers(fetching())
    const getKeep = answers<KeepOut>(new ApiError(404, { detail: 'episode not found or not kept' }))
    const requestCopy = answers<OfflineCopyOut>(new Error('never'))
    const { manager } = await alice({ postKeep, getKeep, requestCopy })
    await manager.keep({ episodeId: 9001 })

    await vi.advanceTimersByTimeAsync(KEEP_POLL_MS)
    expect(manager.record(9001)).toMatchObject({
      state: 'failed',
      reason: 'unkept',
      message: MESSAGES.unkept,
    })
    manager.resume(9001)
    manager.nudge()
    manager.resumeSuspended()
    await vi.advanceTimersByTimeAsync(Math.max(KEEP_POLL_MS, POLL_MS) * 10)
    expect(getKeep).toHaveBeenCalledTimes(1)
    expect(postKeep).toHaveBeenCalledTimes(1)
    expect(requestCopy).not.toHaveBeenCalled()

    // Only a new press asks again, and it replaces the ended record.
    postKeep.mockClear()
    await manager.keep({ episodeId: 9001 })
    expect(postKeep).toHaveBeenCalledTimes(1)
    expect(manager.record(9001)?.state).toBe('fetching')
  })

  it('reads again after a sign-in when a read was refused for the session', async () => {
    const getKeep = answers<KeepOut>(new ApiError(401, null), fetching())
    const postKeep = answers(fetching())
    const { manager } = await alice({ postKeep, getKeep })
    await manager.keep({ episodeId: 9001 })
    await vi.advanceTimersByTimeAsync(KEEP_POLL_MS)
    expect(manager.record(9001)).toMatchObject({ state: 'failed', reason: 'auth' })

    manager.setOwner(null)
    manager.setOwner(ALICE)
    await vi.advanceTimersByTimeAsync(0)
    expect(getKeep).toHaveBeenCalledTimes(2)
    expect(manager.record(9001)?.state).toBe('fetching')
    expect(postKeep).toHaveBeenCalledTimes(1)
  })

  it('is not paused by Pause, and the small-copy poll never reads it', async () => {
    const pollCopy = answers<OfflineCopyOut>(new Error('never'))
    const requestCopy = answers<OfflineCopyOut>(new Error('never'))
    const { manager } = await alice({
      postKeep: answers(fetching()),
      getKeep: answers(fetching()),
      pollCopy,
      requestCopy,
    })
    await manager.keep({ episodeId: 9001 })
    manager.pause(9001)
    expect(manager.record(9001)?.state).toBe('fetching')
    await vi.advanceTimersByTimeAsync(POLL_MS * 5)
    expect(pollCopy).not.toHaveBeenCalled()
    expect(requestCopy).not.toHaveBeenCalled()
  })
})

/* --- The non-negotiable: a POST …/keep only from a press ------------------- */

type Reply = { status: number; body?: unknown } | 'unreachable'

/**
 * A server behind `fetch`, so every request the manager sends — the keep's
 * own and the legacy `/offline` ones — is seen and counted.
 */
function serverStub() {
  const calls: string[] = []
  const routes = new Map<string, () => Reply>()
  let reachable = true
  const fetchMock = vi.fn((input: string | URL | Request, init?: RequestInit) => {
    const path = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    const key = `${(init?.method ?? 'GET').toUpperCase()} ${path}`
    calls.push(key)
    const reply = reachable
      ? (routes.get(key)?.() ?? { status: 404, body: { detail: key } })
      : 'unreachable'
    if (reply === 'unreachable') return Promise.reject(new TypeError('Failed to fetch'))
    return Promise.resolve(
      new Response(reply.body === undefined ? null : JSON.stringify(reply.body), {
        status: reply.status,
        headers: { 'Content-Type': 'application/json' },
      }),
    )
  })
  vi.stubGlobal('fetch', fetchMock)
  return {
    calls,
    set(key: string, reply: Reply | (() => Reply)) {
      routes.set(key, typeof reply === 'function' ? reply : () => reply)
    },
    setReachable(value: boolean) {
      reachable = value
    },
  }
}

describe('POST …/keep is sent only by a press (CLAUDE.md non-negotiable, FR-A17)', () => {
  it('sends exactly one per press through every phase, error, offline flip and reopen', async () => {
    const server = serverStub()
    let online = true
    /** Every press, as the window of `calls` it covers. */
    const windows: [number, number][] = []
    const real = {
      // The keep and copy routes go through the real `apiFetch` (and so the stub).
      postKeep: undefined,
      getKeep: undefined,
      deleteKeep: undefined,
      requestCopy: undefined,
      pollCopy: undefined,
      isOnline: () => online,
      loadInfo: (id: number) =>
        Promise.resolve(id === 9002 ? PLAY_INFO_EPISODE_2 : PLAY_INFO_EPISODE_2_AS_1),
    }
    let harness = await alice(real)
    async function press(episodeId: number): Promise<unknown> {
      const start = server.calls.length
      const result = await harness.manager.keep({ episodeId }).catch((error: unknown) => error)
      windows.push([start, server.calls.length])
      return result
    }
    const K1 = '/api/episodes/9001/keep'
    const O1 = '/api/episodes/9001/offline'
    const K2 = '/api/episodes/9002/keep'
    const O2 = '/api/episodes/9002/offline'

    // Press 1: fetching, read for a while.
    server.set(`POST ${K1}`, { status: 202, body: fetching() })
    server.set(`GET ${K1}`, { status: 200, body: fetching({ episode_state: 'searching' }) })
    await press(9001)
    await vi.advanceTimersByTimeAsync(KEEP_POLL_MS * 3)

    // A server error on a read, then no connection at all (the browser still thinks it is on).
    server.set(`GET ${K1}`, { status: 500, body: { detail: 'boom' } })
    await vi.advanceTimersByTimeAsync(KEEP_POLL_MS * 2)
    server.setReachable(false)
    await vi.advanceTimersByTimeAsync(KEEP_POLL_MS * 2)
    harness.manager.nudge()
    await vi.advanceTimersByTimeAsync(0)
    // And now known to be offline: ticks are skipped.
    online = false
    await vi.advanceTimersByTimeAsync(KEEP_POLL_MS * 6)
    expect(harness.manager.record(9001)).toMatchObject({ state: 'fetching', reason: 'network' })

    // Back online, downloading on the server.
    server.setReachable(true)
    online = true
    server.set(`GET ${K1}`, {
      status: 200,
      body: fetching({ episode_state: 'downloading', progress: 0.5, seeders: 3 }),
    })
    harness.manager.nudge()
    await vi.advanceTimersByTimeAsync(KEEP_POLL_MS * 2)

    // Arc is closed and reopened on the same device.
    harness.manager.setOwner(null)
    harness = await alice({ ...real, store: harness.store })
    await vi.advanceTimersByTimeAsync(KEEP_POLL_MS * 2)
    expect(harness.manager.record(9001)?.state).toBe('fetching')

    // Ready on the server: the ordinary copy path, which polls `/offline` …
    server.set(`GET ${K1}`, { status: 200, body: READY })
    server.set(`POST ${O1}`, {
      status: 202,
      body: { state: 'preparing', progress: 0.1, size: null, url: null, codecs: null },
    })
    server.set(`GET ${O1}`, {
      status: 200,
      body: { state: 'preparing', progress: 0.6, size: null, url: null, codecs: null },
    })
    await vi.advanceTimersByTimeAsync(KEEP_POLL_MS)
    expect(harness.manager.record(9001)?.state).toBe('preparing')
    await vi.advanceTimersByTimeAsync(POLL_MS * 3)
    // … through a hidden page and a reconnect …
    harness.manager.nudge()
    server.set(`GET ${O1}`, { status: 200, body: smallCopy(9001) })
    await vi.advanceTimersByTimeAsync(POLL_MS)
    expect(harness.manager.record(9001)?.state).toBe('downloading')
    // … and the copy vanishing mid-download, which re-asks `/offline` by itself.
    server.set(`POST ${O1}`, { status: 200, body: smallCopy(9001) })
    const run = (harness.worker.lastCommand() as { run?: number } | undefined)?.run
    harness.worker.emit({ type: 'failed', name: SMALL, offset: 0, code: 'gone', reason: 'x', run })
    await vi.advanceTimersByTimeAsync(0)
    expect(harness.manager.record(9001)?.state).toBe('downloading')
    harness.worker.emit({ type: 'done', name: SMALL, offset: 210, total: 210, etag: '"o"' })
    expect(harness.manager.record(9001)?.state).toBe('downloaded')
    await vi.advanceTimersByTimeAsync(POLL_MS * 5)

    // Press 2: refused at the cap. Nothing left behind.
    server.set(`POST ${K2}`, {
      status: 409,
      body: { detail: { code: 'keep_cap', message: 'Too many.', open: [] } },
    })
    await press(9002)
    expect(harness.manager.record(9002)).toBeUndefined()
    await vi.advanceTimersByTimeAsync(KEEP_POLL_MS * 3)

    // Press 3: fetching, then the keep ends on the server.
    server.set(`POST ${K2}`, { status: 202, body: fetching() })
    server.set(`GET ${K2}`, { status: 404, body: { detail: 'not kept' } })
    await press(9002)
    await vi.advanceTimersByTimeAsync(KEEP_POLL_MS)
    expect(harness.manager.record(9002)?.reason).toBe('unkept')
    harness.manager.resume(9002)
    harness.manager.nudge()
    await vi.advanceTimersByTimeAsync(KEEP_POLL_MS * 5)

    // Press 4: fetching, then stop waiting.
    server.set(`GET ${K2}`, { status: 200, body: fetching() })
    server.set(`DELETE ${K2}`, { status: 204 })
    await press(9002)
    await vi.advanceTimersByTimeAsync(KEEP_POLL_MS * 2)
    await harness.manager.stopWaiting(9002)
    await vi.advanceTimersByTimeAsync(KEEP_POLL_MS * 3)

    // Press 5: already ready on the server.
    server.set(`POST ${K2}`, { status: 200, body: READY })
    server.set(`POST ${O2}`, { status: 202, body: smallCopy(9002) })
    await press(9002)
    await vi.advanceTimersByTimeAsync(KEEP_POLL_MS * 3)

    const posts = server.calls
      .map((call, index) => [call, index] as const)
      .filter(([call]) => call.startsWith('POST ') && call.endsWith('/keep'))
    expect(windows).toHaveLength(5)
    expect(posts).toHaveLength(windows.length)
    // Each one inside its press, one per press.
    windows.forEach(([from, to], i) => {
      const index = posts[i]?.[1] ?? -1
      expect(index).toBeGreaterThanOrEqual(from)
      expect(index).toBeLessThan(to)
    })
    // The `/offline` routes were used, and the reads of `/keep` were reads.
    expect(server.calls.filter((call) => call === `POST ${O1}`).length).toBeGreaterThanOrEqual(2)
    expect(server.calls.filter((call) => call === `GET ${O1}`).length).toBeGreaterThanOrEqual(3)
    expect(server.calls.filter((call) => call === `GET ${K1}`).length).toBeGreaterThanOrEqual(5)
    expect(server.calls.filter((call) => call === `DELETE ${K2}`)).toHaveLength(1)
    // After episode 1 left `fetching`, nothing about it touched `/keep` again.
    const lastKeepRead = server.calls.lastIndexOf(`GET ${K1}`)
    const firstCopyAsk = server.calls.indexOf(`POST ${O1}`)
    expect(lastKeepRead).toBeLessThan(firstCopyAsk)
  })

  it('the legacy small-copy poll and re-ask never call /keep', async () => {
    const server = serverStub()
    const { manager, worker } = await alice({
      postKeep: undefined,
      getKeep: undefined,
      deleteKeep: undefined,
      requestCopy: undefined,
      pollCopy: undefined,
    })
    const O1 = '/api/episodes/9001/offline'
    server.set(`POST ${O1}`, {
      status: 202,
      body: { state: 'queued', progress: null, size: null, url: null, codecs: null },
    })
    server.set(`GET ${O1}`, { status: 404, body: { detail: 'gone' } })
    await manager.start({ episodeId: 9001, url: '/media/9001/episode.mp4' })
    await vi.advanceTimersByTimeAsync(POLL_MS * 3)
    manager.resume(9001)
    manager.nudge()
    server.set(`POST ${O1}`, { status: 200, body: smallCopy(9001) })
    manager.resume(9001)
    await vi.advanceTimersByTimeAsync(POLL_MS * 3)
    const run = (worker.lastCommand() as { run?: number } | undefined)?.run
    worker.emit({ type: 'failed', name: SMALL, offset: 0, code: 'gone', reason: 'x', run })
    await vi.advanceTimersByTimeAsync(POLL_MS * 3)
    expect(server.calls.some((call) => call.includes('/offline'))).toBe(true)
    expect(server.calls.filter((call) => call.endsWith('/keep'))).toEqual([])
  })

  it('a stored fetching record is read, never pressed, through launches and sign-ins', async () => {
    const at = '2026-12-25T10:00:00Z'
    const stored: DownloadRecord = {
      userId: ALICE,
      episodeId: 9001,
      animeId: 1,
      name: SMALL,
      url: null,
      variant: 'small',
      state: 'fetching',
      serverFetch: { episode_state: 'searching', progress: null, seeders: null },
      bytes: 0,
      total: 0,
      etag: null,
      reason: null,
      message: null,
      snapshot: {
        anime: PLAY_INFO_EPISODE_2.anime,
        episode: PLAY_INFO_EPISODE_2.episode,
        duration: 1440,
      },
      created_at: at,
      updated_at: at,
    }
    const postKeep = answers<KeepOut>(new Error('never'))
    const getKeep = answers(fetching())
    const { manager } = await alice({ initial: [recordEntry(stored)], postKeep, getKeep })
    manager.setOwner(null)
    manager.setOwner(ALICE)
    manager.nudge()
    manager.resumeSuspended()
    manager.resume(9001)
    await vi.advanceTimersByTimeAsync(KEEP_POLL_MS * 4)
    expect(getKeep.mock.calls.length).toBeGreaterThanOrEqual(4)
    expect(postKeep).not.toHaveBeenCalled()
  })
})

/** Episode 1's payload, shaped like episode 2's fixture but with its own id. */
const PLAY_INFO_EPISODE_2_AS_1 = {
  ...PLAY_INFO_EPISODE_2,
  episode: { ...PLAY_INFO_EPISODE_2.episode, id: 9001, number: 1 },
}
