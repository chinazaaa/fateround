/** Slim column lists for hot-path Supabase queries (avoids select('*') egress). */

// NOTE: host_token / resume_token are deliberately excluded — they are secret auth
// credentials anon must never read (migration 0122 revokes them at the DB). They are
// vended only by server endpoints (create-game, join, /api/players/resume) and read
// server-side via the service role. Anon `select('*')` on games/players now ERRORS, so
// client reads must use these curated lists.
export const GAME_SELECT =
  'id,title,content_label,rounds_count,timer_seconds,operative_timer_seconds,anonymous,auto_reveal,auto_submit_behavior,participant_mode,participant_filter,pair_vote_mode,question_source,custom_questions,player_questions_enabled,player_questions_order,game_type,theme,status,current_round_number,created_at,finished_at,session_started_at,allow_viewers,allow_late_players,max_players,monopoly_board_size,anonymous_messages_trimmed_at,wst_quote_source,custom_slots,gender_based,codewords_player_picks,codewords_late_join,codewords_randomize_teams,describe_it_num_teams,describe_it_mode,quick_draw_variant,quick_draw_play_mode,quick_draw_num_teams,word_rush_mode,word_rush_prompt_mode,word_rush_difficulty,word_rush_num_teams,pool_usage,trivia_category,bingo_call_mode,bingo_call_interval_seconds,game_duration_seconds,whot_pick3_enabled,whot_cards_enabled,whot_number_calls_enabled,whot_pick2_stacking,crazy8_action_cards,crazy8_jokers,crazy8_pick2_stacking,uno_wd4_challenge,uno_uno_penalty,uno_wd4_challenge_penalty,uno_zero_seven,uno_stacking,uno_multi_play,uno_multi_play_mode,uno_team_mode,uno_jump_in,uno_mode,uno_no_mercy_win,uno_series_scoring,uno_series_target,uno_series_scores,uno_series_winner_id,ludo_variant,ayo_variant,mahjong_ruleset,mahjong_rule_options,scrabble_dictionary_id,scrabble_clock_mode,scrabble_clock_seconds,chess_board_theme,chess_piece_set,tournament_id,pending_host_player_id,host_player_id,is_public,music_enabled,replay_pending,crossword_theme,crossword_difficulty,word_search_theme,word_search_difficulty,word_scramble_theme,word_scramble_difficulty,monopoly_double_go_salary,monopoly_forced_auctions,monopoly_auction_timer_seconds,monopoly_no_rent_in_jail,monopoly_estate_dividend,monopoly_loans_enabled,monopoly_loan_interest,monopoly_loan_term_rounds,landmine_mode,landmine_mine_count,landmine_originality_bonus,landmine_mine_source,landmine_elim_seconds,landmine_review,landmine_review_seconds,checkers_nigeria_street_rules,wordle_room_category,wordle_room_word_count,troll_run_rounds,troll_run_time_limit,troll_run_world,last_activity_at,host_idle_warning_sent_at,result_reason,scheduled_at,opened_at,edition_slug'

export const PLAYER_SELECT =
  'id,game_id,name,gender,identity_gender,participant_id,joined_at,spectator,monopoly_token,is_eliminated,eliminated_at,lives_remaining,is_bot'

/** Host-side game read. Identical to GAME_SELECT on purpose: the host-only AI-questions
 *  columns (ai_questions_enabled / ai_questions_config / ai_generated_questions) are REVOKED
 *  from anon (migration 20261122120000), and PostgREST fails an ENTIRE select with 42501 if
 *  any requested column is revoked. Those fields are written via PATCH /api/games/[code] and
 *  read only server-side (service role, e.g. the start route); no client reads them.
 *  Still excludes host_token — the host page validates its token via
 *  /api/games/[code]/verify-host. Guarded by supabase-selects-revoked.test.ts. */
export const HOST_GAME_SELECT = GAME_SELECT

export const PARTICIPANT_SELECT =
  'id,game_id,name,gender,photo_url,description,display_order,in_mlt_poll,submitted_by_player_id'

export const ROUND_SELECT =
  'id,game_id,round_number,participant_ids,wyr_option_a,wyr_option_b,mlt_question,submitter_player_id,quote_text,quote_author_participant_id,quote_submitted_at,status,started_at,ended_at,anime_metadata,trivia_metadata,ttl_metadata,npat_metadata,sudoku_metadata,word_hunt_metadata,memory_match_metadata,quiplash_metadata,quick_draw_metadata,crossword_metadata,word_grouping_metadata,landmine_metadata,wordle_room_metadata'

