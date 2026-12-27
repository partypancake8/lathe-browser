// npm test: unit checks, then headless end-to-end flows against out/ (built by npm test).
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { startFocusGuard } from '../qa/focus-guard.mjs'

// nothing the tests start may take focus or put a window on screen (qa/out/focus-guard-test.json)
startFocusGuard('test')

const here = path.dirname(fileURLToPath(import.meta.url))
// every temp folder tests/harness.mjs makes is listed here; the last line reports how many were left behind
const ledgerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'swyr-run-'))
const ledger = path.join(ledgerDir, 'created.txt')
fs.writeFileSync(ledger, '')
function reportTemp() {
  const made = fs.readFileSync(ledger, 'utf8').split('\n').filter(Boolean)
  const left = made.filter((d) => fs.existsSync(d))
  console.log(`harness temp folders: ${made.length} created, ${left.length} remain`)
  for (const d of left.slice(0, 20)) console.log(`  left: ${d}`)
  fs.rmSync(ledgerDir, { recursive: true, force: true })
}
// the finders' own checks that start no app and load no site
for (const file of ['errorlog-selftest.mjs', 'compare-selftest.mjs']) {
  const r = spawnSync(process.execPath, [path.join(here, '../qa/find', file)], { stdio: 'inherit' })
  if (r.status !== 0) {
    console.error(`FAILED: qa/find/${file}`)
    reportTemp()
    process.exit(r.status ?? 1)
  }
}
for (const file of ['unit.mjs', 'swipe-unit.mjs', 'platform-unit.mjs', 'unit-3a.mjs', 'livefolders-unit.mjs', 'site-sweep-unit.mjs', 'quit-unit.mjs', 'downloads-guard-e2e.mjs', 'e2e.mjs', 'e2e-sidebar.mjs', 'views.mjs', 'platform-e2e.mjs', 'documents-e2e.mjs', 'round3c-e2e.mjs', 'cmd-k.mjs', 'find-page-first.mjs', 'updater.mjs', 'security.mjs', 'leave-hostile.mjs', 'popup-frames.mjs', 'tab-navigation.mjs', 'swipe-nav.mjs', 'passkeys-e2e.mjs', 'ext-apis-e2e.mjs', 'ext-gaps-e2e.mjs', 'auth-providers-e2e.mjs', 'ext-requests-e2e.mjs', 'ext-permission-gates-e2e.mjs', 'ext-gates2-e2e.mjs', 'ext-misc-e2e.mjs', 'requests-fail-e2e.mjs', 'session-cookies-e2e.mjs', 'ext-identity-e2e.mjs', 'ext-runtime-e2e.mjs', 'ext-api-gaps-e2e.mjs', 'ext-ui2-e2e.mjs', 'app-links-e2e.mjs', 'blocker-retry-e2e.mjs', 'https-first-e2e.mjs', 'ext-probe-e2e.mjs', 'permission-prompts.mjs', 'permission-state.mjs', 'requirements-e2e.mjs', 'p0-rows.mjs', 'p1-rows.mjs', 'p1-rows-c.mjs', 'p1-safety.mjs', 'p0-standins.mjs', 'engine-age.mjs', 'no-window-drag.mjs', 'page-parity.mjs', 'parity.mjs', 'notes-3.mjs', 'signin-2.mjs', 'notes-4.mjs', 'soak-findings-e2e.mjs', 'restore-state-e2e.mjs', 'site-compat-e2e.mjs', 'security-hunt-e2e.mjs', 'protocol-gesture-e2e.mjs', 'core-dataloss-e2e.mjs', 'core2-e2e.mjs', 'ui-hunt-e2e.mjs', 'win2-e2e.mjs', 'safe3-e2e.mjs', 'sites2-e2e.mjs', 'restore2-e2e.mjs', 'ext4-e2e.mjs', 'ext5-e2e.mjs', 'procs-e2e.mjs', 'hunt6-e2e.mjs', 'misc5-e2e.mjs', 'find2-e2e.mjs', 'restart-e2e.mjs', 'cmd8-e2e.mjs', 'ui9-e2e.mjs', 'cmd10-e2e.mjs', 'shell12-e2e.mjs', 'small7-e2e.mjs', 'web11-e2e.mjs', 'notes15-e2e.mjs', 'net14-e2e.mjs', 'crash16-e2e.mjs', 'settle-e2e.mjs', 'ext17-e2e.mjs', 'reload18-e2e.mjs', 'new19-e2e.mjs', 'nav20-e2e.mjs', 'behave21-e2e.mjs', 'crash22-e2e.mjs', 'safe23-e2e.mjs', 'quit24-e2e.mjs', 'dl25-e2e.mjs', 'quit27-e2e.mjs', 'frame29-e2e.mjs', 'quit30-e2e.mjs', 'site31-e2e.mjs', 'ext45-e2e.mjs', 'search43-e2e.mjs', 'dl42-e2e.mjs', 'dl55-e2e.mjs', 'perm44-e2e.mjs', 'ext47-e2e.mjs', 'speed40-e2e.mjs', 'feel41-e2e.mjs', 'state49-e2e.mjs', 'perm50-e2e.mjs', 'focus57-e2e.mjs', 'focus58-e2e.mjs', 'focus62-e2e.mjs', 'net51-e2e.mjs', 'win52-e2e.mjs', 'ext54-e2e.mjs', 'crash66-e2e.mjs', 'misc69-e2e.mjs', 'ext64-e2e.mjs', 'dl79-e2e.mjs', 'dl80-e2e.mjs', 'priv74-e2e.mjs', 'blocker75-e2e.mjs', 'sec77-e2e.mjs', 'perm78-e2e.mjs', 'perm81-e2e.mjs', 'unload91-e2e.mjs', 'retry90-e2e.mjs', 'dl89-e2e.mjs', 'dl92-e2e.mjs', 'quit93-e2e.mjs', 'perm95-e2e.mjs', 'close97-e2e.mjs', 'perm99-e2e.mjs', 'state98-e2e.mjs', 'crash104-e2e.mjs', 'close100-e2e.mjs', 'import101-e2e.mjs', 'brand107-e2e.mjs', 'imp108-e2e.mjs', 'dl109-e2e.mjs', 'profile-delete-e2e.mjs', 'blank123-e2e.mjs', 'icon-keep-e2e.mjs', 'unlock129-e2e.mjs', 'window-own-tabs-e2e.mjs', 'no-spaces-e2e.mjs', 'window-leak-e2e.mjs', 'win-icons2-e2e.mjs', 'fullscreen152-e2e.mjs', 'signin-return-e2e.mjs', 'backkeys155-e2e.mjs', 'history-restart-e2e.mjs', 'win-shared3-e2e.mjs']) {
  const r = spawnSync(process.execPath, ['--disable-warning=MODULE_TYPELESS_PACKAGE_JSON', path.join(here, file)], {
    stdio: 'inherit',
    env: { ...process.env, SWYR_TEST_LEDGER: ledger }
  })
  if (r.status !== 0) {
    console.error(`FAILED: ${file}`)
    reportTemp()
    process.exit(r.status ?? 1)
  }
}
reportTemp()
if (!process.env.SWYR_EXT_PROBE_DIR) console.log('not tested: ext-probe-e2e.mjs (SWYR_EXT_PROBE_DIR is not set)')
console.log('all tests passed')
