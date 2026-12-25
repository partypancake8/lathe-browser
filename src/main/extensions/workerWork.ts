// What an extension waits for in swyr: a native messaging host, an answer to an API call, a debugger session on a tab.
// The service worker that began such work is kept running by it, as in Chrome. The one worker that is let go
// (letWorkerRest in ExtensionPageIdentity.ts) is one that lost a connectNative port with its host, and that waits until
// nothing of this is open for its extension; once let go, what an extension page opens (a native port, a debugger
// session) does not keep it. Calls the engine answers by itself (chrome.storage, chrome.scripting, a
// runtime.sendMessage) do not pass here, nor does what a worker does on its own (a long fetch, a WebSocket).
import type { Session } from 'electron'
import { callerIs, type ApiEvent } from './api/common'

interface Work {
  count: number
  /** called once, when the last piece of work is over */
  done?: () => void
}
const works = new WeakMap<Session, Map<string, Work>>()
/** sessions whose API calls cannot be counted: every extension there counts as having work */
const uncounted = new WeakSet<Session>()

interface Caller {
  extension: { id: string }
  sender: unknown
}

/** a piece of work began for the calling worker or page; call the result when it is over (more than once is fine) */
export function beginWork(ses: Session | undefined, event: Caller): () => void {
  let task: { end(): void } | undefined
  try {
    // a service worker's sender has it: the engine does not end the worker as idle until the task ends
    task = (event.sender as { startTask?: () => { end(): void } }).startTask?.()
  } catch {
    /* the worker ended already */
  }
  const id = event.extension.id
  const all = ses && (works.get(ses) ?? new Map<string, Work>())
  if (ses && all) works.set(ses, all)
  const work = all?.get(id) ?? { count: 0 }
  all?.set(id, work)
  work.count++
  let over = false
  return () => {
    if (over) return
    over = true
    try {
      task?.end()
    } catch {
      /* the worker ended already */
    }
    if (--work.count) return
    // (the extension may have been unloaded meanwhile, and its counts with it)
    if (all?.get(id) !== work) return
    all.delete(id)
    work.done?.()
  }
}

/** whether the extension has such work now, or it cannot be known; fn then runs once all of it is over (a later fn replaces one that waits) */
export function afterWork(ses: Session, extensionId: string, fn: () => void): boolean {
  if (uncounted.has(ses)) return true
  const work = works.get(ses)?.get(extensionId)
  if (work) work.done = fn
  return !!work
}

/** an API call without its answer for this long counts as work: it waits for something (a sign-in page, the person) */
const LONG_CALL_MS = 1000

type Answer = (event: { type: ApiEvent['type']; sender?: unknown; serviceWorker?: unknown }, extensionId: unknown, ...rest: unknown[]) => Promise<unknown>

/**
 * counts every API call an extension of the session makes through the extensions library's channel, whoever answers it:
 * the router's one method that finds and runs the handler, the library's or swyr's, is wrapped. Without that method (a
 * library update renamed it) nothing is counted, and no worker of the session is let go
 */
export function countCalls(router: object, ses: Session): void {
  // a call can stay open for good: what an extension waited for ends with it
  ses.extensions.on('extension-unloaded', (_e, ext) => void works.get(ses)?.delete(ext.id))
  const r = router as { onExtensionMessage?: Answer }
  if (typeof r.onExtensionMessage !== 'function') {
    uncounted.add(ses)
    console.warn('[swyr] extension API calls are not counted: the extensions library has no onExtensionMessage')
    return
  }
  const answer = r.onExtensionMessage.bind(router)
  r.onExtensionMessage = async (event, extensionId, ...rest) => {
    const extension = typeof extensionId === 'string' ? ses.extensions.getExtension(extensionId) : null
    const caller = { type: event.type, sender: event.type === 'service-worker' ? event.serviceWorker : event.sender, extension } as ApiEvent
    // what an extension waits for is its own calls alone
    if (!extension || !callerIs(caller)) return answer(event, extensionId, ...rest)
    let over: (() => void) | undefined
    const long = setTimeout(() => (over = beginWork(ses, caller)), LONG_CALL_MS)
    try {
      return await answer(event, extensionId, ...rest)
    } finally {
      clearTimeout(long)
      over?.()
    }
  }
}
