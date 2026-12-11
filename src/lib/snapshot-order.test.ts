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
  it('sorts an unmarked tied row before marked ones, keeping unmarked rows in ordinal order', () => {
    const marked = row(2, 'x', '2026-01-01T00:10:00Z')
    const legacy = row(2, 'y', null)
    expect(orderSnapshots([marked, legacy])).toEqual([legacy, marked])
    const legacy2 = row(2, 'z')
    expect(orderSnapshots([legacy, marked, legacy2])).toEqual([legacy, legacy2, marked])
  })
  it('is order-independent for [late, unmarked, early] (the comparator is a total order)', () => {
    const late = row(2, 'late', '2026-01-01T00:10:00Z')
    const none = row(2, 'none')
    const early = row(2, 'early', '2026-01-01T00:05:00Z')
    const perms = [
      [late, none, early],
      [late, early, none],
      [none, late, early],
      [none, early, late],
      [early, late, none],
      [early, none, late],
    ]
    for (const p of perms) expect(orderSnapshots(p)).toEqual([none, early, late])
  })
  it('keeps a legacy row with a higher ordinal before a later marked round (the ordinal is not comparable across writers)', () => {
    const legacy = row(3, 'legacy')
    const marked = { session_number: 2, snapshot_data: { winnerNames: ['marked'], unoRound: 2, unoStartedAt: null } }
    expect(orderSnapshots([marked, legacy])).toEqual([legacy, marked])
    expect(orderSnapshots([legacy, marked])).toEqual([legacy, marked])
  })
})
