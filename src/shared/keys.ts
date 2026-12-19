// Key helpers shared by every text field that acts on Enter.

/** the parts of a key event (DOM or React) the helpers read */
export interface KeyLike {
  key: string
  keyCode?: number
  isComposing?: boolean
  nativeEvent?: { isComposing?: boolean; keyCode?: number }
}

/** true while the key belongs to an input method (picking or confirming a Chinese, Japanese or Korean candidate) */
export function isComposingKey(e: KeyLike): boolean {
  return Boolean(e.isComposing || e.nativeEvent?.isComposing || e.keyCode === 229 || e.nativeEvent?.keyCode === 229)
}

/** an Enter that commits the field: not the Enter that confirms an input method candidate */
export function isCommitEnter(e: KeyLike): boolean {
  return e.key === 'Enter' && !isComposingKey(e)
}
