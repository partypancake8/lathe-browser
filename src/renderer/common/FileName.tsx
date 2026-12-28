// A file name that loses its middle, not its ending, when there is no room, and whose ending stays at its end: the
// characters that turn the reading direction are left out, and each part is a piece of its own to the direction of its letters.
import type { ReactNode } from 'react'
import { splitEnding } from '@shared/fileNames'

/** the same in one line of text, for a page: it is cut at its end when there is no room, and copied without a line break */
export function FileNameText({ name }: { name: string }): ReactNode {
  const [stem, ending] = splitEnding(name)
  return (
    <span data-file-name={name}>
      <bdi>{stem}</bdi>
      {ending && <bdi dir="ltr">{ending}</bdi>}
    </span>
  )
}

export function FileName({ name }: { name: string }): ReactNode {
  const [stem, ending] = splitEnding(name)
  const c = Array.from(stem)
  const cut = c.length > 14 ? c.length - 6 : c.length
  return (
    <span className="flex min-w-0" data-file-name={name}>
      <bdi className="truncate whitespace-pre">{c.slice(0, cut).join('')}</bdi>
      {cut < c.length && <bdi className="shrink-0 whitespace-pre">{c.slice(cut).join('')}</bdi>}
      {ending && (
        <bdi dir="ltr" className="max-w-[60%] shrink-0 truncate whitespace-pre">
          {ending}
        </bdi>
      )}
    </span>
  )
}
