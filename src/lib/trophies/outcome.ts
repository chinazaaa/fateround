/**
 * Server-side "who won" — the measurement that win-based trophies rest on.
 *
 * WHY THIS EXISTS. There is no `games.winner_id` on this stack and no shared standings
 * builder. The only server-side derivation is `getCompetitiveStandings` in `room-points.ts`,
 * which is module-private and covers 12 of ~60 game types. The winner *is* already persisted
 * for a large family of games though — 17 per-game session tables carry `winner_player_id` —
 * it just isn't reachable from one place. This maps them.
 *
 * WHY NOT TRUST THE CLIENT. `PostWinToCommunity` detects the winner in the browser, and
 * `docs/trophies-and-streaks.md` §3.8 originally proposed reusing that. Trophies underpin the
 * paid tiers, so a client-reported win is a self-granted entitlement. Everything here reads
 * the server's own tables.
 *
 * THE THREE-WAY RESULT MATTERS. `resolveWinners` distinguishes:
 *   - `['<id>']`  — the server knows who won
 *   - `[]`        — the server knows there was no winner (a draw, an abandoned game)
 *   - `null`      — the server CANNOT know for this game type
 * Collapsing `null` into `[]` would quietly record "did not win" for every chess or trivia
 * game, which is worse than recording nothing: it makes a "never lost" trophy earnable by
 * playing the games we can't measure.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { getCompetitiveStandings, isCompetitiveRoomGame } from '@/lib/room-points'
import { unoTeammateId, unoTeamModeEnabled } from '@/lib/uno'
import { mafiaRoleTeam } from '@/lib/mafia'
import type { MafiaRole } from '@/types'
import { describeItIndividualLeaderboard, computeDescribeItScores, describeItWinningTeams } from '@/lib/describe-it'
import type { GameType } from '@/types'

type WinnerSource = {
  /** Per-game session table holding the outcome. */
  table: string
  /** Single-winner column. */
  column: string
}

/**
 * game_type → where its winner is persisted.
 *
 * Every entry here was verified against the migration that creates the table. A game type
 * ABSENT from this map is not "assumed to have no winner" — it is unresolvable, and
 * `resolveWinners` returns null for it. Adding a game is a two-line change plus a check that
 * the column is actually populated at finish, which is the part worth testing manually.
 */
const WINNER_SOURCES: Partial<Record<GameType, WinnerSource>> = {
  monopoly: { table: 'monopoly_boards', column: 'winner_player_id' },
  yahtzee: { table: 'yahtzee_sessions', column: 'winner_player_id' },
  whot: { table: 'whot_sessions', column: 'winner_player_id' },
  ludo: { table: 'ludo_sessions', column: 'winner_player_id' },
  tic_tac_toe: { table: 'tic_tac_toe_sessions', column: 'winner_player_id' },
  chess: { table: 'chess_sessions', column: 'winner_player_id' },
  scrabble: { table: 'scrabble_sessions', column: 'winner_player_id' },
  snake_and_ladder: { table: 'snake_ladder_sessions', column: 'winner_player_id' },
  crazy_eights: { table: 'crazy_eights_sessions', column: 'winner_player_id' },
  rummy: { table: 'rummy_sessions', column: 'winner_player_id' },
  checkers: { table: 'checkers_sessions', column: 'winner_player_id' },
  // Both 10×10 variants share the draughts10 engine and therefore one table.
  checkers_international: { table: 'checkers10_sessions', column: 'winner_player_id' },
  checkers_nigeria: { table: 'checkers10_sessions', column: 'winner_player_id' },
  ayo: { table: 'ayo_sessions', column: 'winner_player_id' },
  uno: { table: 'uno_sessions', column: 'winner_player_id' },
  gofish: { table: 'gofish_sessions', column: 'winner_player_id' },
  // Mahjong can end with several winners, so prefer the array and fall back to the scalar.
}

/**
 * Game types with no winner BY DESIGN — not a coverage gap to close later.
 *
 * The poll family isn't competitive: everyone answers, nothing is scored, nobody comes first.
 * Recording them as "unmeasured" would imply someone should eventually go and measure them,
 * and would leave the admin UI warning about a limitation that is actually the product. They
 * carry `games_played` and streaks instead, which is the whole point of those measures.
 */
