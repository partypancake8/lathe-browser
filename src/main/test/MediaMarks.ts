// Test runs only (SWYR_TEST=1): the picture-in-picture marks of every window's media tracker, read by the end-to-end
// tests through globalThis.__swyrPipMarks() (tests/small7-e2e.mjs). Outside test runs nothing is kept.
const trackers: Array<WeakRef<{ readonly pip: Set<string> }>> = []

export function noteMediaTracker(t: { readonly pip: Set<string> }): void {
  if (process.env.SWYR_TEST !== '1') return
  trackers.push(new WeakRef(t))
  ;(globalThis as { __swyrPipMarks?: () => string[] }).__swyrPipMarks = () => trackers.flatMap((r) => [...(r.deref()?.pip ?? [])])
}
