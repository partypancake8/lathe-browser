// Client certificates (TLS client authentication): intranets, school and government sites, smart cards.
//
// When a site asks for a certificate, Chromium lists the identities the macOS keychain offers for it (smart card and
// token certificates included, through the keychain) and Electron emits select-client-certificate. Left alone,
// Electron sends the first one without asking. swyr asks instead, as Chrome does: a native sheet on the tab's window
// names each certificate (who it is for, who issued it, when it expires) with Cancel, which sends none. The answer
// is kept for that site for the rest of the session (per profile session, so a private window asks again); a Cancel
// is not kept, so the next visit asks again. Only a web page in a tab is answered; anything else gets no certificate.
import { app, dialog, type BaseWindow, type Certificate, type Session, type WebContents } from 'electron'
import { classify } from './IpcGuard'

export interface ClientCertChoice {
  host: string
  certificates: number
  /** asked (the person chose or cancelled), remembered (this site's earlier answer), refused (not a tab, no list) */
  how: 'asked' | 'remembered' | 'refused'
  picked: boolean
  labels: string[]
  why?: string
}

/** test runs (SWYR_TEST=1) never show the sheet: each question takes the next answer (an index, or null for Cancel) */
export const clientCertTest = {
  answers: [] as Array<number | null>,
  log: [] as ClientCertChoice[]
}

const TEST = process.env.SWYR_TEST === '1'
const remembered = new WeakMap<Session, Map<string, string>>()
let installed = false

const hidden = (c: number): boolean => c < 0x20 || (c >= 0x7f && c <= 0x9f) || (c >= 0x200b && c <= 0x200f) || (c >= 0x202a && c <= 0x202e) || (c >= 0x2066 && c <= 0x2069)
const clean = (s: unknown, max = 80): string => {
  const t = [...String(s ?? '')]
    .filter((ch) => !hidden(ch.codePointAt(0) ?? 0))
    .join('')
    .trim()
  return t.length > max ? t.slice(0, max - 1) + '…' : t
}

/** how a certificate is named on the sheet: who it is for, who issued it, when it expires */
export function certificateLabel(c: Pick<Certificate, 'subjectName' | 'issuerName' | 'validExpiry'> & { subject?: { commonName?: string }; issuer?: { commonName?: string } }): string {
  const who = clean(c.subject?.commonName) || clean(c.subjectName) || 'Unnamed certificate'
  const by = clean(c.issuer?.commonName) || clean(c.issuerName)
  const until = typeof c.validExpiry === 'number' && c.validExpiry > 0 ? new Date(c.validExpiry * 1000).toISOString().slice(0, 10) : ''
  return [who, by && `issued by ${by}`, until && `expires ${until}`].filter(Boolean).join(', ')
}

function originOf(url: string): string | null {
  try {
    const u = new URL(url)
    return u.protocol === 'https:' || u.protocol === 'wss:' ? u.origin : null
  } catch {
    return null
  }
}

async function ask(win: BaseWindow, host: string, labels: string[]): Promise<number | null> {
  if (TEST) {
    const a = clientCertTest.answers.shift()
    return typeof a === 'number' && a >= 0 && a < labels.length ? a : null
  }
  const { response } = await dialog.showMessageBox(win as Electron.BrowserWindow, {
    type: 'question',
    buttons: [...labels, 'Cancel'],
    defaultId: 0,
    cancelId: labels.length,
    noLink: true,
    message: 'Choose a certificate',
    detail: `${host} asks for a certificate to identify you. Cancel sends none.`
  })
  return response >= 0 && response < labels.length ? response : null
}

/** answer select-client-certificate for every session (once, at start) */
export function installClientCertificates(): void {
  if (installed) return
  installed = true
  app.on('select-client-certificate', (event, contents: WebContents | null, url: string, list: Certificate[], callback: (c?: Certificate) => void) => {
    // never Electron's default (the first certificate, silently)
    event.preventDefault()
    const certs = Array.isArray(list) ? list.filter((c) => c && typeof c.fingerprint === 'string') : []
    const origin = originOf(url)
    const host = origin ? new URL(origin).host : clean(url, 120)
    const labels = certs.map(certificateLabel)
    const record = (c: Omit<ClientCertChoice, 'host' | 'certificates' | 'labels'>): void => {
      if (TEST) clientCertTest.log.push({ host, certificates: certs.length, labels, ...c })
    }
    let answered = false
    const answer = (c?: Certificate): void => {
      if (answered) return
      answered = true
      callback(c)
    }
    try {
      const s = contents && !contents.isDestroyed() ? classify(contents) : null
      const win = s && s.role === 'webPage' && s.w && !s.w.closed && !s.w.win.isDestroyed() ? s.w.win : null
      const why = !win ? 'not a tab' : !origin ? 'origin' : !certs.length ? 'no certificates' : ''
      if (why) {
        record({ how: 'refused', picked: false, why })
        return answer()
      }
      const ses = contents!.session
      let mine = remembered.get(ses)
      if (!mine) remembered.set(ses, (mine = new Map()))
      const kept = mine.get(origin!)
      const keptCert = kept ? certs.find((c) => c.fingerprint === kept) : undefined
      if (keptCert) {
        record({ how: 'remembered', picked: true })
        return answer(keptCert)
      }
      void ask(win!, host, labels).then(
        (i) => {
          const chosen = i === null ? undefined : certs[i]
          if (chosen) mine!.set(origin!, chosen.fingerprint)
          record({ how: 'asked', picked: Boolean(chosen) })
          answer(chosen)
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