const NO_WINNER_BY_DESIGN = new Set<string>([
  'smash_marry_kill',
  'red_flag_green_flag',
  'smash_or_pass',
  'would_you_rather',
  'never_have_i_ever',
  'this_or_that',
  'most_likely_to',
  'who_said_this',
  'pick_a_number',
  'two_truths',
  'hot_seat',
  'anonymous_messages',
  'secret_message',
  'parent_approval',
  'custom',
])

/**
 * True when this game type simply has no notion of winning, so a win rule is a category error
 * rather than a missing feature. Lets the admin UI say "this game has no winner" instead of
 * "not supported yet", which are different messages.
 */
export function isWinnerlessByDesign(gameType: GameType): boolean {
  return NO_WINNER_BY_DESIGN.has(gameType)
}

/**
 * Whether a win can be measured for this game type at all.
 *
 * Exported so `/admin/trophies` can warn before someone writes a "win 10 games" rule for a
 * game whose outcome the server never learns — the rule would parse, save, and silently never
 * fire, which looks identical to a typo.
 */
export function hasWinnerSource(gameType: GameType): boolean {
  return gameType in WINNER_SOURCES || gameType in CUSTOM_WINNER_RESOLVERS || isCompetitiveRoomGame(gameType)
}

/**
 * Game types where win-based trophies work today, from the persisted-winner map. The standings
 * fallback widens this further at runtime — use {@link hasWinnerSource} for a per-type answer.
 */
export function gameTypesWithWinners(): GameType[] {
  return [...Object.keys(WINNER_SOURCES), ...Object.keys(CUSTOM_WINNER_RESOLVERS)].sort() as GameType[]
}

/**
 * Full finishing order, best first, or null when the server can't determine it.
 *
 * Two sources, tried in order: the game's own persisted `winner_player_id` (authoritative,
 * written when the game ended), then the same standings derivation room points already uses.
 * The fallback is what brings in the competitive games that keep no winner column — trivia,
 * bingo, codewords, sudoku, word hunt.
 */
export async function resolveStandings(
  supabase: SupabaseClient,
  gameId: string,
  gameType: GameType
): Promise<string[] | null> {
  if (!isCompetitiveRoomGame(gameType)) return null
  try {
    const { data: players } = await supabase
      .from('players')
      .select('id, name, spectator, room_member_id')
      .eq('game_id', gameId)
    if (!players?.length) return null

    const standings = await getCompetitiveStandings(supabase, gameId, gameType, players)
    // `[]` here is ambiguous — unsupported type or simply no scores yet — and the two are
    // indistinguishable from outside. Report "unknown" rather than inventing a draw.
    return standings.length ? standings : null
  } catch {
    return null
  }
}

/**
 * Winners from a finishing order.
 *
 * NOT just `standings[0]`. Team games put every member of the winning side at the front — in
 * Codewords that is the whole team — so taking the first entry awards one player and records
 * their team-mates as having lost a game they won. Team games therefore take the whole leading
 * block; individual games take the single leader.
 */
function winnersFromStandings(standings: string[] | null, gameType: GameType): string[] | null {
  if (!standings?.length) return null
  return TEAM_STANDINGS_GAMES.has(gameType) ? standings : [standings[0]]
}

/**
 * Game types whose standings are ordered by TEAM, so the leading block is all winners.
 *
 * Currently empty on purpose. The only entry ever was `codewords`, but Codewords standings are
 * actually shaped `[...winning team, ...losing team]` so the room-points leaderboard can rank
 * both sides — flattening the "leading block" to the whole list credited every seated player,
 * including the losing team, as a winner. Codewords now goes through its own
 * CUSTOM_WINNER_RESOLVERS entry which reads `codewords_boards.winner` directly.
 *
 * Add here only when a game's standings really do put ONLY the winning side at the front and
 * nothing else — check the actual shape in `getCompetitiveStandings`, don't guess from the name.
 */
const TEAM_STANDINGS_GAMES = new Set<string>()

