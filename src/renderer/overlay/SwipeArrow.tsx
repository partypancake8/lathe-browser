// The arrow at a pane's edge during a two-finger swipe between pages (src/main/gestures/SwipeNav.ts). It slides in
// from the edge as the fingers move, fills in once letting go would go back or forward, and slides back out when the
// swipe is cancelled. With reduced motion it does not move: it shows at the edge and fills in, and the swipe still
// navigates.
import { useEffect, useState, type ReactNode } from 'react'
import { ArrowLeft, ArrowRight } from 'lucide-react'
import type { ShellEvent } from '@shared/types'

const SIZE = 44
const HIDDEN = -SIZE - 4
const SHOWN = 14

export function SwipeArrow({ dir, progress, armed }: { dir: 'back' | 'forward'; progress: number; armed: boolean }): ReactNode {
  const [now, setNow] = useState<{ progress: number; armed: boolean; done?: ShellEvent['done'] }>({ progress, armed })
  const [reduced] = useState(() => window.matchMedia('(prefers-reduced-motion: reduce)').matches)
  useEffect(
    () =>
      window.swyr.onEvent((e) => {
        if (e.type === 'swipe') setNow({ progress: e.progress ?? 0, armed: e.armed === true, done: e.done })
      }),
    []
  )
  const eased = 1 - (1 - Math.max(0, Math.min(1, now.progress))) ** 2
  const offset = reduced ? (now.done === 'cancel' ? HIDDEN : SHOWN) : HIDDEN + (SHOWN - HIDDEN) * eased
  const Arrow = dir === 'back' ? ArrowLeft : ArrowRight
  return (
    <div className="relative h-full w-full overflow-hidden" data-swipe-arrow={dir} data-armed={now.armed ? 'true' : 'false'}>
      <div
        className={`absolute top-1/2 flex items-center justify-center rounded-full border ${
          now.armed ? 'border-transparent bg-[var(--fg)] text-(color:--card)' : 'border-[var(--card-border)] bg-[var(--card)] text-[var(--fg)]'
        }`}
        style={{
          width: SIZE,
          height: SIZE,
          [dir === 'back' ? 'left' : 'right']: 0,
          transform: `translate(${dir === 'back' ? offset : -offset}px, -50%)`,
          transition: reduced || !now.done ? 'none' : 'transform 160ms ease-out',
          boxShadow: 'var(--shadow)'
        }}
      >
        <Arrow size={22} strokeWidth={2.4} />
      </div>
    </div>
  )
}
