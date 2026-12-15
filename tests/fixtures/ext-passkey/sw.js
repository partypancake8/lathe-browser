/* global chrome, crypto, URL, btoa, atob, TextEncoder */
// Service worker of the test passkey provider: a software authenticator (ES256 keys from WebCrypto, kept in
// chrome.storage.local) that answers create and get once the confirmation frame approves. It reports user
// presence and user verification the way a vault-backed provider does after its own unlock.
const enc = new TextEncoder()
const toB64 = (buf) => {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf)
  let s = ''
  for (const b of bytes) s += String.fromCharCode(b)
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}
const fromB64 = (s) => {
  const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4))
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}
const bytesOf = (v) => (v && typeof v === 'object' && typeof v.$b === 'string' ? fromB64(v.$b) : new Uint8Array(0))
const concat = (...parts) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let o = 0
  for (const p of parts) {
    out.set(p, o)
    o += p.length
  }
  return out
}
const sha256 = async (b) => new Uint8Array(await crypto.subtle.digest('SHA-256', b))

// minimal CBOR: unsigned and negative integers, byte strings, text strings, maps
function cbor(v) {
  const head = (major, n) => {
    if (n < 24) return [(major << 5) | n]
    if (n < 256) return [(major << 5) | 24, n]
    if (n < 65536) return [(major << 5) | 25, n >> 8, n & 255]
    return [(major << 5) | 26, (n >>> 24) & 255, (n >> 16) & 255, (n >> 8) & 255, n & 255]
  }
  if (typeof v === 'number') return new Uint8Array(v >= 0 ? head(0, v) : head(1, -1 - v))
  if (typeof v === 'string') {
    const b = enc.encode(v)
    return concat(new Uint8Array(head(3, b.length)), b)
  }
  if (v instanceof Uint8Array) return concat(new Uint8Array(head(2, v.length)), v)
  if (v instanceof Map) return concat(new Uint8Array(head(5, v.size)), ...[...v].flatMap(([k, x]) => [cbor(k), cbor(x)]))
  throw new Error('cbor: unsupported value')
}

/** P1363 (r||s) signature from WebCrypto to the ASN.1 DER form WebAuthn uses */
function der(sig) {
  const int = (b) => {
    let i = 0
    while (i < b.length - 1 && b[i] === 0) i++
    b = b.slice(i)
    if (b[0] & 0x80) b = concat(new Uint8Array([0]), b)
    return concat(new Uint8Array([2, b.length]), b)
  }
  const body = concat(int(sig.slice(0, 32)), int(sig.slice(32)))
  return concat(new Uint8Array([0x30, body.length]), body)
}

/** the rp id must be the page's host or a registrable suffix of it (localhost counts as a secure host) */
function rpAllowed(rpId, origin) {
  let u
  try {
    u = new URL(origin)
  } catch {
    return false
  }
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && u.hostname === 'localhost')) return false
  return u.hostname === rpId || u.hostname.endsWith('.' + rpId)
}

const FLAG_UP = 0x01
const FLAG_UV = 0x04
const FLAG_BE = 0x08
const FLAG_BS = 0x10
const FLAG_AT = 0x40

async function load() {
  return (await chrome.storage.local.get('creds')).creds ?? []
}

