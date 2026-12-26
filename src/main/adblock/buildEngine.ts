/// <reference types="electron-vite/node" />
// Makes the blocker's engine from the text of its lists. Parsing the full lists takes some hundred ms in one go, which
// held up the whole browser when it was done in the main process, so a worker thread does it and hands over the
// serialized engine, the same bytes that are kept as the cache.
import { Worker } from 'node:worker_threads'
import { ElectronBlocker } from '@ghostery/adblocker-electron'
import { recordError } from '../util/errorLog'
import workerPath from './engineWorker?modulePath'

/**
 * how long the worker may take. Its own run time was not measured, but where launches were, the engine was in use within
 * about 0.6 s of the first list's answer, so a worker that is still at it after a minute is taken to hang
 */
const WORKER_LIMIT_MS = process.env.SWYR_TEST === '1' && Number(process.env.SWYR_ADBLOCK_WORKER_MS) > 0 ? Number(process.env.SWYR_ADBLOCK_WORKER_MS) : 60_000

/** why the worker's engine was not used: it could not be started, it failed, its engine could not be read, or it took too long */
type Reason = 'missing' | 'error' | 'bad engine' | 'time limit'

class WorkerFailure extends Error {
  constructor(
    readonly reason: Reason,
    message: string
  ) {
    super(message)
  }
}

const logged = new Set<Reason>()
/** one entry in the error log for each reason in a launch, so that refreshes do not fill it; the error's own text stays out */
function logFallback(reason: Reason): void {
  if (logged.has(reason)) return
  logged.add(reason)
  try {
    recordError('adblock-fallback', 'the ad blocker lists are parsed in the main process', { reason })
  } catch {
    /* the lists are parsed all the same */
  }
}

function startWorker(lists: string[], resources: string): Worker {
  try {
    return new Worker(workerPath, { workerData: { lists, resources } })
  } catch (err) {
    throw new WorkerFailure('missing', (err as Error).message)
  }
}

function inWorker(lists: string[], resources: string): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const worker = startWorker(lists, resources)
    // the first of these settles the promise, and what comes after it changes nothing: an answer after the time is up too
    const timer = setTimeout(() => {
      reject(new WorkerFailure('time limit', 'the worker gave no answer in time'))
      void worker.terminate()
    }, WORKER_LIMIT_MS)
    worker.once('message', resolve)
    worker.once('error', (err: NodeJS.ErrnoException) => {
      // a file that is not there is reported here, not by the constructor
      const missing = err?.code === 'MODULE_NOT_FOUND' || err?.code === 'ERR_MODULE_NOT_FOUND'
      reject(new WorkerFailure(missing ? 'missing' : 'error', String(err?.message ?? err)))
    })
    worker.once('exit', (code) => {
      clearTimeout(timer)
      reject(new WorkerFailure('error', `the worker ended without an engine (code ${code})`))
    })
  })
}

/** the engine of the lists and its serialized form; made in this process, at the cost of the stall, when the worker fails */
export async function buildEngine(lists: string[], resources: string): Promise<{ engine: ElectronBlocker; bytes: Uint8Array }> {
  try {
    const bytes = await inWorker(lists, resources)
    try {
      return { engine: ElectronBlocker.deserialize(bytes), bytes }
    } catch (err) {
      throw new WorkerFailure('bad engine', (err as Error).message)
    }
  } catch (err) {
    logFallback(err instanceof WorkerFailure ? err.reason : 'error')
    console.warn('[swyr] ad blocker: the lists are read in the main process', (err as Error).message)
    const engine = ElectronBlocker.parse(lists.join('\n'))
    engine.updateResources(resources, String(resources.length))
    return { engine, bytes: engine.serialize() }
  }
}
