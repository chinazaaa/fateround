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
    it(`${file} re-reads the hands instead of applying the older response`, () => {
      const source = readFileSync(new URL(`./${file}`, import.meta.url), 'utf8')
      const body = source.slice(source.indexOf('isOlderUnoSession(fetched'))
      const head = body.slice(0, 2500)
      // the re-read is bounded and accepted only when the live session did not move during the request (review 6257168109)
      expect(head).toMatch(/const res = await fetchUnoHands/)
      expect(head).toMatch(/sessionRef\.current\?\.updated_at === seen\) handsNow = res/)
      expect(head).toMatch(/attempt < 3/)
      expect(source).not.toMatch(/setHands\((handsData|handsRes)\)/)
    })
  }
})
