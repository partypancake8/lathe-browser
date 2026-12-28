// Pure checks for Live Folder sources (round 3b): the RSS/Atom parser, the fixture reader and GitHub queries.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { parseFeed, parseFixture, githubQuery, decodeEntities } from '../src/main/livefolders/feed.ts'

// how the reading time grows with the length of a hostile text, in a process of its own: node livefolders-unit.mjs --grows [part of a name]
if (process.argv.includes('--grows')) {
  const fill = (part, size) => part.repeat(Math.ceil(size / part.length))
  const item = (inner) => `<rss><item>${inner}</item></rss>`
  const titled = (title) => item(`<title>${title}</title><link>https://a.example/</link>`)
  const TEXTS = {
    'comments': (n) => fill('<!--', n),
    'comments in a feed': (n) => `<rss>${fill('<!--', n)}</rss>`,
    'CDATA': (n) => fill('<![CDATA[', n),
    'processing instructions': (n) => `<rss>${fill('<?', n)}?>`,
    'instructions ahead': (n) => fill('<?', n),
    'ends': (n) => `<rss>${fill('?>', n)}`,
    'end tags': (n) => `<rss>${fill('</rss ', n)}`,
    'end tags of nothing': (n) => `<rss>${fill('</a>', n)}</rss>`,
    'whole comments': (n) => `<rss>${fill('<!---->', n)}`,
    'doctypes': (n) => fill('<!x [', n),
    'whole doctypes': (n) => fill('<!x []>', n),
    'white space': (n) => `<rss>${fill(' ', n)}x`,
    'white space in tags': (n) => `<rss><a${fill(' ', n)}`,
    'items': (n) => `<rss>${fill('<item>', n)}</rss>`,
    'both kinds': (n) => `<rss>${fill('<item><entry>', n)}</rss>`,
    'open elements': (n) => `<rss>${fill('<a><b>', n)}</rss>`,
    'open elements ahead': (n) => fill('<a><b></a>', n),
    'prefixes': (n) => `<rss>${fill('<a:', n)}</rss>`,
    'a long name': (n) => `<${fill('a', n)}`,
    'scripts': (n) => `<rss>${fill('<script>', n)}</rss>`,
    'whole scripts': (n) => fill('<script></script>', n),
    'open quotes': (n) => fill('<a b="\'', n),
    'quotes in turn': (n) => fill(`<a b="'" c='"' `, n),
    'links in an item': (n) => item(fill('<link>', n)),
    'whole links in an item': (n) => item(fill('<link>a</link>', n)),
    'open links in an item': (n) => item(fill('<link ', n)),
    'open links in an entry': (n) => `<feed><entry>${fill('<link ', n)}</entry></feed>`,
    'CDATA in a title': (n) => titled(fill('<![CDATA[', n)),
    'whole CDATA in a title': (n) => titled(fill('<![CDATA[<]]>', n)),
    'tags in a title': (n) => titled(fill('<', n)),
    'tags in the CDATA of a title': (n) => titled(`<![CDATA[${fill('<', n)}]]>`),
    'ampersands in a title': (n) => titled(fill('&#', n)),
    'attributes': (n) => `<feed><entry><link ${fill(" href='", n)}></entry></feed>`,
    'NUL marks after CDATA': (n) => titled(`<![CDATA[${fill('<>', n / 2)}]]>${fill('\u00000\u0000', n / 2)}`)
  }
  const wanted = process.argv[process.argv.indexOf('--grows') + 1] ?? ''
  const jobs = Object.entries(TEXTS).map(([name, text]) => [name, text, (t) => {
    try {
      parseFeed(t)
    } catch (err) {
      assert.match(err.message, /not an RSS or Atom feed|cut off/, name)
    }
  }])
  if (wanted === 'marks in an address') {
    const { applyEntries } = await liveFolders()
    jobs.push([wanted, (n) => `https://a.example/${fill('#', n)}\nx`, (url) => {
      const folder = { id: 'lf', kind: 'liveFolder', section: 'pinned', live: {} }
      const state = { items: [folder] }
      const core = { windows: [], store: { state, update: (fn) => fn(state) } }
      // the second refresh compares the listed address with the one of the page the first one made
      for (let i = 0; i < 2; i++) assert.equal(applyEntries(core, folder, [{ title: 'a', url }, { title: 'b', url: `${url}y` }]), 1)
      assert.equal(state.items.length, 2)
    }])
  }
  const MB = 1024 * 1024
  for (const [name, text, read] of jobs.filter(([name]) => name.includes(wanted))) {
    console.log(`reading ${name}`)
    const [small, large] = [text(MB), text(4 * MB)]
    const best = [Infinity, Infinity]
    for (let i = 0; i < 3; i++)
      for (const [k, t] of [small, large].entries()) {
        const t0 = performance.now()
        read(t)
        best[k] = Math.min(best[k], performance.now() - t0)
      }
    console.log(`  ${best.map(Math.round).join(' and ')} ms`)
    // four times the text: about 4 times the time when it grows with the length, 16 times when with its square
    assert.ok(best[1] < 8 * best[0] + 100, `${name}: 1 MB ${Math.round(best[0])} ms, 4 MB ${Math.round(best[1])} ms`)
  }
  process.exit(0)
}