export const SUDOKU_SUBMISSION_SELECT =
  'id,game_id,round_id,player_id,block_index,cell_row,cell_col,submitted_value,is_correct,points_awarded,submitted_at'

export const WORD_HUNT_SUBMISSION_SELECT = 'id,game_id,round_id,player_id,word,path,points_awarded,submitted_at'

export const CROSSWORD_SUBMISSION_SELECT =
  'id,game_id,round_id,player_id,cell_row,cell_col,submitted_letter,is_correct,via_hint,submitted_at'

export const WORD_GROUPING_SUBMISSION_SELECT =
  'id,game_id,round_id,player_id,group_index,difficulty,guess_words,is_correct,mistakes_at_time,submitted_at'

export const VOTE_SELECT =
  'id,player_id,round_id,game_id,kiss_participant_id,marry_participant_id,kill_participant_id,pair_assignments,wyr_choice,target_player_id,target_participant_id,anime_choice,picked_number,response_ms,points,created_at'

export const CONFESSION_SELECT = 'id,game_id,round_id,text,created_at'

export const MONOPOLY_BOARD_SELECT =
  'id,game_id,board_size,turn_order,current_turn_index,phase,last_dice,consecutive_doubles,property_owners,property_buildings,mortgaged_properties,houses_in_bank,hotels_in_bank,auction_state,pending_trade,pending_debt,pending_space,status_message,last_card_event,last_rent_event,last_cash_event,last_trade_event,loans,turn_deadline_at,winner_player_id,created_at,updated_at'

/**
 * `monopoly_boards` columns that are NOT NULL in the DB.
 *
 * Realtime UPDATE payloads omit unchanged TOAST-ed columns — once a game has enough owned
 * properties for `property_owners` (and the other large jsonb columns) to be stored out-of-line,
 * a board update that doesn't touch them delivers them as `null`. Since these columns can never
 * legitimately be null, a null here proves the pushed row is partial: applying it would wipe
 * ownership, buildings and the decks on screen. Callers use {@link isCompleteMonopolyBoardRow}
 * to detect that and fall back to a full reload instead of the delta fast-path.
 */
// The four card decks are deliberately absent — they are no longer in MONOPOLY_BOARD_SELECT, so
// a pushed row never carries them and requiring them here would make isCompleteMonopolyBoardRow
// return false for EVERY payload, rejecting every delta and forcing a full reload each time.
// (Exactly the bug found in UNO_SESSION_NOT_NULL_KEYS after its piles were revoked.)
export const MONOPOLY_BOARD_NOT_NULL_KEYS = [
  'property_owners',
  'property_buildings',
  'mortgaged_properties',
  'turn_order',
  'loans',
] as const

/** True when a pushed `monopoly_boards` row carries every NOT-NULL column (i.e. is not a
 *  TOAST-truncated partial realtime payload — see {@link MONOPOLY_BOARD_NOT_NULL_KEYS}). */
export function isCompleteMonopolyBoardRow(row: Record<string, unknown>): boolean {
  return MONOPOLY_BOARD_NOT_NULL_KEYS.every((key) => row[key] != null)
}

/** Default per-turn timer when host enables timing (seconds). 0 = off. */
export const MONOPOLY_DEFAULT_TURN_TIMER = 45

/** Fixed bid window per auction turn (seconds). */
export const MONOPOLY_AUCTION_TIMER_SECONDS = 10

/** Auto-dismiss Chance / Community Chest popups (seconds). */
export const MONOPOLY_CARD_MODAL_SECONDS = 5

export const MONOPOLY_PLAYER_STATE_SELECT =
  'id,game_id,player_id,position,cash,in_jail,jail_turns,get_out_of_jail_free,bankrupt,passed_go_once,player_order,created_at'

export const YAHTZEE_SESSION_SELECT =
  'id,game_id,turn_order,current_turn_index,phase,dice,held,rolls_remaining,rolls_this_turn,status_message,winner_player_id,turn_deadline_at,created_at,updated_at'

export const YAHTZEE_PLAYER_SCORES_SELECT = 'id,game_id,player_id,scores,player_order,created_at'

// `draw_pile`/`discard_pile` are deliberately absent: anon/authenticated hold no SELECT on them
// (20261120120000), since the ordered deck deanonymizes every other hand. The generated
// `draw_count`/`discard_count` cover the only thing clients ever used them for — the size.
export const WHOT_SESSION_SELECT =
  'id,game_id,turn_order,current_turn_index,phase,draw_count,discard_count,top_card,required_shape,required_number,pick_two_stack,pick_five_stack,status_message,winner_player_id,finish_order,reshuffle_count,turn_deadline_at,created_at,updated_at'

