// Whether the keyboard is in a text field, for the shortcuts whose keys also type or edit text (isFieldKey in
// src/shared/commands.ts). Asked of the focused frame as Option or Control goes down, which comes before the key itself;
// plain typing asks nothing. What is known as the key goes down decides: with no answer the key goes to the page, and
// nothing runs later (Shortcuts.handleInput). The answer is thrown away as Option or Control goes down or up, with a key
// pressed without them, on Tab, on a mouse button, on navigation, and as a contents gets or loses the keyboard. Else it
// holds, and each press asks again for the ones after it: a focus moved another way, for example by the page's script, is
// noticed only then. A page has no channel to say any of this unasked. An untrue answer decides who gets these keys, no more
import type { Input, WebContents } from 'electron'

/**
 * runs in the focused frame. True for a text field, a list, an editable part of the page or a page in design mode.
 * Open shadow roots and frames of the same site are followed to the element that has the focus. A closed shadow root
 * is not visible to a script: its host is what seems to have the focus. So true as well for an element that can be such
 * a host, has the focus and has no open root:
 *  - a custom element
 *  - another element that can have a shadow root (HOSTS), without a tabindex: it seldom gets the focus itself
 *  - one with a tabindex, when none of its own content shows, which a shadow root would have replaced
 * and for a frame of another site.
 */
const IN_FIELD = `(() => {
  const HOSTS = /^(article|aside|blockquote|body|div|footer|h[1-6]|header|main|nav|p|section|span)$/
  let doc = document
  let el = doc.activeElement
  for (let i = 0; el && i < 100; i++) {
    if (el.shadowRoot && el.shadowRoot.activeElement) el = el.shadowRoot.activeElement
    else if (/^i?frame$/i.test(el.localName)) {
      doc = el.contentDocument
      if (!doc) return true
      el = doc.activeElement
    } else break
  }
  if (doc.designMode === 'on') return true
  if (!el) return false
  if (el.isContentEditable || el.editContext) return true
  if (/^(textarea|select)$/i.test(el.localName)) return true
  if (/^input$/i.test(el.localName)) return !/^(button|checkbox|color|file|image|radio|range|reset|submit)$/.test(el.type)
  if (el.shadowRoot) return false
  if (el.localName.includes('-')) return true
  // (with the focus nowhere, the body stands for it)
  if (!HOSTS.test(el.localName) || (el === doc.body && !el.matches(':focus'))) return false
  if (!el.hasAttribute('tabindex')) return true
  const range = doc.createRange()
  for (const child of el.childNodes) {
    range.selectNode(child)
    if (range.getClientRects().length) return false
  }
  return true
})()`

interface Answer {
  wc: WebContents
  field?: boolean
}

export class FieldFocus {
  /** one: a single contents has the keyboard */
  private answer: Answer | undefined
  /** Option or Control is down, as far as the keys seen tell */
  private held = false

  /** field: what was known before, good until the new answer is here */
  private ask(wc: WebContents, field?: boolean): void {
    // (an answer that comes after this one was thrown away is written to an object nobody reads)
    const a: Answer = (this.answer = { wc, field })
    // (a frame that cannot answer: not known, and asked again with the next press)
    const failed = (): void => {
      if (this.answer === a) this.answer = undefined
    }
    try {
      void (wc.focusedFrame ?? wc.mainFrame).executeJavaScript(IN_FIELD).then((v) => (a.field = v !== false), failed)
    } catch {
      failed()
    }
  }

  /** a key going down or up in the contents, before any shortcut is looked for */
  key(wc: WebContents, input: Input): void {
    const modifier = input.key === 'Alt' || input.key === 'Control'
    if (input.type === 'keyUp') {
      if (modifier) {
        this.forget()
        this.held = input.alt || input.control
      }
      // (Tab has moved the focus by now)
      if (this.held && (modifier || input.key === 'Tab')) this.ask(wc)
    } else if (input.type !== 'keyDown') return
    else if (modifier) {
      this.held = true
      if (!input.meta) this.ask(wc)
    } else if (!input.alt && !input.control) {
      this.held = false
      this.forget()
    } else if (input.key === 'Tab') this.forget()
  }

  /** a mouse button going down can move the focus; as it goes up, that is done */
  mouse(wc: WebContents, down: boolean): void {
    this.forget()
    if (!down && this.held) this.ask(wc)
  }

  /** the focus may have moved: in one contents, or anywhere */
  forget(wc?: WebContents): void {
    if (!wc || this.answer?.wc === wc) this.answer = undefined
  }

  /** the contents got the keyboard: with Option or Control still held, the next key is for it */
  focused(wc: WebContents): void {
    this.forget()
    if (this.held) this.ask(wc)
  }

  /**
   * whether the key pressed now goes to a text field, or undefined while that is not known. Asked again for the next press:
   * a page can move the focus while Option or Control is held
   */
  now(wc: WebContents): boolean | undefined {
    const known = this.answer?.wc === wc ? this.answer.field : undefined
    if (known !== undefined || this.answer?.wc !== wc) this.ask(wc, known)
    return known
  }
}
