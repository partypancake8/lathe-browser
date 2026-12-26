// npm run sitecheck: real sites over the real network, measured from inside the app. The built app starts hidden
// on a temp profile with SWYR_TEST=1 and SWYR_SITECHECK=<file>; its main process opens each site in a normal tab,
// samples it, writes the rows and quits (src/main/test/SiteCheck.ts). Nothing attaches to the app (no remote
// debugging, no automation switches), so the sites see what a person's copy of swyr shows them.
// Rows: YouTube plays 60 s with no player error, Google search shows results, Reddit loads, Google Docs reaches the
// editor or the normal sign-in page, the ChatGPT login page shows its form. Each row is pass, fail or skipped-automation (only if a page still saw
// navigator.webdriver === true). Results: qa/out/sitecheck-results.json. Exits 0 when no row is fail.
//
// npm run sitecheck -- --sweep [--only key,key] [--out file.txt]: the site sweep. SWEEP_SITES below (public pages,
// signed out; nothing is clicked or typed) are each loaded twice, by two hidden apps on temp profiles running side by
// side, ad blocker on in one and off in the other, two tabs at a time in each (four page loads at most). Each load
// records the main frame result, blank or spinner after it settles, console errors and uncaught errors, a renderer
// crash and elements computed as app-region drag. Results: qa/out/sitesweep-results.json and a text table
// (qa/out/sitesweep.txt, or --out). A site whose result differs with the blocker on is listed first. Exits 0 when
// the run completed, whatever the sites did.
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { ensureBuilt, outDir, repo, tempProfile } from './lib.mjs'
import { guardArgs, testElectron } from '../tests/harness.mjs'
import { watchdog } from './watchdog.mjs'