export const WHOT_PLAYER_HANDS_SELECT = 'id,game_id,player_id,cards,player_order,created_at'

/**
 * Go Fish session — `ocean` (the face-down draw pile) is EXCLUDED. It is server-only state;
 * the client only needs `ocean_count` to render "N cards left" without seeing card order.
 */
export const GOFISH_SESSION_SELECT =
  'id,game_id,turn_order,current_turn_index,phase,ocean_count,event_log,status_message,winner_player_id,finish_order,turn_deadline_at,created_at,updated_at'

/**
 * Go Fish hands — `cards` is redacted per-viewer by the /api/gofish/hands route, so this
 * select is fine to run from the browser: opponents' rows carry public `books` and a
 * `card_count`, and only your own row carries the real cards.
 */
export const GOFISH_PLAYER_HANDS_SELECT = 'id,game_id,player_id,cards,books,player_order,created_at'

// `draw_pile`/`discard_pile` are deliberately absent: anon/authenticated hold no SELECT on them
// (20260815120000), since the ordered deck deanonymizes every other hand. The generated
// `draw_count`/`discard_count` cover the only thing clients ever used them for — the size.
export const CRAZY8_SESSION_SELECT =
  'id,game_id,turn_order,current_turn_index,direction,phase,draw_count,discard_count,top_card,required_suit,pick_two_stack,joker_penalty,status_message,winner_player_id,finish_order,turn_deadline_at,created_at,updated_at'

// Crazy Eights hands are NOT selected from the browser any more — they come from
// /api/crazy-eights/hands, which redacts every hand but the caller's own (lib/hand-redaction.ts).
// The old `…,cards,…` select is deliberately gone so nothing can reintroduce the direct read.

// Two independent sets of removals are folded in here — keep BOTH:
//   * `draw_pile`/`discard_pile` are gone because anon/authenticated hold no SELECT on them
//     (20261003120000): the ordered deck deanonymizes every other hand. `draw_count`/
//     `discard_count` are generated columns covering the only thing clients used them for.
//   * last_play_player_id, pending_wild, color_roulette_player_id, color_roulette_reveals and
//     draw_stack_chain are gone (#1070) because no client reads them, and the server paths that
//     do (processUnoPlay, processUnoDraw, processUnoChoose, …) re-fetch the row themselves with
//     `select('*')` through the service role.
export const UNO_SESSION_SELECT =
  'id,game_id,turn_order,current_turn_index,direction,phase,draw_count,discard_count,top_card,required_color,draw_penalty,draw_penalty_kind,drawn_card_id,last_play_cards,challenge_prev_color,wd4_player_id,uno_pending_player,uno_called,status_message,winner_player_id,finish_order,left_player_ids,team_decider_id,eliminated_player_ids,turn_deadline_at,created_at,updated_at'

/**
 * `uno_sessions` columns that are NOT NULL in the DB.
 *
 * Realtime UPDATE payloads omit unchanged TOAST-ed columns — a partial update that doesn't
 * touch a large array delivers it as `null` (same failure mode as
 * `monopoly_boards.property_owners`, see MONOPOLY_BOARD_NOT_NULL_KEYS). Applying such a row
 * would wipe turn order on screen. Callers use {@link isCompleteUnoSessionRow} to detect that
 * and fall back to a full reload.
 *
 * `draw_pile` / `discard_pile` are deliberately NOT listed: they are revoked from anon, so they
 * never arrive over realtime at all. Gating on them would make this guard permanently false and
 * force a full reload on every single payload. The counts that replace them are small integers
 * that are never TOASTed.
 */
export const UNO_SESSION_NOT_NULL_KEYS = ['turn_order', 'left_player_ids', 'eliminated_player_ids'] as const

/** True when a pushed `uno_sessions` row carries every NOT-NULL column (i.e. is not a
 *  TOAST-truncated partial realtime payload — see {@link UNO_SESSION_NOT_NULL_KEYS}). */
export function isCompleteUnoSessionRow(row: Record<string, unknown>): boolean {
  return UNO_SESSION_NOT_NULL_KEYS.every((key) => row[key] != null)
}

