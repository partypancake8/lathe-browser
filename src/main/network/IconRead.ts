// One icon read made by swyr itself, in the main process: the extension favicon reader (extensions/api/favicon.ts)
// and the private tab icon reader (profiles/Profiles.ts). Both use this one path, so both follow the same rules:
// - the read belongs to a profile session: its proxy decides the route (Session.resolveProxy for every hop), its
//   resolver answers the lookups, its user agent is sent; no cookies, credentials or cache either way.
// - nothing on this machine or the local network is asked (by its name, and by every address it resolves to, with
//   isInternalHost and isInternalAddress), except the page's own host when that host is itself on this machine or the
//   local network by its name (an address literal, localhost, a single-label or local-suffix name): the page was
//   loaded from there. A public-looking name gets no exception: swyr cannot tell which address its page was loaded
//   from, and the name may now answer with a local one.
// - a direct hop (no proxy) is looked up once and the connection goes to the address that was checked, so a later
//   answer cannot move it elsewhere; when the first address cannot be reached the next ones are tried (at most
//   MAX_DIRECT_ADDRESSES, each one of the checked list: an address that failed the check never gets that far, the
//   whole list is refused). A hop through a proxy goes through the session (Chromium's network stack, the
//   proxy applied); the proxy resolves the name itself, so only the name and the local answer (when there is one)
//   are checked there.
// - redirects are followed here, each hop checked; the body is cut off the moment it passes maxBytes, whatever its
//   content-length says; the signal stops everything at once, waiting lookups included.
import { net, type ClientRequest, type Session } from 'electron'
import http from 'node:http'
import https from 'node:https'
import { isIP } from 'node:net'
import { iconRequestHost, isInternalAddress, isInternalHost } from '../extensions/api/patterns'

type Hop = { body: Buffer } | { redirect: string } | { unreachable: true } | null

/** the addresses of one checked lookup a direct hop tries in turn when one cannot be reached */
const MAX_DIRECT_ADDRESSES = 3
/** how long a direct hop waits for its connection to one address before it tries the next (the last one: no limit) */
const CONNECT_MS = 4000

/**
 * test runs only (SWYR_TEST_FAVICON_DNS, JSON of host -> addresses): lookups of those hosts answer with the listed
 * addresses one per lookup, the last one repeating; every lookup is recorded in globalThis.__swyrFaviconDns
 */
function testAnswer(host: string): string[] | null {
  const raw = process.env.SWYR_TEST === '1' ? process.env.SWYR_TEST_FAVICON_DNS : undefined
  if (!raw) return null
  let script: Record<string, string[]>
  try {
    script = JSON.parse(raw) as Record<string, string[]>
  } catch {
    return null
  }
  const list = script[host]
  if (!Array.isArray(list) || !list.length) return null
  const g = globalThis as unknown as { __swyrFaviconDns?: { lookups: string[]; connects: string[] } }
  const log = (g.__swyrFaviconDns ??= { lookups: [], connects: [] })
  const n = log.lookups.filter((h) => h === host).length
  log.lookups.push(host)
  return [list[Math.min(n, list.length - 1)]]
}

/**
 * test runs never connect to the documentation range (192.0.2.0/24) a scripted lookup hands out: recorded, refused
 * as unreachable. The one address SWYR_TEST_FAVICON_REACH names is recorded too and reached on 127.0.0.1 instead (a
 * public address standing in for a server that answers).
 */
function testConnect(address: string): { refuse: boolean; to: string } {
  if (process.env.SWYR_TEST !== '1' || !address.startsWith('192.0.2.')) return { refuse: false, to: address }
  const g = globalThis as unknown as { __swyrFaviconDns?: { lookups: string[]; connects: string[] } }
  ;(g.__swyrFaviconDns ??= { lookups: [], connects: [] }).connects.push(address)
  if (process.env.SWYR_TEST_FAVICON_REACH === address) return { refuse: false, to: '127.0.0.1' }
  return { refuse: true, to: address }
}

