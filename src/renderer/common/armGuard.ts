// The key-arm guard of a question swyr puts in front of the page (the permission prompt has the same one): for
// ARM_MS after it appears no click or key press that could answer it yes reaches it, so a key or click meant for the
// page (typing, a double click) cannot answer it. Escape and a control marked as a way out (data-arm-cancel: the
// Cancel button) work at once. The permission prompt never takes Enter; page dialogs take it once armed. Enter, and
// Space on a button, count only as a fresh press: one already held down as the question appeared (its auto-repeat,
// or its keyup) never answers it.
import { useLayoutEffect, useState } from 'react'

/** how long a question that just appeared ignores clicks and key presses */
export const ARM_MS = 500
const GUARDED = ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'click', 'dblclick', 'auxclick', 'contextmenu', 'keydown', 'keypress', 'keyup'] as const

/** the attribute that marks a control backing out of a question (Cancel): it works while the guard is up */
export const ARM_CANCEL = 'data-arm-cancel'

const isEnter = (e: KeyboardEvent): boolean => e.key === 'Enter' || e.key === 'NumpadEnter'

/** a Space that would press the focused button (on its keyup): not one typed into a text field */
function isPressSpace(e: KeyboardEvent): boolean {
  if (e.key !== ' ' && e.code !== 'Space') return false
  const t = e.target
  if (!(t instanceof HTMLElement)) return true
  if (t.isContentEditable || t instanceof HTMLTextAreaElement) return false
  return !(t instanceof HTMLInputElement) || ['button', 'submit', 'reset', 'checkbox', 'radio'].includes(t.type)
}

/** a control that only backs out of the question: Escape, or a click on a control marked ARM_CANCEL */
function backsOut(e: Event): boolean {
  if (e instanceof KeyboardEvent) return e.key === 'Escape'
  const t = e.target
  return t instanceof Element && t.closest(`[${ARM_CANCEL}]`) !== null
}

/**
 * the guard as a plain function over events (the hook below installs it): whether an event of this question goes
 * through. `now` is the time the event came; `armedAt` when the question takes input; `enterAfterArm` false keeps
 * Enter out for good. Enter, and Space on a button (which presses it on keyup), go through only as a fresh press after
 * the guard lifted: a key held down from before (any repeat, or a press that went down while the guard was up) stays
 * out, its keyup included, until the key is released.
 */
export function makeArmGuard(armedAt: number, { enterAfterArm = false }: { enterAfterArm?: boolean } = {}): (e: Event, now: number) => boolean {
  const held = { enter: false, space: false }
  return (e, now) => {
    const which = e instanceof KeyboardEvent ? (isEnter(e) ? 'enter' : isPressSpace(e) ? 'space' : null) : null
    if (e instanceof KeyboardEvent && which) {
      const allowed = which === 'space' || enterAfterArm
      if (e.type === 'keyup') {
        const wasHeld = held[which]
        held[which] = false
        return allowed && !wasHeld && now >= armedAt
      }
      if (!allowed || e.repeat || held[which] || now < armedAt) {
        // a keydown (or its keypress) that does not answer: the key counts as held until it is released
        if (e.type === 'keydown') held[which] = true
        return false
      }
      return true
    }
    if (backsOut(e)) return true
    return now >= armedAt
  }
}

/**
 * while the question `key` names is new, no click or key press that could answer it reaches it (Escape and Cancel
 * do); with enterAfterArm false, Enter never does. Returns whether it takes input yet (drawn as data-armed, so a test
 * can wait for it)
 */
export function useArmGuard(key: string, { enterAfterArm = false }: { enterAfterArm?: boolean } = {}): boolean {
  const [armedKey, setArmedKey] = useState<string | null>(null)
  useLayoutEffect(() => {
    const passes = makeArmGuard(performance.now() + ARM_MS, { enterAfterArm })
    const timer = window.setTimeout(() => setArmedKey(key), ARM_MS)
    const guard = (e: Event): void => {
      if (passes(e, performance.now())) return
      e.preventDefault()
      e.stopImmediatePropagation()
    }
    for (const type of GUARDED) window.addEventListener(type, guard, true)
    return () => {
      window.clearTimeout(timer)
      for (const type of GUARDED) window.removeEventListener(type, guard, true)
    }
  }, [key, enterAfterArm])
  return armedKey === key
}