/**
 * The hands of a reload, reconciled with realtime hand rows that landed while the reload's requests were pending. A response is used
 * as is only when its session read was not older than the live one AND no hand row was applied since the reload began (`gen0` is the
 * hand-update generation captured BEFORE the requests): the session read and the hands read are independent requests, so even with
 * EQUAL session versions the hands read can predate a move whose hand rows realtime already applied, and applying it would restore
 * the old hands. Otherwise the response is discarded and the hands are read again, accepted only when neither the live session nor
 * the generation moved during that read (bounded). Resolves null when no trustworthy read exists: the caller keeps what is on screen.
 */
export async function reconcileUnoHands<T>(
  first: T | null,
  opts: {
    stale: boolean
    gen0: number
    gen: () => number
    version: () => string | null | undefined
    read: () => Promise<T | null>
  }
): Promise<T | null> {
  if (!opts.stale && opts.gen() === opts.gen0) return first
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const seen = opts.version()
    const g = opts.gen()
    const res = await opts.read()
    if (!res) return null
    if (opts.version() === seen && opts.gen() === g) return res
  }
  return null
}

/**
 * Recovery for a reload whose hands response {@link reconcileUnoHands} discarded without a trustworthy replacement (it resolved
 * null although the response itself had succeeded). A pass that changes only the session produces no hand event, and a connected
 * active view stops polling, so nothing else would refresh the old hands: schedule ONE delayed reconciling reload (a pending one
 * absorbs further requests) and give up after `max` consecutive tries, so a hands route that keeps failing cannot loop; `reset`
 * (a reconciled apply) restarts the count and `cancel` (unmount) drops the pending reload.
 */
export function createUnoReconcileRetry(reload: () => unknown, delayMs = 2000, max = 5) {
  let timer: ReturnType<typeof setTimeout> | null = null
  let tries = 0
  return {
    schedule() {
      if (timer !== null || tries >= max) return
      tries += 1
      timer = setTimeout(() => {
        timer = null
        void reload()
      }, delayMs)
    },
    reset() {
      tries = 0
    },
    cancel() {
      if (timer !== null) clearTimeout(timer)
      timer = null
    },
  }
}

/**
 * True when `next` is an OLDER version of the session than `prev` (by `updated_at`), so applying it would regress the
 * view. A reload reads the session before its hands request resolves, so a realtime row that landed in between is
 * newer and schedules no reload of its own; every apply path uses this one ordering.
 */
export function isOlderUnoSession(
  next: { updated_at?: string | null } | null | undefined,
  prev: { updated_at?: string | null } | null | undefined
): boolean {
  if (!next?.updated_at || !prev?.updated_at) return false
  // Compare INSTANTS, not text: realtime sends `...:01Z`, PostgREST `...:01.5+00:00`, and an update with zero microseconds omits the
  // fraction, so the strings do not order like the times. The version trigger advances `updated_at` by >= 1 microsecond and
  // `Date.parse` truncates to milliseconds, so the fraction is kept to the microsecond. An unparseable stamp is never "older" (the row is applied).
  const nextUs = unoVersionMicros(next.updated_at)
  const prevUs = unoVersionMicros(prev.updated_at)
  return nextUs !== null && prevUs !== null && nextUs < prevUs
}

/** A timestamptz text as microseconds since the epoch (safe integer until year 2255), or null when it is not one. */
function unoVersionMicros(stamp: string): number | null {
  const m = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}(?::?\d{2})?)?$/.exec(stamp.trim())
  if (!m) return null
  let zone = m[4] ?? 'Z'
  if (zone !== 'Z')
    zone = zone.length === 3 ? `${zone}:00` : zone.length === 5 ? `${zone.slice(0, 3)}:${zone.slice(3)}` : zone
  const sec = Date.parse(`${m[1]}T${m[2]}${zone}`)
  if (!Number.isFinite(sec)) return null
  return sec * 1000 + Number((m[3] ?? '').padEnd(6, '0').slice(0, 6))
}

/**
 * Same TOAST-truncation hazard as {@link UNO_SESSION_NOT_NULL_KEYS}, for Whot.
 *
 * Both columns are `uuid[] NOT NULL` in the schema (`0064_whot.sql`,
 * `20260629120000_whot_finish_order.sql`), so a pushed row carrying either as null/undefined is
 * necessarily a partial realtime payload, never a real state. Applying one blanks the turn rail
 * AND `top_card`, `required_shape`, `phase` and `winner_player_id` with it — and because the
 * apply handler reported success, the reconciling reload is suppressed and nothing re-fetches
 * until the fallback poll.
 *
 * `draw_pile` is deliberately NOT listed, for the same reason as Uno's: it is revoked from anon,
 * so it never arrives over realtime and gating on it would force a reload on every payload.
 */
