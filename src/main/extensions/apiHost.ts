// The extension API layer's view of swyr (api/host.ts), on top of the window manager, and the commands the shell and
// the Extensions page use for it: closing and resizing the side panel, stopping an extension's debugger on a tab,
// revoking an extension's debugger permission.
import type { WebContents } from 'electron'
import { EXTENSION_PERMISSIONS_PROMPT, type ExtensionSetting, type Item, type SitePermission, type TabRuntime } from '@shared/types'
import type { Core } from '../windows/WindowManager'
import type { SwyrWindow } from '../windows/SwyrWindow'
import type { CommandHandler, Commands } from '../commands/Commands'
import type { ExtensionApiHost } from './api/host'
import type { Extensions } from './Extensions'
import { extensionApis } from './api'
import { clampSidePanel, SIDE_PANEL_DEFAULT } from '../layout/Layout'
import { askExtension } from '../sitesettings/PermissionPrompts'
import { profileOf } from '../profiles/Profiles'
import { capExtensionName } from '@shared/extensionAsks'

function itemOf(core: Core, wc: WebContents): { w: SwyrWindow; id: string } | undefined {
  for (const w of core.windows) {
    if (w.closed) continue
    const id = w.tabs.idOf(wc)
    if (id) return { w, id }
  }
  return undefined
}

