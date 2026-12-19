// A made-up native messaging host for the tests: length-prefixed JSON on stdin and stdout. It starts a child of its
// own (which stays in the host's process group), ignores SIGTERM and the end of its input, and answers:
//   { cmd: 'info' } -> { pid, child, env: the names of its environment variables }
//   anything else   -> { echo: the message }
import { spawn } from 'node:child_process'

process.on('SIGTERM', () => undefined)
const child = spawn(process.execPath, ['-e', 'process.on("SIGTERM", () => undefined); setInterval(() => undefined, 1000)'], { stdio: 'ignore' })
const send = (msg) => {
  const body = Buffer.from(JSON.stringify(msg))
  const head = Buffer.alloc(4)
  head.writeUInt32LE(body.length, 0)
  process.stdout.write(Buffer.concat([head, body]))
}
let buf = Buffer.alloc(0)
process.stdin.on('data', (chunk) => {
  buf = Buffer.concat([buf, chunk])
  while (buf.length >= 4) {
    const len = buf.readUInt32LE(0)
    if (buf.length < 4 + len) break
    const msg = JSON.parse(buf.subarray(4, 4 + len).toString('utf8'))
    buf = buf.subarray(4 + len)
    if (msg && msg.cmd === 'info') send({ pid: process.pid, child: child.pid, env: Object.keys(process.env).sort() })
    else send({ echo: msg })
  }
})
// stays alive after its input ends, as a host that does not listen for it would
process.stdin.on('end', () => undefined)
setInterval(() => undefined, 1000)