/**
 * Lived as a module-local const in BOTH RummyPlayerView and RummyHostView, which meant the
 * key list above could drift from the select with nothing to notice. Here, the sync test in
 * supabase-selects.test.ts can hold them together.
 */
/**
 * Crazy Eights is Whot's twin and had the same gap: `turn_order` and `finish_order` are both
 * `uuid[] NOT NULL`, its piles are revoked from anon (`20260815120000`), and its
 * `applySessionRow` replaced state wholesale while reporting success — which suppresses the
 * reconciling reload. Gated here rather than left for later: adding the second line of defence
 * to a game while leaving its first line off is not a defensible place to stop.
 */
export const CRAZY8_SESSION_NOT_NULL_KEYS = ['turn_order', 'finish_order'] as const

/** True when a pushed `crazy_eights_sessions` row is not a TOAST-truncated partial payload. */
export function isCompleteCrazy8SessionRow(row: Record<string, unknown>): boolean {
  return CRAZY8_SESSION_NOT_NULL_KEYS.every((key) => row[key] != null)
}

export const RUMMY_SESSION_SELECT =
  'id,game_id,turn_order,current_turn_index,phase,draw_count,discard_count,top_discard,turn_step,status_message,winner_player_id,winning_melds,reshuffle_count,turn_deadline_at,created_at,updated_at'

export const WHOT_SESSION_NOT_NULL_KEYS = ['turn_order', 'finish_order'] as const

/** True when a pushed `whot_sessions` row carries every NOT-NULL column it should (i.e. is not a
 *  TOAST-truncated partial realtime payload — see {@link WHOT_SESSION_NOT_NULL_KEYS}). */
export function isCompleteWhotSessionRow(row: Record<string, unknown>): boolean {
  return WHOT_SESSION_NOT_NULL_KEYS.every((key) => row[key] != null)
}

/**
 * Same hazard again, for Rummy. `turn_order` is `uuid[] NOT NULL`
 * (`20261104120000_rummy.sql`).
 *
 * `draw_pile` / `discard_pile` are deliberately EXCLUDED, and the reason is worth recording
 * because an earlier revision of this file included them on the opposite argument. A
 * grant-based reading says "they are granted to anon, so they always arrive, so a null proves
 * truncation". That confuses two questions. Grants decide whether a column can EVER appear;
 * TOAST decides whether it appears in THIS payload. The piles are the only TOAST-eligible
 * columns in the table, so an ordinary discard-only move legitimately arrives without them, and
 * gating on them would reject a large share of normal updates.
 *
 * What exclusion costs is narrower than a second earlier version of this comment claimed. It is
 * NOT an egress saving: `RummyPlayerView.applySessionRow` returns `false` unconditionally, so
 * every Rummy move already schedules the reconciling reload (a move writes `rummy_player_hands`
 * too). That argument belongs to Uno, which returns `prev != null` and genuinely skips it. What
 * exclusion buys is the realtime FAST PATH: a turn advance applies immediately instead of
 * waiting out the ~90 ms debounce plus round-trip.
 *
 * The piles are no longer in {@link RUMMY_SESSION_SELECT} — shipping the ordered deck to the
 * browser makes hand redaction bypassable by subtraction, so clients read `draw_count` /
 * `discard_count` instead. They still arrive over realtime, which has no column projection and
 * publishes `rummy_sessions` whole-table, and `RummyBoard` uses a pile length as the fallback
 * behind `draw_count` because whether a STORED GENERATED column reaches postgres_changes is not
 * established here. So carrying them forward with `mergeRealtimeRow` and
 * `RUMMY_SESSION_TOAST_PRONE` still protects something real. Gate on arrival, merge on
 * application; neither alone is sufficient.
 */
export const RUMMY_SESSION_NOT_NULL_KEYS = ['turn_order'] as const

/** True when a pushed `rummy_sessions` row is not a TOAST-truncated partial realtime payload —
 *  see {@link RUMMY_SESSION_NOT_NULL_KEYS}. */
export function isCompleteRummySessionRow(row: Record<string, unknown>): boolean {
  return RUMMY_SESSION_NOT_NULL_KEYS.every((key) => row[key] != null)
}

export const UNO_PLAYER_HANDS_SELECT = 'id,game_id,player_id,cards,player_order,created_at'

export const LUDO_SESSION_SELECT =
  'id,game_id,turn_order,current_turn_index,phase,last_dice,remaining_dice,consecutive_sixes,extra_turn,status_message,winner_player_id,turn_deadline_at,created_at,updated_at'

