'use strict'

// Security posture surface: /api/library-version carries the fields the
// settings-page status card and the first-run banner render, and DLNA defaults
// OFF for instances that never wrote the setting (the protocol cannot
// authenticate, so open-by-default announced every fresh install to the LAN).

const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { test } = require('node:test')

const { startServer } = (() => {
  const http = require('node:http')
  const { createRequire } = require('node:module')
  const vm = require('node:vm')
  const { makeIsolatedProcess } = require('./test-process.cjs')
  const projectRoot = path.resolve(__dirname, '..')
  const projectRequire = createRequire(path.join(projectRoot, 'package.json'))
  const express = projectRequire('express')
  const sourcePath = path.join(__dirname, 'index.ts')
  const compiledServer = require('./server-bundle.cjs')

  async function startServer(tempRoot) {
    let capturedApp
    const wrappedExpress = Object.assign(function (...args) {
      assert.equal(capturedApp, undefined)
      capturedApp = express(...args)
      capturedApp.listen = () => capturedApp
      return capturedApp
    }, express)
    const isolatedProcess = makeIsolatedProcess( { cwd: { value: () => tempRoot } })
    const module = { exports: {} }
    vm.runInNewContext(compiledServer, {
      require: id => {
        if (id === 'express') return wrappedExpress
        if (id === 'chokidar') return { watch: () => ({ on() { return this }, async close() {} }) }
        if (id === 'child_process' || id === 'node:child_process') {
          return { ...projectRequire('child_process'), spawn: () => { throw new Error('no spawn in security tests') } }
        }
        return projectRequire(id)
      },
      module,
      exports: module.exports,
      __filename: sourcePath,
      __dirname,
      process: isolatedProcess,
      Buffer,
      TextDecoder,
      TextEncoder,
      console: { ...console, log: () => {}, error: () => {} },
      setTimeout,
      clearTimeout,
      setInterval: () => ({ unref() {} }),
      clearInterval: () => {},
      setImmediate,
      clearImmediate,
    }, { filename: sourcePath, timeout: 10000 })
    assert.equal(typeof capturedApp, 'function')
    const closeDatabase = typeof module.exports.__closeDatabase === 'function'
      ? module.exports.__closeDatabase
      : null
    const server = http.createServer(capturedApp)
    await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', resolve)
    })
    return {
      state: module.exports.__test,
      async stop() {
        if (typeof closeDatabase === 'function') closeDatabase()
        if (!server.listening) return
        await new Promise((resolve, reject) => {
          server.close(error => error ? reject(error) : resolve())
          server.closeAllConnections()
        })
      },
      request(method, route, body) {
        return new Promise((resolve, reject) => {
          const payload = body === undefined ? undefined : JSON.stringify(body)
          const req = http.request({
            hostname: '127.0.0.1', port: server.address().port, path: route, method, agent: false,
            headers: payload === undefined ? {} : {
              'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload),
            },
          }, res => {
            const chunks = []
            res.on('data', chunk => chunks.push(chunk))
            res.on('error', reject)
            res.on('end', () => {
              const text = Buffer.concat(chunks).toString('utf8')
              let parsed = null
              try { parsed = JSON.parse(text) } catch { /* non-JSON error pages resolve as null */ }
              resolve({ status: res.statusCode, text, body: parsed })
            })
          })
          req.on('error', reject)
          req.setTimeout(15000, () => req.destroy(new Error(`${method} ${route} timed out`)))
          req.end(payload)
        })
      },
    }
  }
  return { startServer }
})()

async function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'videovault-security-'))
  let server = await startServer(root)
  t.after(async () => {
    try { await server?.stop() } finally {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
    }
  })
  const library = path.join(root, 'library')
  fs.mkdirSync(library)
  const api = async (method, route, body, status = 200) => {
    const response = await server.request(method, route, body)
    assert.equal(response.status, status, `${method} ${route}: ${response.text}`)
    assert.equal(response.body.success, status < 400)
    return response.body.data
  }
  const restart = async () => {
    await server.stop()
    server = await startServer(root)
  }
  return { root, server, api, state: server.state, restart }
}

test('library-version carries the security posture fields', async t => {
  const f = await fixture(t)
  const version = await f.api('GET', '/api/library-version')
  assert.equal(version.hasPassword, false, 'a fresh fixture has no password')
  assert.equal(version.dlnaEnabled, false, 'DLNA defaults off for a never-configured instance')
  assert.equal(version.bindLoopback, true, 'a password-less, untrusted install binds loopback only')
  assert.equal(version.lanTrusted, false)
  assert.equal(version.local, true, 'the fixture request comes from the host')

  // The fields track reality: enabling the password flips hasPassword and is
  // one of the two legal ways to open the LAN.
  await f.api('POST', '/auth/password', { password: 'secret123' })
  const after = await f.api('GET', '/api/library-version', undefined, 200)
  assert.equal(after.hasPassword, true)
  assert.equal(after.bindLoopback, false, 'a password opens the LAN')
  assert.equal(after.dlnaEnabled, false)

  // Removing it again closes the LAN unless the network was trusted.
  await f.api('POST', '/auth/password', { password: '' })
  const removed = await f.api('GET', '/api/library-version')
  assert.equal(removed.bindLoopback, true, 'removing the password returns to loopback')
})

