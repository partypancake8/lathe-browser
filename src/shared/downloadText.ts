// What the lists of downloads and the notices say of where a download's file is, beside its state.
import type { DownloadEntry } from './types'
import { plainName } from './fileNames'

/** in place of the size of a finished download: its file is not at its path any more ('' while it is, as far as it was looked for) */
export const lostText = (d: DownloadEntry): string => (d.lost === 'gone' ? 'The file was moved or deleted' : d.lost === 'replaced' ? 'A later download replaced the file' : '')

/** another file had to give up its name as this one was saved; '' for none */
export const movedText = (d: DownloadEntry): string => (d.moved ? `The file that was ${plainName(d.moved.from)} is now ${plainName(d.moved.to)}` : '')

/** where the file is and why, when that is not the path it was to get; and what became of another file; '' for neither */
export function placeText(d: DownloadEntry): string {
  const name = plainName(d.filename)
  let own = ''
  if (d.kept) own = `The file was kept as ${plainName(d.kept)}`
  else if (d.state === 'completed' && !d.lost) {
    if (d.badFolder) own = `Saved as ${plainName(d.path.split('/').at(-2) ?? '')}/${name}: the folder ${plainName(d.badFolder)} could not be used`
    else if (d.taken) own = `Saved as ${name}: ${plainName(d.taken)} was taken`
  }
  return [own, movedText(d)].filter(Boolean).join('. ')
}
