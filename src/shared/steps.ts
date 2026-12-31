// Long searches in short steps: the work is written as a generator that yields after each few things it looked at, and is
// driven either in one go that is told when its time is out (inTime) or in slices of about SLICE_MS with other work of the
// thread in between (Turns). Used by the command bar, the History page, the Archive and the Library's bookmarks.

/** the answer to a yield is whether the time is out: what is there by then is put in order and returned */
export type Steps<R> = Generator<void, R, boolean | undefined>

/**
 * the longest a slice goes on before the thread is given back: the clock is looked at after each step, and a step that has
 * begun is ended. The engine clearing up its memory within a step comes on top
 */
export const SLICE_MS = 5
/** the work one search of the command bar may take in main, in slices */
export const SEARCH_MS = 50
/** of these, what the pages the person chose may take (main/history/rank.ts); the others have the rest */
export const CHOSEN_MS = 30
/** the work one search of the History page may take in main, in slices */
export const PAGE_SEARCH_MS = 1000

/**
 * for tests/unit.mjs, which sees by it how much is looked at from one step to the next: [ITEMS] pages, [CHARS] characters
 * of their texts. (Numbers of one kind however large they get: as fields of an object they change their kind once they are
 * large, and the engine then compiles the functions that count anew)
 */
export const looked = new Float64Array(2)
export const ITEMS = 0
export const CHARS = 1

/** in one go; after `ms` it is told to end with what there is */
export function inTime<R>(steps: Steps<R>, ms: number): R {
  const end = performance.now() + ms
  let r = steps.next()
  while (!r.done) r = steps.next(performance.now() >= end)
  return r.value
}

/** the same steps, told that the time is out also when they have themselves worked for `ms` */
export function* within<R>(steps: Steps<R>, ms: number): Steps<R> {
  let from = performance.now()
  let spent = 0
  let r = steps.next()
  while (!r.done) {
    spent += performance.now() - from
    const out = yield
    from = performance.now()
    r = steps.next(out || spent >= ms)
  }
  return r.value
}

interface Job {
  /** a slice of it; true when that was the last */
  slice: () => boolean
}

/** several pieces of work taken in turns, one slice at a time */
export class Turns {
  private readonly jobs: Job[] = []
  private readonly later: (fn: () => void) => void

  /** later: runs a function once the thread has done what else is waiting (setImmediate, setTimeout) */
  constructor(later: (fn: () => void) => void) {
    this.later = later
  }

  /** ms: the time its slices may take together; wanted: false ends it, with undefined */
  run<R>(steps: Steps<R>, ms = Infinity, wanted: () => boolean = () => true): Promise<R | undefined> {
    return new Promise((resolve, reject) => {
      let spent = 0
      const slice = (): boolean => {
        try {
          if (!wanted()) {
            resolve(undefined)
            return true
          }
          const from = performance.now()
          let took = 0
          do {
            const r = steps.next(spent + took >= ms)
            if (r.done) {
              resolve(r.value)
              return true
            }
            took = performance.now() - from
          } while (took < SLICE_MS)
          spent += took
          return false
        } catch (err) {
          reject(err)
          return true
        }
      }
      this.jobs.push({ slice })
      if (this.jobs.length === 1) this.later(this.turn)
    })
  }

  private readonly turn = (): void => {
    const job = this.jobs[0]
    const over = job.slice()
    this.jobs.shift()
    if (!over) this.jobs.push(job)
    if (this.jobs.length) this.later(this.turn)
  }
}
