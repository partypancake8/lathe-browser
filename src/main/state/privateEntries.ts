// Taking a private window's entries out of a loaded state file. Only entries positively marked private go: a profile
// flagged incognito, or one whose storage partition has the exact form swyr gives private profiles
// (profiles/Profiles.ts makeIncognitoProfile: "incognito-<n>"), a space flagged incognito, and what belongs to them.
// Anything else (an empty, missing or unknown partition) is a regular profile and is kept. No electron import here, so
// the rule can be checked on its own (tests/safe3-e2e.mjs).

type Rec = Record<string, unknown>

const isRec = (v: unknown): v is Rec => Boolean(v) && typeof v === 'object' && !Array.isArray(v)

/** the partition form of a private profile, exactly as makeIncognitoProfile writes it */
export const PRIVATE_PARTITION = /^incognito-\d+$/

/** a profile positively marked private */
export function isPrivateProfile(p: unknown): boolean {
  if (!isRec(p)) return false
  return p.incognito === true || (typeof p.partition === 'string' && PRIVATE_PARTITION.test(p.partition))
}

/**
 * take every private window's profile, space, tab, archive entry and bookmark out of a state (parsed state.json, or
 * the state built from it), in place; returns how many entries went. `select` picks the profiles to remove; whatever
 * it picks, only those isPrivateProfile accepts are removed (a wider rule can never take a regular profile with it).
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
  if (!priv.size && !privSpaces.size) return 0
  const goneItem = (i: unknown): boolean =>
    isRec(i) && ((typeof i.profileId === 'string' && priv.has(i.profileId)) || (typeof i.spaceId === 'string' && privSpaces.has(i.spaceId)))
  let n = 0
  const keep = (k: string, gone: (x: unknown) => boolean): void => {
    if (!Array.isArray(s[k])) return
    const before = (s[k] as unknown[]).length
    s[k] = (s[k] as unknown[]).filter((x) => !gone(x))
    n += before - (s[k] as unknown[]).length
  }
  keep('profiles', (p) => isRec(p) && typeof p.id === 'string' && priv.has(p.id))
  keep('spaces', (x) => isRec(x) && typeof x.id === 'string' && privSpaces.has(x.id))
  keep('items', goneItem)
  keep('archive', (a) => isRec(a) && goneItem(a.item))
  keep('bookmarks', (b) => isRec(b) && typeof b.profileId === 'string' && priv.has(b.profileId))
  return n
}
