import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'

export function sha256Buffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex')
}

export async function sha256File(filePath) {
  const buf = await fs.readFile(filePath)
  return sha256Buffer(buf)
}

export async function ensureDir(dirPath) {
  await fs.mkdir(dirPath, { recursive: true })
}

export function normalizeRelPath(relPath) {
  const raw = String(relPath || '').replace(/\\/g, '/').replace(/^\/+/, '').replace(/^\.\//, '')
  const normalized = path.posix.normalize(raw)
  if (!normalized || normalized === '.' || normalized === '..' || normalized.startsWith('../') || path.posix.isAbsolute(normalized)) {
    throw new Error(`Invalid relative sync path: ${relPath}`)
  }
  return normalized
}

export async function atomicWriteFile(filePath, data) {
  const dir = path.dirname(filePath)
  await ensureDir(dir)
  const tmpPath = path.join(dir, `.${path.basename(filePath)}.tmp.${process.pid}.${crypto.randomBytes(6).toString('hex')}`)
  try {
    await fs.writeFile(tmpPath, data)
    let lastErr
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        await fs.rename(tmpPath, filePath)
        return
      } catch (err) {
        lastErr = err
        if (err && (err.code === 'EBUSY' || err.code === 'EPERM' || err.code === 'EACCES')) {
          await sleep(80 * (attempt + 1))
          continue
        }
        throw err
      }
    }
    throw lastErr
  } catch (err) {
    await fs.unlink(tmpPath).catch(() => {})
    throw err
  }
}

export async function atomicWriteJson(filePath, value) {
  const text = JSON.stringify(value, null, 2) + '\n'
  await atomicWriteFile(filePath, Buffer.from(text, 'utf8'))
}

