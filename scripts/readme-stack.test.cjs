'use strict'
// The two READMEs name each framework's major version in three places — the
// architecture diagram, the stack table and a closing summary — and every one
// of them still said React 18, Vite 6, Tailwind 3 and Express 4 after
// package.json had moved to 19, 8, 4 and 5 (the 2026-12-26 migration
// batches). Each mention is held to package.json here, and so is the Node.js
// floor: what sets it is the package's own `engines` (there for
// better-sqlite3 13), and a README quoting a lower one sends readers to a
// Node the install will not work on. The same file checks that every npm
// script a README tells the reader to run exists.
// The versions are checked rather than generated into the READMEs: these are
// prose documents, and what they needed was a line that goes red.

const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { test } = require('node:test')

const root = path.resolve(__dirname, '..')
const read = file => fs.readFileSync(path.join(root, file), 'utf8')
const pkg = JSON.parse(read('package.json'))
const READMEs = ['README.md', 'README.en.md']

// [what the READMEs call it, the package it is]
const STACK = [
  ['React', 'react'],
  ['React Router', 'react-router-dom'],
  ['Vite', 'vite'],
  ['Tailwind CSS', 'tailwindcss'],
  ['Express', 'express'],
]

function declaredRange(name) {
  const range = pkg.dependencies?.[name] ?? pkg.devDependencies?.[name]
  assert.ok(range, `package.json does not list ${name}`)
  return range
}

test('every framework major the READMEs name is the one package.json declares', () => {
  for (const file of READMEs) {
    const text = read(file)
    for (const [label, name] of STACK) {
      const mentioned = [...new Set([...text.matchAll(new RegExp(`\\b${label} (\\d+)\\b`, 'g'))].map(match => Number(match[1])))]
      assert.ok(mentioned.length > 0, `${file} no longer names ${label}: the check has nothing to hold`)
      const range = declaredRange(name)
      const major = Number(/^[\^~]?\s*(\d+)/.exec(range)[1])
      assert.deepEqual(mentioned, [major],
        `${file} names ${label} ${mentioned.join(' / ')}; package.json declares ${name} ${range}`)
    }
  }
})

test('the Node.js floor the READMEs state is the one package.json requires', () => {
  const floor = Number(/>=\s*(\d+)/.exec(pkg.engines?.node ?? '')[1])
  let claims = 0
  for (const file of READMEs) {
    const text = read(file)
    // "Node.js 22+", "Node 22+"
    for (const match of text.matchAll(/\bNode(?:\.js)? (\d+)\+/g)) {
      claims++
      assert.equal(Number(match[1]), floor,
        `${file}: "${match[0]}" but package.json requires node ${pkg.engines.node}`)
    }
    // "Node.js 22 or 24", "Node.js 22 或 24" — the first number is the floor
    for (const match of text.matchAll(/\bNode\.js (\d+) (?:or|或) (\d+)/g)) {
      claims++
      assert.equal(Number(match[1]), floor,
        `${file}: "${match[0]}" offers a Node.js the package does not run on; package.json requires node ${pkg.engines.node}`)
    }
  }
  assert.ok(claims >= 4, `only ${claims} Node.js claims found across the READMEs`)
})

test('every npm script a README tells the reader to run exists', () => {
  // npm's own subcommands are not scripts.
  const builtIns = new Set(['install', 'ci', 'init', 'pack', 'version', 'prune', 'update', 'run'])
  let mentions = 0
  for (const file of READMEs) {
    const named = new Set()
    for (const match of read(file).matchAll(/\bnpm run ([a-z][\w:-]*)/g)) named.add(match[1])
    for (const match of read(file).matchAll(/\bnpm ([a-z][\w:-]*)/g)) {
      if (!builtIns.has(match[1])) named.add(match[1])
    }
    for (const name of named) {
      mentions++
      assert.ok(Object.hasOwn(pkg.scripts, name),
        `${file} tells the reader to run "npm ${name}"; package.json has no such script`)
    }
  }
  assert.ok(mentions >= 20, `only ${mentions} script mentions found across the READMEs`)
})
