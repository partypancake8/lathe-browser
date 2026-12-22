// Taking a private window's entries out of a loaded state file. Only entries positively marked private go: a profile
// flagged incognito, or one whose storage partition has the exact form swyr gives private profiles
// (profiles/Profiles.ts makeIncognitoProfile: "incognito-<n>"), a space flagged incognito, and what belongs to them.
// Anything else (an empty, missing or unknown partition) is a regular profile and is kept. No electron import here, so
// the rule can be checked on its own (tests/safe3-e2e.mjs).

type Rec = Record<string, unknown>

const isRec = (v: unknown): v is Rec => Boolean(v) && typeof v === 'object' && !Array.isArray(v)

/** the partition form of a private profile, exactly as makeIncognitoProfile writes it */
export const PRIVATE_PARTITION = /^incognito-\d+$/

/** the id makeIncognitoProfile gives a private profile (no other profile's id has this form) */
const PRIVATE_ID = /^private_[A-Za-z0-9]+$/

/** a profile positively marked private */
export function isPrivateProfile(p: unknown): boolean {
  if (!isRec(p)) return false
  return p.incognito === true || (typeof p.partition === 'string' && PRIVATE_PARTITION.test(p.partition))
}

/**
 * take every private window's profile, space, tab, archive entry, bookmark and link rule out of a state (parsed
 * state.json, or the state built from it), in place; returns how many entries went. `select` picks the profiles to remove; whatever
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
  const goneItem = (i: unknown): boolean =>
    isRec(i) && ((typeof i.profileId === 'string' && priv.has(i.profileId)) || (typeof i.spaceId === 'string' && privSpaces.has(i.spaceId)))
  let n = 0
  const keep = (k: string, gone: (x: unknown) => boolean): void => {
    if (!Array.isArray(s[k])) return
    const before = (s[k] as unknown[]).length
    s[k] = (s[k] as unknown[]).filter((x) => !gone(x))
    n += before - (s[k] as unknown[]).length
  }
  if (priv.size || privSpaces.size) {
    keep('profiles', (p) => isRec(p) && typeof p.id === 'string' && priv.has(p.id))
    keep('spaces', (x) => isRec(x) && typeof x.id === 'string' && privSpaces.has(x.id))
    keep('items', goneItem)
    keep('archive', (a) => isRec(a) && goneItem(a.item))
  }
  // a bookmark or link rule can outlive its private window in the state: its profile's id alone marks it
  const goneSaved = (x: unknown): boolean => goneItem(x) || (isRec(x) && typeof x.profileId === 'string' && PRIVATE_ID.test(x.profileId))
  keep('bookmarks', goneSaved)
  if (isRec(s.settings) && Array.isArray(s.settings.linkRules)) {
    const rules = s.settings.linkRules as unknown[]
    const kept = rules.filter((r) => !goneSaved(r))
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
const PRIVATE_FLAG = /"incognito"\s*:\s*true|"partition"\s*:\s*"incognito-\d+"/
const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** a list of the file itself: no entry holds one */
const FILE_LIST = /"(?:schemaVersion|profiles|spaces|items|archive|bookmarks|settings|styles)"\s*:/

/** where the brace that closes the one at `from` is (its end), read as JSON from there; -1 without one */
function closingEnd(text: string, from: number): number {
  let depth = 0
  let quoted = false
  for (let i = from; i < text.length; i++) {
    const ch = text[i]
    if (quoted) {
      if (ch === '\\') i++
      else if (ch === '"') quoted = false
    } else if (ch === '"') quoted = true
    else if (ch === '{') depth++
    else if (ch === '}' && --depth === 0) return i + 1
  }
  return -1
}

/**
 * the text in pieces, in order: every entry (a profile, space, tab, archive entry, bookmark...) that is still whole, on
 * its own, and what is between them. Damage in one entry never changes how the ones around it are read
 */
