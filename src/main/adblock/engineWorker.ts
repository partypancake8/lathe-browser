// A worker thread that makes the blocker's engine from the lists and hands over its serialized form (see buildEngine.ts).
// It uses the package under adblocker-electron, which needs electron, and that is not there in a worker thread.
import { parentPort, workerData } from 'node:worker_threads'
import { FiltersEngine } from '@ghostery/adblocker'

const { lists, resources } = workerData as { lists: string[]; resources: string }
// as FiltersEngine.fromLists does it
const engine = FiltersEngine.parse(lists.join('\n'))
engine.updateResources(resources, String(resources.length))
const bytes = engine.serialize() as Uint8Array<ArrayBuffer>
parentPort?.postMessage(bytes, [bytes.buffer])
