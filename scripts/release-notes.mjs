#!/usr/bin/env node
// The text a release page should carry: one version's CHANGELOG section, and
// nothing else. Both release paths read it from here, so they cannot publish
// different notes:
//
//   scripts/release-windows.mjs            release/RELEASE-NOTES-<version>.md
//   .github/workflows/release.yml          the GitHub release body
//
// Before this module existed the workflow passed the whole CHANGELOG.md as the
// release body, which presented [Unreleased] and every earlier version as the
// new release's "what's new".
//
// Usage: node scripts/release-notes.mjs [<version>] [--out <file>]
//   <version> defaults to package.json's; a leading "v" is accepted, so a tag
//   name can be passed as is.
//   Prints the section's body — everything under `## [<version>]` up to the
//   next `## [` — to stdout, or writes it to <file> (relative to the cwd).
// Exit code 0 = notes written, 1 = the version has no section with entries,
// 2 = a usage error.

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

// Line-based on purpose: `## [x]` may be followed by a date and the body can
// contain `###` subsections, which a single regex with `$` anchors kept
// truncating to nothing.
export function sectionBody(markdown, heading) {
  const lines = markdown.split('\n')
  const start = lines.findIndex((line) => line.startsWith(`## [${heading}]`))
  if (start === -1) return null
  const body = []
  for (let i = start + 1; i < lines.length && !lines[i].startsWith('## ['); i += 1) {
    body.push(lines[i])
  }
  return body.join('\n').trim()
}

// The same test check-release.mjs applies to the version's section: a section
// without a single entry is an empty release.
export function hasEntries(body) {
  return body !== null && /^[-*] /m.test(body)
}

// The notes for <version>, or null when it has no section or no entries.
export function releaseNotes(markdown, version) {
  const body = sectionBody(markdown, version)
  return hasEntries(body) ? body : null
}

function parseArgs(argv) {
  const options = { version: null, out: null }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--out') {
      const value = argv[i + 1]
      if (!value || value.startsWith('--')) throw new Error('--out needs a file path')
      options.out = value
      i += 1
    } else if (arg.startsWith('--')) {
      throw new Error(`unknown option ${arg}`)
    } else if (options.version === null) {
      options.version = arg
    } else {
      throw new Error(`unexpected argument ${arg} (only one version can be given)`)
    }
  }
  return options
}

function main(argv) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  let options
  try {
    options = parseArgs(argv.slice(2))
  } catch (err) {
    console.error(`[release-notes] ${err.message}`)
    console.error('[release-notes] usage: node scripts/release-notes.mjs [<version>] [--out <file>]')
    return 2
  }
  const pkgVersion = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version
  const version = String(options.version ?? pkgVersion).trim().replace(/^v/, '')
  const changelog = fs.readFileSync(path.join(root, 'CHANGELOG.md'), 'utf8')
  const notes = releaseNotes(changelog, version)
  if (!notes) {
    console.error(`[release-notes] CHANGELOG.md has no "## [${version}]" section with entries — retitle the Unreleased section first`)
    return 1
  }
  if (options.out) {
    fs.writeFileSync(path.resolve(process.cwd(), options.out), `${notes}\n`)
  } else {
    process.stdout.write(`${notes}\n`)
  }
  return 0
}

const isMain = process.argv[1]
  && path.resolve(process.argv[1]).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase()
if (isMain) process.exitCode = main(process.argv)
