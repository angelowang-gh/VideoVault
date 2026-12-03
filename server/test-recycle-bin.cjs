'use strict'

// A stand-in for the Windows recycle bin, for the fixtures that drive the
// server's Windows branch without a shell. The server reads the bin through
// VIDEOVAULT_RECYCLE_BIN_ROOT (every volume maps to that one directory), and
// this module fills that directory the way the shell would: a recycled file
// becomes a `$I` metadata record beside a `$R` content file. The returned
// `spawn` recognises the three PowerShell scripts the server sends and
// answers each without starting a process.

const fs = require('node:fs')
const path = require('node:path')
const { EventEmitter } = require('node:events')

const SID_FOLDER = 'S-1-5-21-fixture-1001'

// The record Windows writes beside a recycled file, in the Vista-and-later
// layout: version, original size, deletion time as a FILETIME, the path
// length in UTF-16 units and the NUL-terminated original path.
function metadataBuffer(originalPath, size, deletedAt = Date.now()) {
  const name = Buffer.from(`${originalPath}\0`, 'utf16le')
  const bytes = Buffer.alloc(28 + name.length)
  bytes.writeBigInt64LE(2n, 0)
  bytes.writeBigInt64LE(BigInt(size), 8)
  bytes.writeBigUInt64LE(BigInt(deletedAt) * 10000n + 116444736000000000n, 16)
  bytes.writeInt32LE(name.length / 2, 24)
  name.copy(bytes, 28)
  return bytes
}

function originalPathOf(iPath) {
  const bytes = fs.readFileSync(iPath)
  const units = bytes.readInt32LE(24)
  return bytes.toString('utf16le', 28, 28 + units * 2).replace(/\0+$/, '')
}

const contentPathOf = iPath => path.join(path.dirname(iPath), `$R${path.basename(iPath).slice(2)}`)

// Creates the bin under `binRoot` and returns a `spawn` for the server.
//   behavior.deleteFiles   the delete script moves the listed files into the
//                          bin (off: the shell "runs" but leaves them, as a
//                          cancelled or locked request would)
//   behavior.permanent     the delete script unlinks the files and writes no
//                          record — a full bin answered with "permanently delete"
//   behavior.nextRecordName  the file name the next recycled file's record
//                          gets, for the case where Windows reuses a name
//   behavior.refuseRestore the restore script fails without moving anything
//   behavior.scripts       receives every script, in order
//   capacities             { drive: megabytes } the capacity probe reports
// Two timings are the shell's own, measured on Windows 11: the record shows
// up a few dozen milliseconds after the delete call has returned, and a
// restore driven by the verb moves the content back but leaves the record.
function createFakeRecycleBin({ binRoot, behavior = {}, capacities = {} }) {
  const folder = path.join(binRoot, SID_FOLDER)
  fs.mkdirSync(folder, { recursive: true })
  let serial = 0
  const recordDelayMs = behavior.recordDelayMs ?? 30

  // The shell's order: the content leaves its path before the delete call
  // answers, the record that describes it lands a moment later.
  function recycle(file) {
    serial += 1
    const stem = behavior.nextRecordName ?? serial.toString(16).padStart(6, '0')
    behavior.nextRecordName = undefined
    const iPath = path.join(folder, `$I${stem}${path.extname(file)}`)
    const size = fs.statSync(file).size
    const original = path.resolve(file)
    fs.renameSync(file, contentPathOf(iPath))
    setTimeout(() => {
      // A fixture that has already been torn down by then is not an error.
      try { fs.writeFileSync(iPath, metadataBuffer(original, size)) } catch { /* fixture gone */ }
    }, recordDelayMs)
    return iPath
  }

  function undelete(iPath) {
    const original = originalPathOf(iPath)
    fs.mkdirSync(path.dirname(original), { recursive: true })
    fs.renameSync(contentPathOf(iPath), original)
  }

  return (command, args) => {
    if (command !== 'powershell.exe') throw new Error(`unexpected process: ${command}`)
    const script = String(args[3])
    if (behavior.scripts) behavior.scripts.push(script)
    const quoted = [...script.matchAll(/'((?:[^']|'')*)'/g)].map(match => match[1].replace(/''/g, "'"))
    const child = new EventEmitter()
    child.unref = () => {}
    if (script.includes('BitBucket')) {
      // The real script turns the registry's megabytes into bytes.
      const rows = Object.entries(capacities).map(([drive, megabytes]) => ({ drive, max: megabytes * 1048576 }))
      // Streamed before the exit event, as a real process would.
      child.stdout = { on: (_event, callback) => callback(Buffer.from(JSON.stringify(rows))) }
    }
    setTimeout(() => {
      let code = 0
      if (script.includes('SendToRecycleBin')) {
        const recycled = []
        for (const file of quoted) {
          if (!fs.existsSync(file)) continue
          if (behavior.permanent) fs.rmSync(file, { force: true })
          else if (behavior.deleteFiles) recycled.push(file)
        }
        for (const file of recycled) recycle(file)
        child.emit('close', 0)
        return
      }
      if (script.includes("InvokeVerb('undelete')")) {
        const rPath = quoted.find(candidate => path.basename(candidate).startsWith('$R'))
        const iPath = rPath && path.join(path.dirname(rPath), `$I${path.basename(rPath).slice(2)}`)
        if (behavior.refuseRestore || !iPath || !fs.existsSync(iPath)) code = 5
        else undelete(iPath)
      }
      child.emit('close', code)
    }, 5)
    return child
  }
}

module.exports = { createFakeRecycleBin, metadataBuffer, originalPathOf, contentPathOf, SID_FOLDER }
