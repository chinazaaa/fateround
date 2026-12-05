import { isUnoGame } from '@/lib/game-types'

/**
 * The ONE place that decides whether a game's owed post-finish bookkeeping may ever be given up on.
 *
 * UNO's Play Again deletes the round's hands and session, which room points and round facts read, so dropping
 * the marker at the attempt cap would silently lose them: every runner of UNO bookkeeping (the finishing request,
 * the Play Again gate, the cron sweep) passes `{ keepOwed: keepFinishBookkeepingOwed(gameType) }` to
 * `recoverFinishBookkeeping`. Other games keep the capped behaviour.
 */
export function keepFinishBookkeepingOwed(gameType: string | null | undefined): boolean {
  return isUnoGame(gameType ?? undefined)
}
