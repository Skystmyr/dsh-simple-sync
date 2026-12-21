import crypto from 'node:crypto'

const ALGO = 'aes-256-gcm'
const SCRYPT_N = 16384
const SCRYPT_R = 8
const SCRYPT_P = 1
const KEY_LEN = 32

function deriveKey(passphrase, salt) {
  return new Promise((resolve, reject) => {
    crypto.scrypt(passphrase, salt, KEY_LEN, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P }, (err, key) => {
      if (err) reject(err)
      else resolve(key)
    })
  })
}

export async function encryptPayload(plainBuffer, passphrase) {
  if (!passphrase || typeof passphrase !== 'string' || passphrase.length < 4) {
    throw new Error('Encryption passphrase must be at least 4 characters')
  }
  const salt = crypto.randomBytes(16)
  const iv = crypto.randomBytes(12)
  const key = await deriveKey(passphrase, salt)
  const cipher = crypto.createCipheriv(ALGO, key, iv)
  const ciphertext = Buffer.concat([cipher.update(plainBuffer), cipher.final()])
  const authTag = cipher.getAuthTag()
  return {
    format: 'dsh-simple-sync-enc-v1',
    kdf: 'scrypt',
    cipher: ALGO,
    salt: salt.toString('base64'),
    iv: iv.toString('base64'),
    tag: authTag.toString('base64'),
    ciphertext: ciphertext.toString('base64'),
  }
}

export async function decryptPayload(envelope, passphrase) {
  if (!envelope || envelope.format !== 'dsh-simple-sync-enc-v1') {
    throw new Error('Invalid encrypted payload envelope')
  }
  if (!passphrase || typeof passphrase !== 'string') {
    throw new Error('Passphrase is required to decrypt secrets')
  }
  const salt = Buffer.from(envelope.salt, 'base64')
  const iv = Buffer.from(envelope.iv, 'base64')
  const tag = Buffer.from(envelope.tag, 'base64')
  const ciphertext = Buffer.from(envelope.ciphertext, 'base64')
  const key = await deriveKey(passphrase, salt)
  const decipher = crypto.createDecipheriv(ALGO, key, iv)
  decipher.setAuthTag(tag)
  try {
    return Buffer.concat([decipher.update(ciphertext), decipher.final()])
  } catch {
    throw new Error('Decryption failed: wrong passphrase or corrupted encrypted secrets')
  }
}