export const LUDO_PLAYER_STATE_SELECT = 'id,game_id,player_id,color,pieces,player_order,created_at'

export const SNAKE_LADDER_SESSION_SELECT =
  'id,game_id,turn_order,current_turn_index,phase,last_roll,last_from,last_to,last_event,last_player_id,consecutive_sixes,status_message,winner_player_id,turn_deadline_at,created_at,updated_at'

export const SNAKE_LADDER_PLAYER_STATE_SELECT = 'id,game_id,player_id,color,position,player_order,created_at'

// Hand-resolution bookkeeping (dealer_index, honba, riichi_sticks, round_wind, hand_number,
// last_action, hand_result, rule_options, the ura-dora indicators and the claim/ippatsu id
// lists) is deliberately absent: no client reads any of it, and every server path that does
// — processMahjongNextHand, processMahjongRiichi, sanitizeMahjongSession and friends —
// re-fetches the row itself with `select('*')` through the service role. `claim_passes` IS
// kept: mobile reads it directly.
export const MAHJONG_SESSION_SELECT =
  'id,game_id,ruleset,turn_order,current_turn_index,phase,wall,dead_wall,dora_indicators,scores,discard_pile,last_discard,claim_passes,status_message,winner_player_id,winner_player_ids,winning_tile,win_type,score_summary,turn_deadline_at,created_at,updated_at'

export const MAHJONG_PLAYER_STATE_SELECT =
  'id,game_id,player_id,seat,hand,hand_count,last_drawn_tile,flowers,riichi_declared,riichi_discard_index,temporary_furiten,permanent_furiten,melds,discarded,player_order,created_at'

export const TIC_TAC_TOE_SESSION_SELECT =
  'id,game_id,player_x_id,player_o_id,board,board_winners,active_board,current_turn_mark,status,winner_player_id,is_draw,status_message,turn_deadline_at,created_at,updated_at'

export const CHESS_SESSION_SELECT =
  'id,game_id,player_white_id,player_black_id,fen,pgn,current_turn,white_time_ms,black_time_ms,turn_started_at,last_move_from,last_move_to,in_check,status,result_reason,winner_player_id,is_draw,status_message,turn_deadline_at,created_at,updated_at'

export const CHECKERS_SESSION_SELECT =
  'id,game_id,player_red_id,player_black_id,board,current_turn,move_count,position_counts,must_continue_from,red_time_ms,black_time_ms,turn_started_at,last_move_from,last_move_to,status,result_reason,winner_player_id,is_draw,status_message,turn_deadline_at,created_at,updated_at'

export const DRAUGHTS10_SESSION_SELECT =
  'id,game_id,variant,player_red_id,player_black_id,board,current_turn,move_count,position_counts,must_continue_from,must_continue_remaining,huffing_enabled,huffable_squares,red_time_ms,black_time_ms,turn_started_at,last_move_from,last_move_to,status,result_reason,winner_player_id,is_draw,status_message,turn_deadline_at,created_at,updated_at'

export const AYO_SESSION_SELECT =
  'id,game_id,player_a_id,player_b_id,pits,captured_a,captured_b,houses_a,houses_b,match_round,a_row_size,b_row_size,current_turn,a_win_streak,b_win_streak,a_time_ms,b_time_ms,turn_started_at,last_pit,status,result_reason,winner_player_id,is_draw,status_message,turn_deadline_at,created_at,updated_at'

/**
 * NOTE: no `current_word` and no `used_words`. Both are revoked from anon/authenticated by
 * migration 20260807130000 — the word used to ship to every guesser's client and was merely
 * hidden in the UI, and `used_words[last]` IS that word. The describer fetches it from POST
 * /api/describe-it/my-word instead.
 *
 * Every column here except `word_seq` predates the migrations on this branch, so this list is
 * the part that is safe against ANY database version.
 */
export const DESCRIBE_IT_SESSION_SELECT_NO_WORD_SEQ =
  'id,game_id,mode,num_teams,total_rounds,turn_seconds,phase,turn_index,current_round,active_team,describer_player_id,roster,current_clue,current_clues,turn_deadline_at,break_deadline_at,status,status_message,created_at,updated_at'

/**
 * `word_seq` (added by migration 20260807115000) is the public per-word counter that replaced
 * the clients' only legitimate use of the revoked `used_words` array — its length.
 *
 * DEPLOY SKEW: naming a column that does not exist yet makes PostgREST fail the WHOLE select
 * with 42703, which would take out all session state, not just the word. Read the session
 * through `readDescribeItSession()` (src/lib/describe-it-session-read.ts), which falls back to
 * DESCRIBE_IT_SESSION_SELECT_NO_WORD_SEQ on 42703 so a web deploy that lands ahead of the
 * migration degrades instead of bricking the game.
 */
