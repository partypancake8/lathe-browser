/// <reference types="electron-vite/node" />
// Makes the blocker's engine from the text of its lists. Parsing the full lists takes some hundred ms in one go, which
// held up the whole browser when it was done in the main process, so a worker thread does it and hands over the
// serialized engine, the same bytes that are kept as the cache.
import { Worker } from 'node:worker_threads'
import { ElectronBlocker } from '@ghostery/adblocker-electron'
import workerPath from './engineWorker?modulePath'

function inWorker(lists: string[], resources: string): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(workerPath, { workerData: { lists, resources } })
    worker.once('message', resolve)
    worker.once('error', reject)
    // after an answer or an error this changes nothing
    worker.once('exit', (code) => reject(new Error(`the worker ended without an engine (code ${code})`)))
  })
}

/** the engine of the lists and its serialized form; made in this process, at the cost of the stall, when the worker fails */
export async function buildEngine(lists: string[], resources: string): Promise<{ engine: ElectronBlocker; bytes: Uint8Array }> {
  try {
    const bytes = await inWorker(lists, resources)
    return { engine: ElectronBlocker.deserialize(bytes), bytes }
  } catch (err) {
    console.warn('[swyr] ad blocker: the lists are read in the main process', (err as Error).message)
    const engine = ElectronBlocker.parse(lists.join('\n'))
    engine.updateResources(resources, String(resources.length))
    return { engine, bytes: engine.serialize() }
  }
}
