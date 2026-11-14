'use strict'

// Process facade for the VM-based fixtures. `propertyMap` is the familiar
// Object.create(process, …) map (cwd, env, …). Global-scope listeners —
// 'exit' and the signals — are swallowed: every boot of the server bundle in
// the same node:test process used to re-register them on the REAL runner
// process, piling up MaxListenersExceededWarning noise (and a stray Ctrl+C
// would have run every accumulated handler). Fixtures that must observe the
// registered signal handlers (graceful-shutdown) keep their own capturing
// override instead of this helper.
function makeIsolatedProcess(propertyMap = {}) {
  const isolated = Object.create(process, propertyMap)
  isolated.on = (eventName, handler) => (
    eventName === 'exit' || String(eventName).startsWith('SIG')
      ? isolated
      : process.on(eventName, handler)
  )
  return isolated
}

module.exports = { makeIsolatedProcess }