/**
 * UNO Team-Up: the partner of the player who went out also won.
 *
 * A team round ends the instant ONE member empties their hand, and `winner_player_id` records
 * only that player. Their partner won the same round — `unoPlayerSharesWin` exists for exactly
 * this and the community leaderboard already uses it — but the trophy pass read the raw column,
 * so the partner was recorded as having LOST a game they won. That is wrong twice over: no win
 * counted, and a "never lost" style rule would be broken by a victory.
 *
 * Only teams change the answer, so a normal room does no extra work beyond the flag read.
 */
async function expandUnoTeamWin(supabase: SupabaseClient, gameId: string, winners: string[]): Promise<string[]> {
  if (winners.length !== 1) return winners
  try {
    const { data: game } = await supabase.from('games').select('uno_team_mode, uno_mode').eq('id', gameId).maybeSingle()
    if (!unoTeamModeEnabled(game)) return winners

    const { data: session } = await supabase
      .from('uno_sessions')
      .select('turn_order')
      .eq('game_id', gameId)
      .maybeSingle()
    const teammate = unoTeammateId((session?.turn_order as string[]) ?? [], winners[0])
    return teammate ? [winners[0], teammate] : winners
  } catch {
    // Never fail the whole resolution over the partner lookup — one recorded winner beats none.
    return winners
  }
}

/**
 * Games where a player who FINISHED is flagged `spectator = true`.
 *
 * The shed-your-hand card games flip the winner (and every player who goes out) to a spectator
 * the instant they empty their hand — the flag doubles as "no longer holding cards" for the UI.
 * But those players PLAYED, and the winner literally won. The award pass and the facts snapshot
 * both treat a spectator as a non-participant, so without this the winner of a Whot/UNO/Crazy
 * Eights game earns nothing at all — no win, no games_played, no streak. `finish_order` is the
 * ordered list of everyone who went out (winner first), so it is exactly the set to rescue.
 */
const FINISH_ORDER_SOURCES: Partial<Record<GameType, string>> = {
  whot: 'whot_sessions',
  uno: 'uno_sessions',
  crazy_eights: 'crazy_eights_sessions',
}

/**
 * Player ids who genuinely participated but may now read as spectators — the game's
 * `finish_order`. `[]` for games that don't overload the spectator flag, which leaves the
 * spectator flag as the sole signal (unchanged behaviour).
 */
export async function resolveFinishers(
  supabase: SupabaseClient,
  gameId: string,
  gameType: GameType
): Promise<string[]> {
  const table = FINISH_ORDER_SOURCES[gameType]
  if (!table) return []
  try {
    const { data } = await supabase.from(table).select('finish_order').eq('game_id', gameId).maybeSingle()
    return normalizeIds(data?.finish_order)
  } catch {
    return []
  }
}

function normalizeIds(value: unknown): string[] {
  if (typeof value === 'string' && value) return [value]
  if (Array.isArray(value)) return value.filter((v): v is string => typeof v === 'string' && Boolean(v))
  return []
}

/**
 * Game types whose winner needs game-specific logic, not a single column.
 *
 * Three shapes the column map can't express:
 *  - Mafia: the winner is a TEAM (`mafia_sessions.winning_team`); a player wins if their role
 *    maps to that team, plus the `lovers` overlay. So `games_won` was permanently 0 for Mafia.
 *  - Mahjong: `winner_player_id` is the last HAND's winner, but a match is many hands and the
 *    result lives in the cumulative `scores`. Reading the column credited the wrong player.
 *  - describe_it (Text Charades): no winner column at all; the result is the team (or, in
 *    individual mode, the player) with the most words, which the game's own helpers compute.
 *
 * Each returns player ids, `[]` for a genuine draw, or `null` when it can't tell. Checked BEFORE
 * `WINNER_SOURCES`, so it overrides the (wrong) mahjong column.
 */
const CUSTOM_WINNER_RESOLVERS: Partial<
  Record<GameType, (supabase: SupabaseClient, gameId: string) => Promise<string[] | null>>
