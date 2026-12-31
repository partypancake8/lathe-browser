// Live search suggestions for the Command Bar. The overlay never talks to the network: it runs 'search.suggest'
// through the IPC guard and main fetches the engine's suggest endpoint without cookies, aborting the window's
// previous request and caching answers per query for the session. Private windows get none; failures give none. Only text that is
// plainly a search phrase is ever sent (isPlainSearchPhrase): addresses, local paths and sign-ins typed there are not.
import { session, type Session } from 'electron'
import type { Commands } from '../commands/Commands'
import { parseSuggestions, suggestEndpoint } from '@shared/commandbarRank'
import { cleanSuggestTemplate, isPlainSearchPhrase, resolveWithSettings } from '@shared/url'
import type { Settings } from '@shared/types'

const cache = new Map<string, string[]>()
const CACHE_MAX = 500

/** Clear Browsing Data: the words typed this session go (they carry no time or profile, so all of them) */
export function clearSuggestions(): void {
  cache.clear()
}

/**
 * the session suggestions are fetched in: Chromium's network stack, so the system proxy and the Secure DNS setting
 * apply; its own, in memory only, so no profile's cookies, sign-ins or cache are ever part of a request
 */
let suggestSession: Session | null = null
const ownSession = (): Session => (suggestSession ??= session.fromPartition('swyr-suggest', { cache: false }))

const inflight = new Map<number, AbortController>()

/**
 * the endpoint to ask: a built-in engine's own (SWYR_SUGGEST_URL stands in for it under SWYR_TEST; none in tests
 * without it), else the suggestions address typed into Settings for a custom engine, else none
 */
export function endpointFor(settings: Pick<Settings, 'searchEngine' | 'searchSuggest'>): string | null {
  // the engine could not be read: it is not known where the person wants typed text to go
  if (!settings.searchEngine) return null
  const builtIn = suggestEndpoint(settings.searchEngine)
  if (builtIn) return process.env.SWYR_TEST === '1' ? process.env.SWYR_SUGGEST_URL || null : builtIn
  return cleanSuggestTemplate(settings.searchSuggest)
}

/** the answer's text in the encoding its content type names (some services answer in ISO-8859-1), else UTF-8 */
function decodeBody(body: ArrayBuffer, contentType: string | null): string {
  const charset = /charset\s*=\s*"?([^\s";]+)/i.exec(contentType ?? '')?.[1]
  try {
    return new TextDecoder(charset || 'utf-8').decode(body)
  } catch {
    return new TextDecoder().decode(body) // an encoding nobody knows
  }
}

/** an answer longer than this is not read on, and gives no suggestions */
const MAX_ANSWER_BYTES = 100_000

/** the answer's bytes, or null once more than MAX_ANSWER_BYTES have come (the caller then ends the request) */
async function readShort(res: Response): Promise<ArrayBuffer | null> {
  if (!res.body) return new ArrayBuffer(0)
  const reader = res.body.getReader()
  const parts: Uint8Array<ArrayBuffer>[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) return new Blob(parts).arrayBuffer()
    size += value.byteLength
    if (size > MAX_ANSWER_BYTES) return null
    parts.push(value)
  }
}

export async function fetchSuggestions(endpoint: string, query: string, signal?: AbortSignal): Promise<string[]> {
  const url = endpoint.replace('{query}', encodeURIComponent(query))
  const key = url
  const hit = cache.get(key)
  if (hit) return hit
  // (ends the request: after 3 s, or once the answer is too long, which cancelling the reader alone does not do)
  const own = new AbortController()
  const ends = [own.signal, AbortSignal.timeout(3000)]
  const res = await ownSession().fetch(url, {
    credentials: 'omit',
    cache: 'no-store',
    redirect: 'error',
    headers: { accept: 'application/json' },
    signal: AbortSignal.any(signal ? [signal, ...ends] : ends)
  })
  if (!res.ok) return []
  const body = await readShort(res)
  if (!body) {
    own.abort()
    return []
  }
  const text = decodeBody(body, res.headers.get('content-type'))
  const list = parseSuggestions(JSON.parse(text))
  if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value as string)
  cache.set(key, list)
  return list
}

export function registerSuggest(c: Commands): void {
  c.register('search.suggest', async ({ core, w }, p) => {
    const query = typeof p.query === 'string' ? p.query.trim() : ''
    if (!w || w.incognito || !isPlainSearchPhrase(query)) return []
    const settings = core.store.state.settings
    // words for a site search keyword ("yt cats") are for that site, not for the engine
    if (resolveWithSettings(query, settings).kind !== 'search') return []
    const endpoint = endpointFor(settings)
    if (!endpoint) return []
    const winId = w.id
    inflight.get(winId)?.abort()
    const ctrl = new AbortController()
    inflight.set(winId, ctrl)
    try {
      return await fetchSuggestions(endpoint, query, ctrl.signal)
    } catch {
      return []
    } finally {
      if (inflight.get(winId) === ctrl) inflight.delete(winId)
    }
  })
}
