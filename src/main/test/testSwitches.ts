// Test mode in a packaged app: the one place that decides which test switches (environment variables) it may read.
// index.ts applies it before any other module of swyr runs, by taking the others out of process.env, so a module that
// reads a switch needs no check of its own. No electron import here: tests/unit.mjs runs these functions as they are.
import fs from 'node:fs'
import path from 'node:path'

type Env = Record<string, string | undefined>

/** what the tests of the packaged app start it with (tests/packaged.mjs, tests/packaged-platform.mjs) */
const PACKAGED_TESTS = new Set(['SWYR_TEST', 'SWYR_TEST_STDIO', 'SWYR_USER_DATA', 'SWYR_NATIVE_HOST_DIRS'])

/** settings for a person who starts swyr from a terminal, not test switches: a log and which screen picker asks */
const NOT_TEST = new Set(['SWYR_NATIVE_DEBUG', 'SWYR_SCREEN_PICKER'])

/** a test switch, or the address a development run loads swyr's own pages from */
const isTestSwitch = (name: string): boolean => (name.startsWith('SWYR_') && !NOT_TEST.has(name)) || name === 'ELECTRON_RENDERER_URL'

/** the real path of a folder that is empty, or null; '..' is taken out before links are followed, as index.ts does */
function emptyFolder(dir: string | undefined): string | null {
  if (!dir) return null
  try {
    const real = fs.realpathSync(path.resolve(dir))
    return fs.readdirSync(real).length === 0 ? real : null
  } catch {
    return null
  }
}

/**
 * Takes the test switches a packaged app does not read out of env. It has test mode only with SWYR_USER_DATA naming an
 * empty folder, and SWYR_USER_DATA then becomes the real path of the folder that was checked.
 */
export function limitTestSwitches(env: Env, packaged: boolean): void {
  if (!packaged) return
  const dataFolder = env.SWYR_TEST === '1' ? emptyFolder(env.SWYR_USER_DATA) : null
  for (const name of Object.keys(env)) if (isTestSwitch(name) && !(dataFolder && PACKAGED_TESTS.has(name))) delete env[name]
  if (dataFolder) env.SWYR_USER_DATA = dataFolder
}
