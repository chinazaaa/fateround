export const GAME_SELECT =
  'id,title,content_label,game_type,status,current_round_number,timer_seconds,max_players,allow_viewers,allow_late_players,is_public,anonymous,theme,replay_pending,pending_host_player_id,host_player_id,tournament_id,ayo_variant,participant_mode,pair_vote_mode,player_questions_enabled,player_questions_order,custom_questions,custom_slots,gender_based,ludo_variant,rounds_count,question_source,wst_quote_source,trivia_category,created_at,finished_at,result_reason,describe_it_num_teams,describe_it_mode,crazy8_action_cards,crazy8_jokers,crazy8_pick2_stacking,whot_pick3_enabled,whot_cards_enabled,whot_number_calls_enabled,whot_pick2_stacking,uno_wd4_challenge,uno_uno_penalty,uno_wd4_challenge_penalty,uno_zero_seven,uno_stacking,uno_multi_play,uno_multi_play_mode,uno_team_mode,uno_jump_in,uno_mode,uno_no_mercy_win,uno_series_scoring,uno_series_target,uno_series_scores,uno_series_winner_id,word_rush_mode,word_rush_num_teams,word_rush_prompt_mode,word_rush_difficulty,session_started_at,game_duration_seconds,anonymous_messages_trimmed_at,chess_board_theme,chess_piece_set,scrabble_dictionary_id,scrabble_clock_mode,scrabble_clock_seconds,operative_timer_seconds,codewords_player_picks,codewords_late_join,codewords_randomize_teams,mafia_doctor_enabled,mafia_detective_enabled,mafia_anonymous_votes,monopoly_double_go_salary,monopoly_forced_auctions,monopoly_auction_timer_seconds,monopoly_no_rent_in_jail,monopoly_estate_dividend,monopoly_board_size,monopoly_loans_enabled,monopoly_loan_interest,monopoly_loan_term_rounds,quick_draw_variant,quick_draw_play_mode,quick_draw_num_teams,mahjong_ruleset,mahjong_rule_options,bingo_call_mode,bingo_call_interval_seconds,crossword_theme,crossword_difficulty,word_search_theme,word_search_difficulty,word_scramble_theme,word_scramble_difficulty,landmine_mode,landmine_mine_count,landmine_originality_bonus,landmine_mine_source,landmine_elim_seconds,landmine_review,landmine_review_seconds,checkers_nigeria_street_rules,last_activity_at,host_idle_warning_sent_at,scheduled_at,opened_at,edition_slug'

export const PLAYER_SELECT =
  'id,game_id,name,gender,joined_at,spectator,is_eliminated,lives_remaining,eliminated_at,monopoly_token,participant_id,is_bot'

export const PARTICIPANT_SELECT =
  'id,game_id,name,gender,photo_url,description,display_order,in_mlt_poll,submitted_by_player_id'

export const ROUND_SELECT =
  'id,game_id,round_number,participant_ids,wyr_option_a,wyr_option_b,mlt_question,submitter_player_id,quote_text,quote_author_participant_id,status,started_at,ended_at,anime_metadata,trivia_metadata,memory_match_metadata,sudoku_metadata,ttl_metadata,quiplash_metadata,word_hunt_metadata,npat_metadata,crossword_metadata,word_search_metadata,word_scramble_metadata,landmine_metadata'

export const VOTE_SELECT =
  'id,player_id,round_id,game_id,kiss_participant_id,marry_participant_id,kill_participant_id,pair_assignments,wyr_choice,target_player_id,target_participant_id,anime_choice,picked_number,response_ms,points,created_at'

export const YAHTZEE_SESSION_SELECT =
  'id,game_id,turn_order,current_turn_index,phase,dice,held,rolls_remaining,rolls_this_turn,status_message,winner_player_id,turn_deadline_at'

export const YAHTZEE_PLAYER_SCORES_SELECT = 'id,game_id,player_id,scores,player_order'

export const LUDO_SESSION_SELECT =
  'id,game_id,turn_order,current_turn_index,phase,last_dice,remaining_dice,consecutive_sixes,extra_turn,status_message,winner_player_id,turn_deadline_at'

export const LUDO_PLAYER_STATE_SELECT = 'id,game_id,player_id,color,pieces,player_order'

