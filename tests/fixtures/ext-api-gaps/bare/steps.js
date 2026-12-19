/* global chrome, ImageData, self, location, setTimeout, clearTimeout */
// tests/ext-api-gaps-e2e.mjs drives the extensions in tests/fixtures/ext-api-gaps: the same file is in each of them
// and runs in its service worker (mv3, bare) or event page (mv2) and in its driver page. Each step reports what came back ({ ok } or { err }); the events the
// extension heard are kept for the `seen` step.
;(function () {
  const g = typeof self !== 'undefined' ? self : globalThis
  const seen = { moved: [], highlighted: [] }
  const on = (ns, name, push) => {
    try {
      const ev = chrome[ns] && chrome[ns][name]
      if (ev && typeof ev.addListener === 'function') ev.addListener((...a) => push(a))
    } catch {
      /* not available here */
    }
  }
  on('tabs', 'onMoved', (a) => seen.moved.push({ tabId: a[0], info: a[1] }))
  on('tabs', 'onHighlighted', (a) => seen.highlighted.push(a[0]))
  const lookup = (p) => p.split('.').reduce((o, k) => (o === null || o === undefined ? undefined : o[k]), chrome)
  const owner = (p) => {
    const parts = p.split('.')
    return parts.length > 1 ? lookup(parts.slice(0, -1).join('.')) : chrome
  }
  const res = async (fn) => {
    try {
      const r = await fn()
      return { ok: r === undefined ? null : r }
    } catch (e) {
      return { err: String((e && e.message) || e) }
    }
  }
  const image = (size, rgba) => {
    const data = new Uint8ClampedArray(size * size * 4)
    for (let i = 0; i < data.length; i += 4) data.set(rgba, i)
    return new ImageData(data, size, size)
  }
  const steps = {
    hello: () => true,
    seen: () => seen,
    clear() {
      seen.moved = []
      seen.highlighted = []
      return true
    },
    type: ({ path }) => typeof lookup(path),
    keys: ({ path }) => {
      const o = lookup(path)
      return o && typeof o === 'object' ? Object.keys(o).sort() : null
    },
    call: ({ path, args }) =>
      res(() => {
        const f = lookup(path)
        if (typeof f !== 'function') throw new Error(`${path} is not a function`)
        return f.apply(owner(path), args || [])
      }),
    callback: ({ path, args }) =>
      new Promise((resolve) => {
        const timer = setTimeout(() => resolve({ timeout: true }), 5000)
        try {
          const f = lookup(path)
          if (typeof f !== 'function') throw new Error(`${path} is not a function`)
          f.apply(owner(path), [
            ...(args || []),
            (r) => {
              clearTimeout(timer)
              const le = chrome.runtime.lastError
              resolve({ cb: r === undefined ? null : r, lastError: le ? le.message : null })
            }
          ])
        } catch (e) {
          clearTimeout(timer)
          resolve({ err: String((e && e.message) || e) })
        }
      }),
    event: ({ path }) => {
      try {
        const ev = lookup(path)
        if (!ev || typeof ev.addListener !== 'function') return { missing: true }
        const l = () => undefined
        ev.addListener(l)
        const has = ev.hasListener(l)
        ev.removeListener(l)
        return { has, after: ev.hasListener(l) }
      } catch (e) {
        return { err: String((e && e.message) || e) }
      }
    },
    /** action.setIcon (or browserAction.setIcon) with pixels: one ImageData, or a dictionary of sizes */
    setIconData: ({ ns, tabId, size, sizes, rgba }) =>
      res(() => {
        const color = rgba || [255, 0, 0, 255]
        const imageData = sizes ? Object.fromEntries(sizes.map((s) => [String(s), image(s, color)])) : image(size, color)
        return chrome[ns].setIcon(tabId === undefined ? { imageData } : { imageData, tabId })
      }),
    /** an ImageData whose stated size is far bigger than its pixels, as a plain object */
    setIconForged: ({ ns }) =>
      res(() => chrome[ns].setIcon({ imageData: { width: 100000, height: 100000, data: new Uint8ClampedArray(16) } })),
    background: () =>
      res(async () => {
        const w = typeof chrome.extension.getBackgroundPage === 'function' ? chrome.extension.getBackgroundPage() : undefined
        const viaCb = await new Promise((r) =>
          chrome.runtime.getBackgroundPage((p) => r(chrome.runtime.lastError ? { error: chrome.runtime.lastError.message } : p))
        )
        const viaPromise = await chrome.runtime.getBackgroundPage().catch((e) => ({ error: String(e && e.message) }))
        const desc = (x) => (x === null ? null : x === undefined ? 'undefined' : x.error ? x : { href: String(x.location && x.location.href), marker: x.__gapsMarker || null })
        return { type: typeof chrome.extension.getBackgroundPage, direct: desc(w), viaCb: desc(viaCb), viaPromise: desc(viaPromise) }
      })
  }
  g.__gapsSteps = steps
  g.__gapsMarker = 'background-' + (chrome.runtime && chrome.runtime.id)
  // the driver page sends the steps; only the background answers them
  if (typeof location !== 'undefined' && location.pathname === '/driver.html') return
  chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
    if (!msg || msg.type !== 'run' || typeof steps[msg.step] !== 'function') return false
    Promise.resolve()
      .then(() => steps[msg.step](msg.args || {}))
      .then(reply, (e) => reply({ err: String((e && e.message) || e) }))
    return true
  })
})()
