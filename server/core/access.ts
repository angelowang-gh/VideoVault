import express from 'express'
// Imported rather than global: the VM test sandbox does not provide URL.
import { URL } from 'url'

function isLocalControlRequest(req: express.Request): boolean {
  const address = req.socket.remoteAddress || ''
  if (address !== '::1' && !/^(?:::ffff:)?127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(address)) return false
  const origin = req.get('Origin')
  if (origin === undefined) return true
  try {
    const url = new URL(origin)
    return ['http:', 'https:'].includes(url.protocol)
      && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
      && url.origin === origin
  } catch {
    return false
  }
}

// Metadata writes are also trusted from same-origin LAN clients: the SPA
// served by this very server (a phone at http://192.168.x.x:3001) either sends
// no Origin header (same-origin PUT) or one whose host matches the request's
// Host. A foreign page driving a visitor's browser cross-origin carries a
// mismatching Origin and is rejected, closing the CSRF route the local-only
// guard used to close. Process-launching and file-touching routes keep the
// strict local rule.
//
// A request with no Origin header is trusted outright. Browsers always send
// Origin on cross-origin fetch/form POSTs, so this does not open a CSRF hole;
// what it does mean is that curl/Python/any LAN script is treated exactly like
// the SPA when no access password is set. That is deliberate — Origin can
// constrain browsers, never local processes — but it is the reason a
// password-less deployment must stay off the public internet. See README
// "本地使用" for the same statement in user-facing terms.
function isTrustedWriteRequest(req: express.Request): boolean {
  if (isLocalControlRequest(req)) return true
  const origin = req.get('Origin')
  if (origin === undefined) return true
  try {
    const url = new URL(origin)
    return ['http:', 'https:'].includes(url.protocol)
      && url.host === req.get('Host')
      && url.origin === origin
  } catch {
    return false
  }
}

export { isLocalControlRequest, isTrustedWriteRequest }