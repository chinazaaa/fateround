import { describe, it, expect } from 'vitest'
import { keepFinishBookkeepingOwed } from './finish-bookkeeping-policy'

describe('keepFinishBookkeepingOwed', () => {
  it('UNO never gives up its bookkeeping; other games keep the capped behaviour', () => {
    expect(keepFinishBookkeepingOwed('uno')).toBe(true)
    expect(keepFinishBookkeepingOwed('wordrush')).toBe(false)
    expect(keepFinishBookkeepingOwed(null)).toBe(false)
    expect(keepFinishBookkeepingOwed(undefined)).toBe(false)
  })
})
