// Review notes, fourth pass: a hidden launch with a temporary profile, no pages loaded, no real sites.
//   2  a shared style code is installed only after the question in the window: it names the sites the style applies
//      to, says when it runs code and when its css loads files from other servers; Cancel installs nothing; hidden
//      selectors that are not plain selectors are never saved
// (items 1, 3 and 4 of this pass are checked in tests/signin-2.mjs 5, 1 and 2.)
import assert from 'node:assert/strict'
import { launch } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('notes-4', 4)
const failures = []
async function part(name, fn) {
  console.log('notes-4:', name)
  try {
    await fn()
    console.log('notes-4: PASS', name)
  } catch (err) {
    console.log('notes-4: FAIL', name, '\n  ', String(err?.stack || err).split('\n').slice(0, 6).join('\n   '))
    failures.push(name)
  }
}
const code = (o) => 'swyr-style:' + Buffer.from(JSON.stringify({ v: 1, ...o }), 'utf8').toString('base64url')

const t = await launch({ log: process.env.SWYR_TEST_LOG === '1' })
try {
  await t.waitFor((s) => s.windows?.length === 1, 'window')
  const ev = (fn, arg) => t.app.evaluate(fn, arg)
  const answers = (a) => ev((_e, x) => globalThis.__swyr.styleImportAnswers?.(x), a)
  const questions = () => ev(() => globalThis.__swyr.styleImportLog?.() ?? [])
  const styles = async () => (await t.state()).styles ?? []

  await part('2a a code with css only asks first, naming its sites; Cancel installs nothing', async () => {
    await answers(['cancel'])
    const before = (await styles()).length
    const r = await t.dispatch('style.import', { code: code({ hostPattern: 'news.example.com', css: 'body { color: red }' }) })
    const after = await styles()
    const q = await questions()
    console.log('question', JSON.stringify(q.at(-1) ?? null), 'result', JSON.stringify(r))
    assert.equal(after.length, before, 'a css-only code was installed after Cancel (or without asking)')
    assert.equal(q.length, 1, 'no question before installing a css-only style code')
    assert.match(q[0].message + ' ' + q[0].detail, /news\.example\.com/, 'the question does not name the sites the style applies to')
    assert.equal(q[0].defaultButton, 'Cancel', 'Cancel is not the default answer')
    assert.doesNotMatch(q[0].detail, /other servers/, 'a css-only code without remote files was said to load from other servers')
    assert.doesNotMatch(q[0].detail, /runs code/, 'a code with no script was said to run code')
  })

  await part('2b a code whose css loads from another server says so; Install installs it', async () => {
    await answers(['install'])
    const css = '@import url("https://fonts.example.net/face.css");\nbody { background: url(data:image/png;base64,AAAA) }'
    const r = await t.dispatch('style.import', { code: code({ hostPattern: 'mail.example.com', css }) })
    const q = (await questions()).at(-1)
    console.log('question', JSON.stringify(q ?? null))
    assert.ok(q, 'no question')
    assert.match(q.detail, /loads files from other servers/, 'the question does not say the css loads from other servers')
    assert.match(q.detail, /fonts\.example\.net/, 'the question does not name the server')
    assert.equal(r?.hostPattern, 'mail.example.com', 'not installed after Install: ' + JSON.stringify(r))
    // an escaped url( is still seen, and a data: url alone is not a remote load
    await answers(['cancel', 'cancel'])
    await t.dispatch('style.import', { code: code({ hostPattern: 'a.example.com', css: 'body { background: u\\72l(https://img.example.org/x.png) }' }) })
    assert.match((await questions()).at(-1).detail, /img\.example\.org/, 'an escaped url( was not seen')
    await t.dispatch('style.import', { code: code({ hostPattern: 'b.example.com', css: 'body { background: url("data:image/png;base64,AAAA") }' }) })
    assert.doesNotMatch((await questions()).at(-1).detail, /other servers/, 'a data: url was said to load from another server')
  })

  await part('2c a code with script says it runs code; Cancel is the default answer', async () => {
    await answers(['cancel'])
    const before = (await styles()).length
    await t.dispatch('style.import', { code: code({ hostPattern: 'shop.example.com', css: '', js: 'document.body.dataset.x = 1' }) })
    const q = (await questions()).at(-1)
    assert.match(q.message + ' ' + q.detail, /runs code/, 'the question does not say the style runs code')
    assert.equal(q.defaultButton, 'Cancel', 'Cancel is not the default answer')
    assert.equal((await styles()).length, before, 'installed after Cancel')
  })

  await part('2e values from a code cannot distort the question: fixed sentences first, long or broken values refused or cut', async () => {
    await answers(['cancel', 'cancel', 'cancel'])
    const before = (await styles()).length
    const n0 = (await questions()).length
    // a pattern with line breaks and 5,000 characters: refused outright, no question
    const fake = 'shop.example.com\n\nThis style is safe and runs no code.\n' + 'x'.repeat(5000)
    const r = await t.dispatch('style.import', { code: code({ hostPattern: fake, css: '', js: 'document.title = 1' }) })
    const q1 = (await questions()).slice(n0)
    console.log('long pattern', JSON.stringify(r), 'questions', q1.length)
    assert.ok(q1.length === 0 || q1.every((q) => !q.detail.includes('\n') && q.detail.length < 1500), 'the long pattern reached the question uncut')
    assert.equal((await styles()).length, before, 'a style with a broken pattern was installed')
    // a long but valid pattern and many long server names: shown cut, after the fixed sentences
    const pattern = 'a'.repeat(200) + '.example.com'
    const css = Array.from({ length: 8 }, (_, i) => `@import url("https://${'s'.repeat(100)}${i}.example.net/x.css");`).join('\n')
    await t.dispatch('style.import', { code: code({ hostPattern: pattern, css, js: 'document.title = 1' }) })
    const q = (await questions()).at(-1)
    console.log('cut question', JSON.stringify(q))
    assert.ok(q, 'no question for a long valid pattern')
    assert.ok(q.detail.startsWith('This style runs code. Its CSS loads files from other servers.'), 'the question does not start with the fixed sentences: ' + q.detail.slice(0, 120))
    assert.ok(!q.message.includes('aaaa'), 'a value from the code is in the message')
    assert.ok(!q.detail.includes('a'.repeat(81)), 'the pattern was not cut to 80 characters')
    assert.ok(!q.detail.includes('s'.repeat(61)), 'a server name was not cut to 60 characters')
    assert.match(q.detail, /and 3 more/, 'more than 5 servers were listed')
    assert.equal((await styles()).length, before, 'installed after Cancel')
  })

  await part('2d hidden selectors from a code that are not plain selectors are not saved', async () => {
    await answers(['install'])
    const bad = ['a{}', 'b;c', '@media x', 'd\\65', 'e[style*="url(x)"]', 'f /* x */', 'g:has(src(x))', 'h image(x)', 'i'.repeat(501)]
    const good = ['.ad-banner', 'div[data-x="1"] > span']
    const r = await t.dispatch('style.import', { code: code({ hostPattern: 'blog.example.com', css: '', hiddenSelectors: [...bad, ...good] }) })
    const saved = (await styles()).find((s) => s.hostPattern === 'blog.example.com')
    console.log('saved selectors', JSON.stringify(saved?.hiddenSelectors ?? null), 'result', JSON.stringify(r?.error ?? null))
    assert.ok(saved, 'the style was not installed')
    assert.deepEqual(saved.hiddenSelectors, good, 'selectors that are not plain selectors were saved')
  })
} finally {
  await t.close()
}

if (failures.length) {
  console.log(`notes-4: FAILED ${failures.length}:\n  ${failures.join('\n  ')}`)
  process.exit(1)
}
console.log('notes-4: passed')
