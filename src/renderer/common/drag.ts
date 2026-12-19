// A pointer drag on a resize handle (the sidebar edge, a split divider, the side panel divider): at most one value a
// frame goes out while the pointer moves, and the drag always ends with the last value sent, whether the button was
// let go (pointerup), the system took the pointer away (pointercancel, lostpointercapture) or a move arrives with no
// button held (the release happened where the handle could not see it).

export interface Frames {
  request(fn: () => void): number
  cancel(id: number): void
}

const browserFrames: Frames = {
  request: (fn) => requestAnimationFrame(fn),
  cancel: (id) => cancelAnimationFrame(id)
}

export interface PointerDrag<T> {
  /** the press on the handle, with the value under the pointer */
  down(value: T): void
  /** a move: `buttons` as the event has it (0 means no button is held any more, so the drag ends) */
  move(value: T, buttons: number): void
  /** pointerup, pointercancel or lostpointercapture: the last value goes out now and the drag is over */
  end(): void
  /** whether a drag is going on */
  active(): boolean
}

export function createPointerDrag<T>(send: (value: T) => void, frames: Frames = browserFrames): PointerDrag<T> {
  let cur: { value: T; raf: number; moved: boolean } | null = null
  const end = (): void => {
    const d = cur
    if (!d) return
    cur = null
    if (d.raf) frames.cancel(d.raf)
    if (d.moved) send(d.value)
  }
  return {
    down(value) {
      if (cur?.raf) frames.cancel(cur.raf)
      cur = { value, raf: 0, moved: false }
    },
    move(value, buttons) {
      const d = cur
      if (!d) return
      if (buttons === 0) return end()
      d.value = value
      d.moved = true
      if (d.raf) return
      d.raf = frames.request(() => {
        if (cur !== d) return
        d.raf = 0
        send(d.value)
      })
    },
    end,
    active: () => cur !== null
  }
}
