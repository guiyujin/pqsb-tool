import { tagSchedule } from '../pqsb-vault.ts'

export interface TagWitnessPolicy {
  commitments: number
  schedule: string
  joins: string
  cap: number
}

// The schedule operates on a shrinking pool ordered by original commitment index.
// Model its selections independently of the cryptographic gate checks.
export function prepareTagSelections({ commitments, schedule, joins, cap }: TagWitnessPolicy) {
  const { events, positions, count } = tagSchedule(schedule, joins)
  const initialPool = () => Array.from({ length: commitments }, (_, index) => index)
  const start = positions.map((_, g) => events.findIndex(e => e.type === 'tag' && e.group === g))
  const end = positions.map((ps, g) => events.findIndex(e => e.group === g && e.position === ps[0]))
  const innerEvents = positions.map((_, g) => {
    const nested = events.slice(start[g]! + 1, end[g]! + 1)
    return nested.some(e => e.type === 'tag') ? null : nested
  })

  function join(group: number, w: readonly number[]) {
    if (joins[group] === '2') return Math.abs(w[0]! - w[1]!)
    if (joins[group] === '3') return w[0]! + w[1]! - w[2]!
    return w[0]! - w[1]! + w[2]!
  }

  const joined = (group: number, numbers: readonly number[]) => join(group, positions[group]!.map(p => numbers[p]!))

  function withinCap(openings: readonly number[], tags: readonly number[]) {
    const pool = initialPool()
    const numbers = new Array<number>(count)
    const ranks = new Array<number>(positions.length)
    let arrangements = 0
    function visit(i: number) {
      const event = events[i]
      if (!event) return ++arrangements <= cap
      const { type, group, position, above } = event
      for (const entry of type === 'tag' ? tags : openings) {
        const rank = pool.indexOf(entry)
        if (rank < 0) continue
        if (type === 'tag') ranks[group] = rank + above
        else {
          numbers[position] = rank + above
          if (type === 'lookup' && i === end[group] && joined(group, numbers) !== ranks[group]) continue
        }
        pool.splice(rank, 1)
        const ok = visit(i + 1)
        pool.splice(rank, 0, entry)
        if (!ok) return false
      }
      return true
    }
    return visit(0) && arrangements > 0
  }

  function choose(openings: readonly number[]) {
    const used = new Set(openings)
    if (used.size !== count) return
    const pool = initialPool()
    const indices = new Array<number>(count)
    const tags = new Array<number>(positions.length)
    const ranks = new Array<number>(positions.length)

    function visit(i: number): boolean {
      const event = events[i]
      if (!event) return true
      const { type, group, position, above } = event
      if (type === 'tag') {
        const span = innerEvents[group]
        let candidates: number[]
        if (span) {
          // With no intervening tag, removing this tag moves each lookup by at
          // most one place. Try just those combinations of rank adjustments.
          const pp = pool.slice()
          const entries: number[] = [], numbers: number[] = []
          for (const next of span) {
            const entry = openings[next.position]!
            const rank = pp.indexOf(entry)
            if (rank < 0) return false
            if (next.type === 'lookup') {
              entries[next.copy] = entry
              numbers[next.copy] = rank + next.above
            }
            pp.splice(rank, 1)
          }
          candidates = []
          for (let mask = 0; mask < (1 << entries.length); mask++) {
            const rank = join(group, numbers.map((n, j) => n - ((mask >> j) & 1))) - above
            const entry = pool[rank]
            if (entry !== undefined && !used.has(entry) && entries.every((e, j) => (entry < e) === Boolean((mask >> j) & 1))) {
              candidates.push(entry)
            }
          }
        } else {
          candidates = pool.filter(entry => !used.has(entry))
        }
        for (const entry of candidates) {
          const rank = pool.indexOf(entry)
          tags[group] = entry
          ranks[group] = rank + above
          pool.splice(rank, 1)
          if (visit(i + 1)) return true
          pool.splice(rank, 0, entry)
        }
        return false
      }

      const entry = openings[position]!
      const rank = pool.indexOf(entry)
      if (rank < 0) return false
      indices[position] = rank + above
      if (type === 'lookup' && i === end[group] && joined(group, indices) !== ranks[group]) return false
      pool.splice(rank, 1)
      if (visit(i + 1)) return true
      pool.splice(rank, 0, entry)
      return false
    }
    if (visit(0) && withinCap(openings, tags)) return { indices, tags }
  }

  function verify(numbers: readonly number[]) {
    if (numbers.length !== count) return false
    const pool = initialPool()
    const openings = new Array<number>(count)
    const tags = new Array<number>(positions.length)
    for (const { type, group, position, above } of events) {
      const rank = (type === 'tag' ? joined(group, numbers) : numbers[position]!) - above
      if (rank < 0 || rank >= pool.length) return false
      const entry = pool.splice(rank, 1)[0]!
      if (type === 'tag') tags[group] = entry
      else openings[position] = entry
    }
    return withinCap(openings, tags)
  }

  return { choose, verify, count }
}