> = {
  mafia: resolveMafiaWinners,
  mahjong: resolveMahjongWinners,
  describe_it: resolveDescribeItWinners,
  troll_run: resolveTrollRunWinners,
  // Codewords standings put the whole roster in a "winners then losers" list — that shape
  // exists so the room-points leaderboard can rank both sides. Reading it as "winners" for
  // the trophy pass credited a win to the LOSING team as well: every seated player was in
  // the standings, TEAM_STANDINGS_GAMES flattened the leading block to the whole list, and
  // `awardForFinishedGame` treated everyone in `winners.includes(me.id)` as a winner. So a
  // losing operative watched `games_won` (and every /wins-based trophy) tick up on their
  // profile after every match. Read the board's own `winner` team and return only the
  // player ids of that team.
  codewords: resolveCodewordsWinners,
}

async function resolveCodewordsWinners(supabase: SupabaseClient, gameId: string): Promise<string[] | null> {
  try {
    const { data: board } = await supabase.from('codewords_boards').select('winner').eq('game_id', gameId).maybeSingle()
    const winningTeam = (board as { winner?: string | null } | null)?.winner ?? null
    // No winner yet (or the board row hasn't landed) → withhold the verdict rather than
    // record a loss for everyone. `null` means "cannot determine".
    if (!winningTeam) return null
    const { data: roles } = await supabase
      .from('codewords_player_roles')
      .select('player_id, team')
      .eq('game_id', gameId)
    const winners = (roles ?? []).filter((r) => r.team === winningTeam).map((r) => r.player_id as string)
    // A definite `winningTeam` with an EMPTY winner set is not a resolved
    // "nobody won" — it's the role rows missing (migration lag, case mismatch,
    // historical enum). Callers treat [] as "resolved: no winner" and bump
    // games_played for every player + no games_won for anyone + no win-coin
    // credit. Return null instead so the whole pass withholds.
    if (winners.length === 0) {
      console.warn('[trophies/outcome] codewords: winner set but no matching roles', { gameId, winningTeam })
      return null
    }
    return winners
  } catch {
    return null
  }
}

async function resolveTrollRunWinners(supabase: SupabaseClient, gameId: string): Promise<string[] | null> {
  try {
    const { data: states } = await supabase
      .from('troll_run_player_states')
      .select('player_id, total_score, deaths, total_time_ms')
      .eq('game_id', gameId)

    if (!states || states.length === 0) return null

    const byPlayer = new Map<string, { totalScore: number; deaths: number; totalTimeMs: number }>()
    for (const state of states) {
      const prev = byPlayer.get(state.player_id) ?? { totalScore: 0, deaths: 0, totalTimeMs: 0 }
      prev.totalScore = Math.max(prev.totalScore, state.total_score ?? 0)
      prev.deaths += state.deaths ?? 0
      prev.totalTimeMs += state.total_time_ms ?? 0
      byPlayer.set(state.player_id, prev)
    }

    const sorted = [...byPlayer.entries()].sort(([, a], [, b]) => {
      if (b.totalScore !== a.totalScore) return b.totalScore - a.totalScore
      if (a.deaths !== b.deaths) return a.deaths - b.deaths
      return a.totalTimeMs - b.totalTimeMs
    })

    if (sorted.length === 0 || sorted[0][1].totalScore === 0) return []
    return [sorted[0][0]]
  } catch {
    return null
  }
}

async function resolveMafiaWinners(supabase: SupabaseClient, gameId: string): Promise<string[] | null> {
  try {
    const { data: session } = await supabase
      .from('mafia_sessions')
      .select('winning_team')
      .eq('game_id', gameId)
      .maybeSingle()
    const team = session?.winning_team as string | null | undefined
    if (!team) return null

    const { data: states } = await supabase
      .from('mafia_player_states')
      .select('player_id, role, is_lover')
      .eq('game_id', gameId)
    if (!states?.length) return null

    // The 'lovers' win is the two linked players, whatever their roles. Every other team is
    // decided by role → team, so `village`/`mafia` credit the whole side and the solo roles
    // (jester/serial_killer/arsonist) credit their single player.
    if (team === 'lovers') {
      return states.filter((p) => p.is_lover === true).map((p) => p.player_id as string)
    }
    return states.filter((p) => mafiaRoleTeam(p.role as MafiaRole) === team).map((p) => p.player_id as string)
  } catch {
    return null
  }
}