export function makeApiHost(core: Core, extensions: () => Extensions | null, notify: () => void): ExtensionApiHost {
  const settingOf = (ses: Electron.Session, id: string): ExtensionSetting | undefined => {
    const profile = profileOf(ses)
    return (core.store.state.settings.extensions ?? []).find((x) => x.id === id && (!profile || x.profileId === profile.id))
  }
  const live = (): SwyrWindow[] => core.windows.filter((w) => !w.closed)
  return {
    test: core.test,
    windows: live,
    windowById: (id) => live().find((w) => w.id === id),
    windowOfTab: (wc) => itemOf(core, wc)?.w,
    focusedWindow: () => core.current(),
    tabIndex(wc) {
      const at = itemOf(core, wc)
      if (!at) return -1
      return at.w
        .order()
        .filter((i) => i.kind === 'tab')
        .findIndex((i) => i.id === at.id)
    },
    tabPinned(wc) {
      const at = itemOf(core, wc)
      const item = at ? core.store.state.items.find((i) => i.id === at.id) : undefined
      return item?.section === 'pinned' || item?.section === 'favorites'
    },
    moveTab(wc, index) {
      const at = itemOf(core, wc)
      const s = core.store.state
      const item = at ? s.items.find((i) => i.id === at.id) : undefined
      if (!at || !item) return `No tab with id: ${wc.id}.`
      const flat = at.w.order().filter((i) => i.kind === 'tab')
      const from = flat.findIndex((i) => i.id === item.id)
      // a pane of a split view or a tab in a closed folder has no place of its own in the tab order
      if (from < 0) return `Tab ${wc.id} cannot be moved: it is inside a split view or a closed folder.`
      const parent = item.parentId ?? null
      const together = (i: Item): boolean =>
        i.id !== item.id &&
        i.section === item.section &&
        (i.parentId ?? null) === parent &&
        i.blankWindow === item.blankWindow &&
        (item.section === 'favorites' ? i.profileId === item.profileId : i.spaceId === item.spaceId)
      const rest = flat.filter((i) => i.id !== item.id)
      const group = rest.filter(together)
      // the tabs before the wanted index that share the section and folder: the tab goes after them
      const pos = index < 0 ? group.length : group.filter((i) => rest.indexOf(i) < index).length
      const siblings = s.items.filter(together).sort((a, b) => a.order - b.order)
      const anchor = group[pos]
      const at2 = anchor ? siblings.indexOf(anchor) : -1
      core.store.update(() => {
        siblings.splice(at2 < 0 ? siblings.length : at2, 0, item)
        siblings.forEach((it, i) => (it.order = i))
      })
      core.scheduleBroadcast()
      const to = at.w
        .order()
        .filter((i) => i.kind === 'tab')
        .findIndex((i) => i.id === item.id)
      return { from, to }
    },
    hasTabAt(w, index) {
      return Number.isInteger(index) && index >= 0 && index < (w as SwyrWindow).order().filter((i) => i.kind === 'tab').length
    },
    tabAt(w, index) {
      const sw = w as SwyrWindow
      const item = Number.isInteger(index) && index >= 0 ? sw.order().filter((i) => i.kind === 'tab')[index] : undefined
      if (!item) return undefined
      const view = sw.tabs.get(item.id) ?? sw.tabs.ensure(item)
      return view.webContents.isDestroyed() ? undefined : view.webContents
    },
    activateTab(wc) {
      const at = itemOf(core, wc)
      if (!at) return false
      at.w.activate(at.id, { focus: false })
      return true
    },
    windowShowsProfileOf(w, ses) {
      const profile = profileOf(ses)
      return Boolean(profile) && !w.incognito && (w as SwyrWindow).space().profileId === profile!.id
    },
    zoomChanged() {
      // zoom is per site: every tab showing the same site moved with the one that changed
      for (const w of live()) {
        for (const [id, rt] of w.tabs.runtime) {
          const view = w.tabs.get(id)
          if (view && !view.webContents.isDestroyed()) rt.zoom = view.webContents.getZoomLevel()
        }
      }
      core.scheduleBroadcast()
    },
    setTabRuntime(wc, patch) {
      const at = itemOf(core, wc)
      const rt = at ? at.w.tabs.runtime.get(at.id) : undefined
      if (!rt) return
      for (const [k, v] of Object.entries(patch) as [keyof TabRuntime, unknown][]) {
        if (v === undefined) delete rt[k]
        else (rt as unknown as Record<string, unknown>)[k] = v
      }
    },
    setSidePanelRuntime(w, panel) {
      ;(w as SwyrWindow).sidePanelRuntime = panel
      core.scheduleBroadcast()
    },
    async openTab(w, url) {
      const win = (w as SwyrWindow | undefined) ?? core.current() ?? core.createWindow()
      // the tab opens on the page itself: a tab opened blank and then sent to the page could still be loading its
      // blank page, which then cancelled the page's load (identity.launchWebAuthFlow never saw its sign-in page)
      const id = (await core.commands.run('tab.new', { url }, win)) as string | undefined
      const item = id ? core.store.state.items.find((i) => i.id === id) : undefined
      const view = id ? (win.tabs.get(id) ?? (item ? win.tabs.ensure(item) : undefined)) : undefined
      return view && !view.webContents.isDestroyed() ? view.webContents : undefined
    },
    closeTab(wc) {
      const at = itemOf(core, wc)
      if (at) void core.commands.run('tab.close', { id: at.id }, at.w)
    },
    async discardTab(wc) {
      const at = itemOf(core, wc)
      return at ? at.w.tabs.unload(at.id) : false
    },
    askExtensionPermission(tab, ext, permission) {
      const at = itemOf(core, tab)
      if (!at) return Promise.resolve(false)
      return new Promise((resolve) => {
        askExtension(
          at.w,
          tab,
          ext,
          permission,
          (allow) => {
            const profile = profileOf(tab.session)
            const list = core.store.state.settings.extensions ?? []
            core.store.update((s) => (s.settings.extensions = list.map((x) => (x.id === ext.id && (!profile || x.profileId === profile.id) ? { ...x, [permission]: allow ? 'allow' : 'deny' } : x))))
            notify()
          },
          resolve
        )
      })
    },
    grantedPermissions(ses, id) {
      const g = settingOf(ses, id)?.granted
      return g ? { permissions: [...g.permissions], origins: [...g.origins] } : undefined
    },
    setGrantedPermissions(ses, id, granted) {
      const profile = profileOf(ses)
      const list = core.store.state.settings.extensions ?? []
      core.store.update((s) => {
        s.settings.extensions = list.map((x) => {
          if (x.id !== id || (profile && x.profileId !== profile.id)) return x
          const next = { ...x }
          if (granted) next.granted = { permissions: [...granted.permissions], origins: [...granted.origins] }
          else delete next.granted
          return next
        })
      })
      notify()
    },
    askOptionalPermissions(ses, ext, asks, from) {
      // the window of the extension page or popup that asked, and no other; a worker (no page) asks in the window the
      // person is in, or else another window of the profile. The window must show the extension's own profile (never
      // a private window), be on screen and have a tab for the prompt; no window is brought to the front for the question.
      const self = from && !from.isDestroyed() ? extensionApis()?.contexts.self(from) : undefined
      const onScreen = (x: SwyrWindow): boolean => !x.win.isDestroyed() && !x.win.isMinimized() && (core.test || x.win.isVisible())
      const fits = (x: SwyrWindow | undefined): x is SwyrWindow => Boolean(x) && !x!.closed && !x!.incognito && x!.space().profileId === profileOf(ses)?.id && onScreen(x!)
      // the prompt hangs on the asking page's tab, or the window's tab in front
      const tabIn = (x: SwyrWindow): WebContents | undefined => {
        const tab = self?.type === 'tab' ? from : x.activeContents()
        return tab && !tab.isDestroyed() && tab.session === ses ? tab : undefined
      }
      const front = core.current()
      const w = (self && self.windowId >= 0 ? [live().find((x) => x.id === self.windowId)] : [front, ...live()]).find((x): x is SwyrWindow => fits(x) && tabIn(x) !== undefined)
      const tab = w ? tabIn(w) : undefined
      if (!w || !tab) return Promise.reject(new Error('Could not find an active window.'))
      // the prompt kind is outside SitePermission: nothing about it is remembered per site, the extension keeps it
      // the prompt shows what it asks for (PermissionOverlay.extension.asks); unanswered, it is refused when its time
      // is up, counted from now (not from when it first shows)
      const shown = { ...ext, name: capExtensionName(ext.name), asks }
      return new Promise((resolve) => askExtension(w, tab, shown, EXTENSION_PERMISSIONS_PROMPT as unknown as SitePermission, () => undefined, resolve, { deadline: true }))
    },
    extensionPermission(of, id, permission) {
      const ses = (of as WebContents).session ?? (of as Electron.Session)
      return settingOf(ses, id)?.[permission]
    },
    extensionLabel: (ses, id) => extensions()?.label(ses, id) ?? { name: id },
    wireShortcuts(wc, w) {
      wc.on('before-input-event', (e, input) => core.shortcuts.handleInput(e, input, w as SwyrWindow))
    },
    sidePanelWidth: () => core.store.state.settings.sidePanelWidth ?? SIDE_PANEL_DEFAULT,
    setSidePanelWidth(width) {
      core.store.update((s) => (s.settings.sidePanelWidth = Math.round(width)))
    },
    changed: () => core.scheduleBroadcast()
  }
}

