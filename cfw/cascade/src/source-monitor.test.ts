import { afterEach, describe, expect, it, vi } from 'vitest'
import { getLastModified } from '../../monitor/src/index'

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

function env(head: (key: string) => Promise<Partial<R2Object> | null>) {
  return { SOURCE_ROOT: 'r2://awair/source', SOURCE: { head } as R2Bucket }
}

describe('private source freshness', () => {
  it('uses original freshness rather than the migration upload time', async () => {
    const head = vi.fn(async () => ({
      uploaded: new Date('2026-10-13T19:00:00Z'),
      customMetadata: { source_last_modified: '2026-10-13T18:00:00+00:00' },
    }))
    const fetch = vi.fn(() => { throw new Error('Private source must not use HTTP') })
    vi.stubGlobal('fetch', fetch)
    expect(await getLastModified(env(head), 17617, new Date('2026-10-13T19:01:00Z'))).toEqual({
      status: 'ok', lastMod: new Date('2026-10-13T18:00:00Z'),
    })
    expect(head.mock.calls).toEqual([['source/awair-17617/2026-10.parquet']])
    expect(fetch.mock.calls).toEqual([])
  })

  it('prefers actual readings to source write time and preserves rollover grace', async () => {
    expect(await getLastModified(env(async () => ({
      uploaded: new Date('2026-10-13T19:00:00Z'),
      customMetadata: { last_reading_at: '2026-10-13T18:30:00Z', source_last_modified: '2026-10-13T18:00:00Z' },
    })), 17617, new Date('2026-10-13T19:01:00Z'))).toEqual({
      status: 'ok', lastMod: new Date('2026-10-13T18:30:00Z'),
    })
    const head = vi.fn(async () => null)
    expect(await getLastModified(env(head), 17617, new Date('2026-10-01T00:03:00Z'))).toEqual({ status: 'no-file-yet', lastMod: null })
    expect(head.mock.calls).toEqual([['source/awair-17617/2026-10.parquet']])
  })

  it('falls back to the previous original outside grace and propagates read errors', async () => {
    const modified = new Date('2026-09-30T23:59:00Z')
    const head = vi.fn(async (key: string) => key.endsWith('2026-09.parquet') ? { uploaded: modified } : null)
    expect(await getLastModified(env(head), 17617, new Date('2026-10-01T00:06:00Z'))).toEqual({ status: 'ok', lastMod: modified })
    expect(head.mock.calls).toEqual(['2026-10', '2026-09'].map(month => [`source/awair-17617/${month}.parquet`]))
    await expect(getLastModified(env(async () => { throw new Error('binding failed') }), 17617, new Date('2026-10-13T19:00:00Z'))).rejects.toThrow('binding failed')
    await expect(getLastModified(env(async () => ({ customMetadata: { last_reading_at: 'invalid' } })), 17617, new Date('2026-10-13T19:00:00Z'))).rejects.toThrow('invalid freshness metadata')
  })
})
