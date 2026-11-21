#!/usr/bin/env node
// Off-site backup helper for operators without the web UI.
//
//   npm run backup:tool -- drill                 # verify the newest snapshot
//   npm run backup:tool -- drill <name-or-file>  # verify one snapshot / .enc
//   npm run backup:tool -- encrypt <file> [--out <file.enc>]
//   npm run backup:tool -- decrypt <file.enc> [--out <file>]
//
// The passphrase comes from VIDEOVAULT_BACKUP_PASSPHRASE (never argv, which
// would show up in the process list) and must be at least 8 characters. Run
// with VIDEOVAULT_DATA_DIR pointing at the install's data directory when
// drilling a backup by name.
import fs from 'node:fs'
import path from 'node:path'
import {
  MIN_PASSPHRASE_LENGTH,
  decryptBackupFile,
  encryptBackupFile,
  encryptedOutputPath,
  isValidPassphrase,
} from '../server/core/backup-crypto'
import { drillBackupFile } from '../server/core/backup-drill'

function usage(): never {
  console.error([
    'Usage:',
    '  npm run backup:tool -- drill [name-or-file]',
    '  npm run backup:tool -- encrypt <file> [--out <file.enc>]',
    '  npm run backup:tool -- decrypt <file.enc> [--out <file>]',
    '',
    `Passphrase: set VIDEOVAULT_BACKUP_PASSPHRASE (min ${MIN_PASSPHRASE_LENGTH} characters).`,
  ].join('\n'))
  process.exit(2)
}

function passphrase(): string {
  const value = process.env.VIDEOVAULT_BACKUP_PASSPHRASE
  if (!isValidPassphrase(value)) {
    console.error(`VIDEOVAULT_BACKUP_PASSPHRASE must be set and at least ${MIN_PASSPHRASE_LENGTH} characters.`)
    process.exit(2)
  }
  return value
}

// A name (not a path) is resolved the same way the server does, which also
// answers for the legacy data/ location and the configured backup drive.
async function resolveInput(value: string): Promise<string | null> {
  if (fs.existsSync(value)) return value
  const data = await import('../server/core/data')
  const resolved = data.resolveDbBackupPath(path.basename(value))
  return resolved
}

async function runDrill(input: string | undefined): Promise<void> {
  let file: string | null = null
  if (input) {
    file = await resolveInput(input)
    if (file && file.endsWith('.enc')) {
      console.error('Encrypted snapshots cannot be opened directly — run decrypt first, then drill the .db file.')
      process.exit(2)
    }
  } else {
    const data = await import('../server/core/data')
    const backups = data.listDatabaseBackupsDetailed()
    const newest = backups[backups.length - 1]
    file = newest ? data.resolveDbBackupPath(newest.name) : null
  }
  if (!file) {
    console.error(input ? `No backup found for "${input}".` : 'No database backups found.')
    process.exit(1)
  }
  const result = drillBackupFile(file)
  console.log(`[drill] ${path.basename(result.file)} — ${result.ok ? 'PASS' : 'FAIL'}`)
  console.log(`[drill] quick_check: ${result.quickCheck}`)
  for (const [table, count] of Object.entries(result.counts)) console.log(`[drill] ${table}: ${count}`)
  process.exit(result.ok ? 0 : 1)
}

function outputPath(input: string, rest: string[], fallback: string): string {
  const index = rest.indexOf('--out')
  if (index >= 0 && typeof rest[index + 1] === 'string') return path.resolve(rest[index + 1])
  return fallback
}

async function main(): Promise<void> {
  const [command, argument, ...rest] = process.argv.slice(2)
  if (!command) usage()
  if (command === 'drill') {
    await runDrill(argument)
    return
  }
  if (command === 'encrypt' || command === 'decrypt') {
    if (!argument) usage()
    const input = await resolveInput(argument)
    if (!input) {
      console.error(`No such file: ${argument}`)
      process.exit(1)
    }
    const fallback = command === 'encrypt'
      ? encryptedOutputPath(input)
      : input.replace(/\.enc$/, '')
    if (command === 'decrypt' && fallback === input) {
      console.error('Refusing to overwrite the encrypted input — pass --out.')
      process.exit(2)
    }
    const output = outputPath(input, rest, fallback)
    if (output === input) {
      console.error('Refusing to overwrite the input file — pass a different --out.')
      process.exit(2)
    }
    const result = command === 'encrypt'
      ? encryptBackupFile(input, output, passphrase())
      : decryptBackupFile(input, output, passphrase())
    console.log(`[backup] ${command}ed ${path.basename(input)} -> ${result.path} (${result.sizeBytes} bytes)`)
    return
  }
  usage()
}

main().catch(err => {
  console.error(`[backup] ${err instanceof Error ? err.message : err}`)
  process.exit(1)
})