export const DESCRIBE_IT_SESSION_SELECT = `${DESCRIBE_IT_SESSION_SELECT_NO_WORD_SEQ},word_seq`

export const DESCRIBE_IT_PLAYER_SELECT = 'id,game_id,player_id,team,score,created_at'

export const DESCRIBE_IT_WORD_SELECT =
  'id,game_id,turn_index,round,team,describer_player_id,word,clue,status,guesser_player_id,created_at'

export const DESCRIBE_IT_GUESS_SELECT = 'id,game_id,turn_index,player_id,team,text,correct,points,created_at'

export const WORD_RUSH_SESSION_SELECT =
  'id,game_id,mode,prompt_mode,difficulty,min_word_length,num_teams,total_rounds,turn_seconds,phase,turn_index,current_round,active_team,prompt_setter_player_id,roster,start_letter,end_letter,prompt_index,used_pairs,turn_deadline_at,intermission_deadline_at,status,status_message,created_at,updated_at'

export const WORD_RUSH_PLAYER_SELECT = 'id,game_id,player_id,team,score,created_at'

export const WORD_RUSH_ANSWER_SELECT =
  'id,game_id,turn_index,round,team,team_turn_index,prompt_index,start_letter,end_letter,player_id,text,correct,created_at'

export const SCRABBLE_SESSION_SELECT =
  'id,game_id,turn_order,current_turn_index,board,bag,phase,consecutive_passes,last_move,winner_player_id,is_tie,status_message,turn_deadline_at,clock_mode,turn_started_at,created_at,updated_at'

export const SCRABBLE_PLAYER_STATE_SELECT =
  'id,game_id,player_id,rack,score,player_order,clock_ms_remaining,timed_out,created_at'

export const BINGO_CALLED_NUMBER_SELECT = 'id,game_id,number,called_at'

export const BINGO_CLAIM_SELECT = 'id,game_id,player_id,pattern,status,created_at'

export const BINGO_CARD_SELECT = 'id,game_id,player_id,cells,marked_indices,created_at'

export const TRIVIA_ANSWER_SELECT =
  'id,game_id,round_id,player_id,choice_index,is_correct,answered_at,response_ms,points'

// `lie_index` is deliberately absent: it is revoked from the anon role (a bulk read of this
// table handed over every player's lie). This roster read only needs to know WHO submitted;
// the caller's own row, with its lie, comes from POST /api/two-truths/my-statement.
export const TTL_STATEMENT_SELECT = 'id,game_id,player_id,statement_a,statement_b,statement_c,created_at,updated_at'

// PROGRESS ONLY — `guessed_index`, `is_correct` and `points` are deliberately absent: they are
// revoked from the anon role, because a round only ends once everyone has guessed, so those
// columns handed the lie to every player who had not answered yet. What survives is who has
// guessed (the lock-in UI + realtime). Post-reveal results come from `ttl_metadata.guesses`;
// the caller's own in-flight guess comes from POST /api/two-truths/my-guesses.
export const TTL_GUESS_PROGRESS_SELECT = 'id,game_id,round_id,player_id,guessed_at'

export const QUIPLASH_SESSION_SELECT =
  'id,game_id,phase,battle_index,active_battle_id,turn_deadline_at,created_at,updated_at'

export const QUIPLASH_ANSWER_SELECT = 'id,game_id,round_id,player_id,text,is_bye,submitted_at'

export const QUIPLASH_BATTLE_SELECT =
  'id,game_id,round_id,battle_number,answer_a_id,answer_b_id,winner_answer_id,points_awarded,status,started_at,ended_at'

export const QUIPLASH_VOTE_SELECT = 'id,game_id,battle_id,round_id,player_id,chosen_answer_id,voted_at'

export const QUICK_DRAW_SESSION_SELECT = 'id,game_id,phase,drawing_index,turn_deadline_at,created_at,updated_at'

export const QUICK_DRAW_ASSIGNMENT_SELECT = 'id,game_id,round_id,player_id,prompt,created_at'

export const QUICK_DRAW_DRAWING_SELECT = 'id,game_id,round_id,player_id,stroke_data,submitted_at'

export const QUICK_DRAW_TITLE_SELECT = 'id,game_id,drawing_id,player_id,text,is_real,submitted_at'

