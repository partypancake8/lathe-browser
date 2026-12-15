/* global window, location, navigator, document, btoa, atob, DOMException, PublicKeyCredential */
// Page (main) world half of the test passkey provider. Same pattern password manager extensions use: replace
// navigator.credentials.create/get, hand public-key requests to the isolated content script with window.postMessage,
// and build a PublicKeyCredential-shaped answer from what comes back. Everything else goes to the browser.
;(() => {
  if (!window.isSecureContext || !navigator.credentials) return
  const native = { create: navigator.credentials.create.bind(navigator.credentials), get: navigator.credentials.get.bind(navigator.credentials) }
  const TAG = 'swyr-passkey-test'
  const pending = new Map()
  let next = 1

  const toB64 = (buf) => {
    const bytes = buf instanceof ArrayBuffer ? new Uint8Array(buf) : new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
    let s = ''
    for (const b of bytes) s += String.fromCharCode(b)
    return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
  }
  const fromB64 = (s) => {
    const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4))
    const out = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
    return out.buffer
  }
  /** request options with every buffer as base64url, so they cross postMessage and chrome.runtime as plain JSON */
  const plain = (v) => {
    if (v instanceof ArrayBuffer || ArrayBuffer.isView(v)) return { $b: toB64(v) }
    if (Array.isArray(v)) return v.map(plain)
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).filter(([k]) => k !== 'signal').map(([k, x]) => [k, plain(x)]))
    return v
  }

  window.addEventListener('message', (e) => {
    if (e.source !== window || !e.data || e.data.tag !== TAG || e.data.dir !== 'to-page') return
    const p = pending.get(e.data.id)
    if (!p) return
    pending.delete(e.data.id)
    if (e.data.error) p.reject(new DOMException(e.data.error.message, e.data.error.name))
    else p.resolve(e.data.result)
  })

  function ask(op, publicKey, signal) {
    if (signal?.aborted) return Promise.reject(new DOMException('The operation was aborted.', 'AbortError'))
    const id = next++
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject })
      signal?.addEventListener('abort', () => {
        if (pending.delete(id)) reject(new DOMException('The operation was aborted.', 'AbortError'))
      })
      window.postMessage({ tag: TAG, dir: 'to-ext', id, op, publicKey: plain(publicKey), origin: location.origin }, location.origin)
    })
  }

  function credential(r) {
    const rawId = fromB64(r.id)
    const response =
      r.kind === 'create'
        ? {
            clientDataJSON: fromB64(r.clientDataJSON),
            attestationObject: fromB64(r.attestationObject),
            getPublicKey: () => fromB64(r.publicKey),
            getPublicKeyAlgorithm: () => -7,
            getAuthenticatorData: () => fromB64(r.authenticatorData),
            getTransports: () => ['internal', 'hybrid']
          }
        : {
            clientDataJSON: fromB64(r.clientDataJSON),
            authenticatorData: fromB64(r.authenticatorData),
            signature: fromB64(r.signature),
            userHandle: r.userHandle ? fromB64(r.userHandle) : null
          }
    const cred = {
      id: r.id,
      rawId,
      type: 'public-key',
      authenticatorAttachment: 'platform',
      response,
      getClientExtensionResults: () => ({}),
      toJSON: () => ({ id: r.id, rawId: r.id, type: 'public-key', authenticatorAttachment: 'platform', response: r, clientExtensionResults: {} })
    }
    if (typeof PublicKeyCredential === 'function') Object.setPrototypeOf(cred, PublicKeyCredential.prototype)
    return cred
  }

  const create = function create(options) {
    if (!options || !options.publicKey) return native.create(options)
    return ask('create', options.publicKey, options.signal).then(credential)
  }
  const get = function get(options) {
    if (!options || !options.publicKey) return native.get(options)
    return ask('get', { ...options.publicKey, mediation: options.mediation }, options.signal).then(credential)
  }
  Object.defineProperty(navigator.credentials, 'create', { value: create, configurable: true, writable: true })
  Object.defineProperty(navigator.credentials, 'get', { value: get, configurable: true, writable: true })
  if (typeof PublicKeyCredential === 'function') {
    PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable = () => Promise.resolve(true)
    PublicKeyCredential.isConditionalMediationAvailable = () => Promise.resolve(true)
  }
  document.documentElement.dataset.swyrPasskeyTest = 'main'
})()