export const SNAKE_LADDER_SESSION_SELECT =
  'id,game_id,turn_order,current_turn_index,phase,last_roll,last_from,last_to,last_event,last_player_id,consecutive_sixes,status_message,winner_player_id,turn_deadline_at'

export const SNAKE_LADDER_PLAYER_STATE_SELECT = 'id,game_id,player_id,color,position,player_order'

export const MEMORY_MATCH_SUBMISSION_SELECT =
  'id,game_id,round_id,player_id,pair_index,is_match,streak_at_time,streak_bonus,points_after,submitted_at'

export const MEMORY_MATCH_PROGRESS_SELECT =
  'id,game_id,round_id,player_id,pairs_matched,wrong_attempts,finished,finish_rank'

export const SUDOKU_SUBMISSION_SELECT =
  'id,game_id,round_id,player_id,cell_row,cell_col,submitted_value,is_correct,points_awarded,submitted_at'

export const CROSSWORD_SUBMISSION_SELECT =
  'id,game_id,round_id,player_id,cell_row,cell_col,submitted_letter,is_correct,via_hint,submitted_at'

export const WORD_SEARCH_FOUND_SELECT =
  'id,game_id,round_id,player_id,word,start_row,start_col,end_row,end_col,via_hint,found_at'

export const WORD_GROUPING_SUBMISSION_SELECT =
  'id,game_id,round_id,player_id,group_index,difficulty,guess_words,is_correct,mistakes_at_time,submitted_at'

export const WORD_SCRAMBLE_SOLVE_SELECT = 'id,game_id,round_id,player_id,scramble_index,word,via_hint,solved_at'
export const WORD_SCRAMBLE_HINT_SELECT = 'player_id,scramble_index,letters'

export const TIC_TAC_TOE_SESSION_SELECT =
  'id,game_id,player_x_id,player_o_id,board,board_winners,active_board,current_turn_mark,status,winner_player_id,is_draw,status_message,turn_deadline_at'

export const CHECKERS_SESSION_SELECT =
  'id,game_id,player_red_id,player_black_id,board,current_turn,must_continue_from,red_time_ms,black_time_ms,turn_started_at,last_move_from,last_move_to,status,result_reason,winner_player_id,is_draw,status_message'

export const DRAUGHTS10_SESSION_SELECT =
  'id,game_id,variant,player_red_id,player_black_id,board,current_turn,must_continue_from,must_continue_remaining,huffing_enabled,huffable_squares,red_time_ms,black_time_ms,turn_started_at,last_move_from,last_move_to,status,result_reason,winner_player_id,is_draw,status_message'

export const CHESS_SESSION_SELECT =
  'id,game_id,player_white_id,player_black_id,fen,pgn,current_turn,white_time_ms,black_time_ms,turn_started_at,last_move_from,last_move_to,in_check,status,result_reason,winner_player_id,is_draw,status_message,turn_deadline_at,created_at,updated_at'

export const SCRABBLE_SESSION_SELECT =
  'id,game_id,turn_order,current_turn_index,board,bag,phase,consecutive_passes,last_move,winner_player_id,is_tie,status_message,turn_deadline_at,clock_mode,turn_started_at,created_at,updated_at'

export const SCRABBLE_PLAYER_STATE_SELECT =
  'id,game_id,player_id,rack,score,player_order,clock_ms_remaining,timed_out,created_at'

export const AYO_SESSION_SELECT =
  'id,game_id,player_a_id,player_b_id,pits,captured_a,captured_b,houses_a,houses_b,match_round,a_row_size,b_row_size,current_turn,a_win_streak,b_win_streak,a_time_ms,b_time_ms,turn_started_at,last_pit,status,result_reason,winner_player_id,is_draw,status_message,turn_deadline_at'

export const BINGO_CARD_SELECT = 'id,game_id,player_id,cells,marked_indices'
export const BINGO_CALLED_NUMBER_SELECT = 'id,game_id,number,called_at'
export const BINGO_CLAIM_SELECT = 'id,game_id,player_id,pattern,status,created_at'
export const TRIVIA_ANSWER_SELECT = 'id,game_id,round_id,player_id,choice_index,is_correct,response_ms,points'

