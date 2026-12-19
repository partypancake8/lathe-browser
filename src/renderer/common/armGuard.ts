// The key-arm guard of a question swyr puts in front of the page (the permission prompt has the same one): for
// ARM_MS after it appears no click or key press reaches it, so a key or click meant for the page (typing, a double
// click) cannot answer it. The permission prompt never takes Enter; page dialogs take it once armed.
import { useLayoutEffect, useState } from 'react'

/** how long a question that just appeared ignores clicks and key presses */
export const ARM_MS = 500
const GUARDED = ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'click', 'dblclick', 'auxclick', 'contextmenu', 'keydown', 'keypress', 'keyup'] as const

/**
 * while the question `key` names is new, no click or key press reaches it; with enterAfterArm false, Enter never does.
 * Returns whether it takes input yet (drawn as data-armed, so a test can wait for it)
 */
export function useArmGuard(key: string, { enterAfterArm = false }: { enterAfterArm?: boolean } = {}): boolean {
  const [armedKey, setArmedKey] = useState<string | null>(null)
  useLayoutEffect(() => {
    const armedAt = performance.now() + ARM_MS
    const timer = window.setTimeout(() => setArmedKey(key), ARM_MS)
    const guard = (e: Event): void => {
      const enter = e instanceof KeyboardEvent && (e.key === 'Enter' || e.key === 'NumpadEnter')
      if (performance.now() >= armedAt && (enterAfterArm || !enter)) return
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