/** `p`, or undefined as soon as `signal` aborts (whatever `p` does after that is ignored) */
function untilAbort<T>(p: Promise<T>, signal: AbortSignal): Promise<T | undefined> {
  if (signal.aborted) return Promise.resolve(undefined)
  return new Promise((resolve, reject) => {
    const stop = (): void => resolve(undefined)
    signal.addEventListener('abort', stop, { once: true })
    p.then(
      (v) => {
        signal.removeEventListener('abort', stop)
        resolve(v)
      },
      (err) => {
        signal.removeEventListener('abort', stop)
        reject(err)
      }
    )
  })
}

/** whether `host` is the page's own host and that host is on this machine or the local network by its name */
export function ownLocalHost(host: string, pageHost: string): boolean {
  return Boolean(pageHost) && host === pageHost && isInternalHost(pageHost)
}

/**
 * whether a host may be asked by a read swyr makes itself: not on this machine or the local network by its name nor by
 * any address in `addresses` (the own-host exception: ownLocalHost)
 */
export function mayAskHost(host: string, pageHost: string, addresses: string[]): boolean {
  if (ownLocalHost(host, pageHost)) return true
  return !isInternalHost(host) && !addresses.some((a) => isInternalAddress(a))
}

/** where one hop goes: a checked address (direct) or the session's network stack (through its proxy); null: refused */
async function hopRoute(ses: Session, url: string, pageHost: string, signal: AbortSignal): Promise<{ addresses: string[] } | { session: true } | null> {
  const host = iconRequestHost(url)
  if (!host || !mayAskHost(host, pageHost, [])) return null
  let route: string | undefined
  try {
    route = await untilAbort(ses.resolveProxy(url), signal)
  } catch {
    return null
  }
  if (route === undefined || signal.aborted) return null
  const direct = route.trim().toUpperCase() === 'DIRECT'
  let addresses: string[]
  try {
    addresses = isIP(host) ? [host] : ((await untilAbort(Promise.resolve(testAnswer(host) ?? ses.resolveHost(host).then((r) => r.endpoints.map((e) => e.address))), signal)) ?? [])
  } catch {
    addresses = []
  }
  if (signal.aborted || !mayAskHost(host, pageHost, addresses)) return null
  // every address here passed the check above (one that fails it refuses the whole hop): the first few, in order
  if (direct) return addresses.length ? { addresses: addresses.slice(0, MAX_DIRECT_ADDRESSES) } : null
  // through a proxy: the proxy resolves the name (no local answer is not a refusal), every local answer was checked
  return { session: true }
}

/**
 * one direct request to `address` for `url` (its Host header and TLS name stay the URL's host), never following a
 * redirect; { unreachable } when no connection was made (refused, no route, or none within connectMs when given)
 */
function requestDirect(ses: Session, url: string, address: string, maxBytes: number, signal: AbortSignal, connectMs?: number): Promise<Hop> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve(null)
    const test = testConnect(address)
    if (test.refuse) return resolve({ unreachable: true })
    let done = false
    let connected = false
    const u = new URL(url)
    const to = test.to
    const family = isIP(to)
    // every connection of this request goes to the checked address
    const lookup = (_host: string, opts: { all?: boolean }, cb: (...a: unknown[]) => void): void => {
      if (opts?.all) cb(null, [{ address: to, family }])
      else cb(null, to, family)
    }
    const options: https.RequestOptions = {
      method: 'GET',
      headers: { accept: '*/*', 'accept-encoding': 'identity', 'user-agent': ses.getUserAgent() },
      agent: false,
      lookup: lookup as unknown as https.RequestOptions['lookup']
    }
    let req: http.ClientRequest | undefined
    let connectTimer: ReturnType<typeof setTimeout> | undefined
    const finish = (v: Hop): void => {
      if (done) return
      done = true
      clearTimeout(connectTimer)
      signal.removeEventListener('abort', stop)
      req?.destroy()
      resolve(v)
    }
    const stop = (): void => finish(null)
    signal.addEventListener('abort', stop, { once: true })
    if (connectMs !== undefined) connectTimer = setTimeout(() => (connected ? undefined : finish({ unreachable: true })), connectMs)
    try {
      req = (u.protocol === 'https:' ? https : http).request(u, options, (res) => {
        const status = res.statusCode ?? 0
        if (status >= 300 && status < 400 && typeof res.headers.location === 'string') return finish({ redirect: res.headers.location })
        if (status < 200 || status >= 300) return finish(null)
        const declared = Number(res.headers['content-length'])
        if (Number.isFinite(declared) && declared > maxBytes) return finish(null)
        const parts: Buffer[] = []
        let size = 0
        res.on('data', (chunk: Buffer) => {
          if (done) return
          size += chunk.length
          if (size > maxBytes) return finish(null)
          parts.push(chunk)
        })
        res.on('end', () => finish(size ? { body: Buffer.concat(parts) } : null))
        res.on('error', () => finish(null))
        res.on('aborted', () => finish(null))
      })
    } catch {
      return finish(null)
    }
    req.on('socket', (sock) => {
      const up = (): void => {
        connected = true
        clearTimeout(connectTimer)
      }
      if (!sock.connecting) up()
      else sock.once(u.protocol === 'https:' ? 'secureConnect' : 'connect', up)
    })
    // an error before any connection was made: this address cannot be reached (the next one may be)
    req.on('error', () => finish(connected ? null : { unreachable: true }))
    req.end()
  })
}

