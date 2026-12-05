import type { SupabaseClient } from '@supabase/supabase-js'

/**
 * Serialises `POST /api/games/[code]/start`.
 *
 * The route checks `status = 'waiting'` and then, many awaits later, writes the session
 * (rounds, hands, boards, ...) and flips the game to `active`. Two overlapping start requests
 * (a host double-tap, a client retry after a slow response) both pass that check, so every
 * game that seeds its rounds with a plain insert ended up with the rounds twice (Trivia 10
 * rounds became 30, two rounds "active" at once), and the rest returned a 500 to the loser.
 *
 * A start therefore first CLAIMS the lobby with one conditional UPDATE on the games row:
 * `start_claimed_at` must be null (or older than the TTL, so a crashed start can never wedge a
 * lobby). Postgres row-locks the UPDATE, so exactly one overlapping request gets a row back, and
 * it stamps a random owner token in `start_claimed_by`.
 *
 * A claim that merely EXPIRES is not enough, though: a start that is slow (not dead) would lose
 * its claim to a second start and then still seed. So the owner stays an owner only for as long
 * as the database says so:
 *  - a heartbeat keeps `start_claimed_at` fresh while the start runs, so a slow start is never
 *    mistaken for an abandoned one;
 *  - every seeding write (insert / upsert) first re-reads the claim and aborts with
 *    {@link StartClaimLostError} if another start took over;
 *  - the flip to `active` is itself conditional on `start_claimed_by = token` (one atomic UPDATE),
 *    so a start that lost its claim can never activate the game.
 * The claim is released when the attempt ends, whatever the outcome: on failure the host can
 * start again straight away, on success the game is `active` and the claim has no further job.
 *
 * Residual window: the pre-write ownership read and the insert are two round trips, so a start
 * that is frozen (not slow) exactly between them for longer than the TTL could still seed.
 * The activation fence above still stops it from flipping the game.
 */

/** A start that has not refreshed its claim by now is presumed dead and may be taken over. */
export const START_CLAIM_TTL_MS = 60_000
/** How often a running start refreshes its claim. */
export const START_CLAIM_HEARTBEAT_MS = START_CLAIM_TTL_MS / 4

export type StartClaim = { ok: true; token: string | null } | { ok: false }

/** Thrown when a start discovers that another start took over its claim. */
export class StartClaimLostError extends Error {
  constructor() {
    super('game start claim lost')
    this.name = 'StartClaimLostError'
  }
}

/**
 * Try to claim the start of a waiting game.
 *
 * Fails OPEN on a database error: the claim is a guard against a race, so being unable to take
 * it (for example while the column has not been migrated yet) must not stop a host starting.
 */
export async function claimGameStart(supabase: SupabaseClient, gameId: string): Promise<StartClaim> {
  const token = crypto.randomUUID()
  const staleBefore = new Date(Date.now() - START_CLAIM_TTL_MS).toISOString()
  const { data, error } = await supabase
    .from('games')
    .update({ start_claimed_at: new Date().toISOString(), start_claimed_by: token })
    .eq('id', gameId)
    .eq('status', 'waiting')
    .or(`start_claimed_at.is.null,start_claimed_at.lt.${staleBefore}`)
    .select('id')
  if (error) {
    console.error(`game start claim failed for ${gameId}; starting unguarded`, error.message)
    return { ok: true, token: null }
  }
  if (!data || data.length === 0) return { ok: false }
  return { ok: true, token }
}

/** Release a claim taken by {@link claimGameStart}. Best effort; a stuck claim expires on its own. */
export async function releaseGameStart(supabase: SupabaseClient, gameId: string, token: string | null) {
  if (!token) return
  const { error } = await supabase
    .from('games')
    .update({ start_claimed_at: null, start_claimed_by: null })
    .eq('id', gameId)
    .eq('start_claimed_by', token)
  if (error) console.error(`game start claim release failed for ${gameId}`, error.message)
}

export type StartFence = {
  /** The client to run the start with: its seeding writes and activation are fenced by the claim. */
  client: SupabaseClient
  /** Stop the heartbeat. Call when the start ends. */
  stop: () => void
}

type Thenable = { then: (onFulfilled?: (v: unknown) => unknown, onRejected?: (e: unknown) => unknown) => unknown }
const isThenable = (v: unknown): v is Thenable =>
  typeof v === 'object' && v !== null && typeof (v as { then?: unknown }).then === 'function'

/**
 * Hold a claim for the duration of a start: refresh it on a timer and return a client that
 * refuses to seed or activate once the claim is gone (see the file header).
 */
export function fenceGameStart(supabase: SupabaseClient, gameId: string, token: string): StartFence {
  let lost = false

  const timer = setInterval(async () => {
    try {
      const { data, error } = await supabase
        .from('games')
        .update({ start_claimed_at: new Date().toISOString() })
        .eq('id', gameId)
        .eq('start_claimed_by', token)
        .select('id')
      if (!error && (!data || data.length === 0)) lost = true
    } catch (e) {
      console.error(`game start heartbeat failed for ${gameId}`, e)
    }
  }, START_CLAIM_HEARTBEAT_MS)
  timer.unref?.()

  /** Re-read the claim under the database's say-so. Fails open on a read error, like the claim. */
  async function assertOwned() {
    if (lost) throw new StartClaimLostError()
    const { data, error } = await supabase
      .from('games')
      .select('id')
      .eq('id', gameId)
      .eq('start_claimed_by', token)
      .maybeSingle()
    if (error) {
      console.error(`game start claim check failed for ${gameId}; continuing`, error.message)
      return
    }
    if (!data) {
      lost = true
      throw new StartClaimLostError()
    }
  }

  function wrap(builder: object, table: string, state = { write: false, flip: false }): object {
    const proxy: object = new Proxy(builder, {
      get(target, prop) {
        const value = Reflect.get(target, prop)
        if (typeof value !== 'function') return value
        if (prop === 'then') {
          return (onFulfilled?: (v: unknown) => unknown, onRejected?: (e: unknown) => unknown) =>
            (async () => {
              if (state.write) await assertOwned()
              const result = (await target) as { data?: unknown } | null
              // The activation is one conditional UPDATE: no row back means another start owns the game.
              if (state.flip && result && Array.isArray(result.data) && result.data.length === 0) {
                lost = true
                throw new StartClaimLostError()
              }
              return result
            })().then(onFulfilled, onRejected)
        }
        return (...args: unknown[]) => {
          let next: unknown
          if (prop === 'insert' || prop === 'upsert') {
            state.write = true
            next = value.apply(target, args)
          } else if (
            prop === 'update' &&
            table === 'games' &&
            (args[0] as { status?: unknown } | undefined)?.status === 'active'
          ) {
            state.flip = true
            next = (value.apply(target, args) as { eq: (c: string, v: string) => { select: (c: string) => unknown } })
              .eq('start_claimed_by', token)
              .select('id')
          } else {
            next = value.apply(target, args)
          }
          if (next === target) return proxy
          return isThenable(next) && typeof next === 'object' ? wrap(next as object, table, state) : next
        }
      },
    })
    return proxy
  }

  const client = new Proxy(supabase, {
    get(target, prop) {
      const value = Reflect.get(target, prop)
      if (prop === 'from' && typeof value === 'function') {
        return (table: string) => wrap(value.call(target, table) as object, table)
      }
      return typeof value === 'function' ? value.bind(target) : value
    },
  })

  return { client, stop: () => clearInterval(timer) }
}