function pieces(text: string): Array<{ text: string; whole: boolean }> {
  const out: Array<{ text: string; whole: boolean }> = []
  const start = /\{\s*"id"\s*:/g
  let at = 0
  for (let m = start.exec(text); m; m = start.exec(text)) {
    const end = closingEnd(text, m.index)
    // one that swallowed another list of the file (a lost bracket can still parse) is damaged too
    if (end < 0 || FILE_LIST.test(text.slice(m.index, end)) || !parses(text.slice(m.index, end))) continue
    out.push({ text: text.slice(at, m.index), whole: false }, { text: text.slice(m.index, end), whole: true })
    at = start.lastIndex = end
  }
  out.push({ text: text.slice(at), whole: false })
  return out
}

const parses = (text: string): boolean => {
  try {
    JSON.parse(text)
    return true
  } catch {
    return false
  }
}

/** the start of a new entry, or of another list of the file: no profile, space, tab, bookmark or link rule holds one */
const NEXT_ENTRY = /\{"id":|"(?:schemaVersion|profiles|spaces|items|archive|bookmarks|settings|styles|children|item)":/g

/**
 * the entry around a private mark in a damaged piece of the file: from the brace
 * that opens it to the one that closes it (a brace in a title is told apart by its neighbours: swyr writes no spaces
 * between the parts of the file). Where one of them is missing the stretch ends where another entry does or may begin,
 * so what is emptied is never part of a regular entry
 */
function blockAround(text: string, at: number): [number, number] {
  const opens = (i: number): boolean => text[i] === '{' && /["}]/.test(text[i + 1] ?? '"') && (i === 0 || /[:[,]/.test(text[i - 1]))
  const closes = (i: number): boolean => text[i] === '}' && /[,\]}]/.test(text[i + 1] ?? ',') && /["\d}\]el{]/.test(text[i - 1] ?? '"')
  // back to the entry's own start; past the end of another entry, or the start of a list, there is none
  let start = at
  let after = at
  for (let i = at - 1, depth = 0; i >= 0; i--) {
    if (closes(i)) {
      if (depth++ === 0) after = i + 1
    } else if (opens(i)) {
      const entry = text.startsWith('{"id":', i)
      if (depth === 0) {
        start = entry ? i : at
        break
      }
      if (entry) {
        start = after
        break
      }
      depth--
    } else if (text[i] === '[' && depth === 0 && text[i - 1] === ':') {
      start = i + 1
      break
    }
  }
  NEXT_ENTRY.lastIndex = at
  const limit = NEXT_ENTRY.exec(text)?.index ?? text.length
  for (let i = at, depth = 0; i < limit; i++) {
    if (opens(i)) depth++
    else if (closes(i) && depth-- === 0) return [start, i + 1]
  }
  return [start, limit]
}

/**
 * the text of a state file that does not parse, with a private window's entries emptied ("{}") and everything else as
 * it was. An entry still whole goes only when it is private itself; around a private mark in what is damaged, the
 * stretch up to the nearest other entry goes, so a regular entry that is whole is never lost
 */
export function redactPrivateText(text: string): string {
  if (!PRIVATE_TEXT.test(text)) return text
  // the ids of the private profiles and spaces: whatever else belongs to them names one of these
  const ids = new Set<string>()
  const learn = (part: string): void => {
    const all = [...part.matchAll(/"id"\s*:\s*"([^"\\]+)"/g)]
    if (all.length === 1) ids.add(all[0][1])
  }
  const marks = (): RegExp => new RegExp([PRIVATE_TEXT.source, ...[...ids].map((id) => `"(?:id|profileId|spaceId)"\\s*:\\s*"${escapeRe(id)}"`)].join('|'))
  const list = pieces(text)
  const empty = (mark: RegExp): void => {
    for (const p of list) {
      for (let m = mark.exec(p.text); m; m = mark.exec(p.text)) {
        const [a, b] = p.whole ? [0, p.text.length] : blockAround(p.text, m.index)
        if (PRIVATE_FLAG.test(p.text.slice(a, b))) learn(p.text.slice(a, b))
        p.text = p.text.slice(0, a) + '{}' + p.text.slice(b)
      }
    }
  }
  // profiles and spaces first (they tell the ids), then what names them
  empty(PRIVATE_FLAG)
  empty(marks())
  return list.map((p) => p.text).join('')
}
