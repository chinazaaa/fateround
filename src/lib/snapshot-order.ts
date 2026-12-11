type SnapshotRow = { session_number?: number | null; snapshot_data?: unknown }

function startedAt(row: SnapshotRow): number | null {
  const v = (row.snapshot_data as { unoStartedAt?: unknown } | null)?.unoStartedAt
  const t = typeof v === 'string' ? Date.parse(v) : NaN
  return Number.isNaN(t) ? null : t
}

// A row written by the generation-keyed UNO writer carries `unoRound` (and, when the room had one, a start instant).
function isMarked(row: SnapshotRow): boolean {
  const d = row.snapshot_data as { unoRound?: unknown } | null
  return (d != null && d.unoRound !== undefined) || startedAt(row) !== null
}

/**
 * A game's legacy (unmarked) snapshots always sort before its marked ones, whatever their ordinals: the old writer could
 * reach a higher ordinal than a later round's generation key, but it predates every marked row. Within each group rows are
 * ordered by `session_number`; rows that tie on it (two UNO rounds can reuse the replay counter after a
 * delayed Play Again) are ordered by the recorded round start (`snapshot_data.unoStartedAt`) when both carry one. Legacy
 * rows without the marker sort before marked ones (they predate the marker) and keep their ordinal (stable) order.
 */
export function orderSnapshots<T extends SnapshotRow>(rows: T[]): T[] {
  return rows
    .map((row, i) => ({ row, i }))
    .sort((a, b) => {
      const ma = isMarked(a.row)
      const mb = isMarked(b.row)
      if (ma !== mb) return ma ? 1 : -1
      const n = (a.row.session_number ?? 0) - (b.row.session_number ?? 0)
      if (n !== 0) return n
      const sa = startedAt(a.row)
      const sb = startedAt(b.row)
      // Total order: an unmarked (legacy) row predates every marked one, unmarked rows keep ordinal order, marked rows sort by
      // start. (Comparing only when BOTH carry a marker is not transitive: late < unmarked < early < late.)
      if (sa === null && sb !== null) return -1
      if (sa !== null && sb === null) return 1
      if (sa !== null && sb !== null && sa !== sb) return sa - sb
      return a.i - b.i
    })
    .map((x) => x.row)
}
