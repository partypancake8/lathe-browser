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

/** where the whole entries of a state file's lists (profiles, spaces, items, archive...) are in its text, as [start, end) */
function entryRanges(text: string): Array<[number, number]> {
  const out: Array<[number, number]> = []
  const open: Array<{ ch: string; at: number }> = []
  let quoted = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (quoted) {
      if (ch === '\\') i++
      else if (ch === '"') quoted = false
    } else if (ch === '"') quoted = true
    else if (ch === '{' || ch === '[') open.push({ ch, at: i })
    else if (ch === '}' || ch === ']') {
      if (open.length === 3 && open[1].ch === '[' && open[2].ch === '{') out.push([open[2].at, i + 1])
      open.pop()
    }
  }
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

/**
 * the braces around a place in the text, where the damage leaves no way to follow the file from its start: a brace in a
 * title is told apart by its neighbours (swyr writes no spaces between the parts of the file). Where they have no pair,
 * the entry's own start and the next entry's bound it, so the damage never takes more than that
 */
function blockAround(text: string, at: number): [number, number] {
  const opens = (i: number): boolean => text[i] === '{' && /["}]/.test(text[i + 1] ?? '"') && (i === 0 || /[:[,]/.test(text[i - 1]))
  const closes = (i: number): boolean => text[i] === '}' && /[,\]}]/.test(text[i + 1] ?? ',') && /["\d}\]el{]/.test(text[i - 1] ?? '"')
  let start = -1
  for (let i = at, depth = 0; i >= 0 && start < 0; i--) {
    if (closes(i)) depth++
    else if (opens(i) && depth-- === 0) start = i
  }
  if (start < 0) start = Math.max(0, text.lastIndexOf('{"id"', at))
  for (let i = at, depth = 0; i < text.length; i++) {
    if (opens(i)) depth++
    else if (closes(i) && depth-- === 0) return [start, i + 1]
  }
  const next = text.indexOf('},{"id"', at)
  return [start, next < 0 ? text.length : next + 1]
}

/**
 * the text of a state file that does not parse, with a private window's entries emptied ("{}") and everything else as
 * it was: whole entries where the lists can still be told apart, else the braces around each private mark
 */
export function redactPrivateText(text: string): string {
  if (!PRIVATE_TEXT.test(text)) return text
  // the ids of the private profiles and spaces: whatever else belongs to them names one of these
  const ids = new Set<string>()
  const learn = (part: string): void => {
    // one profile or one space, never a stretch the damage joined together
    if (part.match(/"id"\s*:/g)?.length !== 1) return
    const id = /"id"\s*:\s*"([^"\\]+)"/.exec(part)?.[1]
    if (id) ids.add(id)
  }
  const marks = (): RegExp => new RegExp([PRIVATE_TEXT.source, ...[...ids].map((id) => `"(?:id|profileId|spaceId)"\\s*:\\s*"${escapeRe(id)}"`)].join('|'))
  const entries = entryRanges(text).filter(([a, b]) => parses(text.slice(a, b)))
  for (const [a, b] of entries) if (PRIVATE_FLAG.test(text.slice(a, b))) learn(text.slice(a, b))
  const mark = marks()
  let out = ''
  let at = 0
  for (const [a, b] of entries) {
    if (!mark.test(text.slice(a, b))) continue
    out += text.slice(at, a) + '{}'
    at = b
  }
  out += text.slice(at)
  // profiles and spaces first (they tell the ids), then what names them
  const empty = (re: () => RegExp): void => {
    for (let m = re().exec(out); m; m = re().exec(out)) {
      const [a, b] = blockAround(out, m.index)
      learn(out.slice(a, b))
      out = out.slice(0, a) + '{}' + out.slice(b)
    }
  }
  empty(() => PRIVATE_FLAG)
  empty(marks)
  return out
}