/** the main process's Live Folders module, with a stand-in for electron */
async function liveFolders() {
  const { registerHooks } = await import('node:module')
  registerHooks({
    resolve(specifier, context, next) {
      if (specifier === 'electron') return { url: 'data:text/javascript,export const app = {}, safeStorage = {}', shortCircuit: true }
      if (specifier.startsWith('@shared/')) return { url: new URL(`../src/shared/${specifier.slice(8)}.ts`, import.meta.url).href, shortCircuit: true }
      if (/^\.\.?\/[\w/]+$/.test(specifier) && context.parentURL?.includes('/src/')) return { url: new URL(`${specifier}.ts`, context.parentURL).href, shortCircuit: true }
      return next(specifier, context)
    }
  })
  return import('../src/main/livefolders/LiveFolders.ts')
}

let n = 0
const test = (name, fn) => {
  fn()
  n++
  console.log('ok', name)
}

test('feed: RSS 2.0 items with CDATA titles and entities', () => {
  const xml = `<?xml version="1.0"?><rss version="2.0"><channel><title>Blog</title><link>https://blog.example/</link>
    <item><title><![CDATA[First <b>post</b>]]></title><link>https://blog.example/1</link></item>
    <item><title>Tom &amp; Jerry &#8217;s</title><link> https://blog.example/2 </link></item>
    <item><title>No link</title><guid isPermaLink="false">abc</guid></item>
    <item><title>Guid link</title><guid>https://blog.example/3</guid></item>
  </channel></rss>`
  assert.deepEqual(parseFeed(xml), [
    { title: 'First post', url: 'https://blog.example/1' },
    { title: 'Tom & Jerry ’s', url: 'https://blog.example/2' },
    { title: 'Guid link', url: 'https://blog.example/3' }
  ])
})

test('feed: Atom entries prefer the alternate link', () => {
  const xml = `<feed xmlns="http://www.w3.org/2005/Atom"><title>F</title><link href="https://x.example/"/>
    <entry><title type="html">A &lt;one&gt;</title><link rel="self" href="https://x.example/a.atom"/><link rel="alternate" href="https://x.example/a"/></entry>
    <entry><title>B</title><link href='https://x.example/b'/></entry>
  </feed>`
  assert.deepEqual(parseFeed(xml), [
    { title: 'A <one>', url: 'https://x.example/a' },
    { title: 'B', url: 'https://x.example/b' }
  ])
})

test('feed: limit and entities', () => {
  const items = Array.from({ length: 5 }, (_, i) => `<item><title>t${i}</title><link>https://e.example/${i}</link></item>`).join('')
  assert.equal(parseFeed(`<rss><channel>${items}</channel></rss>`, 3).length, 3)
  assert.equal(decodeEntities('&lt;a&gt; &#x41; &unknown;'), '<a> A &unknown;')
})

const refused = (text, why) => assert.throws(() => parseFeed(text), why, text.slice(0, 200))

test('feed: text in which no feed root opens is refused; a feed without entries is not', () => {
  for (const text of ['', '  \n', 'Service unavailable', '{"items":[]}', '<!doctype html><html><head><title>Sign in</title></head><body><p>Sign in</p></body></html>', '<!-- <rss></rss> --><html></html>', '<feeds></feeds>']) refused(text, /not an RSS or Atom feed/)
  for (const text of [
    '<rss version="2.0"><channel><title>F</title></channel></rss>',
    '\ufeff<?xml version="1.0"?>\n<?xml-stylesheet href="a.xsl"?><!-- <html> --><!DOCTYPE rss [<!ENTITY a "b">]>\n<rss>\n</rss>\n',
    '<feed xmlns="http://www.w3.org/2005/Atom"/>',
    '<atom:feed xmlns:atom="http://www.w3.org/2005/Atom"></atom:feed>',
    '<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"></rdf:RDF>'
  ])
    assert.deepEqual(parseFeed(text), [], text)
})