// `draw_pile`/`discard_pile` are deliberately absent: anon/authenticated hold no SELECT on them
// (20260815120000), since the ordered deck deanonymizes every other hand. The generated
// `draw_count`/`discard_count` cover the only thing clients ever used them for — the size.
export const CRAZY8_SESSION_SELECT =
  'id,game_id,turn_order,current_turn_index,direction,phase,draw_count,discard_count,top_card,required_suit,pick_two_stack,joker_penalty,status_message,winner_player_id,finish_order,turn_deadline_at,created_at,updated_at'

// Crazy Eights hands come from /api/crazy-eights/hands (redacted server-side), never from a
// direct table select — the old `…,cards,…` select is gone so it can't be reintroduced.

// `draw_pile`/`discard_pile` are deliberately absent: anon/authenticated hold no SELECT on them
// (20261120120000), since the ordered deck deanonymizes every other hand. The generated
// `draw_count`/`discard_count` cover the only thing clients ever used them for — the size.
export const WHOT_SESSION_SELECT =
  'id,game_id,turn_order,current_turn_index,phase,draw_count,discard_count,top_card,required_shape,required_number,pick_two_stack,pick_five_stack,status_message,winner_player_id,finish_order,reshuffle_count,turn_deadline_at,created_at,updated_at'

export const WHOT_PLAYER_HANDS_SELECT = 'id,game_id,player_id,cards,player_order'

// Both sets of removals — the anon-revoked piles and the unread bookkeeping columns.
// See the note on the web copy in src/lib/supabase-selects.ts.
export const UNO_SESSION_SELECT =
  'id,game_id,turn_order,current_turn_index,direction,phase,draw_count,discard_count,top_card,required_color,draw_penalty,draw_penalty_kind,drawn_card_id,last_play_cards,challenge_prev_color,wd4_player_id,uno_pending_player,uno_called,status_message,winner_player_id,finish_order,left_player_ids,team_decider_id,eliminated_player_ids,turn_deadline_at,created_at,updated_at'

export const UNO_PLAYER_HANDS_SELECT = 'id,game_id,player_id,cards,player_order,created_at'

// Realtime UPDATE payloads omit unchanged TOAST-ed columns — once the draw/discard piles
// grow, an update that touches only e.g. current_turn_index delivers those piles as null.
// Applying that would wipe the board and every card would look unplayable. Callers check
// isCompleteUnoSessionRow before merging; a false result falls back to the reload path.
// draw_pile/discard_pile are deliberately absent: anon no longer holds SELECT on them, so a
// realtime payload never carries them and requiring them here would make isCompleteUnoSessionRow
// return false for EVERY row — rejecting every delta and forcing a full reload each time.
// Mirrors src/lib/supabase-selects.ts.
export const UNO_SESSION_NOT_NULL_KEYS = ['turn_order', 'left_player_ids', 'eliminated_player_ids'] as const

/**
 * Whot and Crazy Eights carry the same hazard Uno documents below, and mobile is the WORSE
 * place for it: these views pass no `activePollMs` to `useGameTableSync`, so there is no
 * fallback poll during active play. On web a truncated row self-corrects at the next poll; here
 * the wrong state persists until some unrelated event reconciles it.
 *
 * And the damage is not only a blank rail. `setSession(next)` replaces the whole object, so a
 * truncated payload also drops `phase` — which makes `canDraw` false and silently leaves the
 * player unable to act, with `return true` suppressing the reload that would fix it.
 *
 * Both columns are `uuid[] NOT NULL`. Piles are excluded from both lists because they are
 * revoked from anon and never arrive, exactly as for Uno.
 */
export const WHOT_SESSION_NOT_NULL_KEYS = ['turn_order', 'finish_order'] as const

export function isCompleteWhotSessionRow(row: Record<string, unknown>): boolean {
  return WHOT_SESSION_NOT_NULL_KEYS.every((key) => row[key] != null)
}

export const CRAZY8_SESSION_NOT_NULL_KEYS = ['turn_order', 'finish_order'] as const