/** one request for `url` through the session's own network stack (its proxy), never following a redirect itself */
function requestThroughSession(ses: Session, url: string, maxBytes: number, signal: AbortSignal): Promise<Hop> {
  return new Promise((resolve) => {
    let req: ClientRequest | undefined
    let settled = false
    const finish = (v: Hop): void => {
      if (settled) return
      settled = true
      signal.removeEventListener('abort', stop)
      if (!v || !('body' in v)) {
        try {
          req?.abort()
        } catch {
          /* already over */
        }
      }
      resolve(v)
    }
    const stop = (): void => finish(null)
    if (signal.aborted) return resolve(null)
    try {
      req = net.request({ url, session: ses, credentials: 'omit', useSessionCookies: false, redirect: 'manual', cache: 'no-store' })
    } catch {
      return resolve(null)
    }
    signal.addEventListener('abort', stop, { once: true })
    req.on('redirect', (_status, _method, next) => finish({ redirect: next }))
    req.on('response', (res) => {
      if (res.statusCode < 200 || res.statusCode >= 300) return finish(null)
      const declared = Number([res.headers['content-length']].flat()[0])
      if (declared > maxBytes) return finish(null)
      const parts: Buffer[] = []
      let size = 0
      res.on('data', (chunk: Buffer) => {
        if (settled) return
        size += chunk.length
        if (size > maxBytes) return finish(null)
        parts.push(chunk)
      })
      res.on('end', () => finish(size ? { body: Buffer.concat(parts) } : null))
      res.on('error', () => finish(null))
      res.on('aborted', () => finish(null))
    })
    req.on('error', () => finish(null))
    req.on('abort', () => finish(null))
    req.end()
  })
}

/**
 * the bytes of an http(s) icon URL read for a page of `ses`'s profile (`pageHost`: that page's host); null when it may
 * not or cannot be read. Every hop, the first and each of at most `maxRedirects` redirects, is checked (hopRoute).
 */
export async function readIconBytes(ses: Session, url: string, pageHost: string, opts: { maxBytes: number; maxRedirects: number; signal: AbortSignal }): Promise<Buffer | null> {
  let at = url
  for (let hop = 0; hop <= opts.maxRedirects; hop++) {
    const route = await hopRoute(ses, at, pageHost, opts.signal)
    if (!route || opts.signal.aborted) return null
    let r: Hop = null
    if ('addresses' in route) {
      // the checked addresses in turn while one cannot be reached (each but the last with a connection time limit;
      // the read's own time limit, the signal, still bounds the whole)
      for (let i = 0; i < route.addresses.length; i++) {
        r = await requestDirect(ses, at, route.addresses[i], opts.maxBytes, opts.signal, i < route.addresses.length - 1 ? CONNECT_MS : undefined)
        if (!r || !('unreachable' in r) || opts.signal.aborted) break
      }
    } else r = await requestThroughSession(ses, at, opts.maxBytes, opts.signal)
    if (!r || 'unreachable' in r) return null
    if ('body' in r) return r.body
    try {
      at = new URL(r.redirect, at).href
    } catch {
      return null
    }
  }
  return null
}
