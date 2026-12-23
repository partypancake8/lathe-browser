// Taking a private window's entries out of a loaded state file. Only entries positively marked private go: a profile
// flagged incognito, or one whose storage partition has the exact form swyr gives private profiles
// (profiles/Profiles.ts makeIncognitoProfile: "incognito-<n>"), a space flagged incognito, what belongs to them, and
// what carries a profile id of the private form, also when that profile is not listed (a damaged file can have lost it).
// Anything else (an empty, missing or unknown partition) is a regular profile and is kept. No electron import here, so
// the rule can be checked on its own (tests/safe3-e2e.mjs).

type Rec = Record<string, unknown>

const isRec = (v: unknown): v is Rec => Boolean(v) && typeof v === 'object' && !Array.isArray(v)

/** the partition form of a private profile, exactly as makeIncognitoProfile writes it */
export const PRIVATE_PARTITION = /^incognito-\d+$/

/**
 * the id makeIncognitoProfile gives a private profile. An ordinary profile's id starts with "profile_" (makeProfile and
 * defaults.ts defaultState make it so, and ImportData.ts takes no other from a file)
 */
const PRIVATE_ID = /^private_[A-Za-z0-9]+$/

const isPrivateId = (id: unknown): boolean => typeof id === 'string' && PRIVATE_ID.test(id)

/** a profile positively marked private */
export function isPrivateProfile(p: unknown): boolean {
  if (!isRec(p)) return false
  return p.incognito === true || (typeof p.partition === 'string' && PRIVATE_PARTITION.test(p.partition))
}

/**
 * take every private window's profile, space, tab, archive entry, bookmark and link rule out of a state (parsed
 * state.json, or the state built from it), in place; returns how many entries went. `select` picks among the
 * profiles isPrivateProfile accepts (a wider rule takes no regular profile with it); an entry with a profile id of the
 * private form goes whatever it picks.
 */
export function purgePrivateEntries(s: Rec, select: (p: unknown) => boolean = isPrivateProfile): number {
  const list = (k: string): unknown[] => (Array.isArray(s[k]) ? (s[k] as unknown[]) : [])
  const priv = new Set(
    list('profiles')
      .filter((p) => select(p) && isPrivateProfile(p))
      .map((p) => (p as Rec).id)
      .filter((id): id is string => typeof id === 'string')
  )
  const privSpaces = new Set(
    list('spaces')
      .filter((x) => isRec(x) && (x.incognito === true || (typeof x.profileId === 'string' && priv.has(x.profileId))))
      .map((x) => (x as Rec).id)
      .filter((id): id is string => typeof id === 'string')
  )
  const goneItem = (i: unknown): boolean =>
    isRec(i) && (isPrivateId(i.profileId) || (typeof i.profileId === 'string' && priv.has(i.profileId)) || (typeof i.spaceId === 'string' && privSpaces.has(i.spaceId)))
  let n = 0
  const keep = (k: string, gone: (x: unknown) => boolean): void => {
    if (!Array.isArray(s[k])) return
    const before = (s[k] as unknown[]).length
    s[k] = (s[k] as unknown[]).filter((x) => !gone(x))
    n += before - (s[k] as unknown[]).length
  }
  const goneProfile = (p: unknown): boolean => isRec(p) && (isPrivateId(p.id) || (typeof p.id === 'string' && priv.has(p.id)) || (typeof p.id !== 'string' && select(p) && isPrivateProfile(p)))
  // a damaged one without an id goes by its own mark
  const goneSpace = (x: unknown): boolean =>
    isRec(x) && ((typeof x.id === 'string' && privSpaces.has(x.id)) || x.incognito === true || isPrivateId(x.profileId) || (typeof x.profileId === 'string' && priv.has(x.profileId)))
  keep('profiles', goneProfile)
  keep('spaces', goneSpace)
  keep('items', goneItem)
  keep('archive', (a) => isRec(a) && goneItem(a.item))
  if (Array.isArray(s.archive)) {
    // the tabs closed with a folder or split go by their own ids too (the entry is copied, see withoutPrivateEntries)
    s.archive = (s.archive as unknown[]).map((a) => {
      if (!isRec(a) || !Array.isArray(a.children) || !a.children.some(goneItem)) return a
      const children = a.children.filter((c) => !goneItem(c))
      n += a.children.length - children.length
      return { ...a, children }
    })
  }
  keep('bookmarks', goneItem)
  if (isRec(s.settings) && Array.isArray(s.settings.linkRules)) {
    const rules = s.settings.linkRules as unknown[]
    const kept = rules.filter((r) => !goneItem(r))
    n += rules.length - kept.length
    if (kept.length !== rules.length) s.settings = { ...s.settings, linkRules: kept }
  }
  return n
}

/** a state without its private entries, as a copy: the state given (and every list in it) stays as it is */
export function withoutPrivateEntries<T extends object>(s: T): T {
  const copy = { ...s }
  purgePrivateEntries(copy as unknown as Rec)
  return copy
}

/** what marks an entry private in the text of a state file */
const PRIVATE_TEXT = /"incognito"\s*:\s*true|"partition"\s*:\s*"incognito-\d+"|"(?:id|profileId)"\s*:\s*"private_[A-Za-z0-9]+"/

/** whether the text of a state file marks a private window's entry anywhere (also when it does not parse) */
export function marksPrivate(text: string): boolean {
  return PRIVATE_TEXT.test(text)
}

/** the text of a state file without its private entries; null when it has none, or does not parse */
export function withoutPrivateText(text: string, replacer?: (key: string, value: unknown) => unknown): string | null {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return null
  }
  return isRec(raw) && purgePrivateEntries(raw) ? JSON.stringify(raw, replacer) : null
}
