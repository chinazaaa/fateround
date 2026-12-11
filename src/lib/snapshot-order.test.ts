import { describe, expect, it } from 'vitest'
import { orderSnapshots } from './snapshot-order'

const row = (n: number, name: string, startedAt?: string | null) => ({
  session_number: n,
  snapshot_data: { winnerNames: [name], ...(startedAt !== undefined ? { unoStartedAt: startedAt } : {}) },
})

describe('orderSnapshots', () => {
  it('orders tied session numbers by the recorded round start', () => {
    const later = row(2, 'later', '2026-01-01T00:10:00Z')
    const earlier = row(2, 'earlier', '2026-01-01T00:05:00Z')
    expect(orderSnapshots([later, earlier]).map((r) => r.snapshot_data.winnerNames[0])).toEqual(['earlier', 'later'])
  })
  it('keeps ordinal order across session numbers and for legacy rows', () => {
    const rows = [row(1, 'a'), row(2, 'b'), row(2, 'c'), row(3, 'd', '2026-01-01T00:00:00Z')]
    expect(orderSnapshots(rows)).toEqual(rows)
  })
  it('keeps insertion order when a tied row has no start marker', () => {
    const rows = [row(2, 'x', '2026-01-01T00:10:00Z'), row(2, 'y', null)]
    expect(orderSnapshots(rows)).toEqual(rows)
  })
})
