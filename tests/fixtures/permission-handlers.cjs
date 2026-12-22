// Loaded before the app (launch({ require })): keeps the permission request handler each session is given, so a test can
// hand it the one request that needs a native picker to come up for real (a folder picker that asks for writing).
/* global require */
const { app } = require('electron') // eslint-disable-line @typescript-eslint/no-require-imports
const kept = (globalThis.__permissionHandlers = new Map())
app.on('session-created', (ses) => {
  const set = ses.setPermissionRequestHandler.bind(ses)
  ses.setPermissionRequestHandler = (fn) => {
    kept.set(ses, fn)
    set(fn)
  }
})
