// Reader view: @mozilla/readability (Apache-2.0) runs inside the page, in an isolated world, and the
// tab's document is replaced with a clean reader template without navigating. Leaving reloads the page. A page that moves
// within itself to another address gets its own document back first, without a load.
import fs from 'node:fs'
import { createRequire } from 'node:module'
import type { WebContents } from 'electron'
import { runInPage, withinLimit } from '../commands/pageRun'

/** isolated world id for reader code (the page cannot see its globals) */
export const READER_WORLD = 1031

let source: string | null = null
function readabilitySource(): string {
  if (source === null) {
    const file = createRequire(__filename).resolve('@mozilla/readability/Readability.js')
    source = fs.readFileSync(file, 'utf8')
  }
  return source
}

export const READER_CSS = String.raw`
:root:has(#swyr-reader), :root:has(#swyr-reader) body { margin: 0 !important; padding: 0 !important; background: #fbf9f4 !important; }
:root:has(#swyr-reader[data-theme="dark"]), :root:has(#swyr-reader[data-theme="dark"]) body { background: #1b1b1d !important; }
@media (prefers-color-scheme: dark) {
  :root:has(#swyr-reader[data-theme="auto"]), :root:has(#swyr-reader[data-theme="auto"]) body { background: #1b1b1d !important; }
}
#swyr-reader {
  --r-bg: #fbf9f4; --r-fg: #1d1c1a; --r-soft: #45423c; --r-accent: #1d5c8f; --r-rule: rgba(29, 28, 26, 0.14); --r-btn: rgba(29, 28, 26, 0.07);
  --r-size: 20px;
  all: initial; display: block; min-height: 100vh; background: var(--r-bg); color: var(--r-fg);
  font-family: 'Iowan Old Style', 'Charter', 'Georgia', 'Times New Roman', serif; font-size: var(--r-size); line-height: 1.62;
  -webkit-font-smoothing: antialiased; text-rendering: optimizeLegibility;
}
#swyr-reader[data-theme="dark"] { --r-bg: #1b1b1d; --r-fg: #ecebe8; --r-soft: #c9c6c0; --r-accent: #8cc4f0; --r-rule: rgba(236, 235, 232, 0.16); --r-btn: rgba(236, 235, 232, 0.1); }
@media (prefers-color-scheme: dark) {
  #swyr-reader[data-theme="auto"] { --r-bg: #1b1b1d; --r-fg: #ecebe8; --r-soft: #c9c6c0; --r-accent: #8cc4f0; --r-rule: rgba(236, 235, 232, 0.16); --r-btn: rgba(236, 235, 232, 0.1); }
}
#swyr-reader * { box-sizing: border-box; }
#swyr-reader .swyr-reader-bar {
  position: sticky; top: 0; z-index: 10; display: flex; align-items: center; gap: 6px; padding: 10px 16px;
  background: var(--r-bg); border-bottom: 1px solid var(--r-rule);
  font: 600 13px/1 -apple-system, BlinkMacSystemFont, system-ui, sans-serif; color: var(--r-fg);
}
#swyr-reader .swyr-reader-bar .spacer { flex: 1; }
#swyr-reader .swyr-reader-bar .name { font-weight: 600; opacity: 1; line-height: 18px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 40%; }
#swyr-reader button {
  all: unset; cursor: default; padding: 7px 11px; border-radius: 8px; background: var(--r-btn); color: var(--r-fg);
  font: 600 13px/1 -apple-system, BlinkMacSystemFont, system-ui, sans-serif;
}
#swyr-reader button:hover { filter: brightness(0.95); }
#swyr-reader button.exit { background: var(--r-fg); color: var(--r-bg); }
#swyr-reader .swyr-reader-article { display: block; max-width: 680px; margin: 0 auto; padding: 48px 24px 120px; }
#swyr-reader .site { font: 600 13px/1.3 -apple-system, BlinkMacSystemFont, system-ui, sans-serif; text-transform: uppercase; letter-spacing: 0.04em; color: var(--r-soft); margin-bottom: 14px; }
#swyr-reader h1.title { font-size: 1.85em; line-height: 1.18; margin: 0 0 14px; font-weight: 700; color: var(--r-fg); }
#swyr-reader .meta { font: 500 14px/1.4 -apple-system, BlinkMacSystemFont, system-ui, sans-serif; color: var(--r-soft); padding-bottom: 22px; margin-bottom: 28px; border-bottom: 1px solid var(--r-rule); }
#swyr-reader .content { display: block; }
#swyr-reader .content article, #swyr-reader .content section, #swyr-reader .content > div { display: block; margin: 0; padding: 0; max-width: none; }
#swyr-reader .content p, #swyr-reader .content ul, #swyr-reader .content ol, #swyr-reader .content blockquote, #swyr-reader .content figure, #swyr-reader .content pre, #swyr-reader .content table { margin: 0 0 1.1em; }
#swyr-reader .content h1, #swyr-reader .content h2, #swyr-reader .content h3, #swyr-reader .content h4 { line-height: 1.25; margin: 1.6em 0 0.6em; color: var(--r-fg); }
#swyr-reader .content h2 { font-size: 1.4em; } #swyr-reader .content h3 { font-size: 1.2em; }
#swyr-reader .content a { color: var(--r-accent); text-decoration: underline; text-underline-offset: 2px; }
#swyr-reader .content img, #swyr-reader .content video, #swyr-reader .content svg { max-width: 100%; height: auto; border-radius: 6px; }
#swyr-reader .content figcaption { font: 500 14px/1.4 -apple-system, BlinkMacSystemFont, system-ui, sans-serif; color: var(--r-soft); margin-top: 6px; }
#swyr-reader .content blockquote { border-left: 3px solid var(--r-rule); padding-left: 18px; color: var(--r-soft); }
#swyr-reader .content pre, #swyr-reader .content code { font-family: ui-monospace, 'SF Mono', Menlo, monospace; font-size: 0.82em; }
#swyr-reader .content pre { overflow-x: auto; padding: 14px 16px; border-radius: 8px; background: var(--r-btn); }
#swyr-reader .content table { border-collapse: collapse; width: 100%; font-size: 0.9em; }
#swyr-reader .content td, #swyr-reader .content th { border: 1px solid var(--r-rule); padding: 6px 8px; }
#swyr-reader .content hr { border: 0; border-top: 1px solid var(--r-rule); margin: 2em 0; }
`

