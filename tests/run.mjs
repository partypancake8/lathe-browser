// npm test: unit checks, then headless end-to-end flows against out/ (built by npm test).
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { startFocusGuard } from '../qa/focus-guard.mjs'

// nothing the tests start may take focus or put a window on screen (qa/out/focus-guard-test.json)
startFocusGuard('test')

const here = path.dirname(fileURLToPath(import.meta.url))
for (const file of ['unit.mjs', 'swipe-unit.mjs', 'platform-unit.mjs', 'unit-3a.mjs', 'livefolders-unit.mjs', 'site-sweep-unit.mjs', 'quit-unit.mjs', 'e2e.mjs', 'e2e-sidebar.mjs', 'views.mjs', 'platform-e2e.mjs', 'documents-e2e.mjs', 'round3c-e2e.mjs', 'cmd-k.mjs', 'find-page-first.mjs', 'updater.mjs', 'security.mjs', 'leave-hostile.mjs', 'popup-frames.mjs', 'tab-navigation.mjs', 'swipe-nav.mjs', 'passkeys-e2e.mjs', 'ext-apis-e2e.mjs', 'ext-gaps-e2e.mjs', 'auth-providers-e2e.mjs', 'ext-requests-e2e.mjs', 'ext-permission-gates-e2e.mjs', 'ext-misc-e2e.mjs', 'requests-fail-e2e.mjs', 'session-cookies-e2e.mjs', 'ext-identity-e2e.mjs', 'ext-runtime-e2e.mjs', 'ext-api-gaps-e2e.mjs', 'app-links-e2e.mjs', 'blocker-retry-e2e.mjs', 'https-first-e2e.mjs', 'ext-probe-e2e.mjs', 'permission-prompts.mjs', 'permission-state.mjs', 'requirements-e2e.mjs', 'p0-rows.mjs', 'p1-rows.mjs', 'p1-rows-c.mjs', 'p1-safety.mjs', 'p0-standins.mjs', 'engine-age.mjs', 'no-window-drag.mjs', 'page-parity.mjs', 'parity.mjs', 'notes-3.mjs', 'signin-2.mjs', 'notes-4.mjs', 'soak-findings-e2e.mjs', 'restore-state-e2e.mjs', 'site-compat-e2e.mjs', 'security-hunt-e2e.mjs', 'protocol-gesture-e2e.mjs', 'core-dataloss-e2e.mjs', 'core2-e2e.mjs']) {
  const r = spawnSync(process.execPath, ['--disable-warning=MODULE_TYPELESS_PACKAGE_JSON', path.join(here, file)], { stdio: 'inherit' })
  if (r.status !== 0) {
    console.error(`FAILED: ${file}`)
    process.exit(r.status ?? 1)
  }
}
console.log('all tests passed')
