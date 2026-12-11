import { describe, expect, it, vi } from 'vitest'
import {
  MONOPOLY_BOARD_NOT_NULL_KEYS,
  MONOPOLY_BOARD_SELECT,
  isCompleteMonopolyBoardRow,
  WHOT_SESSION_NOT_NULL_KEYS,
  WHOT_SESSION_SELECT,
  isCompleteWhotSessionRow,
  RUMMY_SESSION_NOT_NULL_KEYS,
  RUMMY_SESSION_SELECT,
  isCompleteRummySessionRow,
  CRAZY8_SESSION_NOT_NULL_KEYS,
  CRAZY8_SESSION_SELECT,
  isCompleteCrazy8SessionRow,
} from './supabase-selects'
import { RUMMY_SESSION_TOAST_PRONE } from './realtime-merge'

/** A fully-populated board row as a fresh REST select returns it. */
function completeRow(): Record<string, unknown> {
  return {
    property_owners: { '1': 'p1' },
    property_buildings: {},
    mortgaged_properties: {},
    chance_deck: [1, 2, 3],
    community_deck: [4, 5],
    chance_discard: [],
    community_discard: [],
    turn_order: ['p1', 'p2'],
    loans: [],
    phase: 'buy',
    pending_space: 1,
    auction_state: null, // legitimately null — nullable column
    updated_at: '2026-07-16T00:00:00Z',
  }
}

describe('isCompleteMonopolyBoardRow', () => {
  it('accepts a fully-populated row (nullable columns may still be null)', () => {
    expect(isCompleteMonopolyBoardRow(completeRow())).toBe(true)
  })

  // Realtime UPDATE payloads omit unchanged TOAST-ed columns, which then arrive as null. Each
  // NOT-NULL column being absent must mark the row as partial so callers fall back to a reload.
  it.each(MONOPOLY_BOARD_NOT_NULL_KEYS)('rejects a row whose %s was TOAST-truncated to null', (key) => {
    const row = completeRow()
    row[key] = null
    expect(isCompleteMonopolyBoardRow(row)).toBe(false)
  })

  it('rejects a row missing a NOT-NULL column entirely', () => {
    const row = completeRow()
    delete row.property_owners
    expect(isCompleteMonopolyBoardRow(row)).toBe(false)
  })

  it('keeps the NOT-NULL key list in sync with the board select', () => {
    for (const key of MONOPOLY_BOARD_NOT_NULL_KEYS) {
      expect(MONOPOLY_BOARD_SELECT.split(',')).toContain(key)
    }
  })
})

/**
 * Whot and Rummy got these gates only after `undefined is not an object (evaluating
 * 'e.turn_order.filter')` ran in production for weeks — Uno had had one since the hazard was
 * first documented. The sync test matters as much as the predicate: a key that is not in the
 * select is never present, so the gate would reject EVERY payload and force a reload each time,
 * which is the bug that was already found once in UNO_SESSION_NOT_NULL_KEYS after its piles
 * were revoked.
 */
describe('whot session completeness', () => {
  it('accepts a row carrying every NOT-NULL key', () => {
    expect(isCompleteWhotSessionRow({ turn_order: [], finish_order: [] })).toBe(true)
  })

  it.each(WHOT_SESSION_NOT_NULL_KEYS)('rejects a row whose %s was dropped', (dropped) => {
    const row = Object.fromEntries(WHOT_SESSION_NOT_NULL_KEYS.map((k) => [k, []]))
    delete row[dropped]
    expect(isCompleteWhotSessionRow(row)).toBe(false)
    // a truncated payload delivers null as well as absent — both must be rejected
    expect(isCompleteWhotSessionRow({ ...row, [dropped]: null })).toBe(false)
  })

  it('keeps the NOT-NULL key list in sync with the session select', () => {
    for (const key of WHOT_SESSION_NOT_NULL_KEYS) {
      expect(WHOT_SESSION_SELECT.split(',')).toContain(key)
    }
  })
})