export async function readJsonSafe(filePath, fallback = null) {
  try {
    const raw = await fs.readFile(filePath, 'utf8')
    return JSON.parse(raw)
  } catch {
    return fallback
  }
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

const DEFAULT_EXCLUDED_SEGMENTS = new Set([
  'node_modules',
  '.git',
  'cache',
  'tmp',
  'temp',
  'logs',
  'log',
  '__pycache__',
  'session_projcache',
  'browser-host',
  'dsh-ops',
  'dsh-runtimes',
  'speech-to-text',
  'dsh-windows-mcp',
  'dsh-config-manager',
  'cloudflared',
  'cloudflare-run',
  'dsh-market',
  'screenshots',
  'acl-recovery',
  'office-kit',
  '.plugin-manager',
  '.dsh-market',
  '.dsh-mobile-ota',
])

const DEFAULT_EXCLUDED_FILES = new Set([
  '.ds_store',
  'thumbs.db',
  'desktop.ini',
  '.credentials.yaml',
  '.anonymous-user-id',
  'relay.json',
  '.env',
  'pnpm-workspace.yaml',
  'pnpm-lock.yaml',
  '.modules.yaml',
])

export function isExcludedPath(relPath, extraExcludes = []) {
  const norm = String(relPath || '').replace(/\\/g, '/').replace(/^\/+/, '')
  if (!norm) return true
  const segments = norm.split('/')
  const base = segments[segments.length - 1].toLowerCase()
  if (DEFAULT_EXCLUDED_FILES.has(base)) return true
  if (
    base.startsWith('~$') ||
    base.endsWith('.tmp') ||
    base.endsWith('.lock') ||
    base.endsWith('.lck') ||
    base.endsWith('.log') ||
    base.endsWith('.bak') ||
    base.includes('.bak-') ||
    base.endsWith('.db-wal') ||
    base.endsWith('.db-shm') ||
    base.endsWith('.sqlite-wal') ||
    base.endsWith('.sqlite-shm') ||
    base.endsWith('.exe') ||
    base.endsWith('.dll') ||
    base.endsWith('.node')
  ) {
    return true
  }
  for (const seg of segments) {
    if (DEFAULT_EXCLUDED_SEGMENTS.has(seg.toLowerCase())) return true
  }
  for (const pattern of extraExcludes) {
    if (!pattern) continue
    if (typeof pattern === 'string') {
      const p = pattern.replace(/\\/g, '/').toLowerCase()
      if (norm.toLowerCase() === p || norm.toLowerCase().startsWith(p.endsWith('/') ? p : `${p}/`)) {
        return true
      }
    } else if (pattern instanceof RegExp && pattern.test(norm)) {
      return true
    }
  }
  return false
}

export async function walkFiles(rootDir, options = {}) {
  const {
    exclude = [],
    maxFileSizeBytes = 0,
    followSymlinks = false,
  } = options
  const results = []
  let rootStat
  try {
    rootStat = await fs.stat(rootDir)
  } catch {
    return results
  }
  if (!rootStat.isDirectory()) {
    return results
  }

  async function visit(currentDir, relPrefix) {
    let entries
    try {
      entries = await fs.readdir(currentDir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name
      if (isExcludedPath(relPath, exclude)) continue
      const absPath = path.join(currentDir, entry.name)
      try {
        if (entry.isSymbolicLink() && !followSymlinks) {
          continue
        }
        const st = followSymlinks ? await fs.stat(absPath) : await fs.lstat(absPath)
        if (st.isDirectory()) {
          await visit(absPath, relPath)
        } else if (st.isFile()) {
          if (maxFileSizeBytes > 0 && st.size > maxFileSizeBytes) continue
          results.push({
            relPath: normalizeRelPath(relPath),
            absPath,
            size: st.size,
            mtimeMs: Math.round(st.mtimeMs),
          })
        }
      } catch {
        // Ignore unreadable transient entries
      }
    }
  }

  await visit(rootDir, '')
  results.sort((a, b) => a.relPath.localeCompare(b.relPath))
  return results
}

export async function removeEmptyParentDirs(startDir, stopDir) {
  const stopNorm = path.resolve(stopDir)
  let cur = path.resolve(startDir)
  while (cur.startsWith(stopNorm) && cur !== stopNorm) {
    try {
      const entries = await fs.readdir(cur)
      if (entries.length > 0) break
      await fs.rmdir(cur)
      cur = path.dirname(cur)
    } catch {
      break
    }
  }
}

// ---- 7-day Local Recycle Bin (Trash) ---------------------------------------

const TRASH_INDEX = 'index.json'
const trashWriteQueues = new Map()

export async function saveBufferToTrash(trashRoot, relPath, buf, reason, originalAbsPath = '') {
  const key = path.resolve(trashRoot)
  const previous = trashWriteQueues.get(key) || Promise.resolve()
  const current = previous.catch(() => {}).then(() => writeBufferToTrash(trashRoot, relPath, buf, reason, originalAbsPath))
  trashWriteQueues.set(key, current)
  try {
    return await current
  } finally {
    if (trashWriteQueues.get(key) === current) trashWriteQueues.delete(key)
  }
}

async function writeBufferToTrash(trashRoot, relPath, buf, reason, originalAbsPath) {
  await ensureDir(path.join(trashRoot, 'blobs'))
  const id = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}`
  const blobPath = path.join(trashRoot, 'blobs', `${id}.bin`)
  await atomicWriteFile(blobPath, buf)
  const indexPath = path.join(trashRoot, TRASH_INDEX)
  const index = (await readJsonSafe(indexPath, { entries: [] })) || { entries: [] }
  if (!Array.isArray(index.entries)) index.entries = []
  const entry = {
    id,
    relPath,
    originalAbsPath,
    reason: reason || 'overwritten',
    size: buf.length,
    sha256: sha256Buffer(buf),
    trashedAt: Date.now(),
    blobPath,
  }
  index.entries.unshift(entry)
  await atomicWriteJson(indexPath, index)
  return entry
}

export async function moveToTrash(trashRoot, relPath, absPath, reason = 'overwritten') {
  try {
    const buf = await fs.readFile(absPath)
    return await saveBufferToTrash(trashRoot, relPath, buf, reason, absPath)
  } catch {
    return null
  }
}

export async function listTrash(trashRoot) {
  const index = await readJsonSafe(path.join(trashRoot, TRASH_INDEX), { entries: [] })
  return Array.isArray(index?.entries) ? index.entries : []
}

export async function restoreFromTrash(trashRoot, id, overrideTargetAbsPath = '') {
  const indexPath = path.join(trashRoot, TRASH_INDEX)
  const index = (await readJsonSafe(indexPath, { entries: [] })) || { entries: [] }
  const entries = Array.isArray(index.entries) ? index.entries : []
  const item = entries.find((e) => e.id === id)
  if (!item) throw new Error(`Trash entry not found: ${id}`)
  const target = overrideTargetAbsPath || item.originalAbsPath
  if (!target) throw new Error(`No restore target path for trash entry: ${id}`)
  const buf = await fs.readFile(item.blobPath)
  await atomicWriteFile(target, buf)
  return { restored: true, id, relPath: item.relPath, targetPath: target, size: buf.length }
}

export async function pruneTrash(trashRoot, maxAgeDays = 7, maxEntries = 200) {
  const indexPath = path.join(trashRoot, TRASH_INDEX)
  const index = await readJsonSafe(indexPath, null)
  if (!index || !Array.isArray(index.entries)) return 0
  const cutoff = Date.now() - maxAgeDays * 24 * 3600 * 1000
  const kept = []
  const removed = []
  for (const entry of index.entries) {
    if (kept.length < maxEntries && (entry.trashedAt || 0) >= cutoff) {
      kept.push(entry)
    } else {
      removed.push(entry)
    }
  }
  for (const entry of removed) {
    if (entry.blobPath) await fs.unlink(entry.blobPath).catch(() => {})
  }
  if (removed.length > 0) {
    await atomicWriteJson(indexPath, { entries: kept })
  }
  return removed.length
}

export async function clearTrash(trashRoot) {
  const entries = await listTrash(trashRoot)
  for (const entry of entries) {
    if (entry.blobPath) await fs.unlink(entry.blobPath).catch(() => {})
  }
  await atomicWriteJson(path.join(trashRoot, TRASH_INDEX), { entries: [] })
  return entries.length
}

export function formatBytes(bytes) {
  const n = Number(bytes) || 0
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(2)} MB`
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`
}
