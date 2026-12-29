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

function supportsSessionDeletion(persistence) {
  try {
    const capabilities = typeof persistence?.capabilities === 'function'
      ? persistence.capabilities()
      : persistence?.capabilities
    return capabilities?.delete === true
  } catch {
    // An unavailable or malformed capability must never enable a fallback delete.
    return false
  }
}

export function detectSessionPersistenceBackend(env, ctx) {
  const persistence = getService(ctx, 'sessionPersistence')
  const persistenceId = typeof persistence?.persistenceId === 'string' ? persistence.persistenceId : null
  const supportsDelete = supportsSessionDeletion(persistence)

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

async function checkSessionDeleteTarget(env, sessionId, targetAbsPath) {
  if (!env?.dshHome || !sessionId || !targetAbsPath || !path.isAbsolute(targetAbsPath)) {
    throw new Error('缺少有效的本地会话日志路径')
  }
  const root = path.resolve(env.dshHome, 'sessions')
  const target = path.resolve(targetAbsPath)
  const parts = path.relative(root, target).split(path.sep)
  if (parts.length !== 3 || !parts[0] || parts[0] === '..' || parts[1] !== sessionId ||
      !isSessionLogFilename(parts[2])) {
    throw new Error('目标不是此会话的日志文件')
  }

  // Never follow a link to a different workspace, session, or file.
  const rootStat = await fs.lstat(root)
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error('会话根目录不是普通目录')
  }
  for (let index = 0; index < parts.length; index++) {
    const entry = path.join(root, ...parts.slice(0, index + 1))
    const stat = await fs.lstat(entry)
    if (stat.isSymbolicLink() || (index < 2 ? !stat.isDirectory() : !stat.isFile())) {
      throw new Error('会话日志路径包含链接或非预期文件类型')
    }
  }
}

async function backupSessionDeleteTarget(trashRoot, relPath, targetAbsPath) {
  if (!trashRoot) throw new Error('未配置会话删除备份目录')
  const entry = await moveToTrash(trashRoot, relPath || path.basename(targetAbsPath), targetAbsPath, 'deleted')
  if (!entry?.id || !entry?.blobPath) throw new Error('会话日志备份失败')

  // moveToTrash is best effort, so verify both the blob and its index entry.
  const [source, backup, indexText] = await Promise.all([
    fs.readFile(targetAbsPath),
    fs.readFile(entry.blobPath),
    fs.readFile(path.join(trashRoot, 'index.json'), 'utf8'),
  ])
  const index = JSON.parse(indexText)
  if (!source.equals(backup) || entry.size !== source.length ||
      !Array.isArray(index?.entries) || !index.entries.some((item) =>
        item?.id === entry.id && item.blobPath === entry.blobPath &&
        item.originalAbsPath === targetAbsPath && item.reason === 'deleted')) {
    throw new Error('会话日志备份校验失败')
  }
  return source
}

async function checkReservedSession(ctx, persistence, sessionId, targetAbsPath) {
  const liveSessions = getService(ctx, 'sessions')
  if (liveSessions) {
    if (typeof liveSessions.get !== 'function') {
      throw new Error('无法确认会话是否仍在运行')
    }
    const bareId = sessionId.startsWith('session-') ? sessionId.slice('session-'.length) : sessionId
    for (const id of new Set([sessionId, bareId, `session-${bareId}`])) {
      if (liveSessions.get(id)) throw new Error('会话当前仍在运行')
    }
  }
  if (typeof persistence.stat !== 'function') {
    throw new Error('会话持久化接口无法核实日志位置')
  }
  const snapshot = await persistence.stat(sessionId)
  const location = snapshot?.location
  if (snapshot?.header?.id !== sessionId || snapshot?.formatStatus === 'migration-required' ||
      location?.kind !== 'jsonl' ||
      typeof location.path !== 'string' || !path.isAbsolute(location.path) ||
      path.relative(path.resolve(location.path), path.resolve(targetAbsPath)) !== '') {
    throw new Error('持久化服务中的会话日志位置与删除目标不一致')
  }
  // The JSONL reservation removes the whole Session directory. Do not let one
  // file-level sync action remove any other generation or auxiliary file.
  const entries = await fs.readdir(path.dirname(targetAbsPath), { withFileTypes: true })
  const targetName = path.basename(targetAbsPath)
  if (!entries.some((entry) => entry.name === targetName && entry.isFile())) {
    throw new Error('待删除的会话日志不存在')
  }
  for (const entry of entries) {
    if (entry.name === targetName && entry.isFile()) continue
    // This is the backend's lock artifact, not a synchronized user file.
    if (entry.name === 'session.lock' && entry.isFile()) continue
    throw new Error(`会话目录包含未确认删除的其他项目: ${entry.name}`)
  }
}

