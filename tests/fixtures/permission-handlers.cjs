// Loaded before the app (launch({ require })): keeps the permission request and check handlers each session is given, so
// a test can hand them what only a native picker, or an engine in another state, would bring up for real.
/* global require */
const { app } = require('electron') // eslint-disable-line @typescript-eslint/no-require-imports
const kept = (globalThis.__permissionHandlers = new Map())
const checks = (globalThis.__permissionChecks = new Map())
app.on('session-created', (ses) => {
  const set = ses.setPermissionRequestHandler.bind(ses)
  ses.setPermissionRequestHandler = (fn) => {
    kept.set(ses, fn)
    set(fn)
  }
  const setCheck = ses.setPermissionCheckHandler.bind(ses)
  ses.setPermissionCheckHandler = (fn) => {
    checks.set(ses, fn)
    setCheck(fn)
  }
})
