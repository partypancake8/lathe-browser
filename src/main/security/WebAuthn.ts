// WebAuthn (passkeys and security keys) in web pages.
//
// Chromium's own WebAuthn runs in every tab: a USB or NFC security key answers navigator.credentials.create and get
// with no setup. What Electron leaves to the embedder is the account choice: when a sign-in asks for a discoverable
// credential (a passkey kept on a security key, "sign in without a username"), Electron emits
// select-webauthn-account on the page's session and cancels the request when nobody answers, even with one account.
// swyr answers it here: one account is used at once (the person already touched the key, as in Chrome), several are
// offered on a native sheet on the page's window, and anything uncertain cancels.
//
// Passkeys from a password manager extension need nothing here: the extension's own content
// scripts replace navigator.credentials in the page (a main-world script plus an isolated one that talks to the
// extension), which swyr's extension support runs as Chrome does. Extensions are not loaded in private windows, so
// there a page only reaches Chromium's own authenticators.
//
// The platform authenticators of macOS are not reachable: Touch ID credentials (app.configureWebAuthn touchID) need
// the keychain-access-groups entitlement, which macOS only accepts with a provisioning profile, and iCloud Keychain
// passkeys for any site need Apple's web-browser public-key-credential entitlement, which Electron cannot use.
import { dialog, webContents, type BaseWindow, type Session, type WebFrameMain } from 'electron'
import { classify } from './IpcGuard'
import { whilePanel } from '../windows/NativePanels'

export interface WebAuthnAccountChoice {
  rpId: string
  accounts: number
  /** how it was decided: single (used at once), asked (the person chose), refused (cancelled before asking) */
  how: 'single' | 'asked' | 'refused'
  picked: boolean
  why?: string
}

/**
 * test runs (SWYR_TEST=1) never show the sheet: each choice takes the next answer from this queue (an account index,
 * or null for Cancel; none left: Cancel), and every decision is logged
 */
export const webauthnTest = {
  answers: [] as Array<number | null>,
  log: [] as WebAuthnAccountChoice[]
}

const TEST = process.env.SWYR_TEST === '1'
const attached = new WeakSet<Session>()

/** a page that may use WebAuthn: https, or http on the machine itself (Chromium's secure-context rule) */
export function webAuthnOriginAllowed(url: string): boolean {
  let u: URL
  try {
    u = new URL(url)
  } catch {
    return false
  }
  if (u.protocol === 'https:') return true
  return u.protocol === 'http:' && (u.hostname === 'localhost' || u.hostname.endsWith('.localhost') || u.hostname === '127.0.0.1' || u.hostname === '[::1]')
}

/** the label of an account on the sheet: its name, else its display name, else a short credential id */
export function accountLabel(a: { name?: string; displayName?: string; credentialId: string }): string {
  // control characters and bidi or zero-width marks are dropped: a name may not reorder or hide the sheet's text
  const hidden = (c: number): boolean => c < 0x20 || (c >= 0x7f && c <= 0x9f) || (c >= 0x200b && c <= 0x200f) || (c >= 0x202a && c <= 0x202e) || (c >= 0x2066 && c <= 0x2069)
  const clean = (s: string | undefined): string =>
    [...(s ?? '')]
      .filter((ch) => !hidden(ch.codePointAt(0) ?? 0))
      .join('')
      .trim()
  const label = clean(a.name) || clean(a.displayName) || `Passkey ${a.credentialId.slice(0, 8)}`
  return label.length > 64 ? label.slice(0, 63) + '…' : label
}

/** the swyr window a frame's tab lives in, or null when the frame is not a web page in a tab */
function ownerWindow(frame: WebFrameMain): BaseWindow | null {
  let wc: Electron.WebContents | null
  try {
    wc = webContents.fromFrame(frame) ?? null
  } catch {
    wc = null
  }
  if (!wc || wc.isDestroyed()) return null
  const s = classify(wc)
  if (!s || s.role !== 'webPage' || !s.w || s.w.closed || s.w.win.isDestroyed()) return null
  return s.w.win
}

async function ask(win: BaseWindow, rpId: string, labels: string[]): Promise<number | null> {
  if (TEST) {
    const a = webauthnTest.answers.shift()
    return typeof a === 'number' && a >= 0 && a < labels.length ? a : null
  }
  const { response } = await whilePanel(win, dialog.showMessageBox(win as Electron.BrowserWindow, {
    type: 'question',
    buttons: [...labels, 'Cancel'],
    defaultId: labels.length,
    cancelId: labels.length,
    noLink: true,
    message: 'Choose a passkey',
    detail: `${rpId} asks you to sign in with a passkey from your security key.`
  }))
  return response >= 0 && response < labels.length ? response : null
}

/** answer select-webauthn-account on a profile session (regular and private alike) */
export function attachWebAuthn(ses: Session): void {
  if (attached.has(ses)) return
  attached.add(ses)
  ses.on('select-webauthn-account', (_event, details, callback) => {
    const accounts = Array.isArray(details.accounts) ? details.accounts.filter((a) => typeof a?.credentialId === 'string' && a.credentialId) : []
    const rpId = String(details.relyingPartyId ?? '').slice(0, 253)
    const record = (c: Omit<WebAuthnAccountChoice, 'rpId' | 'accounts'>): void => {
      if (TEST) webauthnTest.log.push({ rpId, accounts: accounts.length, ...c })
    }
    let answered = false
    const answer = (id?: string): void => {
      if (answered) return
      answered = true
      callback(id)
    }
    try {
      const frame = details.frame
      // only a web page in a tab, on a secure origin, may be answered; internal pages, extension pages, frames that
      // went away and anything else are cancelled
      const url = frame && !frame.isDestroyed() ? frame.url : ''
      const win = frame && !frame.isDestroyed() ? ownerWindow(frame) : null
      const why = !frame ? 'no frame' : !webAuthnOriginAllowed(url) ? 'origin' : !win ? 'not a tab' : !accounts.length ? 'no accounts' : ''
      if (why) {
        record({ how: 'refused', picked: false, why })
        return answer()
      }
      if (accounts.length === 1) {
        record({ how: 'single', picked: true })
        return answer(accounts[0].credentialId)
      }
      void ask(win!, rpId, accounts.map(accountLabel)).then(
        (i) => {
          record({ how: 'asked', picked: i !== null })
          answer(i === null ? undefined : accounts[i].credentialId)
        },
        () => {
          record({ how: 'asked', picked: false, why: 'sheet failed' })
          answer()
        }
      )
    } catch {
      record({ how: 'refused', picked: false, why: 'error' })
      answer()
    }
  })
}
