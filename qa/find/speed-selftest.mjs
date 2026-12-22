// Self-test of the speed finder (speed.mjs, speed-app.cjs) with a stand-in for the benchmark's page and for the
// accessibility helper; plain Electron only, hidden. node qa/find/speed-selftest.mjs
//   T1  the page may open no window and gets no permission; a malformed address does not stop the local server
//   T2  a tree that could not be asked for stops the hidden browser and gives no score
//   T3  a binary that is gone by the time of its turn is not started
//   T4  a path that is not there stops the run before anything starts
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { repo, tempProfile } from '../lib.mjs'
import { testElectron } from '../../tests/harness.mjs'

const dir = tempProfile('speed-selftest')
const site = path.join(dir, 'site')
const tools = path.join(dir, 'tools')
fs.mkdirSync(site)
fs.mkdirSync(tools)
fs.writeFileSync(path.join(site, 'index.html'), `<!doctype html><title>stand-in</title><b id="result-number"></b><b id="confidence-number"></b><script>
(async () => {
  const seen = {}
  seen.malformed = (await fetch('/%zz')).status
  seen.after = (await fetch('/')).status
  seen.popup = window.open('about:blank') === null ? 'none' : 'opened'
  seen.notify = await Notification.requestPermission()
  seen.midi = await navigator.requestMIDIAccess({ sysex: true }).then(() => 'granted', () => 'denied')
  document.getElementById('result-number').textContent = JSON.stringify(seen)
  globalThis.benchmarkClient = { _hasResults: true, metrics: { Score: { name: 'Score', mean: 1, values: [1], children: [] } } }
})()
</script>`)
// the stand-in compiler: notes that it ran, takes the second browser away, and "builds" a helper that is refused
const pidFile = path.join(dir, 'pid')
const second = path.join(dir, 'electron-link')
fs.symlinkSync(testElectron(), second)
fs.writeFileSync(path.join(tools, 'swiftc'), `#!/bin/sh
rm "${second}"
printf '#!/bin/sh\\necho "$1" > "${pidFile}"\\necho -25211\\n' > "$3"
chmod +x "$3"
`, { mode: 0o755 })

const finder = (configs) => {
  const r = spawnSync(process.execPath, [path.join(repo, 'qa/find/speed.mjs'), '--rounds', '1', '--iterations', '1', '--page', site, '--configs', configs], { encoding: 'utf8', timeout: 110_000, env: { ...process.env, PATH: `${tools}:${process.env.PATH}` } })
  return { code: r.status, out: r.stdout + r.stderr }
}
const alive = (pid) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

const one = finder('electron')
assert.match(one.out, /"malformed":400,"after":200,"popup":"none","notify":"denied","midi":"denied"/, one.out)
console.log('ok T1 the page gets no window and no permission, and a malformed address is only refused')
const two = finder(`electron:axtool,electron:bin=${second}`)
assert.match(two.out, /round 1 electron:axtool: this terminal may not use accessibility/, two.out)
assert.equal(alive(Number(fs.readFileSync(pidFile, 'utf8'))), false, 'the hidden browser is stopped')
console.log('ok T2 a failed request stops the hidden browser, with the helper this run built')
assert.match(two.out, /round 1 electron:bin=\S+: no such file, nothing started/, two.out)
console.log('ok T3 a binary that is gone is not started')
const four = finder(`electron:bin=${second}`)
assert.equal(four.code, 2, four.out)
console.log('ok T4 a path that is not there ends the run')