export function isCompleteCrazy8SessionRow(row: Record<string, unknown>): boolean {
  return CRAZY8_SESSION_NOT_NULL_KEYS.every((key) => row[key] != null)
}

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
 * A delayed re-read for a hands read that could not be reconciled (the recovery read failed): the view keeps the hand on screen and
 * nothing else would read again (active UNO has no reconciliation poll). `schedule` arms ONE timer (a second call while one is armed
 * is a no-op); when it fires it calls `reload`, whose own failure schedules the next attempt. `cancel` clears it (unmount).
 */
export function createUnoHandsRetry(reload: () => void, delayMs: number): { schedule: () => void; cancel: () => void } {
  let timer: ReturnType<typeof setTimeout> | null = null
  return {
    schedule: () => {
      if (timer !== null) return
      timer = setTimeout(() => {
        timer = null
        reload()
      }, delayMs)
    },
    cancel: () => {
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

/**
 * NOTE: no `current_word` and no `used_words`. Both are revoked from anon/authenticated by
 * migration 20260807130000 — the word used to ship to every guesser's device and was merely
 * hidden in the UI, and `used_words[last]` IS that word. The describer fetches it from POST
 * /api/describe-it/my-word instead.
 *
 * Every column here except `word_seq` predates the migrations on this branch, so this list is
 * the part that is safe against ANY database version. That matters far more on mobile than on
 * web: a shipped binary cannot be rolled forward with the deploy (see
 * apps/mobile/lib/describe-it-session-read.ts).
 */
export const DESCRIBE_IT_SESSION_SELECT_NO_WORD_SEQ =
  'id,game_id,mode,num_teams,total_rounds,turn_seconds,phase,turn_index,current_round,active_team,describer_player_id,roster,current_clue,current_clues,turn_deadline_at,break_deadline_at,status,status_message'

/**
 * `word_seq` (added by migration 20260807115000) is the public per-word counter that replaced
 * the clients' only legitimate use of the revoked `used_words` array — its length.
 *
 * DEPLOY SKEW: naming a column that does not exist yet makes PostgREST fail the WHOLE select
 * with 42703. Read the session through `readDescribeItSession()`, which falls back to
 * DESCRIBE_IT_SESSION_SELECT_NO_WORD_SEQ on 42703.
 */
export const DESCRIBE_IT_SESSION_SELECT = `${DESCRIBE_IT_SESSION_SELECT_NO_WORD_SEQ},word_seq`

export const DESCRIBE_IT_PLAYER_SELECT = 'id,game_id,player_id,team,score,created_at'

export const DESCRIBE_IT_WORD_SELECT =
  'id,game_id,turn_index,round,team,describer_player_id,word,clue,status,guesser_player_id,created_at'

export const DESCRIBE_IT_GUESS_SELECT = 'id,game_id,turn_index,player_id,team,text,correct,points,created_at'

export const QUIPLASH_SESSION_SELECT =
  'id,game_id,phase,battle_index,active_battle_id,turn_deadline_at,created_at,updated_at'

export const QUIPLASH_ANSWER_SELECT = 'id,game_id,round_id,player_id,text,is_bye,submitted_at'

export const QUIPLASH_BATTLE_SELECT =
  'id,game_id,round_id,battle_number,answer_a_id,answer_b_id,winner_answer_id,points_awarded,status,started_at,ended_at'

export const QUIPLASH_VOTE_SELECT = 'id,game_id,battle_id,round_id,player_id,chosen_answer_id,voted_at'

export const WORD_RUSH_SESSION_SELECT =
  'id,game_id,mode,prompt_mode,difficulty,min_word_length,num_teams,total_rounds,turn_seconds,phase,turn_index,current_round,active_team,prompt_setter_player_id,roster,start_letter,end_letter,prompt_index,used_pairs,turn_deadline_at,intermission_deadline_at,status,status_message,created_at,updated_at'

export const WORD_RUSH_PLAYER_SELECT = 'id,game_id,player_id,team,score,created_at'

export const WORD_RUSH_ANSWER_SELECT =
  'id,game_id,turn_index,round,team,team_turn_index,prompt_index,start_letter,end_letter,player_id,text,correct,created_at'

export const WORD_HUNT_SUBMISSION_SELECT = 'id,game_id,round_id,player_id,word,path,points_awarded,submitted_at'

export const NPAT_ANSWER_SELECT =
  'id,game_id,round_id,player_id,name,animal,place,thing,food,submitted_at,score_name,score_animal,score_place,score_thing,score_food'

export const NPAT_MARK_SELECT =
  'id,game_id,round_id,marker_player_id,target_player_id,valid_name,valid_animal,valid_place,valid_thing,valid_food,marked_at'

export const LANDMINE_ANSWER_SELECT =
  'id,game_id,round_id,player_id,answer,submitted_at,points,outcome,mine_hit,is_original'

export const LANDMINE_MARK_SELECT = 'id,game_id,round_id,marker_player_id,target_player_id,valid,marked_at'

// The Codewords board is fetched via the server route (postCodewordsBoard), not a direct
// select — `codewords_boards.key` is no longer anon-selectable (audit finding H2), so there is
// no board SELECT constant here on purpose. The route returns the full board object.

export const CODEWORDS_PLAYER_ROLE_SELECT = 'id,game_id,player_id,team,role,created_at'

export const HOT_SEAT_SUBMISSIONS_SELECT = 'id,game_id,round_id,player_id,text,submission_type,created_at'

export const CODEWORDS_GUESS_SELECT =
  'id,game_id,board_id,player_id,cell_index,word,cell_type,clue_word,clue_number,team,created_at'

export const CODEWORDS_MESSAGE_SELECT = 'id,game_id,player_id,team,text,created_at'

export const MONOPOLY_BOARD_SELECT =
  'id,game_id,board_size,turn_order,current_turn_index,phase,last_dice,consecutive_doubles,property_owners,property_buildings,mortgaged_properties,houses_in_bank,hotels_in_bank,auction_state,pending_trade,pending_debt,pending_space,status_message,last_card_event,last_rent_event,last_cash_event,last_trade_event,loans,turn_deadline_at,winner_player_id,created_at,updated_at'

export const MONOPOLY_PLAYER_STATE_SELECT =
  'id,game_id,player_id,position,cash,in_jail,jail_turns,get_out_of_jail_free,bankrupt,passed_go_once,player_order,created_at'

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

export const QUICK_DRAW_SESSION_SELECT = 'id,game_id,phase,drawing_index,turn_deadline_at,created_at,updated_at'

export const QUICK_DRAW_ASSIGNMENT_SELECT = 'id,game_id,round_id,player_id,prompt,created_at'

export const QUICK_DRAW_DRAWING_SELECT = 'id,game_id,round_id,player_id,stroke_data,submitted_at'

export const QUICK_DRAW_TITLE_SELECT = 'id,game_id,drawing_id,player_id,text,is_real,submitted_at'

export const QUICK_DRAW_VOTE_SELECT = 'id,game_id,drawing_id,player_id,chosen_title_id,voted_at'

export const ANONYMOUS_MESSAGE_SELECT =
  'id,game_id,player_id,text,created_at,reply_to_id,reply_to_text,message_type,media_url'

export const ANONYMOUS_ROOM_BAN_SELECT = 'id,game_id,player_id,banned_until,created_at'

export const TROLL_RUN_SESSION_SELECT =
  'id,game_id,phase,current_round,total_rounds,current_world,levels_per_round,round_time_limit,round_started_at,turn_deadline_at,level_order,created_at,updated_at'

export const TROLL_RUN_PLAYER_STATE_SELECT =
  'id,game_id,player_id,current_round,current_level_index,deaths,levels_cleared,total_time_ms,round_score,total_score,finish_position,round_finished,created_at,updated_at'

export const TROLL_RUN_EVENT_SELECT = 'id,game_id,player_id,round,level_id,level_name,event_type,time_ms,created_at'

// Mirrors src/lib/supabase-selects.ts — keep the column lists identical.

export const CONFESSION_SELECT = 'id,game_id,round_id,text,created_at'

export const WST_QUOTE_POOL_SELECT =
  'id,game_id,player_id,quote_text,options,correct_index,author_participant_id,created_at,updated_at'

export const WORDLE_ROOM_PROGRESS_SELECT =
  'id,game_id,round_id,player_id,word_index,current_word_guesses,words_solved,total_guesses,total_time_ms,finished,finished_at,created_at,updated_at'