/** extraction + rendering, run in the reader world; resolves with { ok, title } */
function readerScript(): string {
  return `(() => {
  // the reader view is there already: it is no page to make one of
  if (globalThis.swyrReaderMoved && document.getElementById('swyr-reader')) return { ok: true }
  const module = undefined;
  ${readabilitySource()}
  const strip = (root) => {
    for (const el of root.querySelectorAll('script, style, noscript, iframe, object, embed, form, link')) el.remove()
    for (const el of root.querySelectorAll('*')) for (const a of [...el.attributes]) if (/^on/i.test(a.name) || (/^(href|src)$/i.test(a.name) && /^\\s*javascript:/i.test(a.value))) el.removeAttribute(a.name)
    return root
  }
  let article = null
  try { article = new Readability(document.cloneNode(true), { charThreshold: 200 }).parse() } catch (err) { article = null }
  let content
  if (article && article.content) {
    content = strip(new DOMParser().parseFromString(article.content, 'text/html').body)
  } else {
    const pick = document.querySelector('article, main, [role="main"]') || document.body
    content = strip(pick.cloneNode(true))
    for (const el of content.querySelectorAll('nav, aside, header, footer, [role="navigation"], [role="complementary"]')) el.remove()
  }
  const title = (article && article.title) || document.title || location.href
  const text = content.textContent || ''
  const words = text.trim().split(/\\s+/).filter(Boolean).length
  const minutes = Math.max(1, Math.round(words / 230))
  // the article title is shown above the body; drop a leading heading that repeats it
  const first = content.querySelector('h1, h2')
  if (first && first.textContent.trim() === title.trim()) first.remove()
  const site = (article && article.siteName) || location.hostname || ''
  const byline = article && article.byline ? article.byline : ''
  const docTitle = document.title
  // what an element loses when it leaves the document, and gets back with it: the rules that scripts put in a style
  // element, and that a dialog is modal (it stays open, and could not be shown as modal again). Of shadow roots the open ones
  const keep = () => {
    const styles = []
    const modal = []
    const look = (root) => {
      for (const el of root.querySelectorAll('*')) {
        if (el.localName === 'style' && el.sheet) styles.push([el, el.textContent, [...el.sheet.cssRules].map((x) => x.cssText), el.sheet.disabled])
        else if (el.localName === 'dialog' && el.matches(':modal')) modal.push(el)
        if (el.shadowRoot) look(el.shadowRoot)
      }
    }
    look(document)
    return () => {
      for (const [el, words, rules, disabled] of styles) {
        const s = el.sheet
        if (!s || el.textContent !== words) continue
        // (each by itself: one that cannot be put back keeps no other from it. From the last rule, as an @namespace
        // cannot go while others follow it)
        try {
          if ([...s.cssRules].map((x) => x.cssText).join() !== rules.join()) {
            while (s.cssRules.length) s.deleteRule(s.cssRules.length - 1)
            for (const x of rules) try { s.insertRule(x, s.cssRules.length) } catch { /* one that only a page's own text may have */ }
          }
          s.disabled = disabled
        } catch { /* it stays as its text says */ }
      }
      for (const d of modal) if (d.isConnected && d.open) { d.removeAttribute('open'); try { d.showModal() } catch { d.setAttribute('open', '') } }
    }
  }
  // the extraction took its time: past the deadline the command has already answered, and in another page it was
  // never meant for this one, so the page is left as it is
  if (swyrPageLate()) return swyrPageSkipped
  // replace the document without navigating. What was in it is kept, for a page that moves on within itself (off below)
  const from = location.href
  const at = [scrollX, scrollY]
  const html = document.documentElement
  const body = document.body || html.appendChild(document.createElement('body'))
  const kept = keep()
  const attrs = [html, body].map((el) => [el, [...el.attributes]])
  for (const [el, list] of attrs) for (const a of list) el.removeAttributeNode(a)
  const head = document.createDocumentFragment()
  head.append(...document.head.childNodes)
  const meta = document.createElement('meta'); meta.setAttribute('charset', 'utf-8')
  const t = document.createElement('title'); t.textContent = docTitle || title
  document.head.append(meta, t)
  const named = document.title
  const root = document.createElement('div')
  root.id = 'swyr-reader'
  root.setAttribute('data-theme', 'auto')
  const bar = document.createElement('div'); bar.className = 'swyr-reader-bar'
  const mk = (label, cls, fn, tip) => { const b = document.createElement('button'); b.type = 'button'; b.textContent = label; if (cls) b.className = cls; if (tip) b.title = tip; b.addEventListener('click', fn); return b }
  let size = 20
  const setSize = (n) => { size = Math.max(14, Math.min(32, n)); root.style.setProperty('--r-size', size + 'px') }
  const name = document.createElement('span'); name.className = 'name'; name.textContent = site
  const spacer = document.createElement('span'); spacer.className = 'spacer'
  const darkNow = () => root.getAttribute('data-theme') === 'dark' || (root.getAttribute('data-theme') === 'auto' && matchMedia('(prefers-color-scheme: dark)').matches)
  const themeBtn = mk('', '', () => { root.setAttribute('data-theme', darkNow() ? 'light' : 'dark'); themeBtn.textContent = darkNow() ? 'Light' : 'Dark' }, 'Light or dark')
  themeBtn.textContent = darkNow() ? 'Light' : 'Dark'
  bar.append(
    mk('Exit reader', 'exit', () => history.go(0), 'Back to the original page'),
    name, spacer,
    mk('A\\u2212', '', () => setSize(size - 2), 'Smaller text'),
    mk('A+', '', () => setSize(size + 2), 'Larger text'),
    themeBtn
  )
  const art = document.createElement('article'); art.className = 'swyr-reader-article'
  if (site) { const s = document.createElement('div'); s.className = 'site'; s.textContent = site; art.append(s) }
  const h1 = document.createElement('h1'); h1.className = 'title'; h1.textContent = title
  const info = document.createElement('div'); info.className = 'meta'; info.textContent = (byline ? byline + ' \\u00b7 ' : '') + minutes + ' min read'
  const holder = document.createElement('div'); holder.className = 'content'
  holder.append(...content.childNodes)
  art.append(h1, info, holder)
  root.append(bar, art)
  const page = document.createDocumentFragment()
  page.append(...body.childNodes)
  body.append(root)
  const rest = [...html.children].filter((el) => el !== document.head && el !== body)
  for (const el of rest) el.remove()
  scrollTo(0, 0)
  // an address as its page and its part (#...)
  const split = (u) => { const i = u.indexOf('#'); return i < 0 ? [u, ''] : [u.slice(0, i), u.slice(i)] }
  // the part of the article that an address names
  const partOf = (hash) => {
    const names = [hash.slice(1)]
    try { names.push(decodeURIComponent(names[0])) } catch { /* as it is written */ }
    return hash.length > 1 ? [...holder.querySelectorAll('[id], a[name]')].find((x) => names.includes(x.id) || names.includes(x.getAttribute('name'))) : undefined
  }
  const off = () => {
    delete globalThis.swyrReaderMoved
    navigation.removeEventListener('currententrychange', moved)
    const now = document.title
    meta.remove()
    t.remove()
    document.head.prepend(head)
    // (the page gave itself another title meanwhile)
    if (now !== named) document.title = now
    for (const [el, list] of attrs) for (const a of list) {
      if (!el.hasAttribute(a.name)) el.setAttributeNode(a)
      else if (a.name === 'class') el.classList.add(...a.value.split(/\\s+/).filter(Boolean))
    }
    // (else the page has put something else in its place by itself)
    const mine = root.isConnected
    if (mine) {
      root.replaceWith(page)
      html.append(...rest)
    }
    kept()
    if (mine) scrollTo(...at)
  }
  // the page went to another address within itself (Back, Forward, a link, a script): its content is back before popstate
  // and before the line after pushState, for what its scripts draw then. An address that names a part of the article is
  // no such move, and neither is the way back from there. True: the page is back
  const moved = () => {
    const to = location.href
    if (to === from || (split(to)[0] === split(from)[0] && partOf(split(to)[1]))) return false
    off()
    return true
  }
  navigation.addEventListener('currententrychange', moved)
  // (a sandboxed page of no origin has no such event: it finds out when readerState asks, and its scripts have drawn by then)
  globalThis.swyrReaderMoved = moved
  // a link to a part of an article whose own address is written as a part (#/two): followed, it would leave that page
  root.addEventListener('click', (e) => {
    const a = e.target.closest('a[href]')
    if (!a || typeof a.href !== 'string' || e.button || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return
    const [to, here] = [split(a.href), split(location.href)]
    if (to[0] !== here[0] || !/^#[/!]/.test(here[1])) return
    const el = partOf(to[1])
    if (!el) return
    e.preventDefault()
    e.stopPropagation()
    el.scrollIntoView()
  })
  return { ok: true, title, words }
})()`
}

