// What swyr asks before it opens a downloaded file that carries a warning.
export interface OpenWarning {
  message: string
  detail: string
}

/** runsCode: the file's type runs code when opened; unmarked: macOS could not record where it came from */
export function openWarning(d: { filename: string; url: string; unmarked?: boolean }, runsCode: boolean): OpenWarning {
  const from = `It was downloaded from ${d.url.slice(0, 200)}. Open it only if you trust where it came from.`
  const unchecked = 'macOS could not record that this file came from the internet, so it will not check it.'
  if (runsCode) return { message: `${d.filename} can run code on this Mac`, detail: d.unmarked ? `${unchecked} ${from}` : from }
  return { message: `macOS will not check ${d.filename}`, detail: `${unchecked} ${from}` }
}