export const QUICK_DRAW_VOTE_SELECT = 'id,game_id,drawing_id,player_id,chosen_title_id,voted_at'

/**
 * NOTE: no `current_word` and no `used_words`. The secret prompt is revoked from
 * anon/authenticated by migration 20260807140000 — it used to ship to every guesser's client
 * (twice: as `current_word`, and as the last entry of `used_words`) and was merely hidden in the
 * UI. The drawer fetches it from POST /api/quick-draw/my-word instead, and `word_seq` is the
 * public per-word counter clients use to know it rotated.
 */
export const QUICK_DRAW_GUESS_SESSION_SELECT =
  'id,game_id,mode,num_teams,total_rounds,turn_seconds,roster,phase,turn_index,current_round,active_team,drawer_player_id,current_stroke_data,word_seq,turn_deadline_at,break_deadline_at,status,status_message,created_at,updated_at'

export const QUICK_DRAW_GUESS_PLAYER_SELECT = 'id,game_id,player_id,team,score,created_at'

export const QUICK_DRAW_GUESS_WORD_SELECT =
  'id,game_id,turn_index,round,team,drawer_player_id,word,status,guesser_player_id,created_at'

export const QUICK_DRAW_GUESS_GUESS_SELECT = 'id,game_id,turn_index,player_id,team,text,correct,points,created_at'

export const NPAT_ANSWER_SELECT =
  'id,game_id,round_id,player_id,name,animal,place,thing,food,submitted_at,score_name,score_animal,score_place,score_thing,score_food'

export const NPAT_MARK_SELECT =
  'id,game_id,round_id,marker_player_id,target_player_id,valid_name,valid_animal,valid_place,valid_thing,valid_food,marked_at'

export const LANDMINE_ANSWER_SELECT =
  'id,game_id,round_id,player_id,answer,submitted_at,points,outcome,mine_hit,is_original'

export const LANDMINE_MARK_SELECT = 'id,game_id,round_id,marker_player_id,target_player_id,valid,marked_at'

export const WST_QUOTE_POOL_SELECT =
  'id,game_id,player_id,quote_text,options,correct_index,author_participant_id,created_at,updated_at'

export const PLAYER_QUESTION_SELECT = 'id,player_id,question_type,option_a,option_b,question_text'

export const MEMORY_MATCH_SUBMISSION_SELECT =
  'id,game_id,round_id,player_id,pair_index,is_match,streak_at_time,streak_bonus,points_after,submitted_at'

export const MEMORY_MATCH_PROGRESS_SELECT =
  'id,game_id,round_id,player_id,pairs_matched,wrong_attempts,finished,finish_rank,finished_at,created_at,updated_at'

export const TROLL_RUN_SESSION_SELECT =
  'id,game_id,phase,current_round,total_rounds,current_world,levels_per_round,round_time_limit,round_started_at,turn_deadline_at,level_order,created_at,updated_at'

export const TROLL_RUN_PLAYER_STATE_SELECT =
  'id,game_id,player_id,current_round,current_level_index,deaths,levels_cleared,total_time_ms,round_score,total_score,finish_position,round_finished,created_at,updated_at'

export const TROLL_RUN_EVENT_SELECT = 'id,game_id,player_id,round,level_id,level_name,event_type,time_ms,created_at'

/**
 * Wordle Room per-player progress — the anon-readable, realtime half of the game. The secrets
 * live in sibling tables that have NO policies and no anon grants at all
 * (`wordle_room_solutions.words`, `wordle_room_guesses.state`), so nothing here needs redacting;
 * this constant exists to name the columns rather than ship whatever the row grows next.
 */
export const WORDLE_ROOM_PROGRESS_SELECT =
  'id,game_id,round_id,player_id,word_index,current_word_guesses,words_solved,total_guesses,total_time_ms,finished,finished_at,created_at,updated_at'

/**
 * Codewords seat assignments. `role` is what makes someone a spymaster and is read by the board,
 * so it stays for now — but naming the columns is what lets the codewords redaction PR drop it
 * from the client without hunting `select('*')` call sites.
 */
export const CODEWORDS_PLAYER_ROLE_SELECT = 'id,game_id,player_id,team,role,created_at'

/** Codewords guesses — all public once made; the board key lives in `codewords_boards.key`. */
export const CODEWORDS_GUESS_SELECT =
  'id,game_id,board_id,player_id,cell_index,word,cell_type,clue_word,clue_number,team,created_at'

/** Anonymous-room bans. */
export const ANONYMOUS_ROOM_BAN_SELECT = 'id,game_id,player_id,banned_until,created_at'
