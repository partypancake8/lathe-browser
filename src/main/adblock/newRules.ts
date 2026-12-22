/**
 * The part of a stylesheet of hiding rules a document does not have yet; `seen` is what it has, and is added to. The
 * page asks again about names it could not remember, and every insertCSS adds a sheet to the document for good, so
 * without this the same rules would pile up. It reads only the form the blocker package writes: one selector a line, a
 * comma between them, and the style after the last. Anything else goes in whole.
 */
export function newRules(css: string, seen: Set<string>): string {
  const parts: string[] = []
  let selectors: string[] = []
  for (const line of css.split('\n')) {
    if (!line) continue
    const last = /^(.+) \{ ([^{}]*) \}$/.exec(line)
    if (!last) {
      if (!line.endsWith(',')) return css
      selectors.push(line.slice(0, -1))
      continue
    }
    selectors.push(last[1])
    const fresh = selectors.filter((s) => {
      const rule = `${s} { ${last[2]} }`
      if (seen.has(rule)) return false
      seen.add(rule)
      return true
    })
    if (fresh.length) parts.push(`${fresh.join(',\n')} { ${last[2]} }`)
    selectors = []
  }
  return selectors.length ? css : parts.join('\n')
}
