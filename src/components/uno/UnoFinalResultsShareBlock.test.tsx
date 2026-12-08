// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render } from '@testing-library/react'
import type { Game, Player, UnoPlayerHand, UnoSession } from '@/types'

// The children are not under test: they only expose the props the block hands them (the hero's winner and the share winner).
const hero = vi.hoisted(() => vi.fn())
const share = vi.hoisted(() => vi.fn())
vi.mock('@/components/FinishedWinner', () => ({
  FinishedWinnerHero: (props: { winnerName: string | null }) => {
    hero(props)
    return null
  },
}))
vi.mock('@/components/ShareResults', () => ({
  ShareResults: (props: { whotWinnerName?: string; whotStandings: unknown[] }) => {
    share(props)
    return null
  },
}))
vi.mock('@/components/ShareResultsCaptureHeader', () => ({ ShareResultsCaptureHeader: () => null }))
vi.mock('@/components/host/HostGameFinishedActions', () => ({
  HostGameFinishedActions: (props: { shareButton?: React.ReactNode }) => <>{props.shareButton}</>,
}))

import { UnoFinalResultsShareBlock } from './UnoFinalResultsShareBlock'

const card = (id: string, value: number) => ({ id, color: 'blue', kind: 'number', value })
const players = ['A', 'B', 'C', 'D'].map((id) => ({ id, name: `Player ${id}` })) as unknown as Player[]
const hand = (id: string, cards: ReturnType<typeof card>[]) =>
  ({ game_id: 'G', player_id: id, player_order: 0, cards }) as unknown as UnoPlayerHand

function renderBlock(over: { game?: Partial<Game>; session?: Partial<UnoSession>; hands?: UnoPlayerHand[] }) {
  const session = {
    phase: 'finished',
    turn_order: ['A', 'B', 'C', 'D'],
    finish_order: [],
    left_player_ids: [],
    eliminated_player_ids: [],
    winner_player_id: 'A',
    status_message: 'done',
    ...over.session,
  } as unknown as UnoSession
  const hands = over.hands ?? [hand('A', []), hand('B', [card('b', 9)]), hand('C', [card('c', 4)]), hand('D', [])]
  render(
    <UnoFinalResultsShareBlock
      game={{ id: 'G', uno_team_mode: true, uno_mode: 'classic', ...over.game } as unknown as Game}
      players={players}
      hands={hands}
      session={session}
    />
  )
}

beforeEach(() => {
  hero.mockClear()
  share.mockClear()
})

describe('UnoFinalResultsShareBlock winners follow the effective Team-Up rule', () => {
  it('Classic Team-Up names both members of the winning team', () => {
    renderBlock({ session: { turn_order: ['A', 'B', 'C', 'D'], winner_player_id: 'A' } })
    expect(hero).toHaveBeenLastCalledWith(expect.objectContaining({ winnerName: 'Player A & Player C' }))
    expect(share).toHaveBeenLastCalledWith(expect.objectContaining({ whotWinnerName: 'Player A & Player C' }))
  })

  it('Classic Team-Up does not name a teammate who left (the pair is taken first, then the leaver dropped)', () => {
    renderBlock({ session: { turn_order: ['A', 'B', 'C', 'D'], winner_player_id: 'C', left_player_ids: ['A'] } })
    expect(hero).toHaveBeenLastCalledWith(expect.objectContaining({ winnerName: 'Player C' }))
    expect(share).toHaveBeenLastCalledWith(expect.objectContaining({ whotWinnerName: 'Player C' }))
  })

  it('No Mercy keeps the stored Team-Up flag but ranks individually: ONE winner in the hero, the share and the standings', () => {
    renderBlock({ game: { uno_mode: 'no_mercy' }, session: { winner_player_id: 'A', finish_order: ['A'] } })
    expect(hero).toHaveBeenLastCalledWith(expect.objectContaining({ winnerName: 'Player A' }))
    expect(share).toHaveBeenLastCalledWith(expect.objectContaining({ whotWinnerName: 'Player A' }))
    // individual standings: the winner's own seat is first and the second seat is not grouped into the winner
    const standings = (share.mock.lastCall![0] as { whotStandings: { playerId: string }[] }).whotStandings
    // A went out; D holds nothing, C 4 and B 9. Team-Up pairing would rank C (A's teammate) ahead of D.
    expect(standings.map((r) => r.playerId)).toEqual(['A', 'D', 'C', 'B'])
  })

  it('No Mercy forfeit finish: the published winner (no finish_order entry) is ranked first, ahead of a seat holding fewer cards', () => {
    renderBlock({
      game: { uno_mode: 'no_mercy' },
      session: { winner_player_id: 'B', finish_order: [], left_player_ids: ['A', 'C'] },
      hands: [
        hand('A', [card('a', 5)]),
        hand('B', [card('b', 9)]),
        hand('C', [card('c', 4)]),
        hand('D', [card('d', 1)]),
      ],
    })
    expect(hero).toHaveBeenLastCalledWith(expect.objectContaining({ winnerName: 'Player B' }))
    const standings = (share.mock.lastCall![0] as { whotStandings: { playerId: string }[] }).whotStandings
    expect(standings[0]?.playerId).toBe('B')
  })

  it('a finished round with every seat knocked out names no winner (no rank-1 fallback)', () => {
    renderBlock({
      game: { uno_team_mode: false, uno_mode: 'no_mercy' },
      session: { winner_player_id: null, eliminated_player_ids: ['A', 'B', 'C', 'D'] },
      hands: [hand('A', []), hand('B', []), hand('C', []), hand('D', [])],
    })
    expect(hero).toHaveBeenLastCalledWith(expect.objectContaining({ winnerName: null }))
    expect(share).toHaveBeenLastCalledWith(expect.objectContaining({ whotWinnerName: undefined, whotDraw: true }))
    // a draw state, not a first-place trophy or medal
    expect(hero).toHaveBeenLastCalledWith(expect.objectContaining({ emoji: '🤝', headline: "It's a draw!" }))
    expect(document.body.textContent).not.toMatch(/👑|🥈|🥉/)
  })

  it('without an authoritative result the rank-1 fallback stays', () => {
    renderBlock({
      game: { uno_team_mode: false, uno_mode: 'classic' },
      session: { winner_player_id: null },
      hands: [
        hand('A', [card('a', 5)]),
        hand('B', [card('b', 9)]),
        hand('C', [card('c', 4)]),
        hand('D', [card('d', 6)]),
      ],
    })
    expect(hero).toHaveBeenLastCalledWith(expect.objectContaining({ winnerName: 'Player C' }))
  })
})