test('LAN trust is an explicit, persisted decision', async t => {
  const f = await fixture(t)
  const trusted = await f.api('POST', '/auth/trust-lan', {})
  assert.equal(trusted.lanTrusted, true)
  assert.equal(trusted.bindLoopback, false, 'trusting the network opens the listener')

  const version = await f.api('GET', '/api/library-version')
  assert.equal(version.lanTrusted, true)
  assert.equal(version.bindLoopback, false)

  // The decision lives in data/, so a restart keeps it instead of silently
  // dropping the household back to host-only.
  await f.restart()
  const after = await f.api('GET', '/api/library-version')
  assert.equal(after.lanTrusted, true, 'the explicit trust survives a restart')
  assert.equal(after.bindLoopback, false)
})

test('LAN trust can be revoked again, and the revocation is what survives a restart', async t => {
  const f = await fixture(t)
  await f.api('POST', '/auth/trust-lan', {})
  const exposureFile = path.join(f.root, 'data', 'exposure.json')
  assert.equal(fs.existsSync(exposureFile), true, 'trusting writes the decision next to the database')

  const revoked = await f.api('POST', '/auth/untrust-lan', {})
  assert.equal(revoked.lanTrusted, false)
  assert.equal(revoked.bindLoopback, true, 'no password and no trust: the listener returns to loopback')
  assert.match(revoked.message, /back to this machine only/)
  assert.equal(fs.existsSync(exposureFile), false, 'the stored decision is removed, not flipped to false')

  const version = await f.api('GET', '/api/library-version')
  assert.equal(version.lanTrusted, false)
  assert.equal(version.bindLoopback, true)
  const status = await f.api('GET', '/auth/status')
  assert.equal(status.lanTrusted, false)
  assert.equal(status.lanTrustedByEnv, false)

  // Trusting again and revoking again is the same round trip, so the switch is
  // not a one-way door in either direction.
  await f.api('POST', '/auth/trust-lan', {})
  assert.equal(fs.existsSync(exposureFile), true)
  await f.api('POST', '/auth/untrust-lan', {})

  // A restart must not resurrect the trust from anywhere.
  await f.restart()
  const after = await f.api('GET', '/api/library-version')
  assert.equal(after.lanTrusted, false, 'the revocation survives a restart')
  assert.equal(after.bindLoopback, true)
  assert.equal((await f.api('GET', '/auth/status')).lanTrusted, false)
})

test('DLNA stays off by default and the enable route keeps the password interplay', async t => {
  const f = await fixture(t)
  const settings = await f.api('GET', '/api/library/dlna')
  assert.equal(settings.enabled, false, 'a fresh instance must not announce itself on the LAN')

  // Enabling in open mode still works (the confirmation is a UI concern), but
  // once a password exists the enable attempt answers the documented 409.
  await f.api('PUT', '/api/library/dlna', { enabled: true })
  const on = await f.api('GET', '/api/library/dlna')
  assert.equal(on.enabled, true)
  await f.api('PUT', '/api/library/dlna', { enabled: false })

  await f.api('POST', '/auth/password', { password: 'secret123' })
  const blocked = await f.server.request('PUT', '/api/library/dlna', { enabled: true })
  assert.equal(blocked.status, 409)
  assert.match(blocked.body.error, /cannot be enabled while the access password is on/)
})

test('an instance that explicitly enabled DLNA keeps its choice across restarts', async t => {
  const f = await fixture(t)
  await f.api('PUT', '/api/library/dlna', { enabled: true })
  // Restart on the same data dir: the persisted setting must win over the
  // new off-by-default (only never-configured instances change behavior).
  await f.restart()
  const settings = await f.api('GET', '/api/library/dlna')
  assert.equal(settings.enabled, true, 'the explicit opt-in survives the default change')
})

test('cast progress is on by default, host-only to change, and survives a restart', async t => {
  const f = await fixture(t)
  const initial = await f.api('GET', '/api/library/cast-progress')
  assert.equal(initial.enabled, true, 'a film watched on the TV counts unless the household opts out')

  await f.api('PUT', '/api/library/cast-progress', { enabled: false })
  const off = await f.api('GET', '/api/library/cast-progress')
  assert.equal(off.enabled, false)

  // The choice lives in the settings table, not in a running process.
  await f.restart()
  const after = await f.api('GET', '/api/library/cast-progress')
  assert.equal(after.enabled, false, 'the opt-out survives a restart')

  // A non-boolean is refused outright rather than coerced to a setting.
  await f.api('PUT', '/api/library/cast-progress', { enabled: 'yes' }, 400)
  const unchanged = await f.api('GET', '/api/library/cast-progress')
  assert.equal(unchanged.enabled, false)
})
