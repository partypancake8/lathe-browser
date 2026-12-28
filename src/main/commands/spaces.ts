// Space commands: create, edit (name, icon, theme, profile), reorder and delete.
import type { Appearance, Item, PersistedState, Space, SpaceTheme } from '@shared/types'
import { baseColor, isDark } from '@shared/theme'
import { spaceById, regularSpaces } from '@shared/ops'
import { makeSpace } from '../state/defaults'
import { DEFAULT_SPACE_ICON, isSpaceIcon } from '@shared/spaceIcons'
import { allMayClose, archiveItems, pagesOf, see } from './builtins'
import type { CommandContext, Commands } from './Commands'
import type { Core } from '../windows/WindowManager'

const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined)
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)
const HEX = /^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i
const APPEARANCES: Appearance[] = ['light', 'dark', 'auto']

/** keep the spaces array in `order` order with orders 0..n-1, so array index and order agree */
export function normalizeSpaces(s: PersistedState): void {
  s.spaces.sort((a, b) => a.order - b.order)
  s.spaces.forEach((sp, i) => (sp.order = i))
}

/** apply a partial theme, ignoring anything malformed */
export function applyTheme(theme: SpaceTheme, patch: unknown): void {
  if (!patch || typeof patch !== 'object') return
  const t = patch as Partial<SpaceTheme>
  if (Array.isArray(t.colors)) {
    const colors = t.colors.filter((c): c is string => typeof c === 'string' && HEX.test(c)).slice(0, 3)
    if (colors.length) theme.colors = colors
  }
  if (typeof t.angle === 'number' && Number.isFinite(t.angle)) theme.angle = ((Math.round(t.angle) % 360) + 360) % 360
  if (typeof t.noise === 'number' && Number.isFinite(t.noise)) theme.noise = Math.max(0, Math.min(1, t.noise))
  if (APPEARANCES.includes(t.appearance as Appearance)) theme.appearance = t.appearance as Appearance
}

function repaint(core: Core, space: Space): void {
  for (const w of core.windows) {
    if (w.activeSpaceId !== space.id || w.closed) continue
    w.win.setBackgroundColor(baseColor(space, isDark(space.theme, core.systemDark())))
  }
  core.scheduleBroadcast()
}

/** space.edit: change a space (its name, icon, theme or profile), or open its editor when nothing is given */
export async function editSpace({ core, w }: CommandContext, p: Record<string, unknown>): Promise<unknown> {
  const s = core.store.state
  const space = spaceById(s, str(p.id) ?? w?.activeSpaceId)
  if (!space) return false
  // a private window edits only its own space
  if (w?.incognito && space.id !== w.privateSpaceId) return false
  const hasPatch = 'name' in p || 'icon' in p || 'theme' in p || 'profileId' in p
  if (!hasPatch) {
    w?.openOverlay({ kind: 'spaceEdit', spaceId: space.id })
    return true
  }
  const profileId = str(p.profileId)
  // a private space keeps its in-memory profile, and a regular space never takes a private one
  let newProfile =
    !space.incognito && profileId && profileId !== space.profileId && s.profiles.some((x) => x.id === profileId && !x.incognito) ? profileId : undefined
  // a profile that cannot be used here is refused out loud, and nothing of the edit is applied
  if (profileId && profileId !== space.profileId && !newProfile) return { error: space.incognito ? 'A private space keeps its own profile.' : 'That profile cannot be used by this space.' }
  // another profile loads the space's tabs again: their pages are asked first, and a Stay keeps the space's profile
  // (the rest of the edit is applied)
  const kept = newProfile !== undefined && !(await allMayClose(core, s.items.filter((i) => i.spaceId === space.id)))
  // the state as it is now (the space or the profile may have gone while the pages were asked)
  if (!core.store.state.spaces.includes(space)) return false
  if (kept || !core.store.state.profiles.some((x) => x.id === newProfile)) newProfile = undefined
  const reload: Item[] = []
  core.store.update((st) => {
    if (typeof p.name === 'string' && p.name.trim()) space.name = p.name.trim().slice(0, 80)
    // only Lucide icon names; anything else (an emoji, an unknown name) leaves the icon as it was
    if (isSpaceIcon(p.icon)) space.icon = p.icon
    applyTheme(space.theme, p.theme)
    if (newProfile) {
      space.profileId = newProfile
      for (const it of st.items) {
        if (it.spaceId !== space.id) continue
        it.profileId = newProfile
        if (it.kind === 'tab') reload.push(it)
      }
    }
  })
  if (newProfile) {
    for (const it of reload) core.destroyItemViews(it.id)
    for (const win of core.windows) {
      if (win.activeSpaceId !== space.id) continue
      const active = win.activeItem()
      win.activeItemId = null
      win.activate(active && active.spaceId === space.id ? active.id : (win.pickItemForSpace(space)?.id ?? null), { focus: false })
    }
  }
  repaint(core, space)
  return !kept
}

