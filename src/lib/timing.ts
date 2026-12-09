import { AsyncLocalStorage } from 'node:async_hooks'

/**
 * Collects how long each phase of one Slack tip takes, so Workers Logs has a breakdown for every
 * tip instead of the 1% that traces sample. Code inside `run` records phases with `mark` and
 * `add`; the caller logs them once the request's background work settles.
 */
const storage = new AsyncLocalStorage<Timing>()

export function create(entry: 'event' | 'queue' | 'slash', startedAt = Date.now()): Timing {
  return { entry, fields: {}, startedAt }
}

export function run<T>(timing: Timing, fn: () => T) {
  return storage.run(timing, fn)
}

/** Records milliseconds since the request started, at the first time each phase is reached. */
export function mark(name: string) {
  const timing = storage.getStore()
  if (!timing || name in timing.fields) return
  timing.fields[name] = Date.now() - timing.startedAt
}

/** Adds to a field, such as time spent in sponsor relay calls. */
export function add(name: string, value: number) {
  const timing = storage.getStore()
  if (!timing) return
  timing.fields[name] = (Number(timing.fields[name]) || 0) + value
}

export function set(name: string, value: number | string) {
  const timing = storage.getStore()
  if (timing) timing.fields[name] = value
}

/** Logs the request's phases if it sent a tip. */
export function log(timing: Timing) {
  if (!('tip_ms' in timing.fields)) return
  console.log({
    entry: timing.entry,
    message: 'tip timing',
    total_ms: Date.now() - timing.startedAt,
    ...timing.fields,
  })
}

type Timing = {
  entry: 'event' | 'queue' | 'slash'
  fields: Record<string, number | string>
  startedAt: number
}
