// Passphrase encryption for off-site database backups.
//
// The daily snapshots stay plain so the app can restore them unattended; this
// module turns one of them into a copy that is safe to carry on a USB stick or
// upload elsewhere. The passphrase is supplied per operation and never stored;
// the CLI reads it from VIDEOVAULT_BACKUP_PASSPHRASE. The automatic backup
// scheduler only uses the environment passphrase when the operator explicitly
// opts in with VIDEOVAULT_BACKUP_ENCRYPT=1, and even then the plaintext
// snapshot remains in place.
//
// Format (version 1):
//   "VVBAK1\n" | salt(16) | iv(12) | tag(16) | AES-256-GCM ciphertext
// scrypt(N=16384, r=8, p=1) derives the 256-bit key from the passphrase.
import crypto from 'crypto'
import fs from 'fs'
import path from 'path'

export const ENCRYPTED_SUFFIX = '.enc'
export const ENCRYPTED_BACKUP_NAME_RE = /^videovault\.db\.bak-\d{4}-\d{2}-\d{2}-\d{2}-\d{2}-\d{2}(-\d{3})?\.enc$/
export const MIN_PASSPHRASE_LENGTH = 8

const MAGIC = Buffer.from('VVBAK1\n', 'ascii')
const SALT_BYTES = 16
const IV_BYTES = 12
const TAG_BYTES = 16
const KEY_BYTES = 32
const HEADER_BYTES = MAGIC.length + SALT_BYTES + IV_BYTES + TAG_BYTES

export class BackupCryptoError extends Error {}

function deriveKey(passphrase: string, salt: Buffer): Buffer {
  // NFKC keeps a passphrase with composed/decomposed accents interchangeable
  // between the machine that encrypted and the one that restores.
  return crypto.scryptSync(passphrase.normalize('NFKC'), salt, KEY_BYTES, { N: 16384, r: 8, p: 1 })
}

export function isValidPassphrase(passphrase: unknown): passphrase is string {
  return typeof passphrase === 'string' && passphrase.length >= MIN_PASSPHRASE_LENGTH
}

export function isEncryptedBackup(buffer: Buffer): boolean {
  return buffer.length >= HEADER_BYTES && buffer.subarray(0, MAGIC.length).equals(MAGIC)
}

export function encryptBuffer(plain: Buffer, passphrase: string): Buffer {
  if (!isValidPassphrase(passphrase)) {
    throw new BackupCryptoError(`The passphrase must be at least ${MIN_PASSPHRASE_LENGTH} characters`)
  }
  const salt = crypto.randomBytes(SALT_BYTES)
  const iv = crypto.randomBytes(IV_BYTES)
  const cipher = crypto.createCipheriv('aes-256-gcm', deriveKey(passphrase, salt), iv)
  const ciphertext = Buffer.concat([cipher.update(plain), cipher.final()])
  return Buffer.concat([MAGIC, salt, iv, cipher.getAuthTag(), ciphertext])
}

export function decryptBuffer(payload: Buffer, passphrase: string): Buffer {
  if (!isEncryptedBackup(payload)) {
    throw new BackupCryptoError('This file is not a VideoVault encrypted backup')
  }
  if (!isValidPassphrase(passphrase)) {
    throw new BackupCryptoError(`The passphrase must be at least ${MIN_PASSPHRASE_LENGTH} characters`)
  }
  const salt = payload.subarray(MAGIC.length, MAGIC.length + SALT_BYTES)
  const iv = payload.subarray(MAGIC.length + SALT_BYTES, MAGIC.length + SALT_BYTES + IV_BYTES)
  const tag = payload.subarray(MAGIC.length + SALT_BYTES + IV_BYTES, HEADER_BYTES)
  const ciphertext = payload.subarray(HEADER_BYTES)
  const decipher = crypto.createDecipheriv('aes-256-gcm', deriveKey(passphrase, salt), iv)
  decipher.setAuthTag(tag)
  try {
    return Buffer.concat([decipher.update(ciphertext), decipher.final()])
  } catch {
    throw new BackupCryptoError('Wrong passphrase, or the encrypted file is damaged')
  }
}

// Writes through a temporary file so an interrupted run cannot leave a
// half-written .enc that looks restorable.
function writeAtomic(filePath: string, data: Buffer): void {
  const staged = `${filePath}.tmp-${process.pid}-${Date.now().toString(36)}`
  try {
    fs.writeFileSync(staged, data, { mode: 0o600 })
    fs.renameSync(staged, filePath)
  } catch (err) {
    try { fs.rmSync(staged, { force: true }) } catch { /* best effort */ }
    throw err
  }
}

export interface EncryptedFileResult {
  path: string
  sizeBytes: number
}

export function encryptBackupFile(inputPath: string, outputPath: string, passphrase: string): EncryptedFileResult {
  const payload = encryptBuffer(fs.readFileSync(inputPath), passphrase)
  writeAtomic(outputPath, payload)
  return { path: outputPath, sizeBytes: payload.length }
}

export function decryptBackupFile(inputPath: string, outputPath: string, passphrase: string): EncryptedFileResult {
  const plain = decryptBuffer(fs.readFileSync(inputPath), passphrase)
  writeAtomic(outputPath, plain)
  return { path: outputPath, sizeBytes: plain.length }
}

// Default output name: the backup name plus .enc, in the same directory, so a
// user who pointed backups at another drive gets the encrypted copy there too.
export function encryptedOutputPath(inputPath: string): string {
  return path.join(path.dirname(inputPath), `${path.basename(inputPath)}${ENCRYPTED_SUFFIX}`)
}