// the sweep's pages: well known public sites of every kind, signed out. Never add a page that needs a person's
// account or a page with a person's name in it.
export const SWEEP_SITES = [
  // search
  ['google', 'search', 'https://www.google.com/'],
  ['bing', 'search', 'https://www.bing.com/'],
  ['duckduckgo', 'search', 'https://duckduckgo.com/'],
  ['brave-search', 'search', 'https://search.brave.com/'],
  ['yahoo', 'search', 'https://www.yahoo.com/'],
  // webmail sign-in pages
  ['gmail', 'webmail', 'https://mail.google.com/'],
  ['outlook', 'webmail', 'https://outlook.live.com/mail/'],
  ['proton-mail', 'webmail', 'https://account.proton.me/login'],
  ['yahoo-mail', 'webmail', 'https://login.yahoo.com/'],
  ['icloud', 'webmail', 'https://www.icloud.com/mail'],
  // docs and office suites
  ['google-docs', 'docs', 'https://docs.google.com/document/u/0/'],
  ['google-drive', 'docs', 'https://drive.google.com/'],
  ['office', 'docs', 'https://www.office.com/'],
  ['notion', 'docs', 'https://www.notion.so/login'],
  ['dropbox', 'docs', 'https://www.dropbox.com/login'],
  // video
  ['youtube', 'video', 'https://www.youtube.com/'],
  ['vimeo', 'video', 'https://vimeo.com/'],
  ['twitch', 'video', 'https://www.twitch.tv/'],
  ['netflix', 'video', 'https://www.netflix.com/login'],
  ['tiktok', 'video', 'https://www.tiktok.com/explore'],
  // music
  ['spotify', 'music', 'https://open.spotify.com/'],
  ['apple-music', 'music', 'https://music.apple.com/us/new'],
  ['soundcloud', 'music', 'https://soundcloud.com/'],
  ['youtube-music', 'music', 'https://music.youtube.com/'],
  // social
  ['x', 'social', 'https://x.com/'],
  ['reddit', 'social', 'https://www.reddit.com/'],
  ['instagram', 'social', 'https://www.instagram.com/'],
  ['facebook', 'social', 'https://www.facebook.com/'],
  ['linkedin', 'social', 'https://www.linkedin.com/login'],
  ['bluesky', 'social', 'https://bsky.app/'],
  ['threads', 'social', 'https://www.threads.com/'],
  // shopping
  ['amazon', 'shopping', 'https://www.amazon.com/'],
  ['ebay', 'shopping', 'https://www.ebay.com/'],
  ['etsy', 'shopping', 'https://www.etsy.com/'],
  ['target', 'shopping', 'https://www.target.com/'],
  ['walmart', 'shopping', 'https://www.walmart.com/'],
  ['bestbuy', 'shopping', 'https://www.bestbuy.com/'],
  // news
  ['nytimes', 'news', 'https://www.nytimes.com/'],
  ['bbc', 'news', 'https://www.bbc.com/news'],
  ['theverge', 'news', 'https://www.theverge.com/'],
  ['cnn', 'news', 'https://www.cnn.com/'],
  ['guardian', 'news', 'https://www.theguardian.com/us'],
  ['washingtonpost', 'news', 'https://www.washingtonpost.com/'],
  // developer sites
  ['github', 'dev', 'https://github.com/'],
  ['stackoverflow', 'dev', 'https://stackoverflow.com/questions'],
  ['mdn', 'dev', 'https://developer.mozilla.org/en-US/'],
  ['npm', 'dev', 'https://www.npmjs.com/'],
  ['gitlab', 'dev', 'https://gitlab.com/users/sign_in'],
  ['vercel', 'dev', 'https://vercel.com/'],
  // maps
  ['google-maps', 'maps', 'https://www.google.com/maps'],
  ['apple-maps', 'maps', 'https://maps.apple.com/'],
  ['openstreetmap', 'maps', 'https://www.openstreetmap.org/'],
  // chat apps
  ['discord', 'chat', 'https://discord.com/login'],
  ['slack', 'chat', 'https://slack.com/signin'],
  ['whatsapp', 'chat', 'https://web.whatsapp.com/'],
  ['telegram', 'chat', 'https://web.telegram.org/a/'],
  ['messenger', 'chat', 'https://www.messenger.com/'],
  ['teams', 'chat', 'https://teams.microsoft.com/'],
  // school tools
  ['canvas', 'school', 'https://canvas.instructure.com/login/canvas'],
  ['gradescope', 'school', 'https://www.gradescope.com/'],
  ['piazza', 'school', 'https://piazza.com/account/login'],
  // bank and payment sign-in pages
  ['paypal', 'bank', 'https://www.paypal.com/signin'],
  ['chase', 'bank', 'https://www.chase.com/'],
  ['bankofamerica', 'bank', 'https://www.bankofamerica.com/'],
  ['venmo', 'bank', 'https://venmo.com/'],
  ['stripe', 'bank', 'https://dashboard.stripe.com/login'],
  // chat assistants
  ['chatgpt', 'assistant', 'https://chatgpt.com/auth/login'],
  ['gemini', 'assistant', 'https://gemini.google.com/'],
  ['perplexity', 'assistant', 'https://www.perplexity.ai/'],
  ['copilot', 'assistant', 'https://copilot.microsoft.com/'],
  ['mistral', 'assistant', 'https://chat.mistral.ai/'],
  // design tools
  ['figma', 'design', 'https://www.figma.com/login'],
  ['canva', 'design', 'https://www.canva.com/'],
  ['excalidraw', 'design', 'https://excalidraw.com/'],
  ['miro', 'design', 'https://miro.com/login/'],
  // cloud consoles
  ['aws', 'cloud', 'https://console.aws.amazon.com/'],
  ['azure', 'cloud', 'https://portal.azure.com/'],
  ['gcp', 'cloud', 'https://console.cloud.google.com/'],
  ['cloudflare', 'cloud', 'https://dash.cloudflare.com/login']
].map(([key, kind, url]) => ({ key, kind, url }))

/** a short verdict for one load */
export function sweepVerdict(r) {
  if (!r) return 'missing'
  if (r.crashed) return 'crashed'
  if (r.load !== 'ok') return r.load
  if (r.spinner) return 'spinner'
  if (r.blank) return 'blank'
  return 'ok'
}

/**
 * what differs between the blocker-on and blocker-off loads of one site: a different verdict, much less page
 * (under half the text or elements), uncaught errors only with the blocker on, or console errors that only show up
 * with it on. Returns a list of short reasons; empty when the two agree.
 */
export function sweepDiff(on, off) {
  if (!on || !off) return ['one of the two loads is missing']
  const out = []
  const von = sweepVerdict(on)
  const voff = sweepVerdict(off)
  if (von !== voff) out.push(`verdict on=${von} off=${voff}`)
  if (off.textLength >= 200 && on.textLength < off.textLength * 0.5) out.push(`text on=${on.textLength} off=${off.textLength}`)
  if (off.elements >= 100 && on.elements < off.elements * 0.5) out.push(`elements on=${on.elements} off=${off.elements}`)
  if (on.uncaught > off.uncaught) out.push(`uncaught on=${on.uncaught} off=${off.uncaught}: ${on.firstUncaught}`)
  if (on.crashed && !off.crashed) out.push(`crash with blocker on: ${on.crashed}`)
  return out
}

