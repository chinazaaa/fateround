import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { teamRepairNotice } from '../../packages/shared/src/codewords'

describe('mobile host kick: team-repair notice', () => {
  it('asks the lobby host to review the team assignments and keeps board-reload advice elsewhere', () => {
    expect(teamRepairNotice('lobby')).toMatch(/Review the team assignments/)
    expect(teamRepairNotice('pending')).toMatch(/Reload the board/)
    expect(teamRepairNotice('unknown')).toMatch(/Check the team assignments/)
    expect(teamRepairNotice(undefined)).toBeNull()
  })

  it('the lobby kick handler surfaces the notice instead of discarding the API result', () => {
    const src = readFileSync(join(process.cwd(), 'apps/mobile/components/HostLobbyScreen.tsx'), 'utf8')
    expect(src).toMatch(/teamRepairNotice\(res\?\.teamRepair\)/)
    // ...in its own notice state: setError would replace a failed Start's reason pinned in the footer.
    expect(src).toMatch(/if \(advisory\) setNotice\(advisory\)/)
    expect(src).not.toMatch(/setError\(advisory\)|setError\(notice\)/)
    expect(src).toMatch(/\{notice \? <Text style=\{styles\.notice\}>/)
  })
})
