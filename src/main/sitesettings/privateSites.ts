// What a person sets for a site in a private window besides permission answers: the sites ads are allowed on, and
// styles (Hide an Element on This Page, the style panel, swyr://styles). As with the permission answers
// (SiteSettings.ts), it is kept in memory for the private session, in force there only, and gone with it. The saved
// allow list and styles hold in a private window too; what is changed about them there is a change of that session's own.
import type { Session } from 'electron'
import type { PersistedState, Style } from '@shared/types'
import type { Core } from '../windows/WindowManager'
import type { SwyrWindow } from '../windows/SwyrWindow'
import { liveSessions, profileSession } from '../profiles/Profiles'
import { isPrivateSession } from './SiteSettings'

interface PrivateSites {
  /** sites ads are allowed on that the saved list does not have, and the entries of the saved list that do not count */
  adsAdded: string[]
  adsRemoved: string[]
  /** by style id: a style made or changed in this session, or null for a saved one that was deleted in it */
  styles: Map<string, Style | null>
  /** the allow list last made, and the saved list it was made from: the same array is given until one of them changes */
  ads?: { saved: string[]; list: string[] }
}

const bySession = new WeakMap<Session, PrivateSites>()
const NO_SITES: string[] = []

function own(ses: Session): PrivateSites {
  let p = bySession.get(ses)
  if (!p) bySession.set(ses, (p = { adsAdded: [], adsRemoved: [], styles: new Map() }))
  return p
}

/** a closed private window: the sites ads were allowed on and the styles set in it are forgotten */
export function forgetPrivateSites(ses: Session): void {
  bySession.delete(ses)
}

/** the session of a private window, where its choices are kept; null for any other window, whose choices are saved */
export function privateSessionOf(core: Core, w: SwyrWindow | undefined): Session | null {
  if (!w?.incognito) return null
  const profile = core.store.state.profiles.find((x) => x.id === w.privateProfileId)
  // never taken for a regular window: that would save the choice
  if (!profile) throw new Error('The private window has closed.')
  return profileSession(profile)
}

// ----- sites ads are allowed on

/** the sites ads are allowed on in a session: the saved list, in a private session with its own changes */
export function adsAllowedOn(core: Core, ses: Session | null): string[] {
  return adsIn(core.store.state, ses)
}

function adsIn(state: PersistedState, ses: Session | null): string[] {
  const saved = state.settings.adblockAllow ?? NO_SITES
  const p = ses ? bySession.get(ses) : undefined
  if (!p) return saved
  if (p.ads?.saved !== saved) p.ads = { saved, list: [...new Set([...saved.filter((x) => !p.adsRemoved.includes(x)), ...p.adsAdded])] }
  return p.ads.list
}

/** set the sites ads are allowed on: for a private session in memory, else in the saved settings */
export function setAdsAllowedOn(core: Core, ses: Session | null, list: string[]): void {
  if (!ses || !isPrivateSession(ses)) {
    core.store.update((s) => (s.settings.adblockAllow = list))
    return
  }
  const saved = core.store.state.settings.adblockAllow ?? NO_SITES
  const p = own(ses)
  p.adsAdded = list.filter((x) => !saved.includes(x))
  p.adsRemoved = saved.filter((x) => !list.includes(x))
  p.ads = undefined
  core.store.notify()
}

// ----- styles

/** the styles in force in a session: the saved ones, in a private session with its own changes */
export function stylesOf(core: Core, ses: Session | null): Style[] {
  return stylesIn(core.store.state, ses)
}

function stylesIn(state: PersistedState, ses: Session | null): Style[] {
  const saved = state.styles ?? []
  const mine = ses ? bySession.get(ses)?.styles : undefined
  if (!mine?.size) return saved
  const ids = new Set(saved.map((s) => s.id))
  const made = [...mine].flatMap(([id, s]) => (s && !ids.has(id) ? [s] : []))
  return [...saved.flatMap((s) => (mine.has(s.id) ? (mine.get(s.id) ?? []) : s)), ...made]
}

/** add a style or put it in the place of the one with its id: for a private session in memory, else in the saved state */
export function putStyle(core: Core, ses: Session | null, style: Style): void {
  if (ses && isPrivateSession(ses)) {
    own(ses).styles.set(style.id, style)
    core.store.notify()
    return
  }
  core.store.update((s) => {
    const i = s.styles.findIndex((x) => x.id === style.id)
    if (i >= 0) s.styles[i] = style
    else s.styles.push(style)
  })
}

/** delete a style: a private session's own one, or a saved one for that session only; else from the saved state */
export function dropStyle(core: Core, ses: Session | null, id: string): void {
  if (ses && isPrivateSession(ses)) {
    const { styles } = own(ses)
    if (core.store.state.styles.some((x) => x.id === id)) styles.set(id, null)
    else styles.delete(id)
    core.store.notify()
    return
  }
  core.store.update((s) => (s.styles = s.styles.filter((x) => x.id !== id)))
}

// ----- what a window is shown

/** the state a window is sent: a private window's has its own session's list and styles in it, any other window's is as given */
export function withPrivateSites(w: SwyrWindow, state: PersistedState): PersistedState {
  const ses = w.privateProfileId ? liveSessions().get(w.privateProfileId) : undefined
  if (!ses || !bySession.has(ses)) return state
  return { ...state, styles: stylesIn(state, ses), settings: { ...state.settings, adblockAllow: adsIn(state, ses) } }
}
