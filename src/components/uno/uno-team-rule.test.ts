import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

// The player and host views are too heavy to render here; what must hold is that they never branch on the RAW stored flag:
// No Mercy keeps `uno_team_mode` on a switched room while the server redacts the former teammate's hand, so a view that
// still treats the room as Team-Up shows an empty partner panel ("0 cards"). They must go through unoTeamModeEnabled.
describe('UNO views follow the effective Team-Up rule', () => {
  for (const file of ['UnoPlayerView.tsx', 'UnoHostView.tsx']) {
    it(`${file} never branches on the raw uno_team_mode flag`, () => {
      const source = readFileSync(new URL(`./${file}`, import.meta.url), 'utf8')
      expect(source).toContain('unoTeamModeEnabled(game)')
      expect(source).not.toMatch(/uno_team_mode\s*(===|!==|\?|&&|\|\|)/)
    })
  }
})

// A reload that read an older session than a realtime row already on screen must not apply its (older) hands over the newer ones.
describe('UNO web views discard the hands of a superseded reload', () => {
  for (const file of ['UnoPlayerView.tsx', 'UnoHostView.tsx']) {
    it(`${file} reconciles the hands of a reload (older session OR a hand row applied meanwhile) instead of applying the response`, () => {
      const source = readFileSync(new URL(`./${file}`, import.meta.url), 'utf8')
      // the generation is captured BEFORE the requests and bumped by every realtime hand row (review 6260449923); the re-read itself
      // is bounded and checked in supabase-selects.test.ts (reconcileUnoHands)
      expect(source).toMatch(/const gen0 = handsGenRef\.current\n\s+const \[/)
      expect(source).toMatch(/handsGenRef\.current \+= 1/)
      expect(source).toMatch(/reconcileUnoHands\((handsData|handsRes), \{/)
      expect(source).toMatch(/gen0,/)
      expect(source).not.toMatch(/setHands\((handsData|handsRes)\)/)
    })
  }
})