export function registerSpaceCommands(c: Commands): void {
  c.register('space.new', ({ core, w }, p) => {
    const s = core.store.state
    // a private window makes no spaces (Commands.run refuses it too); a new space is always a regular one
    if (w?.incognito) return false
    const regular = s.profiles.filter((x) => !x.incognito)
    const fallback = regular.find((x) => x.id === w?.space().profileId) ?? regular[0] ?? s.profiles[0]
    const profileId = str(p.profileId) && regular.some((x) => x.id === p.profileId) ? (p.profileId as string) : fallback.id
    const space = makeSpace(str(p.name)?.trim() || `Space ${s.spaces.length + 1}`, profileId, s.spaces.length, isSpaceIcon(p.icon) ? p.icon : DEFAULT_SPACE_ICON)
    if (Array.isArray(p.colors)) applyTheme(space.theme, { colors: p.colors })
    applyTheme(space.theme, p.theme)
    core.store.update((st) => {
      normalizeSpaces(st)
      space.order = st.spaces.length
      st.spaces.push(space)
    })
    if (w && p.activate !== false) w.switchSpace(space.id)
    return space.id
  })

  c.register('space.edit', editSpace)

  // the colours and appearance of the space the window shows, for the time spaces are off
  c.register('theme.edit', (ctx, p) => editSpace(ctx, 'theme' in p ? { theme: p.theme } : {}))

  c.register('space.reorder', ({ core, w }, p) => {
    const s = core.store.state
    const space = spaceById(s, str(p.id))
    const index = num(p.index)
    // private spaces are never listed among the regular ones, so there is nothing to order them against
    if (!space || index === undefined || space.incognito || w?.incognito) return false
    core.store.update((st) => {
      const list = regularSpaces(st).filter((x) => x.id !== space.id)
      list.splice(Math.max(0, Math.min(list.length, Math.round(index))), 0, space)
      list.forEach((x, i) => (x.order = i))
      normalizeSpaces(st)
    })
    return regularSpaces(core.store.state).map((x) => x.id)
  })

  c.register('space.delete', async ({ core, w }, p) => {
    const target = spaceById(core.store.state, str(p.id) ?? w?.activeSpaceId)
    // a private space goes when its window closes, and a private window deletes nothing; every other window keeps at
    // least one regular space
    if (!target || target.incognito || w?.incognito || regularSpaces(core.store.state).length < 2) return false
    // its pages with unsaved work are asked first, as closing them one by one would; a Stay keeps the whole space,
    // and nothing more is asked
    const asked = core.store.state.items.filter((i) => i.spaceId === target.id)
    if (!(await allMayClose(core, asked))) return false
    // the space as it is now (it may have changed while the pages were asked)
    const s = core.store.state
    const space = spaceById(s, target.id)
    if (!space || regularSpaces(s).length < 2) return false
    const ordered = regularSpaces(s)
    const idx = ordered.findIndex((x) => x.id === space.id)
    const fallback = ordered[idx + 1] ?? ordered[idx - 1]
    for (const win of core.windows) if (win.activeSpaceId === space.id) win.switchSpace(fallback.id)
    const items = s.items.filter((i) => i.spaceId === space.id)
    // pinned tabs and folders are kept in the archive; Today tabs are closed into it
    // (with the address, title and icon they have in this window, as closing one here keeps it; a split has no page of
    // its own, only its panes have)
    const seen = w && !w.gone() ? see(core, w, items.filter((i) => pagesOf(i).some((id) => w.tabs.get(id)))) : undefined
    archiveItems(core, items.filter((i) => i.section === 'pinned'), 'manual', undefined, seen)
    archiveItems(core, items.filter((i) => i.section !== 'pinned'), 'closed', undefined, seen)
    core.store.update((st) => {
      st.spaces = st.spaces.filter((x) => x.id !== space.id)
      st.items = st.items.filter((i) => i.spaceId !== space.id)
      if (Array.isArray(st.settings.linkRules)) st.settings.linkRules = st.settings.linkRules.filter((r) => r.spaceId !== space.id)
      normalizeSpaces(st)
    })
    for (const win of core.windows) win.lastActiveBySpace.delete(space.id)
    return true
  })
}
