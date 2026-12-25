// The action table for the random action soak (qa/find/monkey.mjs). Each action is [kind, weight, run]; run gets
// the driver context and four random numbers drawn for this step, and returns a short description of what it did
// (or SKIP when the state gives it nothing to act on). Choices are made from the state at run time through those
// numbers, so a saved list of {kind, r} replays against whatever state the replay reaches.

export const SKIP = Symbol('skip')

/** commands never run from the registry: native dialogs, quitting, other apps, the network, the real system */
export const DENY = [
  /^app\./,
  /^browser\./,
  /^import\./,
  /^data\./,
  /^bookmarks\.exportHtml$/,
  /^downloads\.(open|openFile|reveal|setDirectory)$/,
  /^extensions\./,
  /^file\.open$/,
  /^document\.open$/,
  /^link\.openExternal$/,
  /^help\./,
  /^update\./,
  /^item\.copyUrl$/,
  /^page\.(print|saveAs|devtools|console|capture|copyUrl|copyUrlMarkdown|viewSource|runJs)$/,
  /^menu\.popup$/,
  /^contextMenu\.click$/,
  /^style\.(import|export|pickElement|open|panel)$/,
  /^liveFolder\./,
  /^media\.pip$/,
  /^network\.captive/,
  /^search\.suggest$/,
  /^shortcuts\.(record|set|reset)$/,
  /^window\.(fullscreen|minimize)$/,
  /^onboarding\./,
  /^adblock\.retry$/,
  /^profile\./,
  /^cert\./,
  /^auth\.respond$/,
  /^permission\.respond$/,
  /^page\.(dialogRespond|hungRespond)$/,
  /^sidePanel\./,
  /^httpsFirst\./,
  /^debug\./,
  /^settings\.(set|reset)$/,
  /^downloads\.retry$/,
  /^history\.(clear|remove)$/,
  /^browsingData\.clear$/,
  /^siteSettings\.clearData$/,
  /^linkRules\./,
  /^archive\.runAuto$/,
  /^canvas\.(save|addLink|addText|setTitle)$/,
  /^note\.(setContent|setTitle)$/
]

export const denied = (name) => DENY.some((re) => re.test(name))

const pick = (list, x) => (list.length ? list[Math.min(list.length - 1, Math.floor(x * list.length))] : undefined)
const SECTIONS = ['favorites', 'pinned', 'today']
const LIBRARY = ['archive', 'bookmarks', 'spaces', 'downloads', 'notes', 'canvases', 'styles', 'media']
const QUERIES = ['apple', 'page', 'form', 'river', 'zz', 'Long', 'set', 'p']

/** what an action sees of the state: helpers over the latest getState() */
export function view(s) {
  const w = s.windows?.[0]
  const space = s.spaces.find((x) => x.id === w?.activeSpaceId)
  const visible = (i) => (i.section === 'favorites' ? i.profileId === space?.profileId : i.spaceId === space?.id && i.blankWindow === undefined && (i.section !== 'today' || i.windowKey === w?.windowKey))
  const inSpace = space ? s.items.filter(visible) : []
  const tabs = inSpace.filter((i) => i.kind === 'tab')
  const allTabs = s.items.filter((i) => i.kind === 'tab')
  const folders = inSpace.filter((i) => i.kind === 'folder')
  const splits = s.items.filter((i) => i.kind === 'split')
  const regularSpaces = s.spaces.filter((x) => !x.incognito)
  const active = s.items.find((i) => i.id === w?.activeItemId)
  return { w, space, inSpace, tabs, allTabs, folders, splits, regularSpaces, active }
}