describe('rummy session completeness', () => {
  it('accepts a row carrying every NOT-NULL key', () => {
    expect(isCompleteRummySessionRow({ turn_order: [] })).toBe(true)
  })

  it.each(RUMMY_SESSION_NOT_NULL_KEYS)('rejects a row whose %s was dropped', (dropped) => {
    const row = Object.fromEntries(RUMMY_SESSION_NOT_NULL_KEYS.map((k) => [k, []]))
    delete row[dropped]
    expect(isCompleteRummySessionRow(row)).toBe(false)
    expect(isCompleteRummySessionRow({ ...row, [dropped]: null })).toBe(false)
  })

  it('keeps the NOT-NULL key list in sync with the session select', () => {
    for (const key of RUMMY_SESSION_NOT_NULL_KEYS) {
      expect(RUMMY_SESSION_SELECT.split(',')).toContain(key)
    }
  })
})

describe('crazy eights session completeness', () => {
  it('accepts a row carrying every NOT-NULL key', () => {
    expect(isCompleteCrazy8SessionRow({ turn_order: [], finish_order: [] })).toBe(true)
  })

  it.each(CRAZY8_SESSION_NOT_NULL_KEYS)('rejects a row whose %s was dropped', (dropped) => {
    const row = Object.fromEntries(CRAZY8_SESSION_NOT_NULL_KEYS.map((k) => [k, []]))
    delete row[dropped]
    expect(isCompleteCrazy8SessionRow(row)).toBe(false)
    expect(isCompleteCrazy8SessionRow({ ...row, [dropped]: null })).toBe(false)
  })

  it('keeps the NOT-NULL key list in sync with the session select', () => {
    for (const key of CRAZY8_SESSION_NOT_NULL_KEYS) {
      expect(CRAZY8_SESSION_SELECT.split(',')).toContain(key)
    }
  })
})

describe('rummy toast-prone keys', () => {
  it('names exactly the two piles', () => {
    // Anchors the list so emptying it — the change that reintroduces the null draw_pile —
    // cannot quietly turn every it.each() over it into zero registered tests.
    expect(RUMMY_SESSION_TOAST_PRONE).toEqual(['draw_pile', 'discard_pile'])
  })

  it('keeps them out of both the completeness gate and the select', () => {
    for (const key of RUMMY_SESSION_TOAST_PRONE) {
      expect(RUMMY_SESSION_NOT_NULL_KEYS as readonly string[]).not.toContain(key)
      // The piles are server-only now: shipping the ordered deck to the browser makes hand
      // redaction bypassable by subtraction, so re-adding either to the client select would
      // undo /api/rummy/hands. Clients read draw_count / discard_count instead.
      expect(RUMMY_SESSION_SELECT.split(',')).not.toContain(key)
    }
    // The merge still matters, but not because the UI renders a pile: it does not. The piles are
    // the fallback behind `draw_count` in RummyBoard for realtime payloads, since whether a
    // STORED GENERATED column reaches postgres_changes is unestablished here. So both the count
    // and the pile have to survive a partial payload.
    expect(RUMMY_SESSION_SELECT.split(',')).toContain('draw_count')
    expect(RUMMY_SESSION_SELECT.split(',')).toContain('discard_count')
  })
})