const ITEM = '<item><title>a</title><link>https://a.example/1</link></item>'
const FOUND = [{ title: 'a', url: 'https://a.example/1' }]

test('feed: what stands before the root is ignored', () => {
  for (const before of ['<br />\n<b>Warning</b>: something is old in <b>feed.php</b> on line <b>3</b><br />\n<?xml version="1.0"?>', 'Notice: x < y\n', '<!-- not closed\n', '<!-- <feed> -->'])
    assert.deepEqual(parseFeed(`${before}<rss version="2.0"><channel>${ITEM}</channel></rss>`), FOUND, before)
  // without an end, a comment or CDATA section takes only its mark, a processing instruction the rest of the text
  assert.deepEqual(parseFeed(`<![CDATA[ note\n<rss>${ITEM}</rss>`), FOUND)
  assert.deepEqual(parseFeed(`<?note?>\n<rss>${ITEM}</rss>`), FOUND)
  refused(`<?note\n<rss>${ITEM}</rss>`, /not an RSS or Atom feed/)
})

test('feed: one cut off is refused, also when an entry names the end tag', () => {
  const entry = (body) => `<feed xmlns="http://www.w3.org/2005/Atom"><entry><title>a</title><link href="https://a.example/1"/><summary>${body}</summary></entry>`
  const cdata = entry('<![CDATA[close with </feed>]]>')
  const comment = entry('<!-- close with </feed> -->')
  for (const start of [cdata, comment, entry('x')]) {
    refused(`${start}<entry><title>b</ti`, /cut off/)
    refused(start, /cut off/)
    for (const end of ['</feed>', '</feed>\n\n  ', '</feed >\n<!-- made in 0.2 s, </feed> -->\n', '</feed><?end of file?><!-- a --> <!-- b -->']) assert.deepEqual(parseFeed(start + end), FOUND, start + end)
  }
  // the cut falls just after the end tag that an entry names
  refused(cdata.slice(0, cdata.indexOf('</feed>') + 7), /cut off/)
  refused(comment.slice(0, comment.indexOf('</feed>') + 7), /cut off/)
  // a comment mark that CDATA holds opens no comment
  assert.deepEqual(parseFeed(entry('<![CDATA[text <!-- more]]>') + '</feed>'), FOUND)
})

test('feed: what follows the end of the root is ignored', () => {
  const two = `${ITEM}<item><title>b</title><link>https://a.example/2</link></item>`
  const both = [...FOUND, { title: 'b', url: 'https://a.example/2' }]
  for (const after of ['\n<script src="https://host.example/count.js"></script>\n', '<p>x</p>', 'text', `<!-- not closed`, '<item><title>c</title><link>https://a.example/3</link></item>', '</channel></rss>'])
    assert.deepEqual(parseFeed(`<rss version="2.0"><channel>${two}</channel></rss>${after}`), both, after)
  assert.deepEqual(parseFeed('<feed xmlns="http://www.w3.org/2005/Atom"/>\n<script>1</script>'), [])
})

test('feed: one cut off just after an end tag in a processing instruction is refused', () => {
  const start = `<rss version="2.0"><channel>${ITEM}<?note </rss>`
  refused(start, /cut off/)
  assert.deepEqual(parseFeed(`${start}?></channel></rss>`), FOUND)
})

test('feed: one cut at any place before its end is refused', () => {
  for (const [root, open, close] of [['rss', '<rss version="2.0"><channel>', '</channel>'], ['feed', '<feed xmlns="x">', ''], ['rdf:RDF', '<rdf:RDF xmlns:rdf="x">', '']])
    for (const before of ['', '<br />\n<b>Warning</b>\n<?xml version="1.0"?>\n<!-- c -->']) {
      const end = `</${root}>`
      const texts = [`<![CDATA[close ${end} <!-- a --> <?b?>]]>`, `<!-- ${end} <![CDATA[ -->`, `<![CDATA[<!-- more ${end}]]>`, `<?x ${end}?>`, `text &lt;/${root}&gt;`]
      const whole = before + open + texts.map((x, i) => `<item><title>t${i}</title><link>https://a.example/${i}</link><description>${x}</description></item>`).join('\n') + close + end
      assert.equal(parseFeed(whole).length, texts.length, root)
      for (let i = 0; i < whole.length; i++) refused(whole.slice(0, i), /not an RSS or Atom feed|cut off/)
    }
})

