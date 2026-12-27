import fs from 'node:fs/promises'
import fsSync from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'

import { atomicWriteFile, moveToTrash, removeEmptyParentDirs } from '../utils.js'
import { getService } from './workspace.js'

const SQLITE_WARNING =
  '检测到当前 DSH 使用 SQLite 会话存储后端，基于文件的会话同步已自动暂停以防数据丢失或误删。'

export function isSessionLogFilename(filename) {
  return /\.(jsonl|jsonl\.zstd|jsonl\.zst)$/i.test(String(filename || ''))
}

function parseBackendKindFromPersistence(persistence) {
  if (!persistence || typeof persistence !== 'object') return null

  const pid = typeof persistence.persistenceId === 'string' ? persistence.persistenceId.trim() : ''
  if (pid) {
    try {
      const parsed = JSON.parse(pid)
      if (Array.isArray(parsed) && typeof parsed[0] === 'string') {
        const tag = parsed[0].toLowerCase()
        if (tag === 'jsonl' || tag === 'sqlite') return tag
        return 'unknown'
      }
    } catch {
      // Fall through to substring check
    }
    const lower = pid.toLowerCase()
    if (lower.includes('sqlite')) return 'sqlite'
    if (lower.includes('jsonl')) return 'jsonl'
    return 'unknown'
  }

  const directKind = String(persistence.kind || persistence.store?.kind || '').toLowerCase()
  if (directKind === 'jsonl' || directKind === 'sqlite') return directKind
  return null
}

function hasSqliteSessionDbOnDisk(dshHome) {
  if (!dshHome) return false
  const candidates = [
    path.join(dshHome, 'storages', 'sessions.sqlite'),
    path.join(dshHome, 'storages', 'session.sqlite'),
    path.join(dshHome, 'sessions.sqlite'),
  ]
  for (const p of candidates) {
    try {
      if (fsSync.existsSync(p)) return true
    } catch {
      // Ignore stat errors
    }
  }
  return false
}

export function detectSessionPersistenceBackend(env, ctx) {
  const persistence = getService(ctx, 'sessionPersistence')
  const persistenceId = typeof persistence?.persistenceId === 'string' ? persistence.persistenceId : null
  const supportsDelete = Boolean(persistence?.capabilities?.delete)

  let kind = parseBackendKindFromPersistence(persistence)

  if (!kind || kind === 'sqlite') {
    const dshHome = env?.dshHome || ''
    if (dshHome) {
      const hasSqliteFile = hasSqliteSessionDbOnDisk(dshHome)
      const sessionsDirExists = fsSync.existsSync(path.join(dshHome, 'sessions'))
      if (kind === 'sqlite' || hasSqliteFile) {
        kind = 'sqlite'
      } else if (sessionsDirExists || fsSync.existsSync(dshHome)) {
        kind = 'jsonl'
      }
    }
  }

  if (!kind) {
    kind = 'unknown'
  }

  let warning = null
  if (kind === 'sqlite') {
    warning = SQLITE_WARNING
  } else if (kind === 'unknown') {
    warning = '未能识别当前 DSH 会话存储后端类型，已暂停基于文件的会话同步以保护数据。'
  }

  return {
    kind,
    supportsFileSync: kind === 'jsonl',
    supportsDelete,
    persistenceId,
    warning,
  }
}

export async function deleteSessionCompat(
  env,
  ctx,
  sessionId,
  targetAbsPath,
  { trashRoot, relPath, deleteProjCache } = {},
) {
  const warnings = []

  if (trashRoot && targetAbsPath && fsSync.existsSync(targetAbsPath)) {
    await moveToTrash(trashRoot, relPath || path.basename(targetAbsPath), targetAbsPath, 'deleted')
  }

  const wsReg = getService(ctx, 'workspaceRegistry')
  const persistence = getService(ctx, 'sessionPersistence')

  if (wsReg && typeof wsReg.deleteSession === 'function' && persistence?.capabilities?.delete === true) {
    try {
      await wsReg.deleteSession(sessionId)
      if (typeof deleteProjCache === 'function') {
        await deleteProjCache(sessionId)
      }
      return {
        deleted: true,
        method: 'workspaceRegistry.deleteSession',
        warnings,
      }
    } catch (err) {
      warnings.push(`workspaceRegistry.deleteSession(${sessionId}) 失败，已回退文件删除: ${err?.message || String(err)}`)
    }
  }

  if (targetAbsPath && fsSync.existsSync(targetAbsPath)) {
    await fs.unlink(targetAbsPath).catch(() => {})
    if (env?.dshHome) {
      await removeEmptyParentDirs(path.dirname(targetAbsPath), path.join(env.dshHome, 'sessions'))
    }
  }

  if (typeof deleteProjCache === 'function') {
    await deleteProjCache(sessionId)
  }

  if (ctx && typeof ctx.emit === 'function') {
    try {
      ctx.emit('api-session/removed', sessionId)
    } catch {
      // Best-effort live notification
    }
  }

  return {
    deleted: true,
    method: 'fs-unlink',
    warnings,
  }
}