/** how long Reader waits for the page to make the reader view */
export const READER_LIMIT_MS = 8000

/**
 * extract the article and show the reader template in place: true when shown, false when the page has no article
 * to show, 'no page' or 'late' when the page could not be asked or did not answer in time (a page asleep, loading,
 * hung or crashed); the script, if it runs after that or in another page, changes nothing
 */
export async function showReader(wc: WebContents): Promise<boolean | 'no page' | 'late'> {
  const r = await runInPage<{ ok?: boolean } | null>(wc, readerScript(), { limitMs: READER_LIMIT_MS, changesPage: true, world: READER_WORLD, gesture: true })
  if (!r.ok) {
    if (r.why === 'error') console.error('[swyr] reader failed', r.error)
    return r.why === 'error' ? false : r.why
  }
  if (!r.value?.ok || wc.isDestroyed()) return false
  await withinLimit(wc.insertCSS(READER_CSS, { cssOrigin: 'author' }), 2000, undefined).catch(() => undefined)
  return true
}

/**
 * what became of the reader view: shown; gone, as the page moved to another address and its own content came back in
 * time; late, when it came back only now, after the site drew what is at that address
 */
export async function readerState(wc: WebContents): Promise<'shown' | 'gone' | 'late'> {
  const code = `globalThis.swyrReaderMoved?.() ? 'late' : document.getElementById('swyr-reader') ? 'shown' : 'gone'`
  return (await wc.executeJavaScriptInIsolatedWorld(READER_WORLD, [{ code }])) as 'shown' | 'gone' | 'late'
}
