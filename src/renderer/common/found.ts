// Filtering a long list on a page or in the command bar: the search goes in short slices (shared/steps.ts), so the page
// stays usable meanwhile.
import { useEffect, useMemo, useRef, useState } from 'react'
import { findPages, findSteps, type FindOptions, type Found, type Match, type PageText } from '@shared/pageMatch'
import { Turns } from '@shared/steps'

const turns = new Turns((fn) => void window.setTimeout(fn, 0))

/** the last answer: the query it is for, and what that finds by id, best first */
interface Answer {
  query: string
  found: ReadonlyMap<string, Match>
}
function useAnswer<T extends { id: string }>(query: string, list: readonly T[], text: (x: T) => PageText, options: FindOptions<T>): Answer | null {
  const [answer, setAnswer] = useState<Answer | null>(null)
  const wanted = useRef<{ query: string; list: readonly T[]; text: (x: T) => PageText; options: FindOptions<T> } | null>(null)
  const busy = useRef(false)
  useEffect(() => {
    wanted.current = { query: query.trim(), list, text, options }
    const search = async (): Promise<void> => {
      const now = wanted.current
      if (!now) return
      // (a list that changes while it is searched does not start the search over: that comes after)
      const same = (): boolean => wanted.current?.query === now.query
      const rows = now.query ? await turns.run(findSteps(now.query, now.list, now.text, now.options), Infinity, same) : null
      if (same() && rows !== undefined) setAnswer(rows && { query: now.query, found: new Map(rows.map(({ item, match }) => [item.id, match])) })
      if (wanted.current !== now) await search()
    }
    if (busy.current) return
    busy.current = true
    void search().finally(() => (busy.current = false))
  }, [query, list, text, options])
  useEffect(() => () => void (wanted.current = null), [])
  return query.trim() ? answer : null
}

/**
 * what a query finds in a list, by id; null for an empty query and until the first answer. While a newer query is looked
 * for, or the list has changed, the answer before stays. text and options are to be the same objects while they mean the same
 */
export const useFound = <T extends { id: string }>(query: string, list: readonly T[], text: (x: T) => PageText, options: FindOptions<T>): ReadonlyMap<string, Match> | null => useAnswer(query, list, text, options)?.found ?? null

/**
 * the same for the command bar, best first: at once what is found within `ms`, and when that was not the whole list, all of
 * it as soon as the search in slices is through (all: true). It never has what an earlier query found
 */
export function useFoundAtOnce<T extends { id: string }>(query: string, list: readonly T[], text: (x: T) => PageText, options: FindOptions<T>, ms: number): { found: readonly Found<T>[]; all: boolean } {
  const first = useMemo(() => {
    const from = performance.now()
    const found = query ? findPages(query, list, text, options, ms) : []
    return { found, all: performance.now() - from < ms }
  }, [query, list, text, options, ms])
  const answer = useAnswer(first.all ? '' : query, list, text, options)
  return useMemo(() => {
    if (first.all || answer?.query !== query) return first
    const byId = new Map(list.map((x) => [x.id, x]))
    const found = [...answer.found].flatMap(([id, match]) => {
      const item = byId.get(id)
      return item ? [{ item, match }] : []
    })
    return { found, all: true }
  }, [first, answer, query, list])
}
