// Test mode in a packaged app: the one place that decides which test switches (environment variables) it may read.
// index.ts applies it before any other module of swyr runs, by taking the others out of process.env, so a module that
// reads a switch needs no check of its own. No electron import here: tests/unit.mjs runs these functions as they are.
import fs from 'node:fs'

type Env = Record<string, string | undefined>

/** what the tests of the packaged app start it with (tests/packaged.mjs, tests/packaged-platform.mjs) */
const PACKAGED_TESTS = new Set(['SWYR_TEST', 'SWYR_TEST_STDIO', 'SWYR_USER_DATA', 'SWYR_NATIVE_HOST_DIRS'])

/** settings for a person who starts swyr from a terminal, not test switches: a log and which screen picker asks */
const NOT_TEST = new Set(['SWYR_NATIVE_DEBUG', 'SWYR_SCREEN_PICKER'])

/** a test switch, or the address a development run loads swyr's own pages from */
const isTestSwitch = (name: string): boolean => (name.startsWith('SWYR_') && !NOT_TEST.has(name)) || name === 'ELECTRON_RENDERER_URL'

function isEmptyFolder(dir: string | undefined): boolean {
  if (!dir) return false
  try {
    return fs.readdirSync(dir).length === 0
  } catch {
    return false
  }
}

/** whether test mode may be on: in a packaged app, only with SWYR_USER_DATA naming an empty folder */
export function testModeAllowed(env: Env, packaged: boolean): boolean {
  return !packaged || isEmptyFolder(env.SWYR_USER_DATA)
}

/** takes the test switches a packaged app does not read out of env */
export function limitTestSwitches(env: Env, packaged: boolean): void {
  if (!packaged) return
  const allowed = env.SWYR_TEST === '1' && testModeAllowed(env, packaged)
  for (const name of Object.keys(env)) if (isTestSwitch(name) && !(allowed && PACKAGED_TESTS.has(name))) delete env[name]
}