const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)
const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined)

export function registerExtensionApiCommands(c: Commands): void {
  // swyr's own zoom commands: extensions hear the change through tabs.onZoomChange (the commands are registered
  // before this runs; each is wrapped, not replaced)
  for (const name of ['zoom.in', 'zoom.out', 'zoom.reset']) {
    c.wrap(name, (run: CommandHandler) => async (ctx, p) => {
      extensionApis()?.zoom.sync()
      const r = await run(ctx, p)
      extensionApis()?.zoom.sync()
      return r
    })
  }
  // the side panel header's close button
  c.register('sidePanel.close', ({ w }) => (w ? (extensionApis()?.sidePanels.closeShown(w) ?? false) : false))
  // dragging the handle between the page and the side panel: x is the pointer in window coordinates
  c.register('sidePanel.resize', ({ core, w }, p) => {
    const x = num(p.x)
    const width = num(p.width)
    if (!w || (x === undefined && width === undefined)) return false
    const content = w.contentRect()
    const want = width ?? content.x + content.width - x!
    core.store.update((s) => (s.settings.sidePanelWidth = clampSidePanel(want, content.width)))
    for (const win of core.windows) win.layout()
    return core.store.state.settings.sidePanelWidth
  })
  // the toolbar's "debugging this tab" indicator: stop the extension's debugger on the tab
  c.register('extensions.debuggerDetach', ({ w }, p) => {
    const id = str(p.itemId) ?? w?.focusedItemId() ?? undefined
    const wc = id ? w?.tabs.get(id)?.webContents : undefined
    return wc ? (extensionApis()?.debugger.cancel(wc) ?? false) : false
  })
}