export function actionTable(fx) {
  const fixture = (x) => fx.url(pick(fx.paths, x))
  /** @type {Array<[string, number, (c: any, r: number[]) => Promise<unknown>]>} */
  const A = [
    ['tab.new', 10, (c, r) => c.cmd('tab.new', { url: fixture(r[0]), background: r[1] < 0.2 })],
    ['tab.close', 6, (c, r) => c.onItem('tab.close', pick(c.v.tabs, r[0]))],
    ['tab.reopen', 2, (c) => c.cmd('tab.reopen')],
    ['tab.activate', 8, (c, r) => c.onItem('tab.activate', pick(c.v.inSpace, r[0]))],
    ['tab.pin', 3, (c, r) => c.onItem('tab.pin', pick(c.v.tabs, r[0]), { itemId: pick(c.v.tabs, r[0])?.id })],
    ['tab.unpin', 2, (c, r) => c.onItem('tab.unpin', pick(c.v.inSpace, r[0]), { itemId: pick(c.v.inSpace, r[0])?.id })],
    ['tab.togglePin', 1, (c) => c.cmd('tab.togglePin')],
    ['tab.favorite', 2, (c, r) => c.onItem('tab.favorite', pick(c.v.tabs, r[0]), { itemId: pick(c.v.tabs, r[0])?.id, toggle: r[1] < 0.3 })],
    ['tab.unfavorite', 2, (c, r) => c.onItem('tab.unfavorite', pick(c.v.inSpace.filter((i) => i.section === 'favorites'), r[0]), { itemId: pick(c.v.inSpace.filter((i) => i.section === 'favorites'), r[0])?.id })],
    ['tab.duplicate', 2, (c, r) => c.onItem('tab.duplicate', pick(c.v.tabs, r[0]))],
    [
      'tab.move',
      2,
      (c, r) => {
        const it = pick(c.v.inSpace, r[0])
        return it ? c.cmd('tab.move', { itemId: it.id, section: pick(SECTIONS, r[1]), index: Math.floor(r[2] * 5) }) : SKIP
      }
    ],
    ['tab.next', 1, (c) => c.cmd('tab.next')],
    ['tab.prev', 1, (c) => c.cmd('tab.prev')],
    ['tab.cycleRecent', 1, (c) => c.cmd('tab.cycleRecent')],
    ['tab.goTo', 1, (c, r) => c.cmd('tab.goTo', { index: Math.floor(r[0] * 9) })],
    ['favorite.goTo', 1, (c, r) => c.cmd('favorite.goTo', { index: Math.floor(r[0] * 4) })],
    ['tab.navigate', 6, (c, r) => c.cmd('tab.navigate', { url: fixture(r[0]) })],
    ['tab.back', 3, (c) => c.cmd('tab.back')],
    ['tab.forward', 2, (c) => c.cmd('tab.forward')],
    ['tab.reload', 2, (c, r) => c.cmd('tab.reload', { hard: r[0] < 0.3 })],
    ['tab.stop', 1, (c) => c.cmd('tab.stop')],
    ['tab.rename', 1, (c, r) => c.onItem('tab.rename', pick(c.v.inSpace, r[0]), { itemId: pick(c.v.inSpace, r[0])?.id, title: r[1] < 0.2 ? '' : 'Renamed ' + Math.floor(r[1] * 100) })],
    ['space.new', 2, (c, r) => (c.v.regularSpaces.length >= 6 ? SKIP : c.cmd('space.new', { name: 'Soak ' + Math.floor(r[0] * 1000), icon: pick(['home', 'briefcase', 'star', 'book'], r[1]), activate: r[2] < 0.6 }))],
    ['space.switch', 4, (c, r) => c.cmd('space.switch', { id: pick(c.v.regularSpaces, r[0])?.id })],
    ['space.next', 1, (c) => c.cmd('space.next')],
    ['space.prev', 1, (c) => c.cmd('space.prev')],
    ['space.edit', 1, (c, r) => c.cmd('space.edit', { id: pick(c.v.regularSpaces, r[0])?.id, name: 'Edited ' + Math.floor(r[1] * 100) })],
    ['space.reorder', 1, (c, r) => c.cmd('space.reorder', { id: pick(c.v.regularSpaces, r[0])?.id, index: Math.floor(r[1] * c.v.regularSpaces.length) })],
    ['space.delete', 1, (c, r) => (c.v.regularSpaces.length <= 2 ? SKIP : c.cmd('space.delete', { id: pick(c.v.regularSpaces, r[0])?.id }))],
    [
      'folder.new',
      2,
      (c, r) => {
        const it = pick(c.v.tabs, r[0])
        return c.cmd('folder.new', { name: 'Folder ' + Math.floor(r[1] * 100), itemIds: it && r[2] < 0.7 ? [it.id] : [] })
      }
    ],
    ['folder.toggle', 1, (c, r) => c.onItem('folder.toggle', pick(c.v.folders, r[0]), { itemId: pick(c.v.folders, r[0])?.id, collapsed: r[1] < 0.5 })],
    ['folder.delete', 1, (c, r) => c.onItem('folder.delete', pick(c.v.folders, r[0]), { itemId: pick(c.v.folders, r[0])?.id })],
    [
      'folder.moveInto',
      1,
      (c, r) => {
        const f = pick(c.v.folders, r[0])
        const it = pick(c.v.tabs, r[1])
        return f && it ? c.cmd('tab.move', { itemId: it.id, section: 'pinned', parentId: f.id, index: 0 }) : SKIP
      }
    ],
    ['split.add', 3, (c, r) => c.onItem('split.add', pick(c.v.tabs.filter((t) => t.id !== c.v.active?.id), r[0]), { itemId: pick(c.v.tabs.filter((t) => t.id !== c.v.active?.id), r[0])?.id })],
    ['split.remove', 2, (c, r) => (c.v.active?.kind === 'split' ? c.cmd('split.remove', { keep: r[0] < 0.5 }) : SKIP)],
    ['split.setLayout', 1, (c, r) => c.cmd('split.setLayout', { layout: r[0] < 0.5 ? 'horizontal' : 'vertical' })],
    ['split.swap', 1, (c, r) => c.cmd('split.swap', { from: Math.floor(r[0] * 3), to: Math.floor(r[1] * 3) })],
    ['split.focusNext', 1, (c) => c.cmd('split.focusNext')],
    ['split.setRatios', 1, (c, r) => c.cmd('split.setRatios', { ratios: [r[0] + 0.1, r[1] + 0.1] })],
    [
      'commandbar',
      3,
      async (c, r) => {
        await c.cmd('commandbar.open', { mode: r[0] < 0.5 ? 'new' : undefined, query: r[1] < 0.5 ? pick(QUERIES, r[2]) : undefined })
        const typed = pick(QUERIES, r[3])
        if (r[1] >= 0.5) await c.input('overlay', [...typed].map((ch) => ({ type: 'char', keyCode: ch })))
        if (r[3] < 0.7) await c.cmd('commandbar.close')
        return 'commandbar ' + typed
      }
    ],
    [
      'find',
      3,
      async (c, r) => {
        await c.cmd('find.open', { replace: r[0] < 0.1 })
        await c.cmd('find.update', { query: pick(QUERIES, r[1]) })
        if (r[2] < 0.5) await c.cmd(r[2] < 0.25 ? 'find.next' : 'find.prev')
        if (r[3] < 0.6) await c.cmd('find.close')
        return 'find'
      }
    ],
    ['zoom', 2, (c, r) => c.cmd(pick(['zoom.in', 'zoom.out', 'zoom.reset'], r[0]))],
    ['tab.toggleMute', 2, (c, r) => c.onItem('tab.toggleMute', pick(c.v.tabs, r[0]), { itemId: pick(c.v.tabs, r[0])?.id })],
    ['tab.archiveAllToday', 1, (c) => c.cmd('tab.archiveAllToday')],
    ['archive.restore', 1, (c, r, s) => (s.archive?.length ? c.cmd('archive.restore', { entryId: pick(s.archive, r[0]).id, activate: r[1] < 0.5 }) : SKIP)],
    ['sidebar.toggle', 2, (c) => c.cmd('sidebar.toggle')],
    ['sidebar.setWidth', 1, (c, r) => c.cmd('sidebar.setWidth', { width: Math.round(120 + r[0] * 400) })],
    ['window.setBounds', 2, (c, r) => c.cmd('window.setBounds', { x: Math.round(r[0] * 300), y: Math.round(r[1] * 200), width: Math.round(500 + r[2] * 900), height: Math.round(400 + r[3] * 500) })],
    ['window.new', 1, (c, r, s) => (s.windows.length >= 3 ? SKIP : c.cmd('window.new', r[0] < 0.5 ? { url: fixture(r[1]) } : {}))],
    ['window.newIncognito', 1, (c, r, s) => (s.windows.length >= 3 ? SKIP : c.cmd('window.newIncognito', r[0] < 0.5 ? { url: fixture(r[1]) } : {}))],
    ['window.newBlank', 0.5, (c, r, s) => (s.windows.length >= 3 ? SKIP : c.cmd('window.newBlank'))],
    [
      'window.close',
      1,
      (c, r, s) => {
        if (s.windows.length < 2) return SKIP
        const w = pick(s.windows, r[0])
        return c.cmdIn(w.id, 'window.close')
      }
    ],
    [
      'other window acts',
      2,
      async (c, r, s) => {
        if (s.windows.length < 2) return SKIP
        const w = pick(s.windows.slice(1), r[0])
        const cmd = pick(['tab.new', 'space.next', 'tab.close', 'commandbar.open', 'sidebar.toggle'], r[1])
        return c.cmdIn(w.id, cmd, cmd === 'tab.new' ? { url: fixture(r[2]) } : {})
      }
    ],
    ['pages', 3, (c, r) => c.cmd(pick(['settings.open', 'history.open', 'library.open', 'shortcuts.open', 'siteSettings.open', 'browsingData.open', 'archive.open'], r[0]), { section: pick(LIBRARY, r[1]) })],
    ['page.click', 6, (c, r) => c.page(r[0])],
    ['page.scroll', 1, (c, r) => c.evalPage(`scrollTo(0, ${Math.floor(r[0] * 20000)}); 'scrolled'`)],
    ['overlay.close', 2, (c) => c.cmd('overlay.close')],
    ['history.visit', 1, (c, r) => c.cmd('history.visit', { url: fixture(r[0]) })],
    ['bookmark.add', 1, (c, r) => c.onItem('bookmark.add', pick(c.v.tabs, r[0]), { itemId: pick(c.v.tabs, r[0])?.id })],
    ['note.new', 0.5, (c) => c.cmd('note.new')],
    ['registry', 8, (c, r) => c.registry(r)],
    ['restart', 0.6, (c) => c.restart()]
  ]
  return A
}

export { pick }