function makeEnvLookup(envIdMap) {
  if (envIdMap instanceof Map) {
    return (oldId) => {
      const val = envIdMap.get(oldId)
      return typeof val === 'string' && val.trim() ? val.trim() : null
    }
  }
  if (envIdMap && typeof envIdMap === 'object') {
    return (oldId) => {
      if (!Object.prototype.hasOwnProperty.call(envIdMap, oldId)) return null
      const val = envIdMap[oldId]
      return typeof val === 'string' && val.trim() ? val.trim() : null
    }
  }
  return () => null
}

function hasAnyEnvMapping(envIdMap) {
  if (envIdMap instanceof Map) return envIdMap.size > 0
  if (envIdMap && typeof envIdMap === 'object') return Object.keys(envIdMap).length > 0
  return false
}

function remapJsonlText(text, lookup, fallbackTargetEnvId) {
  const fallback = typeof fallbackTargetEnvId === 'string' && fallbackTargetEnvId.trim()
    ? fallbackTargetEnvId.trim()
    : null
  const rawLines = text.split('\n')
  let count = 0

  for (let i = 0; i < rawLines.length; i++) {
    const rawLine = rawLines[i]
    const hasCR = rawLine.endsWith('\r')
    const lineContent = hasCR ? rawLine.slice(0, -1) : rawLine
    const trimmed = lineContent.trim()
    if (!trimmed) continue

    let obj
    try {
      obj = JSON.parse(trimmed)
    } catch {
      continue
    }

    if (
      obj &&
      typeof obj === 'object' &&
      obj.type === 'environment/change' &&
      obj.data &&
      typeof obj.data === 'object' &&
      typeof obj.data.id === 'string'
    ) {
      const oldId = obj.data.id
      const explicit = lookup(oldId)
      let mappedId = null
      if (explicit) {
        mappedId = explicit
      } else if (fallback && oldId !== fallback) {
        mappedId = fallback
      }

      if (mappedId && mappedId !== oldId) {
        obj.data.id = mappedId
        rawLines[i] = JSON.stringify(obj) + (hasCR ? '\r' : '')
        count++
      }
    }
  }

  return {
    count,
    text: count > 0 ? rawLines.join('\n') : text,
  }
}

export async function remapSessionEnvironmentInFile(
  filePath,
  envIdMap,
  { fallbackTargetEnvId = null } = {},
) {
  if (!filePath || !fsSync.existsSync(filePath)) {
    return { remapped: false, count: 0, warnings: [] }
  }

  const hasMapping = hasAnyEnvMapping(envIdMap)
  const hasFallback = typeof fallbackTargetEnvId === 'string' && fallbackTargetEnvId.trim().length > 0
  if (!hasMapping && !hasFallback) {
    return { remapped: false, count: 0, warnings: [] }
  }

  const baseName = path.basename(filePath)
  const isPlainJsonl = /\.jsonl$/i.test(baseName)
  const isZstdJsonl = /\.jsonl\.(zstd|zst)$/i.test(baseName)

  if (!isPlainJsonl && !isZstdJsonl) {
    return { remapped: false, count: 0, warnings: [] }
  }

  const lookup = makeEnvLookup(envIdMap)

  if (isPlainJsonl) {
    const raw = await fs.readFile(filePath, 'utf8')
    const { count, text } = remapJsonlText(raw, lookup, fallbackTargetEnvId)
    if (count > 0) {
      await atomicWriteFile(filePath, Buffer.from(text, 'utf8'))
    }
    return { remapped: count > 0, count, warnings: [] }
  }

  // Compressed .jsonl.zstd / .jsonl.zst
  const supportsZstd =
    typeof zlib.zstdDecompressSync === 'function' &&
    typeof zlib.zstdCompressSync === 'function'

  if (!supportsZstd) {
    return {
      remapped: false,
      count: 0,
      skippedCompressed: true,
      warnings: [
        '检测到压缩会话日志 (.jsonl.zstd)，当前 Node 运行时不支持 zstd 重写，已保留原文件；若原会话绑定了附加目录，请在目标设备重新确认环境。',
      ],
    }
  }

  const rawBuf = await fs.readFile(filePath)
  let decompressed
  try {
    decompressed = zlib.zstdDecompressSync(rawBuf)
  } catch {
    return {
      remapped: false,
      count: 0,
      skippedCompressed: true,
      warnings: [
        '压缩会话日志 (.jsonl.zstd) 解压失败，已保留原文件未修改。',
      ],
    }
  }

  const { count, text } = remapJsonlText(decompressed.toString('utf8'), lookup, fallbackTargetEnvId)
  if (count > 0) {
    const recompressed = zlib.zstdCompressSync(Buffer.from(text, 'utf8'))
    await atomicWriteFile(filePath, recompressed)
  }

  return { remapped: count > 0, count, warnings: [] }
}