async function create(pk, origin) {
  const rpId = pk.rp?.id ?? new URL(origin).hostname
  if (!rpAllowed(rpId, origin)) throw Object.assign(new Error('rp id is not valid for this origin'), { name: 'SecurityError' })
  if (!(pk.pubKeyCredParams ?? []).some((p) => p.alg === -7)) throw Object.assign(new Error('only ES256'), { name: 'NotSupportedError' })
  const creds = await load()
  const excluded = new Set((pk.excludeCredentials ?? []).map((c) => toB64(bytesOf(c.id))))
  if (creds.some((c) => c.rpId === rpId && excluded.has(c.id))) throw Object.assign(new Error('already registered'), { name: 'InvalidStateError' })
  const keys = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])
  const jwk = await crypto.subtle.exportKey('jwk', keys.privateKey)
  const spki = new Uint8Array(await crypto.subtle.exportKey('spki', keys.publicKey))
  const credId = crypto.getRandomValues(new Uint8Array(16))
  const cose = cbor(
    new Map([
      [1, 2],
      [3, -7],
      [-1, 1],
      [-2, fromB64(jwk.x)],
      [-3, fromB64(jwk.y)]
    ])
  )
  const authData = concat(
    await sha256(enc.encode(rpId)),
    new Uint8Array([FLAG_UP | FLAG_UV | FLAG_BE | FLAG_BS | FLAG_AT, 0, 0, 0, 0]),
    new Uint8Array(16),
    new Uint8Array([0, credId.length]),
    credId,
    cose
  )
  const clientDataJSON = enc.encode(JSON.stringify({ type: 'webauthn.create', challenge: toB64(bytesOf(pk.challenge)), origin, crossOrigin: false }))
  const attestationObject = cbor(
    new Map([
      ['fmt', 'none'],
      ['attStmt', new Map()],
      ['authData', authData]
    ])
  )
  const userHandle = toB64(bytesOf(pk.user?.id))
  creds.push({ id: toB64(credId), rpId, jwk, userHandle, name: pk.user?.name ?? '', signCount: 0 })
  await chrome.storage.local.set({ creds })
  return {
    kind: 'create',
    id: toB64(credId),
    clientDataJSON: toB64(clientDataJSON),
    attestationObject: toB64(attestationObject),
    authenticatorData: toB64(authData),
    publicKey: toB64(spki)
  }
}

async function get(pk, origin) {
  const rpId = pk.rpId ?? new URL(origin).hostname
  if (!rpAllowed(rpId, origin)) throw Object.assign(new Error('rp id is not valid for this origin'), { name: 'SecurityError' })
  const creds = await load()
  const allow = new Set((pk.allowCredentials ?? []).map((c) => toB64(bytesOf(c.id))))
  const cred = creds.find((c) => c.rpId === rpId && (allow.size === 0 || allow.has(c.id)))
  if (!cred) throw Object.assign(new Error('no passkey for this site'), { name: 'NotAllowedError' })
  cred.signCount = 0
  const key = await crypto.subtle.importKey('jwk', cred.jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign'])
  const authData = concat(await sha256(enc.encode(rpId)), new Uint8Array([FLAG_UP | FLAG_UV | FLAG_BE | FLAG_BS, 0, 0, 0, 0]))
  const clientDataJSON = enc.encode(JSON.stringify({ type: 'webauthn.get', challenge: toB64(bytesOf(pk.challenge)), origin, crossOrigin: false }))
  const sig = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, concat(authData, await sha256(clientDataJSON))))
  return {
    kind: 'get',
    id: cred.id,
    clientDataJSON: toB64(clientDataJSON),
    authenticatorData: toB64(authData),
    signature: toB64(der(sig)),
    userHandle: cred.userHandle
  }
}

// a request waits for its confirmation frame; either message may arrive first
const waiting = new Map()
const approved = new Set()
function settle(reqId) {
  const w = waiting.get(reqId)
  if (!w || !approved.has(reqId)) return
  waiting.delete(reqId)
  approved.delete(reqId)
  const run = w.op === 'create' ? create(w.publicKey, w.origin) : get(w.publicKey, w.origin)
  run.then(
    (result) => w.respond({ result }),
    (err) => w.respond({ error: { name: err.name || 'NotAllowedError', message: String(err.message || err) } })
  )
}

chrome.runtime.onMessage.addListener((msg, sender, respond) => {
  if (msg?.type === 'request') {
    // only from this extension's content script in a tab, for the frame's own origin
    if (!sender.tab || !sender.url || new URL(sender.url).origin !== msg.origin) return false
    waiting.set(msg.reqId, { op: msg.op, publicKey: msg.publicKey, origin: msg.origin, respond })
    settle(msg.reqId)
    return true
  }
  if (msg?.type === 'approve' && sender.url?.startsWith(chrome.runtime.getURL('confirm.html'))) {
    approved.add(msg.reqId)
    settle(msg.reqId)
  }
  return false
})
