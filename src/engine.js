import { sha256Buffer } from './utils.js'
import { buildSessionDeletionPolicy } from './compat/session-sync.js'

const TOMBSTONE_TTL_MS = 60 * 24 * 3600 * 1000 // 60 days
const CACHE_BUFFER_MAX_BYTES = 2 * 1024 * 1024 // 2 MB

function buildSummaryText({ mode, dryRun, stats, warnings, circuitBreakerTriggered, sentinelTriggered, aborted, rateLimited }) {
  if (sentinelTriggered) {
    return '哨兵保护触发：远端缺少同步标记，已中止同步以防误删本地数据'
  }
  if (circuitBreakerTriggered) {
    const pct = Math.round((circuitBreakerTriggered.ratio || 0) * 100)
    return `删除熔断触发：计划删除 ${circuitBreakerTriggered.deleteCount}/${circuitBreakerTriggered.totalLocal} 个本地文件（${pct}%），已中止`
  }
  const parts = []
  if (stats.uploaded > 0) parts.push(`上传 ${stats.uploaded}`)
  if (stats.downloaded > 0) parts.push(`下载 ${stats.downloaded}`)
  if (stats.deletedRemote > 0) parts.push(`清理远端 ${stats.deletedRemote}`)
  if (stats.deletedLocal > 0) parts.push(`删除本地 ${stats.deletedLocal}`)
  if (stats.conflictsResolved > 0) parts.push(`自动合并 ${stats.conflictsResolved}`)
  if (stats.skipped > 0) parts.push(`跳过 ${stats.skipped}`)
  if (stats.failed > 0) parts.push(`失败 ${stats.failed}`)

  const prefix = dryRun
    ? `[预览:${mode}] `
    : aborted
      ? '已停止同步：'
      : rateLimited
        ? '触发限流已暂停：'
        : ''
  if (parts.length === 0) {
    if (aborted) return '已停止同步（未改动任何文件）'
    if (rateLimited) return '触发远端限流已暂停（未改动任何文件）'
    return `${prefix}已是最新，无需同步`
  }
  const warnSuffix = warnings.length > 0 ? `（${warnings.length} 条警告）` : ''
  return `${prefix}${parts.join('，')}${warnSuffix}`
}

function normalizeRemoteManifest(rawManifest) {
  const files = {}
  if (rawManifest && typeof rawManifest === 'object') {
    if (rawManifest.files && typeof rawManifest.files === 'object') {
      for (const [k, v] of Object.entries(rawManifest.files)) {
        if (!v || typeof v !== 'object') continue
        files[k] = {
          sha256: v.sha256 || null,
          size: Number(v.size) || 0,
          mtimeMs: Number(v.mtimeMs) || 0,
          etag: v.etag || '',
          deleted: Boolean(v.deleted),
          deletedAtMs: v.deleted ? (Number(v.deletedAtMs) || Number(v.mtimeMs) || 0) : null,
          updatedBy: v.updatedBy || '',
        }
      }
    }
    if (rawManifest.tombstones && typeof rawManifest.tombstones === 'object') {
      for (const [k, v] of Object.entries(rawManifest.tombstones)) {
        if (files[k]) continue
        const deletedAtMs = typeof v === 'number' ? v : Number(v?.deletedAtMs || v?.mtimeMs || 0)
        files[k] = {
          sha256: null,
          size: 0,
          mtimeMs: deletedAtMs,
          etag: '',
          deleted: true,
          deletedAtMs,
          updatedBy: (typeof v === 'object' && v?.updatedBy) || '',
        }
      }
    }
  }
  return files
}

function isSequentialTarget(relPath) {
  return relPath.startsWith('meta/') || relPath.startsWith('config/')
}

function priorityRank(action) {
  if (action.relPath === 'meta/workspaces.json') return 0
  if (action.relPath === 'meta/plugins.json') return 1
  if (action.relPath.startsWith('config/')) return 2
  if (action.relPath.startsWith('meta/')) return 3
  return 10
}

/**
 * Three-way baseline incremental sync engine with LWW conflict resolution,
 * sentinel protection, 50% delete circuit breaker, per-item fault isolation,
 * and per-file checkpointing.
 */