describe('isOlderUnoSession', () => {
  it('is true only for a session strictly older than the one on screen (never regress a reload to an older turn)', async () => {
    const { isOlderUnoSession } = await import('./supabase-selects')
    expect(
      isOlderUnoSession({ updated_at: '2026-01-01T00:00:01.000Z' }, { updated_at: '2026-01-01T00:00:02.000Z' })
    ).toBe(true)
    expect(
      isOlderUnoSession({ updated_at: '2026-01-01T00:00:02.000Z' }, { updated_at: '2026-01-01T00:00:02.000Z' })
    ).toBe(false)
    expect(
      isOlderUnoSession({ updated_at: '2026-01-01T00:00:03.000Z' }, { updated_at: '2026-01-01T00:00:02.000Z' })
    ).toBe(false)
    // nothing on screen yet, or no row fetched: nothing to regress
    expect(isOlderUnoSession({ updated_at: '2026-01-01T00:00:01.000Z' }, null)).toBe(false)
    expect(isOlderUnoSession(null, { updated_at: '2026-01-01T00:00:02.000Z' })).toBe(false)
    // transports format the same instant differently: ordering is by time, not text ('Z' sorts after '.', '+' before)
    expect(
      isOlderUnoSession({ updated_at: '2026-01-01T00:00:01.5+00:00' }, { updated_at: '2026-01-01T00:00:01Z' })
    ).toBe(false)
    expect(
      isOlderUnoSession({ updated_at: '2026-01-01T00:00:01Z' }, { updated_at: '2026-01-01T00:00:01.5+00:00' })
    ).toBe(true)
    expect(isOlderUnoSession({ updated_at: '2026-01-01T00:00:01+00:00' }, { updated_at: '2026-01-01T00:00:01Z' })).toBe(
      false
    )
    expect(isOlderUnoSession({ updated_at: 'garbage' }, { updated_at: '2026-01-01T00:00:01Z' })).toBe(false)
    // the version trigger advances updated_at by >= 1 microsecond: a sub-millisecond difference still orders
    expect(
      isOlderUnoSession(
        { updated_at: '2026-01-01T00:00:01.123001+00:00' },
        { updated_at: '2026-01-01T00:00:01.123999Z' }
      )
    ).toBe(true)
    expect(
      isOlderUnoSession(
        { updated_at: '2026-01-01T00:00:01.123999Z' },
        { updated_at: '2026-01-01T00:00:01.123001+00:00' }
      )
    ).toBe(false)
    expect(
      isOlderUnoSession({ updated_at: '2026-01-01T00:00:01.123400Z' }, { updated_at: '2026-01-01T00:00:01.1234+00:00' })
    ).toBe(false)
  })
})

describe('reconcileUnoHands', () => {
  const opts = (over: Partial<Parameters<typeof import('./supabase-selects').reconcileUnoHands<string>>[1]> = {}) => ({
    stale: false,
    gen0: 0,
    gen: () => 0,
    version: () => 'v2',
    read: async () => 'H2',
    ...over,
  })

  it('applies the first response when the session is not older and no hand row landed since the reload began', async () => {
    const { reconcileUnoHands } = await import('./supabase-selects')
    expect(await reconcileUnoHands('H1', opts())).toBe('H1')
  })

  it('discards the first response when a hand row landed meanwhile even though the session versions are EQUAL', async () => {
    const { reconcileUnoHands } = await import('./supabase-selects')
    expect(await reconcileUnoHands('H1', opts({ gen0: 0, gen: () => 1 }))).toBe('H2')
  })

  it('discards the first response when the session read was older', async () => {
    const { reconcileUnoHands } = await import('./supabase-selects')
    expect(await reconcileUnoHands('H1', opts({ stale: true }))).toBe('H2')
  })

  it('rejects a re-read that was itself overtaken (bounded) and a failed re-read: the caller keeps the screen', async () => {
    const { reconcileUnoHands } = await import('./supabase-selects')
    let n = 0
    let reads = 0
    const moving = opts({ stale: true, gen: () => n, read: async () => (n++, reads++, 'Hx') })
    expect(await reconcileUnoHands('H1', moving)).toBeNull()
    expect(reads).toBe(3)
    expect(await reconcileUnoHands('H1', opts({ stale: true, read: async () => null }))).toBeNull()
  })
})

describe('createUnoReconcileRetry', () => {
  it('schedules ONE delayed reload, absorbing repeats, and stops after the cap until a reconciled apply resets it', async () => {
    const { createUnoReconcileRetry } = await import('./supabase-selects')
    vi.useFakeTimers()
    try {
      const reload = vi.fn()
      const retry = createUnoReconcileRetry(reload, 1000, 2)
      retry.schedule()
      retry.schedule()
      expect(reload).not.toHaveBeenCalled()
      vi.advanceTimersByTime(1000)
      expect(reload).toHaveBeenCalledTimes(1)
      retry.schedule()
      vi.advanceTimersByTime(1000)
      expect(reload).toHaveBeenCalledTimes(2)
      retry.schedule() // capped
      vi.advanceTimersByTime(5000)
      expect(reload).toHaveBeenCalledTimes(2)
      retry.reset()
      retry.schedule()
      retry.cancel() // an unmount drops the pending reload
      vi.advanceTimersByTime(5000)
      expect(reload).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })
})