async function resolveMahjongWinners(supabase: SupabaseClient, gameId: string): Promise<string[] | null> {
  try {
    const { data } = await supabase.from('mahjong_sessions').select('scores').eq('game_id', gameId).maybeSingle()
    const scores = (data?.scores ?? {}) as Record<string, number>
    const entries = Object.entries(scores)
    if (entries.length < 2) return null
    const top = Math.max(...entries.map(([, v]) => Number(v) || 0))
    const leaders = entries.filter(([, v]) => (Number(v) || 0) === top).map(([id]) => id)
    // Everyone level (no hand moved the needle) is a genuine draw, not "everyone won".
    return leaders.length === entries.length ? [] : leaders
  } catch {
    return null
  }
}

async function resolveDescribeItWinners(supabase: SupabaseClient, gameId: string): Promise<string[] | null> {
  try {
    const [{ data: game }, { data: players }] = await Promise.all([
      supabase.from('games').select('describe_it_num_teams, describe_it_mode').eq('id', gameId).maybeSingle(),
      supabase.from('describe_it_players').select('player_id, team, score').eq('game_id', gameId),
    ])
    if (!players?.length) return null

    if ((game?.describe_it_mode as string) === 'individual') {
      const ranked = describeItIndividualLeaderboard(
        players.map((p) => ({ player_id: p.player_id as string, score: p.score as number | null })),
        players.map((p) => ({ id: p.player_id as string, name: '' }))
      )
      if (!ranked.length || ranked[0]!.score === 0) return []
      const top = ranked[0]!.score
      return ranked.filter((r) => r.score === top).map((r) => r.id)
    }

    // Team mode: winning teams come from the guessed-word counts, then every player on a winning
    // team is a winner — the same "team share the win" rule Codewords uses.
    const { data: words } = await supabase.from('describe_it_words').select('team, status').eq('game_id', gameId)
    const numTeams = (game?.describe_it_num_teams as number) ?? 2
    const winningTeams = new Set(
      describeItWinningTeams(
        computeDescribeItScores((words ?? []) as { team: number; status: 'guessed' | 'skipped' }[], numTeams)
      )
    )
    if (!winningTeams.size) return []
    return players.filter((p) => winningTeams.has(p.team as number)).map((p) => p.player_id as string)
  } catch {
    return null
  }
}

/**
 * Read the winner(s) of a finished game from the server's own tables.
 *
 * @returns player ids, `[]` when there was genuinely no winner, or `null` when this game
 * type's outcome cannot be determined server-side. Never throws — an award pass must not fail
 * a request because one game's outcome was unreadable.
 */
export async function resolveWinners(
  supabase: SupabaseClient,
  gameId: string,
  gameType: GameType
): Promise<string[] | null> {
  const winners = await resolveWinnersRaw(supabase, gameId, gameType)
  // UNO partner expansion is applied to the FINAL result of every path — scalar column, standings
  // fallback, or missing session — so a team win is never recorded as a solo one no matter which
  // branch produced it. Applied exactly once, here, and only for UNO.
  if (winners === null) return null
  return gameType === 'uno' ? expandUnoTeamWin(supabase, gameId, winners) : winners
}

async function resolveWinnersRaw(
  supabase: SupabaseClient,
  gameId: string,
  gameType: GameType
): Promise<string[] | null> {
  const custom = CUSTOM_WINNER_RESOLVERS[gameType]
  if (custom) return custom(supabase, gameId)

  const source = WINNER_SOURCES[gameType]
  if (!source) {
    // No persisted winner column. Derived standings cover the rest of the competitive games.
    return winnersFromStandings(await resolveStandings(supabase, gameId, gameType), gameType)
  }

  try {
    const { data, error } = await supabase.from(source.table).select(source.column).eq('game_id', gameId).maybeSingle()
    // An error is "we don't know", not "nobody won" — see the three-way note at the top. The
    // session row can also be legitimately absent (an old game, a schema that arrived later),
    // so fall through to derived standings before giving up.
    if (error || !data) {
      return winnersFromStandings(await resolveStandings(supabase, gameId, gameType), gameType)
    }

    const row = data as unknown as Record<string, unknown>
    return normalizeIds(row[source.column])
  } catch {
    return null
  }
}