/** the text table: one row per site, both loads, then the differences */
export function sweepTable(rowsOn, rowsOff, sites = SWEEP_SITES) {
  const byKey = (rows) => new Map(rows.map((r) => [r.key, r]))
  const on = byKey(rowsOn)
  const off = byKey(rowsOff)
  const pad = (v, n) => String(v).slice(0, n).padEnd(n)
  const lines = [
    [pad('site', 15), pad('kind', 9), pad('on', 22), pad('off', 22), pad('text on/off', 13), pad('errs on/off', 11), pad('uncaught', 9), pad('drag', 5), pad('blocked', 7), 'diff'].join(' ')
  ]
  const diffs = []
  for (const s of sites) {
    const a = on.get(s.key)
    const b = off.get(s.key)
    const d = sweepDiff(a, b)
    if (d.length) diffs.push({ key: s.key, reasons: d })
    lines.push(
      [
        pad(s.key, 15),
        pad(s.kind, 9),
        pad(sweepVerdict(a), 22),
        pad(sweepVerdict(b), 22),
        pad(`${a?.textLength ?? '-'}/${b?.textLength ?? '-'}`, 13),
        pad(`${a?.consoleErrors ?? '-'}/${b?.consoleErrors ?? '-'}`, 11),
        pad(`${a?.uncaught ?? '-'}/${b?.uncaught ?? '-'}`, 9),
        pad(Math.max(a?.dragElements ?? 0, b?.dragElements ?? 0), 5),
        pad(a?.blocked ?? '-', 7),
        d.length ? 'DIFF' : ''
      ].join(' ')
    )
  }
  return { text: lines.join('\n'), diffs }
}

async function sweep() {
  const arg = (name) => {
    const i = process.argv.indexOf(name)
    return i >= 0 ? process.argv[i + 1] : undefined
  }
  const only = arg('--only')?.split(',')
  const sites = only ? SWEEP_SITES.filter((s) => only.includes(s.key)) : SWEEP_SITES
  const txt = path.resolve(arg('--out') ?? path.join(outDir, 'sitesweep.txt'))
  // the in-app run limit is about 50 s per two sites plus 90 s; this one stops the apps by PID if that fails
  const limitMs = (150 + Math.ceil(sites.length / 2) * 50) * 1000
  watchdog('sitesweep', Math.ceil(limitMs / 60000) + 2)
  ensureBuilt()
  fs.mkdirSync(outDir, { recursive: true })
  const electron = testElectron()
  const runOne = (adblock) => {
    const tag = adblock ? 'on' : 'off'
    const cfg = path.join(outDir, `sitesweep-sites-${tag}.json`)
    const file = path.join(outDir, `sitesweep-${tag}.json`)
    fs.writeFileSync(cfg, JSON.stringify({ sites, adblock, slots: 2 }))
    fs.rmSync(file, { force: true })
    const env = { ...process.env, SWYR_TEST: '1', SWYR_SKIP_ONBOARDING: '1', SWYR_USER_DATA: tempProfile('sitesweep-' + tag), SWYR_SITECHECK: file, SWYR_SITESWEEP: cfg }
    delete env.SWYR_AUDIO
    const child = spawn(electron, [...guardArgs, path.join(repo, 'out/main/index.js')], { env, stdio: ['ignore', 'pipe', 'pipe'] })
    const log = []
    child.stdout.on('data', (d) => log.push(String(d)))
    child.stderr.on('data', (d) => log.push(String(d)))
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        console.log(`app ${child.pid} (${tag}) still running after ${limitMs / 1000} s; stopping it`)
        process.kill(child.pid, 'SIGKILL')
      }, limitMs)
      child.once('exit', () => {
        clearTimeout(timer)
        fs.writeFileSync(path.join(outDir, `sitesweep-${tag}.log`), log.join(''))
        let data = { meta: {}, rows: [] }
        try {
          data = JSON.parse(fs.readFileSync(file, 'utf8'))
        } catch {
          /* no rows */
        }
        resolve(data)
      })
    })
  }
  const [on, off] = await Promise.all([runOne(true), runOne(false)])
  const { text, diffs } = sweepTable(on.rows, off.rows, sites)
  const detail = []
  for (const d of diffs) {
    const a = on.rows.find((r) => r.key === d.key)
    const b = off.rows.find((r) => r.key === d.key)
    detail.push(`${d.key}: ${d.reasons.join('; ')}\n    on:  "${a?.snippet ?? ''}"\n    off: "${b?.snippet ?? ''}"`)
  }
  const problems = []
  for (const r of [...on.rows, ...off.rows]) {
    const v = sweepVerdict(r)
    if (v !== 'ok' || r.uncaught || r.dragElements) problems.push(`${r.key} (blocker ${r.adblock ? 'on' : 'off'}): ${v}; errors ${r.consoleErrors} first "${r.firstError}" @ ${r.firstErrorSource}; uncaught ${r.uncaught} ${r.firstUncaught}; drag ${r.dragElements}/${r.dragRules} rules; final ${r.finalUrl}; text "${r.snippet ?? ''}"`)
  }
  const out = [
    `site sweep: ${sites.length} sites, blocker on (lists ${on.meta?.lists ?? '?'}) and off; ${diffs.length} differ`,
    `rerun: npm run sitecheck -- --sweep`,
    '',
    text,
    '',
    'differences between blocker on and off:',
    ...(detail.length ? detail : ['none']),
    '',
    'web features a page sees (blocker on app; off app in the json):',
    JSON.stringify(on.meta?.webApis ?? 'not probed'),
    '',
    'loads that were not ok, had uncaught errors or drag elements:',
    ...(problems.length ? problems : ['none'])
  ].join('\n')
  fs.writeFileSync(txt, out + '\n')
  fs.writeFileSync(path.join(outDir, 'sitesweep-results.json'), JSON.stringify({ on, off, diffs }, null, 2) + '\n')
  console.log(out)
  console.log(`sitesweep: ${on.rows.length} + ${off.rows.length} loads -> ${txt}`)
  process.exit(0)
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname)
// imported (by the unit checks) for the site list and the comparison, nothing runs
if (isMain) await (process.argv.includes('--sweep') ? sweep() : main())

