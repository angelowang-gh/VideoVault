import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { api, applyClientContext } from './api'

// Opening a video asks the host for its screenshot set. That request answers
// 202 at once and the capture pass runs afterwards, so the client's job is to
// keep reading until the set lands — and to tell "still generating" from "the
// pass ended without a set" from "this device never asks for generation".

const set = { shots: [{ index: 1, url: '/api/shots/v1/1', time: 0.5 }], version: 7, mode: 'random' }
const pending = { shots: [], version: 0, mode: null, pending: true }
const missing = { success: false, code: 'shots-host-generation', error: 'Screenshots have not been generated on the host machine yet' }

// Only what the request helper reads: a status and a JSON body.
function answer(status: number, body: unknown) {
  return { status, ok: status >= 200 && status < 300, json: async () => JSON.parse(JSON.stringify(body)) }
}
const ok = (status: number, data: unknown) => answer(status, { success: true, data })

// Every fetch answers from the script, in order; the calls are recorded so a
// test can see which routes ran.
function scriptFetch(...steps: Array<() => ReturnType<typeof answer>>) {
  const fetchMock = vi.fn((_url: string, _init?: RequestInit) => steps.shift()!())
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}
const routes = (fetchMock: ReturnType<typeof scriptFetch>) =>
  fetchMock.mock.calls.map(call => `${call[1]?.method ?? 'GET'} ${call[0].replace('/api', '')}`)

beforeEach(() => {
  vi.useFakeTimers()
  applyClientContext(true)
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('getVideoShots on the host', () => {
  it('resolves with the cached set without reading again', async () => {
    const fetchMock = scriptFetch(() => ok(200, set))
    await expect(api.getVideoShots('v1')).resolves.toEqual(set)
    expect(routes(fetchMock)).toEqual(['POST /videos/v1/shots/ensure'])
  })

  it('keeps reading while the pass runs and resolves once the set lands', async () => {
    const fetchMock = scriptFetch(() => ok(202, pending), () => ok(202, pending), () => ok(202, pending), () => ok(200, set))
    const result = api.getVideoShots('v1')

    // The first answer comes back at once: nothing is read until a second passed.
    await vi.advanceTimersByTimeAsync(999)
    expect(routes(fetchMock)).toEqual(['POST /videos/v1/shots/ensure'])
    await vi.advanceTimersByTimeAsync(1)
    expect(routes(fetchMock)).toEqual(['POST /videos/v1/shots/ensure', 'GET /videos/v1/shots'])
    await vi.advanceTimersByTimeAsync(2000)
    expect(routes(fetchMock)).toHaveLength(4)
    await expect(result).resolves.toEqual(set)

    // Waiting costs reads only: a poll never asks for another pass.
    expect(routes(fetchMock).filter(route => route.startsWith('POST'))).toEqual(['POST /videos/v1/shots/ensure'])
  })

  it('reports a pass that ended without a set as a failed generation, not a missing cache', async () => {
    const fetchMock = scriptFetch(() => ok(202, pending), () => answer(404, missing))
    const outcome = api.getVideoShots('v1').then(() => 'resolved', err => err)
    await vi.advanceTimersByTimeAsync(1000)
    expect(await outcome).toMatchObject({ name: 'ApiError', status: 500, code: 'shots-generation-failed' })
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('passes a first answer that already failed through without polling', async () => {
    const fetchMock = scriptFetch(() => answer(500, { success: false, error: 'Screenshots could not be generated' }))
    await expect(api.getVideoShots('v1')).rejects.toMatchObject({
      name: 'ApiError', status: 500, message: 'Screenshots could not be generated',
    })
    await vi.advanceTimersByTimeAsync(5000)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('gives up after two minutes of a pass that never lands', async () => {
    const fetchMock = vi.fn(() => ok(202, pending))
    vi.stubGlobal('fetch', fetchMock)
    const outcome = api.getVideoShots('v1').then(() => 'resolved', err => err)
    await vi.advanceTimersByTimeAsync(119_000)
    expect(fetchMock).toHaveBeenCalledTimes(1 + 119)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(await outcome).toMatchObject({ name: 'ApiError', status: 503, code: 'shots-generation-timeout' })
    expect(fetchMock).toHaveBeenCalledTimes(1 + 120)
  })
})

describe('getVideoShots on a LAN device', () => {
  it('only reads, and a missing cache stays the host-generation hint', async () => {
    applyClientContext(false)
    const fetchMock = scriptFetch(() => answer(404, missing))
    await expect(api.getVideoShots('v1')).rejects.toMatchObject({ status: 404, code: 'shots-host-generation' })
    expect(routes(fetchMock)).toEqual(['GET /videos/v1/shots'])
  })
})

describe('peekVideoShots', () => {
  it('reads once and never generates, cached or not', async () => {
    const fetchMock = scriptFetch(() => answer(404, missing), () => ok(200, set))
    await expect(api.peekVideoShots('v2')).rejects.toMatchObject({ status: 404 })
    await expect(api.peekVideoShots('v1')).resolves.toEqual(set)
    expect(routes(fetchMock)).toEqual(['GET /videos/v2/shots', 'GET /videos/v1/shots'])
  })
})
