// The lathe mark, still or moving. The files beside this one are the artwork as it was made; the moving ones' own styles move the
// parts and hold a calmer form for Reduce Motion (base.css leaves .lathe-logo out of its rule). Colour is the text's.
import { useState, type CSSProperties, type ReactNode } from 'react'
import mark from './lathe-mark.svg?raw'
import small from './lathe-mark-small.svg?raw'
import turn from './turn-16.svg?raw'
import screw from './screw-16.svg?raw'
import done from './done-16.svg?raw'

const ART = { mark, small, turn, screw, done }

/** turn: a tab loads; screw: the page in view loads; done: it finished */
export type MarkKind = keyof typeof ART

export function LatheMark({ kind, size, className = '', style, onDone }: { kind: MarkKind; size: number; className?: string; style?: CSSProperties; onDone?: () => void }): ReactNode {
  return (
    <span
      aria-hidden
      data-lathe-mark={kind}
      className={`lathe-logo pointer-events-none ${className}`}
      style={{ width: size, height: size, ...style }}
      onAnimationEnd={onDone}
      dangerouslySetInnerHTML={{ __html: ART[kind] }}
    />
  )
}

/** a site's icon with the moving mark in its place while there is one to show; the icon keeps its room */
export function IconOrMark({ kind, children, onDone }: { kind: MarkKind | null; children: ReactNode; onDone?: () => void }): ReactNode {
  return (
    <span className="relative inline-flex shrink-0">
      <span className={kind ? 'invisible inline-flex' : 'inline-flex'}>{children}</span>
      {kind && <LatheMark key={kind} kind={kind} size={16} onDone={onDone} className="absolute" style={{ left: 'calc(50% - 8px)', top: 'calc(50% - 8px)' }} />}
    </span>
  )
}

/** the mark for the page in view: the screw turns while it loads, then the part comes to a stop once */
export function usePageMark(itemId: string | undefined, loading: boolean): { kind: MarkKind | null; onDone: () => void } {
  const [seen, setSeen] = useState({ itemId, loading, ending: false })
  // another tab's page came into view, or this one's load began or ended
  if (seen.itemId !== itemId || seen.loading !== loading) setSeen({ itemId, loading, ending: seen.itemId === itemId && seen.loading && !loading })
  return { kind: loading ? 'screw' : seen.ending ? 'done' : null, onDone: () => setSeen((s) => ({ ...s, ending: false })) }
}