export async function runSyncEngine({
  adapter,
  localItems,
  baseline,
  options = {},
  signal = null,
  onProgress,
  onCheckpoint,
  applyLocalWrite,
  applyLocalDelete,
  shouldIgnorePath = null,
  canMergePath = null,
  mergeItem = null,
  postSync = null,
  trashRoot,
}) {
  const startedAt = Date.now()
  const mode = options.mode || 'incremental'
  const dryRun = Boolean(options.dryRun)
  const deviceName = options.deviceName || 'unknown-device'
  const deviceId = options.deviceId || 'unknown'
  const maxDeleteRatio = typeof options.maxDeleteRatio === 'number' ? options.maxDeleteRatio : 0.5
  const minDeleteCount = typeof options.minDeleteCount === 'number' ? options.minDeleteCount : 5
  const bypassCircuitBreaker = Boolean(options.bypassCircuitBreaker)
  const concurrency = Math.max(1, Number(options.concurrency || adapter?.recommendedConcurrency || 2))
  const isAborted = () => Boolean(signal?.aborted)
  let aborted = false
  let rateLimited = false
  let rateLimitMessage = null

  const stats = {
    uploaded: 0,
    downloaded: 0,
    deletedRemote: 0,
    deletedLocal: 0,
    conflictsResolved: 0,
    skipped: 0,
    failed: 0,
  }
  const warnings = []
  const actions = []

  const reportProgress = (phase, current, total, message) => {
    try {
      onProgress?.({ phase, current, total, message })
    } catch {
      // Never let progress listener break sync
    }
  }

  const itemsMap = localItems instanceof Map ? localItems : new Map()
  const baseEntries = (baseline && typeof baseline.entries === 'object' && baseline.entries) ? baseline.entries : {}
  const nextBaseline = {
    schemaVersion: 1,
    deviceId,
    updatedAtMs: Date.now(),
    entries: {},
  }
  for (const [k, v] of Object.entries(baseEntries)) {
    if (v && typeof v === 'object') {
      nextBaseline.entries[k] = { ...v }
    }
  }

  // 1. Prepare remote session and read server clock offset
  reportProgress('preparing', 0, 0, '正在连接远端存储…')
  await adapter.prepareSession()
  const clockOffsetMs = Number(await adapter.getServerClockOffsetMs?.()) || 0
  const calibratedNow = () => Date.now() + clockOffsetMs
  const calibrateLocalMtime = (mtimeMs) => Math.round((Number(mtimeMs) || 0) + clockOffsetMs)

  // 2. Sentinel (.sync-marker.json) & Manifest (manifest.json) check
  reportProgress('reading-remote', 0, 0, '正在读取远端清单与哨兵标记…')
  const marker = await adapter.readMarker()
  const remoteManifestRaw = await adapter.readManifest()
  const hasBaselineHistory = Object.keys(baseEntries).length > 0

  if (hasBaselineHistory && !marker && !remoteManifestRaw && mode !== 'force-push') {
    const finishedAt = Date.now()
    const msg =
      '哨兵保护已触发：本地存在历史同步基线，但远端既无 .sync-marker.json 也无 manifest.json（可能远端目录被清空、挂载失效或路径变更）。已中止同步以防误删本地文件；若确认以本机重新初始化远端，请使用「以本机为准全量覆盖远端」。'
    warnings.push(msg)
    return {
      ok: false,
      mode,
      dryRun,
      startedAt,
      finishedAt,
      durationMs: finishedAt - startedAt,
      stats,
      actions: [],
      warnings,
      error: msg,
      sentinelTriggered: true,
      circuitBreakerTriggered: null,
      summaryText: buildSummaryText({ mode, dryRun, stats, warnings, sentinelTriggered: true }),
      baseline,
    }
  }

  const remoteFiles = normalizeRemoteManifest(remoteManifestRaw)

  // If force-push and no manifest exists yet, list remote files so stray files can be pruned
  if (mode === 'force-push' && !remoteManifestRaw && typeof adapter.listFiles === 'function') {
    try {
      const listed = await adapter.listFiles()
      for (const f of listed || []) {
        if (f?.relPath && !remoteFiles[f.relPath]) {
          remoteFiles[f.relPath] = {
            sha256: null,
            size: Number(f.size) || 0,
            mtimeMs: Number(f.mtimeMs) || 0,
            etag: f.etag || '',
            deleted: false,
            deletedAtMs: null,
            updatedBy: '',
          }
        }
      }
    } catch {
      // Non-fatal if remote dir does not exist yet
    }
  }

  // 3. Plan actions across union of keys
  reportProgress('planning', 0, itemsMap.size, '正在比对本地与远端差异…')
  const allKeys = new Set([
    ...itemsMap.keys(),
    ...Object.keys(baseEntries),
    ...Object.keys(remoteFiles),
  ])
  const sortedKeys = Array.from(allKeys).sort((a, b) => a.localeCompare(b))

  const forceHash = mode === 'full-verify' || mode === 'force-push' || mode === 'force-pull'
  const computedLocalHashes = new Map()
  const cachedBuffers = new Map()

  async function resolveLocalHash(relPath, localItem, baseEntry) {
    if (computedLocalHashes.has(relPath)) return computedLocalHashes.get(relPath)
    if (localItem.sha256) {
      computedLocalHashes.set(relPath, localItem.sha256)
      return localItem.sha256
    }
    if (
      !forceHash &&
      baseEntry &&
      baseEntry.localHash &&
      Number(baseEntry.localSize) === Number(localItem.size) &&
      Math.round(Number(baseEntry.localMtimeMs)) === Math.round(Number(localItem.mtimeMs))
    ) {
      computedLocalHashes.set(relPath, baseEntry.localHash)
      return baseEntry.localHash
    }
    const buf = await localItem.readBuffer()
    const hash = sha256Buffer(buf)
    computedLocalHashes.set(relPath, hash)
    if (buf.length <= CACHE_BUFFER_MAX_BYTES) {
      cachedBuffers.set(relPath, buf)
    }
    return hash
  }

  const plan = []
  let scanned = 0
  let manifestNeedsSync = !remoteManifestRaw

  for (const relPath of sortedKeys) {
    if (isAborted()) {
      aborted = true
      break
    }
    scanned++
    if (scanned % 50 === 0 || scanned === sortedKeys.length) {
      reportProgress('planning', scanned, sortedKeys.length, `正在比对差异 (${scanned}/${sortedKeys.length})…`)
    }
    if (typeof shouldIgnorePath === 'function' && shouldIgnorePath(relPath)) {
      continue
    }

    const L = itemsMap.get(relPath) || null
    const B = baseEntries[relPath] || null
    const R = remoteFiles[relPath] || null
    const remoteAlive = Boolean(R && !R.deleted)
    const remoteDeleted = Boolean(R && R.deleted)

    let localHash = null
    if (L) {
      try {
        localHash = await resolveLocalHash(relPath, L, B)
      } catch (err) {
        warnings.push(`读取本地文件失败，已跳过 ${relPath}: ${err?.message || String(err)}`)
        stats.failed++
        continue
      }
    }

    const remoteHash = remoteAlive ? (R.sha256 || null) : null

    if (mode === 'force-push') {
      if (L) {
        if (!remoteAlive || !remoteHash || remoteHash !== localHash) {
          plan.push({ type: 'upload', relPath, reason: 'force-push', conflict: false })
        } else {
          // Already identical on remote: refresh baseline metadata
          nextBaseline.entries[relPath] = {
            localHash,
            localSize: L.size,
            localMtimeMs: Math.round(L.mtimeMs),
            remoteHash,
            remoteSize: R.size,
            remoteMtimeMs: R.mtimeMs,
            remoteEtag: R.etag || '',
            syncedAt: Date.now(),
          }
        }
      } else if (remoteAlive) {
        plan.push({ type: 'delete-remote', relPath, reason: 'force-push-prune', conflict: false })
      } else if (B) {
        delete nextBaseline.entries[relPath]
      }
      continue
    }

    if (mode === 'force-pull') {
      if (remoteAlive) {
        if (!L) {
          plan.push({ type: 'download', relPath, reason: 'force-pull-new', conflict: false })
        } else if (!remoteHash || localHash !== remoteHash) {
          plan.push({ type: 'download', relPath, reason: 'force-pull-overwrite', conflict: false })
        } else {
          nextBaseline.entries[relPath] = {
            localHash,
            localSize: L.size,
            localMtimeMs: Math.round(L.mtimeMs),
            remoteHash,
            remoteSize: R.size,
            remoteMtimeMs: R.mtimeMs,
            remoteEtag: R.etag || '',
            syncedAt: Date.now(),
          }
        }
      } else if (L) {
        plan.push({ type: 'delete-local', relPath, reason: 'force-pull-prune', conflict: false })
      } else if (B) {
        delete nextBaseline.entries[relPath]
      }
      continue
    }

    // incremental / full-verify: Three-way state comparison
    const baseLocalHash = B?.localHash || null
    const baseRemoteHash = B?.remoteHash || baseLocalHash || null
    const localChanged = Boolean(L && (!B || localHash !== baseLocalHash))
    const localDeleted = Boolean(!L && B && baseLocalHash)
    const remoteChanged = Boolean(remoteAlive && (!B || remoteHash !== baseRemoteHash))

    if (L && remoteAlive) {
      const mergeable = typeof canMergePath === 'function' && typeof mergeItem === 'function' && canMergePath(relPath)
      if (remoteHash && localHash === remoteHash) {
        // Both sides identical — keep baseline fresh
        nextBaseline.entries[relPath] = {
          localHash,
          localSize: L.size,
          localMtimeMs: Math.round(L.mtimeMs),
          remoteHash,
          remoteSize: R.size,
          remoteMtimeMs: R.mtimeMs,
          remoteEtag: R.etag || '',
          syncedAt: Date.now(),
        }
      } else if (B && !localChanged && !remoteChanged) {
        // Neither side changed since last sync (e.g., local skipped unmapped workspaces)
        nextBaseline.entries[relPath] = {
          ...B,
          syncedAt: Date.now(),
        }
      } else if (B && localChanged && !remoteChanged) {
        if (mergeable) {
          plan.push({ type: 'merge', relPath, reason: 'local-modified', conflict: false })
        } else {
          plan.push({ type: 'upload', relPath, reason: 'local-modified', conflict: false })
        }
      } else if (B && !localChanged && remoteChanged) {
        plan.push({ type: 'download', relPath, reason: 'remote-modified', conflict: false })
      } else if (mergeable) {
        // Both changed or no prior baseline -> structural merge instead of destructive LWW overwrite
        plan.push({
          type: 'merge',
          relPath,
          reason: B ? 'conflict-merge' : 'both-new-merge',
          conflict: true,
        })
      } else {
        // Both changed or no prior baseline -> calibrated LWW
        const localTs = calibrateLocalMtime(L.mtimeMs)
        const remoteTs = Number(R.mtimeMs) || 0
        if (localTs >= remoteTs) {
          plan.push({
            type: 'upload',
            relPath,
            reason: B ? 'conflict-lww-local' : 'both-new-lww-local',
            conflict: true,
          })
        } else {
          plan.push({
            type: 'download',
            relPath,
            reason: B ? 'conflict-lww-remote' : 'both-new-lww-remote',
            conflict: true,
          })
        }
      }
    } else if (L && !remoteAlive) {
      if (remoteDeleted) {
        if (B && !localChanged) {
          plan.push({ type: 'delete-local', relPath, reason: 'remote-deleted', conflict: false })
        } else if (B && localChanged) {
          // Modify beats delete
          plan.push({ type: 'upload', relPath, reason: 'modify-beats-delete', conflict: true })
        } else {
          // No local baseline (new device or cleared baseline) vs remote tombstone
          const localTs = calibrateLocalMtime(L.mtimeMs)
          const deletedAtMs = Number(R.deletedAtMs) || 0
          if (localTs >= deletedAtMs) {
            plan.push({ type: 'upload', relPath, reason: 'local-newer-than-tombstone', conflict: true })
          } else {
            plan.push({ type: 'delete-local', relPath, reason: 'remote-tombstone', conflict: false })
          }
        }
      } else if (B) {
        // Previously synced, now absent from remote manifest without tombstone
        if (localChanged) {
          plan.push({ type: 'upload', relPath, reason: 'modify-beats-delete', conflict: true })
        } else {
          plan.push({ type: 'delete-local', relPath, reason: 'remote-missing', conflict: false })
        }
      } else {
        plan.push({ type: 'upload', relPath, reason: 'local-new', conflict: false })
      }
    } else if (!L && remoteAlive) {
      if (localDeleted) {
        if (remoteChanged) {
          // Modify beats delete
          plan.push({ type: 'download', relPath, reason: 'remote-modify-beats-local-delete', conflict: true })
        } else {
          plan.push({ type: 'delete-remote', relPath, reason: 'local-deleted', conflict: false })
        }
      } else {
        plan.push({ type: 'download', relPath, reason: 'remote-new', conflict: false })
      }
    } else {
      // Neither local nor remote alive
      if (B) {
        delete nextBaseline.entries[relPath]
      }
    }
  }

  if (aborted || isAborted()) {
    aborted = true
    const finishedAt = Date.now()
    return {
      ok: false,
      aborted: true,
      rateLimited: false,
      mode,
      dryRun,
      startedAt,
      finishedAt,
      durationMs: finishedAt - startedAt,
      stats,
      actions: [],
      warnings,
      error: '同步已手动停止',
      sentinelTriggered: false,
      circuitBreakerTriggered: null,
      summaryText: buildSummaryText({ mode, dryRun, stats, warnings, aborted: true }),
      baseline,
    }
  }

  // 4. 50% Delete Circuit Breaker (skipped in dryRun / force-push / force-pull / bypassCircuitBreaker)
  const plannedLocalDeletes = plan.filter((a) => a.type === 'delete-local').length
  const totalLocal = itemsMap.size
  const deleteRatio = totalLocal > 0 ? plannedLocalDeletes / totalLocal : 0

  if (
    !dryRun &&
    !bypassCircuitBreaker &&
    mode !== 'force-push' &&
    mode !== 'force-pull' &&
    plannedLocalDeletes >= minDeleteCount &&
    deleteRatio > maxDeleteRatio
  ) {
    const finishedAt = Date.now()
    const circuitBreakerTriggered = {
      deleteCount: plannedLocalDeletes,
      totalLocal,
      ratio: Number(deleteRatio.toFixed(4)),
    }
    const msg = `删除熔断保护已触发：本次计划删除 ${plannedLocalDeletes} 个本地文件（占当前本地总数 ${totalLocal} 的 ${Math.round(deleteRatio * 100)}%），超过 ${Math.round(maxDeleteRatio * 100)}% 阈值。已中止执行以防批量误删，请核对后选择强制拉取或跳过熔断继续。`
    warnings.push(msg)
    return {
      ok: false,
      mode,
      dryRun,
      startedAt,
      finishedAt,
      durationMs: finishedAt - startedAt,
      stats,
      actions: plan,
      warnings,
      error: msg,
      sentinelTriggered: false,
      circuitBreakerTriggered,
      summaryText: buildSummaryText({ mode, dryRun, stats, warnings, circuitBreakerTriggered }),
      baseline,
    }
  }

  // Dry-run returns planned actions without touching remote or local
  if (dryRun) {
    for (const a of plan) {
      if (a.type === 'upload') stats.uploaded++
      else if (a.type === 'download') stats.downloaded++
      else if (a.type === 'merge') {
        stats.uploaded++
        if (a.conflict) stats.downloaded++
      } else if (a.type === 'delete-remote') stats.deletedRemote++
      else if (a.type === 'delete-local') stats.deletedLocal++
      if (a.conflict) stats.conflictsResolved++
    }
    const finishedAt = Date.now()
    return {
      ok: true,
      mode,
      dryRun: true,
      startedAt,
      finishedAt,
      durationMs: finishedAt - startedAt,
      stats,
      actions: plan.map((a) => ({ ...a, status: 'planned' })),
      warnings,
      sentinelTriggered: false,
      circuitBreakerTriggered: null,
      summaryText: buildSummaryText({ mode, dryRun: true, stats, warnings }),
      baseline,
    }
  }

  // 5. Execute planned actions with per-item fault isolation and per-file checkpoints
  // The snapshot and plan are fixed before any worker starts: a file tombstone
  // must not delete a logical session which has another copy or a pending write.
  const sessionDeletionPolicy = buildSessionDeletionPolicy(remoteFiles, plan, itemsMap, calibratedNow(), shouldIgnorePath)
  const nextManifestFiles = {}
  for (const [k, v] of Object.entries(remoteFiles)) {
    nextManifestFiles[k] = { ...v }
  }

  // Serialize checkpoint writes so concurrent workers never race on disk
  let checkpointChain = Promise.resolve()
  let processedSinceCheckpoint = 0
  const checkpointEvery = plan.length <= 20 ? 1 : 10

  const scheduleCheckpoint = (force = false) => {
    if (typeof onCheckpoint !== 'function') return Promise.resolve()
    if (!force && processedSinceCheckpoint < checkpointEvery) return Promise.resolve()
    processedSinceCheckpoint = 0
    nextBaseline.updatedAtMs = Date.now()
    const snapshot = {
      schemaVersion: 1,
      deviceId: nextBaseline.deviceId,
      updatedAtMs: nextBaseline.updatedAtMs,
      entries: { ...nextBaseline.entries },
    }
    checkpointChain = checkpointChain
      .then(() => onCheckpoint(snapshot))
      .catch((err) => {
        warnings.push(`检查点保存失败: ${err?.message || String(err)}`)
      })
    return checkpointChain
  }

  let completed = 0
  const totalActions = plan.length

  async function executeAction(action) {
    if (isAborted()) {
      aborted = true
      return
    }
    if (rateLimited) {
      return
    }
    const { type, relPath } = action
    try {
      if (type === 'upload') {
        const localItem = itemsMap.get(relPath)
        const buf = cachedBuffers.get(relPath) || (await localItem.readBuffer())
        cachedBuffers.delete(relPath)
        const sha256 = computedLocalHashes.get(relPath) || sha256Buffer(buf)
        const putRes = await adapter.putFile(relPath, buf)
        const remoteMtimeMs = Math.round(calibrateLocalMtime(localItem.mtimeMs) || putRes?.remoteMtimeMs || calibratedNow())
        const etag = putRes?.etag || ''

        nextManifestFiles[relPath] = {
          sha256,
          size: buf.length,
          mtimeMs: remoteMtimeMs,
          etag,
          deleted: false,
          deletedAtMs: null,
          updatedBy: deviceName,
        }
        nextBaseline.entries[relPath] = {
          localHash: sha256,
          localSize: localItem.size,
          localMtimeMs: Math.round(localItem.mtimeMs),
          remoteHash: sha256,
          remoteSize: buf.length,
          remoteMtimeMs,
          remoteEtag: etag,
          syncedAt: Date.now(),
        }
        stats.uploaded++
        if (action.conflict) stats.conflictsResolved++
        manifestNeedsSync = true
        actions.push({ ...action, status: 'done', size: buf.length })
      } else if (type === 'download') {
        const R = remoteFiles[relPath]
        const buf = await adapter.getFile(relPath)
        if (!buf) {
          throw new Error(`远端文件不存在: ${relPath}`)
        }
        const downloadedHash = sha256Buffer(buf)
        const applyRes = await applyLocalWrite(relPath, buf, {
          mtimeMs: R?.mtimeMs,
          sha256: downloadedHash,
          size: buf.length,
          trashRoot,
          sessionDeletionPolicy,
        })
        if (applyRes?.skipped) {
          stats.skipped++
          actions.push({ ...action, status: 'skipped' })
        } else {
          const localMtimeMs = Math.round(applyRes?.localMtimeMs ?? R?.mtimeMs ?? Date.now())
          const localSize = applyRes?.localSize ?? buf.length
          nextBaseline.entries[relPath] = {
            localHash: applyRes?.localHash || downloadedHash,
            localSize,
            localMtimeMs,
            remoteHash: R?.sha256 || downloadedHash,
            remoteSize: R?.size ?? buf.length,
            remoteMtimeMs: R?.mtimeMs ?? localMtimeMs,
            remoteEtag: R?.etag || '',
            syncedAt: Date.now(),
          }
          stats.downloaded++
          if (action.conflict) stats.conflictsResolved++
          actions.push({ ...action, status: 'done', size: buf.length })
        }
      } else if (type === 'merge') {
        const localItem = itemsMap.get(relPath)
        const localBuf = localItem ? (cachedBuffers.get(relPath) || (await localItem.readBuffer())) : null
        cachedBuffers.delete(relPath)
        const R = remoteFiles[relPath]
        const remoteBuf = R && !R.deleted ? await adapter.getFile(relPath) : null
        const mergeRes = await mergeItem(relPath, {
          localBuffer: localBuf,
          remoteBuffer: remoteBuf,
          localMtimeMs: localItem?.mtimeMs || 0,
          remoteMtimeMs: R?.mtimeMs || 0,
          reason: action.reason,
          trashRoot,
          sessionDeletionPolicy,
        })
        const mergedBuf = mergeRes?.mergedBuffer
        if (!mergedBuf) {
          stats.skipped++
          actions.push({ ...action, status: 'skipped' })
        } else {
          const mergedHash = sha256Buffer(mergedBuf)
          const remoteHash = R?.sha256 || (remoteBuf ? sha256Buffer(remoteBuf) : null)
          const localHashBefore = localBuf ? (computedLocalHashes.get(relPath) || sha256Buffer(localBuf)) : null

          let applyRes = null
          if (mergeRes.applyLocal !== false && (!localHashBefore || mergedHash !== localHashBefore)) {
            applyRes = await applyLocalWrite(relPath, mergedBuf, {
              mtimeMs: Math.max(Number(localItem?.mtimeMs) || 0, Number(R?.mtimeMs) || 0) || Date.now(),
              sha256: mergedHash,
              size: mergedBuf.length,
              trashRoot,
              sessionDeletionPolicy,
            })
          }

          let remoteMtimeMs = R?.mtimeMs || Math.round(calibratedNow())
          let etag = R?.etag || ''
          let didUpload = false
          if (mergeRes.uploadRemote !== false && (!remoteHash || mergedHash !== remoteHash)) {
            const putRes = await adapter.putFile(relPath, mergedBuf)
            remoteMtimeMs = Math.round(
              Math.max(
                calibrateLocalMtime(localItem?.mtimeMs || 0),
                Number(R?.mtimeMs) || 0,
                Number(putRes?.remoteMtimeMs) || 0,
              ) || calibratedNow(),
            )
            etag = putRes?.etag || ''
            nextManifestFiles[relPath] = {
              sha256: mergedHash,
              size: mergedBuf.length,
              mtimeMs: remoteMtimeMs,
              etag,
              deleted: false,
              deletedAtMs: null,
              updatedBy: deviceName,
            }
            manifestNeedsSync = true
            didUpload = true
          }

          const effectiveLocalHash = applyRes?.localHash || (applyRes ? mergedHash : localHashBefore || mergedHash)
          const localMtimeMs = Math.round(applyRes?.localMtimeMs ?? localItem?.mtimeMs ?? remoteMtimeMs)
          const localSize = applyRes?.localSize ?? localItem?.size ?? mergedBuf.length
          nextBaseline.entries[relPath] = {
            localHash: effectiveLocalHash,
            localSize,
            localMtimeMs,
            remoteHash: mergedHash,
            remoteSize: mergedBuf.length,
            remoteMtimeMs,
            remoteEtag: etag,
            syncedAt: Date.now(),
          }
          if (didUpload) stats.uploaded++
          if (applyRes && !applyRes.skipped) stats.downloaded++
          if (action.conflict) stats.conflictsResolved++
          actions.push({ ...action, status: 'done', size: mergedBuf.length })
        }
      } else if (type === 'delete-remote') {
        await adapter.deleteFile(relPath)
        const nowMs = Math.round(calibratedNow())
        nextManifestFiles[relPath] = {
          sha256: null,
          size: 0,
          mtimeMs: nowMs,
          etag: '',
          deleted: true,
          deletedAtMs: nowMs,
          updatedBy: deviceName,
        }
        delete nextBaseline.entries[relPath]
        stats.deletedRemote++
        manifestNeedsSync = true
        actions.push({ ...action, status: 'done' })
      } else if (type === 'delete-local') {
        const delRes = await applyLocalDelete(relPath, { trashRoot, sessionDeletionPolicy })
        if (delRes?.skipped) {
          stats.skipped++
          actions.push({ ...action, status: 'skipped' })
        } else {
          delete nextBaseline.entries[relPath]
          stats.deletedLocal++
          actions.push({ ...action, status: 'done' })
        }
      }
    } catch (err) {
      if (err?.code === 'WEBDAV_RATE_LIMITED') {
        rateLimited = true
        rateLimitMessage = err?.message || '远端触发限流保护（HTTP 503/429），已暂停剩余上传以保护数据，稍后可继续增量同步。'
        warnings.push(rateLimitMessage)
        stats.failed++
        actions.push({ ...action, status: 'failed', error: rateLimitMessage })
      } else if (err?.name === 'AbortError' || err?.code === 'ABORT_ERR' || isAborted()) {
        aborted = true
        actions.push({ ...action, status: 'cancelled' })
      } else if (err?.code === 'FILE_TOO_LARGE_FOR_GIT') {
        warnings.push(`文件 ${relPath} 超过 Git 单文件大小限制，已跳过上传: ${err.message}`)
        stats.skipped++
        actions.push({ ...action, status: 'skipped', error: err.message })
      } else {
        const reason = err?.message || String(err)
        warnings.push(`${type} ${relPath} 失败: ${reason}`)
        stats.failed++
        actions.push({ ...action, status: 'failed', error: reason })
      }
    } finally {
      if (!isAborted() && !rateLimited) {
        completed++
        processedSinceCheckpoint++
        reportProgress('syncing', completed, totalActions, `正在同步 (${completed}/${totalActions}): ${relPath}`)
        await scheduleCheckpoint(false)
      } else {
        completed++
        processedSinceCheckpoint++
        await scheduleCheckpoint(false)
      }
    }
  }

  // Split sequential metadata/config actions from parallel file actions so workspaces/plugins/config
  // apply safely in deterministic order before bulk session/file writes
  const sequentialActions = plan
    .filter((a) => isSequentialTarget(a.relPath))
    .sort((a, b) => priorityRank(a) - priorityRank(b) || a.relPath.localeCompare(b.relPath))
  const parallelActions = plan.filter((a) => !isSequentialTarget(a.relPath))

  for (const action of sequentialActions) {
    if (isAborted()) {
      aborted = true
      break
    }
    if (rateLimited) break
    await executeAction(action)
  }

  if (!aborted && !rateLimited && parallelActions.length > 0) {
    let cursor = 0
    const workerCount = Math.min(concurrency, parallelActions.length)
    const workers = Array.from({ length: workerCount }, async () => {
      while (true) {
        if (isAborted()) {
          aborted = true
          break
        }
        if (rateLimited) break
        const idx = cursor++
        if (idx >= parallelActions.length) break
        await executeAction(parallelActions[idx])
      }
    })
    await Promise.all(workers)
  }

  if (!aborted && !rateLimited && typeof postSync === 'function') {
    try {
      const postRes = await postSync({ actions, nextBaseline, nextManifestFiles, sessionDeletionPolicy })
      if (postRes?.warnings?.length) warnings.push(...postRes.warnings)
      if (postRes?.baselineUpdates && typeof postRes.baselineUpdates === 'object') {
        for (const [k, patch] of Object.entries(postRes.baselineUpdates)) {
          if (nextBaseline.entries[k] && patch && typeof patch === 'object') {
            nextBaseline.entries[k] = { ...nextBaseline.entries[k], ...patch, syncedAt: Date.now() }
          }
        }
      }
    } catch (err) {
      warnings.push(`同步后置收尾失败: ${err?.message || String(err)}`)
    }
  }

  await scheduleCheckpoint(true)

  // 6. Prune expired tombstones (>60 days), write marker & manifest once, and flushCommit
  const nowCalibrated = Math.round(calibratedNow())
  const tombstones = {}
  let prunedTombstones = 0
  for (const [k, entry] of Object.entries(nextManifestFiles)) {
    if (entry.deleted) {
      const age = nowCalibrated - (Number(entry.deletedAtMs) || 0)
      if (age > TOMBSTONE_TTL_MS) {
        delete nextManifestFiles[k]
        prunedTombstones++
      } else {
        tombstones[k] = {
          deletedAtMs: entry.deletedAtMs || nowCalibrated,
          updatedBy: entry.updatedBy || '',
        }
      }
    }
  }
  if (prunedTombstones > 0) manifestNeedsSync = true

  let commitResult = null
  let commitOk = true
  let fatalError = null

  if (aborted) {
    fatalError = '同步已手动停止（已完成的进度已保存为基线检查点）'
    reportProgress('stopping', completed, totalActions, fatalError)
  } else if (rateLimited) {
    fatalError = rateLimitMessage || '远端触发限流保护（HTTP 503/429），已暂停剩余上传。'
    reportProgress('finalizing', completed, totalActions, '远端限流，正在保存已完成进度…')
  } else {
    try {
      reportProgress('finalizing', totalActions, totalActions, '正在写入远端清单并提交…')
      if (!marker) {
        await adapter.writeMarker({
          schemaVersion: 1,
          plugin: 'dsh-simple-sync',
          createdAtMs: nowCalibrated,
          createdBy: { deviceId, deviceName },
        })
      }

      if (manifestNeedsSync || mode === 'force-push') {
        await adapter.writeManifest({
          schemaVersion: 1,
          updatedAtMs: nowCalibrated,
          updatedBy: { deviceId, deviceName },
          files: nextManifestFiles,
          tombstones,
        })
      }

      const summaryBeforeCommit = buildSummaryText({ mode, dryRun: false, stats, warnings })
      if (typeof adapter.flushCommit === 'function') {
        commitResult = await adapter.flushCommit(summaryBeforeCommit)
      }
    } catch (err) {
      commitOk = false
      fatalError = err?.message || String(err)
      warnings.push(`提交远端清单/推送失败: ${fatalError}`)
    }
  }

  await scheduleCheckpoint(true)
  await checkpointChain

  const hasFailures = stats.failed > 0
  const finalOk = commitOk && !aborted && !rateLimited && !hasFailures
  if (!fatalError && hasFailures) {
    fatalError = `部分文件同步失败（失败 ${stats.failed} 项，已完成 ${stats.uploaded + stats.downloaded} 项）`
  }

  const finishedAt = Date.now()
  const summaryText = !commitOk
    ? `同步未完全提交：${fatalError}`
    : buildSummaryText({ mode, dryRun: false, stats, warnings, aborted, rateLimited })

  return {
    ok: finalOk,
    aborted,
    rateLimited,
    mode,
    dryRun: false,
    startedAt,
    finishedAt,
    durationMs: finishedAt - startedAt,
    stats,
    actions,
    warnings,
    error: fatalError,
    sentinelTriggered: false,
    circuitBreakerTriggered: null,
    commit: commitResult,
    summaryText,
    baseline: nextBaseline,
  }
}