async function pathIsGone(targetAbsPath) {
  try {
    await fs.lstat(targetAbsPath)
    return false
  } catch (err) {
    if (err?.code === 'ENOENT') return true
    throw err
  }
}

/**
 * `validateDelete` must execute and await `performDelete` only while its
 * authorization remains valid. It must confirm this file's deletion against
 * the current sync plan, preserve remotely retained Sessions, and only allow
 * an inactive Session to be removed. The persistence reservation below is
 * limited to this Session and never calls the potentially overridden registry
 * deletion method. The caller remains responsible for registry references and
 * live notifications after success. For the offline file-only fallback, it
 * must also prove exclusive access. Without proof, it must return without
 * calling `performDelete`. An optional `validateReserved` runs after backup
 * while the reservation is held; it must return true to authorize deletion.
 */
export async function deleteSessionCompat(
  env,
  ctx,
  sessionId,
  targetAbsPath,
  { trashRoot, relPath, deleteProjCache, validateDelete, validateReserved } = {},
) {
  const warnings = []
  const wsReg = getService(ctx, 'workspaceRegistry')
  const persistence = getService(ctx, 'sessionPersistence')
  const skip = (reason, method = null) => {
    warnings.push(reason)
    return { deleted: false, skipped: true, method, warnings }
  }

  let method
  if (wsReg || persistence) {
    if (!supportsSessionDeletion(persistence) || typeof persistence?.reserveDeletion !== 'function' ||
        detectSessionPersistenceBackend(env, ctx).kind !== 'jsonl') {
      return skip(`会话 ${sessionId} 缺少受支持的单会话删除锁，已跳过删除`)
    }
    method = 'sessionPersistence.reserveDeletion'
  } else {
    // The caller must prove the store is offline before the file-only fallback.
    if (getService(ctx, 'sessions')) {
      return skip(`会话 ${sessionId} 存在运行中的会话服务，已跳过文件回退`)
    }
    method = 'fs-unlink'
  }

  if (typeof validateDelete !== 'function') {
    return skip(`会话 ${sessionId} 未完成安全删除校验，已跳过删除`, method)
  }
  if (validateReserved !== undefined && typeof validateReserved !== 'function') {
    return skip(`会话 ${sessionId} 的锁内校验回调无效，已跳过删除`, method)
  }

  let operation
  let callbackOpen = true
  const performDelete = () => {
    if (!callbackOpen || operation) {
      throw new Error('会话删除只能在安全校验回调内执行一次')
    }
    operation = (async () => {
      let reservation = null
      try {
        try {
          await checkSessionDeleteTarget(env, sessionId, targetAbsPath)
          if (!callbackOpen) {
            return skip(`会话 ${sessionId} 的安全校验已结束，已跳过删除`, method)
          }
          if (method === 'sessionPersistence.reserveDeletion') {
            try {
              reservation = await persistence.reserveDeletion(sessionId)
            } catch (err) {
              return skip(`会话 ${sessionId} 无法取得删除锁，已跳过删除: ${err?.message || String(err)}`, method)
            }
            if (typeof reservation?.delete !== 'function' || typeof reservation?.release !== 'function') {
              return skip(`会话 ${sessionId} 的删除锁接口不完整，已跳过删除`, method)
            }
            await checkSessionDeleteTarget(env, sessionId, targetAbsPath)
            await checkReservedSession(ctx, persistence, sessionId, targetAbsPath)
          }
          const backedUpData = await backupSessionDeleteTarget(trashRoot, relPath, targetAbsPath)
          if (method === 'sessionPersistence.reserveDeletion') {
            await checkReservedSession(ctx, persistence, sessionId, targetAbsPath)
            if (validateReserved && await validateReserved({ sessionId, targetAbsPath, persistence }) !== true) {
              return skip(`会话 ${sessionId} 未通过锁内安全校验，已跳过删除`, method)
            }
            // The callback may perform asynchronous checks; verify that the
            // directory and bytes still match the backup before deletion.
            await checkReservedSession(ctx, persistence, sessionId, targetAbsPath)
            if (!(await fs.readFile(targetAbsPath)).equals(backedUpData)) {
              return skip(`会话 ${sessionId} 的日志在备份后发生变化，已跳过删除`, method)
            }
          }
        } catch (err) {
          return skip(`会话 ${sessionId} 的目标或备份校验失败，已跳过删除: ${err?.message || String(err)}`, method)
        }

        if (!callbackOpen) {
          return skip(`会话 ${sessionId} 的安全校验已结束，已跳过删除`, method)
        }
        if (reservation) {
          // This can reject after a partial backend operation. Never bypass it
          // with unlink, and let the engine record the failure.
          await reservation.delete()
        } else {
          await fs.unlink(targetAbsPath)
          if (env?.dshHome) {
            await removeEmptyParentDirs(path.dirname(targetAbsPath), path.join(env.dshHome, 'sessions'))
          }
        }

        if (!(await pathIsGone(targetAbsPath))) {
          return skip(`会话 ${sessionId} 的日志仍然存在，未确认删除`, method)
        }

        if (typeof deleteProjCache === 'function') {
          try {
            await deleteProjCache(sessionId)
          } catch (err) {
            warnings.push(`会话 ${sessionId} 已删除，但清理投影缓存失败: ${err?.message || String(err)}`)
          }
        }

        if (method === 'fs-unlink' && ctx && typeof ctx.emit === 'function') {
          try {
            ctx.emit('api-session/removed', sessionId)
          } catch {
            // Best-effort legacy live notification.
          }
        }
        return { deleted: true, method, warnings }
      } finally {
        if (reservation && typeof reservation.release === 'function') {
          await reservation.release()
        }
      }
    })()
    operation.catch(() => {}) // The callback may neglect to await the operation.
    return operation
  }

  let validationError
  try {
    await validateDelete({ sessionId, targetAbsPath, persistence, workspaceRegistry: wsReg, performDelete })
  } catch (err) {
    validationError = err
  } finally {
    callbackOpen = false
  }

  // Observe the operation even if a faulty callback catches or fails to await it.
  if (operation) {
    const result = await operation
    if (validationError) {
      result.warnings.push(`会话 ${sessionId} 的安全校验回调失败: ${validationError?.message || String(validationError)}`)
    }
    return result
  }
  if (validationError) {
    return skip(`会话 ${sessionId} 安全删除校验失败: ${validationError?.message || String(validationError)}`, method)
  }
  return skip(`会话 ${sessionId} 未通过安全删除校验，已跳过删除`, method)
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

const ZSTD_MAGIC = 0xFD2FB528

function getZstdChecksumOptions() {
  if (zlib.constants && typeof zlib.constants.ZSTD_c_checksumFlag === 'number') {
    return { params: { [zlib.constants.ZSTD_c_checksumFlag]: 1 } }
  }
  return undefined
}

/**
 * Scan concatenated Zstandard frames using the same RFC 8878 frame boundary
 * rules as DSH's JSONL persistence backend. Rejects corrupt frame headers or
 * reserved block types; returns `tornStart` when EOF falls inside the final frame.
 */
export function scanZstdFrames(buffer, maxFrames = Number.POSITIVE_INFINITY) {
  if (!Buffer.isBuffer(buffer)) {
    throw new TypeError('scanZstdFrames expects a Buffer')
  }
  const frames = []
  let offset = 0
  while (offset < buffer.length) {
    const start = offset
    if (buffer.length - offset < 4) {
      return { frames, tornStart: start }
    }
    if (buffer.readUInt32LE(offset) !== ZSTD_MAGIC) {
      throw new Error(`corrupt Zstandard session log: invalid frame magic at byte ${offset}`)
    }
    offset += 4
    if (offset === buffer.length) {
      return { frames, tornStart: start }
    }
    const descriptor = buffer.readUInt8(offset)
    offset += 1
    if ((descriptor & 24) !== 0) {
      throw new Error(`corrupt Zstandard session log: reserved frame-header bit at byte ${offset - 1}`)
    }
    const contentSizeFlag = descriptor >>> 6
    const singleSegment = (descriptor & 32) !== 0
    const checksum = (descriptor & 4) !== 0
    const dictionaryFlag = descriptor & 3
    const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag
    const contentSizeBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << contentSizeFlag
    const remainingHeaderBytes = (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes
    if (buffer.length - offset < remainingHeaderBytes) {
      return { frames, tornStart: start }
    }
    offset += remainingHeaderBytes
    for (;;) {
      if (buffer.length - offset < 3) {
        return { frames, tornStart: start }
      }
      const blockHeader = buffer.readUIntLE(offset, 3)
      offset += 3
      const lastBlock = (blockHeader & 1) !== 0
      const blockType = (blockHeader >>> 1) & 3
      const blockSize = blockHeader >>> 3
      if (blockType === 3) {
        throw new Error(`corrupt Zstandard session log: reserved block type at byte ${offset - 3}`)
      }
      const payloadBytes = blockType === 1 ? 1 : blockSize
      if (buffer.length - offset < payloadBytes) {
        return { frames, tornStart: start }
      }
      offset += payloadBytes
      if (lastBlock) break
    }
    if (checksum) {
      if (buffer.length - offset < 4) {
        return { frames, tornStart: start }
      }
      offset += 4
    }
    frames.push({ start, end: offset })
    if (frames.length === maxFrames) {
      return { frames }
    }
  }
  return { frames }
}

/**
 * Matches DSH's `assertZstdHeaderFrame`: frame 0 plaintext must contain
 * exactly one newline-terminated header line.
 */
export function isValidZstdHeaderFrame(plaintext) {
  return Buffer.isBuffer(plaintext) && plaintext.length > 0 && plaintext.indexOf(10) === plaintext.length - 1
}

export function compressZstdFrameSync(input) {
  const opts = getZstdChecksumOptions()
  return opts ? zlib.zstdCompressSync(input, opts) : zlib.zstdCompressSync(input)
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

  // Compressed .jsonl.zstd / .jsonl.zst (concatenated multi-frame container)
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
  let scanned
  try {
    scanned = scanZstdFrames(rawBuf)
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

  const { frames, tornStart } = scanned
  if (frames.length === 0 || tornStart !== undefined) {
    return {
      remapped: false,
      count: 0,
      skippedCompressed: true,
      warnings: [
        '压缩会话日志 (.jsonl.zstd) 包含未完整闭合的帧，已保留原文件未修改。',
      ],
    }
  }

  let firstPlain
  try {
    firstPlain = zlib.zstdDecompressSync(rawBuf.subarray(frames[0].start, frames[0].end))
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

  // Real DSH v4 .jsonl.zstd files store the session header in an independent
  // single-line frame 0 and append each event batch as its own checksummed frame.
  // Never merge frame 0 with subsequent frames or alter a valid header frame.
  const hasIndependentHeaderFrame = isValidZstdHeaderFrame(firstPlain)
  const outputFrames = []
  let totalCount = 0

  for (let i = 0; i < frames.length; i++) {
    const frameSlice = rawBuf.subarray(frames[i].start, frames[i].end)
    if (i === 0 && hasIndependentHeaderFrame) {
      outputFrames.push(frameSlice)
      continue
    }

    let plainBuf
    if (i === 0) {
      plainBuf = firstPlain
    } else {
      try {
        plainBuf = zlib.zstdDecompressSync(frameSlice)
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
    }

    const { count, text } = remapJsonlText(plainBuf.toString('utf8'), lookup, fallbackTargetEnvId)
    if (count > 0) {
      totalCount += count
      outputFrames.push(compressZstdFrameSync(Buffer.from(text, 'utf8')))
    } else {
      outputFrames.push(frameSlice)
    }
  }

  if (totalCount > 0) {
    const outputBuf = Buffer.concat(outputFrames)
    // Self-check before atomic write: frame count & independent header frame must remain valid
    try {
      const verified = scanZstdFrames(outputBuf)
      if (verified.tornStart !== undefined || verified.frames.length !== frames.length) {
        throw new Error('frame count mismatch after remap')
      }
      if (hasIndependentHeaderFrame) {
        const verifiedHeader = zlib.zstdDecompressSync(
          outputBuf.subarray(verified.frames[0].start, verified.frames[0].end),
        )
        if (!isValidZstdHeaderFrame(verifiedHeader)) {
          throw new Error('header frame invariant broken after remap')
        }
      }
    } catch {
      return {
        remapped: false,
        count: 0,
        skippedCompressed: true,
        warnings: [
          '重写压缩会话日志 (.jsonl.zstd) 后结构校验失败，已保留原文件未修改。',
        ],
      }
    }
    await atomicWriteFile(filePath, outputBuf)
  }

  return { remapped: totalCount > 0, count: totalCount, warnings: [] }
}