const page = (body) => `<!doctype html><html><head><title>Sign in</title></head><body>${body}</body></html>`

test('feed: an element inside an entry with the name of the root does not end the feed', () => {
  const found = (...names) => names.map((name) => ({ title: name, url: `https://a.example/${name}` }))
  const atom = (name, more = '') => `<entry><title>${name}</title>${more}<link href="https://a.example/${name}"/></entry>`
  const inFeed = `<feed>${atom('A')}${atom('B', '<feed xmlns="urn:x">Blog</feed>')}${atom('C')}</feed>`
  assert.deepEqual(parseFeed(inFeed), found('A', 'B', 'C'))
  refused(inFeed.slice(0, inFeed.indexOf('</feed>') + 7), /cut off/)
  const rss = (name, more = '') => `<item><title>${name}</title>${more}<link>https://a.example/${name}</link></item>`
  const inItem = `<rss><channel>${rss('A')}${rss('B', '<x:rss xmlns:x="urn:x"><x:channel/></x:rss><rss>1</rss>')}${rss('C')}</channel></rss>`
  assert.deepEqual(parseFeed(inItem), found('A', 'B', 'C'))
  refused(inItem.slice(0, inItem.indexOf('</rss>') + 6), /cut off/)
  // an entry without a title, as the bare form of the same feed
  assert.deepEqual(parseFeed('<feed><entry><link href="https://a.example/A"/></entry><entry><feed xmlns="urn:x">Blog</feed><link href="https://a.example/B"/></entry><entry><link href="https://a.example/C"/></entry></feed>').map((e) => e.url), ['A', 'B', 'C'].map((x) => `https://a.example/${x}`))
})

test('feed: a web page that holds elements or text named like a feed is refused', () => {
  for (const text of [
    page('<fb:feed></fb:feed>'),
    page('<script>const none = "<rss></rss>"</script>'),
    page('<rss></rss>').replace('<!doctype html>', ''),
    '<html></html><rss></rss>',
    '<script>const none = "</b><rss></rss>"</script>',
    '<style>a::after { content: "<feed></feed>" }</style>',
    '<div><fb:feed></fb:feed></div>',
    '<?note <rss></rss>?>',
    '<?php echo "<rss></rss>";',
    '<!DOCTYPE x [<!ENTITY a "<rss></rss>">]><x/>',
    '<a title="<rss></rss>">x</a>'
  ])
    refused(text, /not an RSS or Atom feed/)
})

test('feed: an end tag in an attribute value does not end it', () => {
  const start = `<rss version="2.0"><channel>${ITEM}<item><category term="</rss>"/>`
  refused(start, /cut off/)
  refused(start.slice(0, start.indexOf('</rss>') + 6), /cut off/)
  assert.deepEqual(parseFeed(`${start}<title>b</title><link>https://a.example/2</link></item></channel></rss>`), [...FOUND, { title: 'b', url: 'https://a.example/2' }])
})

test('feed: elements left without an end tag do not make it one that is cut off', () => {
  const two = [...FOUND, { title: 'b', url: 'https://a.example/2' }]
  const last = '<item><title>b</title><link>https://a.example/2</link></item>'
  for (const raw of ['<br>', '<p>one<p>two', '<ul><li>x</ul></i>', 'the <title> tag', '<link rel="icon"> x', 'List<String> < 3', '<img src=a.png alt="a > b">']) {
    const whole = `<rss><channel><item><description>${raw}</description><title>a</title><link>https://a.example/1</link></item>${last}</channel></rss>`
    assert.deepEqual(parseFeed(whole), two, raw)
    refused(whole.slice(0, -6), /cut off/)
  }
  assert.deepEqual(parseFeed(`<rss><channel>${ITEM.replace('</item>', '')}${last}</channel></rss>`), two)
  assert.deepEqual(parseFeed(`<?xml version="1.0">\n<rss>${ITEM}</rss>`), FOUND)
})