async function main() {
  watchdog('sitecheck', 5)

  // the app has its own run limit (220 s); this one stops it by PID if even that fails
  const TIMEOUT_MS = 4 * 60 * 1000

  ensureBuilt()
  fs.mkdirSync(outDir, { recursive: true })
  const file = path.join(outDir, 'sitecheck-results.json')
  fs.rmSync(file, { force: true })

  // the test copy of Electron: no Dock icon and no activation from the moment it starts
  const electron = testElectron()
  const env = { ...process.env, SWYR_TEST: '1', SWYR_SKIP_ONBOARDING: '1', SWYR_USER_DATA: tempProfile('sitecheck'), SWYR_SITECHECK: file }
  delete env.SWYR_AUDIO // pages stay muted
  const child = spawn(electron, [...guardArgs, path.join(repo, 'out/main/index.js')], { env, stdio: ['ignore', 'pipe', 'pipe'] })
  const log = []
  child.stdout.on('data', (d) => log.push(String(d)))
  child.stderr.on('data', (d) => log.push(String(d)))
  let timedOut = false
  const code = await new Promise((resolve) => {
    const timer = setTimeout(() => {
      timedOut = true
      console.log(`app ${child.pid} still running after ${TIMEOUT_MS / 1000} s; stopping it`)
      process.kill(child.pid, 'SIGTERM')
      setTimeout(() => child.exitCode === null && child.signalCode === null && process.kill(child.pid, 'SIGKILL'), 3000).unref()
    }, TIMEOUT_MS)
    child.once('exit', (c, sig) => {
      clearTimeout(timer)
      resolve(c ?? sig)
    })
  })

  const lastStep = () => (log.join('').match(/\[sitecheck\] [^\n]*/g) ?? []).pop() ?? ''
  let rows = []
  try {
    rows = JSON.parse(fs.readFileSync(file, 'utf8')).rows ?? []
  } catch {
    rows = []
  }
  const expected = ['youtube video plays for 60 s', 'google search results load', 'reddit loads', 'google docs reaches the editor or the sign-in page', 'chatgpt login page loads']
  for (const name of expected) {
    if (!rows.some((r) => r.name === name)) rows.push({ name, status: 'fail', pass: false, driver: 'in-process', webdriver: null, detail: timedOut ? `runner timed out (${lastStep() || 'no step reported'})` : `no result (app exit ${code})` })
  }
  fs.writeFileSync(file, JSON.stringify({ rows }, null, 2) + '\n')
  for (const r of rows) console.log(`${r.status.toUpperCase()} ${r.name}: ${r.detail}`)
  const n = (st) => rows.filter((r) => r.status === st).length
  if (n('fail')) console.log('app output tail:\n' + log.join('').slice(-1500))
  console.log(`sitecheck: ${n('pass')} pass, ${n('skipped-automation')} skipped-automation, ${n('fail')} fail -> ${file}`)
  process.exit(n('fail') === 0 ? 0 : 1)
}