test('feed: an element named like an entry inside one does not end it when it closes itself or has another prefix', () => {
  for (const inner of ['<x:item/>', '<item/>', '<x:item>1</x:item>', '<x:item a="b"></x:item>', '<entry/>', '<x:list><x:item>1</x:item></x:list>'])
    assert.deepEqual(parseFeed(`<rss><channel>${ITEM.replace('<item>', `<item>${inner}`)}${ITEM}</channel></rss>`), [...FOUND, ...FOUND], inner)
  assert.deepEqual(parseFeed('<feed><entry><x:entry/><title>a</title><link href="https://a.example/1"/></entry><entry/></feed>'), FOUND)
})

test('feed: in an entry, a stray end tag of the channel around it is ignored', () => {
  const item = ITEM.replace('<item>', '<item><description>x </channel> y</description>')
  assert.deepEqual(parseFeed(`<rss><channel>${item}${ITEM}</channel></rss>`), [...FOUND, ...FOUND])
  // an item without an end tag still ends with its feed
  assert.deepEqual(parseFeed(`<rss><channel>${ITEM.replace('</item>', '')}</channel></rss>`), FOUND)
  // and an item tag in the title of the feed ends with that title
  assert.deepEqual(parseFeed(`<rss><channel><title>On the <item> tag</title>${ITEM}</channel></rss>`), FOUND)
})

test("feed: an entry's own title and link come before those of an element inside it", () => {
  const inner = '<source><title>Blog</title><link rel="alternate" href="https://blog.example/"/></source><media:title>Picture</media:title>'
  assert.deepEqual(parseFeed(`<feed><entry>${inner}<title>a</title><link href="https://a.example/1"/></entry></feed>`), FOUND)
  assert.deepEqual(parseFeed(`<rss><item><image><title>Logo</title><link>https://blog.example/</link></image>${ITEM.slice(6)}</rss>`), FOUND)
  // of two links with an href that are its children, the first, whatever their prefixes
  const [one, two] = ['<x:link href="https://a.example/1"/>', '<link href="https://a.example/2"/>']
  const url = (links) => parseFeed(`<feed><entry><title>a</title>${links}</entry></feed>`)[0].url
  assert.deepEqual([url(one + two), url(two + one)], ['https://a.example/1', 'https://a.example/2'])
})

test('feed: NUL characters are plain text', () => {
  assert.deepEqual(parseFeed(`<rss>${ITEM.replace('<title>a', '<title><![CDATA[a]]>\u00000\u0000')}</rss>`), [{ title: 'a\u00000\u0000', url: 'https://a.example/1' }])
})

// in a process of its own. The growth is the check: the limit only ends a run whose time grows with the square of the length
const grows = (wanted) => {
  const r = spawnSync(process.execPath, [...process.execArgv, fileURLToPath(import.meta.url), '--grows', wanted], { encoding: 'utf8', timeout: 5 * 60000 })
  assert.equal(r.status, 0, r.error?.code === 'ETIMEDOUT' ? `stopped after 5 minutes; ${r.stdout}` : r.stderr)
}

test('feed: 4 MB of hostile text take less than 8 times as long as 1 MB', () => grows(''))

test('feed: the same for a title of CDATA with NUL characters after it', () => grows('NUL marks after CDATA'))

test('refresh: the same for an address of "#" with a line break in it', () => grows('marks in an address'))

test('fixture: keeps web links in order, rejects non-arrays', () => {
  assert.deepEqual(parseFixture([{ title: 'a', url: 'https://a.example' }, { url: 'javascript:alert(1)' }, { url: 'https://b.example' }]), [
    { title: 'a', url: 'https://a.example' },
    { title: 'https://b.example', url: 'https://b.example' }
  ])
  assert.throws(() => parseFixture({}))
})

test('github: type qualifier added when missing', () => {
  assert.equal(githubQuery('github-prs', 'is:pr is:open author:@me'), 'is:pr is:open author:@me')
  assert.equal(githubQuery('github-prs', 'repo:a/b'), 'is:pr repo:a/b')
  assert.equal(githubQuery('github-issues', 'repo:a/b'), 'is:issue repo:a/b')
  assert.match(githubQuery('github-issues', ''), /^is:issue/)
})

console.log(`${n} live folder unit checks passed`)
