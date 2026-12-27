import fs from 'node:fs/promises'
import fsSync from 'node:fs'
import path from 'node:path'

import { atomicWriteJson, moveToTrash, readJsonSafe, sha256Buffer } from '../utils.js'
import { autoMapWorkspacePath, fromPortablePath, toPortablePath } from '../paths.js'
import { loadIdentityMap, buildWorkspaceIdRemapTable } from './identities.js'
import { readWorkspacesCompat, detectDshRuntimeCapabilities } from '../compat/workspace.js'

const SCHEDULE_REL_PATH = 'meta/schedules.json'

function deepClone(value) {
  if (value === undefined) return undefined
  return JSON.parse(JSON.stringify(value))
}

async function statSafe(p) {
  try {
    return await fs.stat(p)
  } catch {
    return null
  }
}

function makeJsonItem(relPath, payload, mtimeMs) {
  const buf = Buffer.from(JSON.stringify(payload, null, 2) + '\n', 'utf8')
  return {
    relPath,
    size: buf.length,
    mtimeMs: Math.round(Number(mtimeMs) || Date.now()),
    sha256: sha256Buffer(buf),
    readBuffer: async () => buf,
  }
}

function parseTimestampMs(val) {
  if (typeof val === 'number' && Number.isFinite(val)) return val
  if (typeof val === 'string' && val.trim()) {
    const asNum = Number(val)
    if (Number.isFinite(asNum)) return asNum
    const parsed = Date.parse(val)
    if (Number.isFinite(parsed)) return parsed
  }
  return 0
}

function getTaskTitle(task, taskId) {
  const title = task?.record?.title || task?.title || ''
  return String(title || taskId || '未命名任务').trim()
}

function extractWorkspaceList(compatResult) {
  if (Array.isArray(compatResult)) return compatResult
  if (Array.isArray(compatResult?.workspaces)) return compatResult.workspaces
  if (Array.isArray(compatResult?.list)) return compatResult.list
  return []
}

function getWorkspaceMainPath(ws) {
  if (!ws || typeof ws !== 'object') return ''
  if (typeof ws.path === 'string' && ws.path.trim()) return ws.path.trim()
  if (typeof ws.mainDirectory === 'string' && ws.mainDirectory.trim()) return ws.mainDirectory.trim()
  if (typeof ws.defaultEnvironment?.mainDirectory === 'string' && ws.defaultEnvironment.mainDirectory.trim()) {
    return ws.defaultEnvironment.mainDirectory.trim()
  }
  return ''
}

function normalizePathKey(p, env) {
  const isWin = (env?.platform || process.platform) === 'win32'
  const cleaned = String(p || '').trim().replace(/\\/g, '/').replace(/\/+$/, '')
  return isWin ? cleaned.toLowerCase() : cleaned
}

function parseRemoteBuffer(buffer) {
  if (Buffer.isBuffer(buffer)) {
    return JSON.parse(buffer.toString('utf8'))
  }
  if (typeof buffer === 'string') {
    return JSON.parse(buffer)
  }
  if (buffer && typeof buffer === 'object') {
    return buffer
  }
  return null
}

/**
 * Collect local DSH storages/schedule.json into a portable sync payload.
 * Supports both DSH 0.3 (v1/v2) and DSH 0.4 (v3) schedule task target shapes.
 */
export async function collectSchedulesPayload(env, ctx, cfg, options = {}) {
  const scheduleJsonPath = path.join(env.dshHome, 'storages', 'schedule.json')
  const st = await statSafe(scheduleJsonPath)
  if (!st || !st.isFile()) return null

  const doc = await readJsonSafe(scheduleJsonPath, null)
  if (!doc || typeof doc !== 'object') return null

  const warnings = []
  const mtimeMs = Math.round(st.mtimeMs || Date.now())
  const identityMap = options.identityMap || (await loadIdentityMap(env))
  const remap = buildWorkspaceIdRemapTable(identityMap)
  const localToSync = remap?.localToSync instanceof Map ? remap.localToSync : new Map()

  const localWsRaw = options.localWorkspaces || (await readWorkspacesCompat(env, ctx))
  const localWsList = extractWorkspaceList(localWsRaw)
  const wsById = new Map()
  for (const ws of localWsList) {
    if (!ws || !ws.id) continue
    wsById.set(ws.id, {
      ...ws,
      id: ws.id,
      path: getWorkspaceMainPath(ws),
      title: ws.title || '',
    })
  }

  const rawTasks = doc?.tables?.tasks && typeof doc.tables.tasks === 'object' ? doc.tables.tasks : {}
  const tasks = {}

  for (const [taskId, taskRecord] of Object.entries(rawTasks)) {
    if (!taskRecord || typeof taskRecord !== 'object') continue
    const cloned = deepClone(taskRecord)
    delete cloned.syncMeta

    const target = cloned.target
    if (target && (target.kind === 'new_once' || target.kind === 'new')) {
      const dest = target.create?.destination
      if (dest && dest.kind === 'workspace') {
        const wsId = typeof dest.workspaceId === 'string' ? dest.workspaceId : ''
        const ws = wsId ? wsById.get(wsId) : null
        const wsPath = ws?.path || ''
        cloned.syncMeta = {
          workspaceSyncId: (wsId && localToSync.get(wsId)) || null,
          workspaceId: wsId,
          workspacePortablePath: wsPath ? toPortablePath(wsPath, env, cfg?.pathMappings) : '',
        }
      } else if (dest && dest.kind === 'directory') {
        const cwd = typeof dest.cwd === 'string' ? dest.cwd : ''
        cloned.syncMeta = {
          portableCwd: cwd ? toPortablePath(cwd, env, cfg?.pathMappings) : '',
        }
      } else if (typeof target.create?.cwd === 'string' && target.create.cwd.trim()) {
        cloned.syncMeta = {
          portableCwd: toPortablePath(target.create.cwd, env, cfg?.pathMappings),
        }
      }
    }

    tasks[taskId] = cloned
  }

  const payload = {
    schemaVersion: 1,
    storageVersion: Number(doc.unit?.version) || 2,
    sourceDeviceId: cfg?.deviceId || '',
    global: doc.global && typeof doc.global === 'object' ? deepClone(doc.global) : {},
    tasks,
  }

  return {
    payload,
    item: makeJsonItem(SCHEDULE_REL_PATH, payload, mtimeMs),
    mtimeMs,
    warnings,
  }
}

/**
 * Structurally merge two portable schedule payloads by task ID using latest updatedAt
 * (with remoteMtimeMs > localMtimeMs as tiebreaker) and preserving max storageVersion.
 */
export function mergeSchedulesPayloads(localPayload, remotePayload, options = {}) {
  if (!localPayload && !remotePayload) return null
  if (!localPayload) return deepClone(remotePayload)
  if (!remotePayload) return deepClone(localPayload)

  const localMtimeMs = Number(options.localMtimeMs) || 0
  const remoteMtimeMs = Number(options.remoteMtimeMs) || 0
  const remoteWinsTie = remoteMtimeMs > localMtimeMs

  const localTasks = localPayload.tasks && typeof localPayload.tasks === 'object' ? localPayload.tasks : {}
  const remoteTasks = remotePayload.tasks && typeof remotePayload.tasks === 'object' ? remotePayload.tasks : {}

  const topSourceDeviceId = remoteWinsTie
    ? (remotePayload.sourceDeviceId || localPayload.sourceDeviceId || '')
    : (localPayload.sourceDeviceId || remotePayload.sourceDeviceId || '')

  const mergedTasks = {}
  const allTaskIds = new Set([...Object.keys(localTasks), ...Object.keys(remoteTasks)])

  for (const taskId of allTaskIds) {
    const lt = localTasks[taskId]
    const rt = remoteTasks[taskId]
    let chosen = null
    let chosenOriginDevice = ''

    if (lt && !rt) {
      chosen = deepClone(lt)
      chosenOriginDevice = lt?.syncMeta?.sourceDeviceId || localPayload.sourceDeviceId || ''
    } else if (!lt && rt) {
      chosen = deepClone(rt)
      chosenOriginDevice = rt?.syncMeta?.sourceDeviceId || remotePayload.sourceDeviceId || ''
    } else if (lt && rt) {
      const localUpdated = parseTimestampMs(lt.updatedAt) || parseTimestampMs(lt.createdAt)
      const remoteUpdated = parseTimestampMs(rt.updatedAt) || parseTimestampMs(rt.createdAt)
      const pickRemote = remoteUpdated !== localUpdated ? remoteUpdated > localUpdated : remoteWinsTie
      if (pickRemote) {
        chosen = deepClone(rt)
        chosenOriginDevice = rt?.syncMeta?.sourceDeviceId || remotePayload.sourceDeviceId || ''
      } else {
        chosen = deepClone(lt)
        chosenOriginDevice = lt?.syncMeta?.sourceDeviceId || localPayload.sourceDeviceId || ''
      }
    }

    if (!chosen) continue
    if (chosenOriginDevice && topSourceDeviceId && chosenOriginDevice !== topSourceDeviceId) {
      chosen.syncMeta = {
        ...(chosen.syncMeta && typeof chosen.syncMeta === 'object' ? chosen.syncMeta : {}),
        sourceDeviceId: chosenOriginDevice,
      }
    }
    mergedTasks[taskId] = chosen
  }

  const storageVersion = Math.max(
    Number(localPayload.storageVersion) || 0,
    Number(remotePayload.storageVersion) || 0,
  ) || 2

  const mergedGlobal = remoteWinsTie
    ? {
        ...(localPayload.global && typeof localPayload.global === 'object' ? localPayload.global : {}),
        ...(remotePayload.global && typeof remotePayload.global === 'object' ? remotePayload.global : {}),
      }
    : {
        ...(remotePayload.global && typeof remotePayload.global === 'object' ? remotePayload.global : {}),
        ...(localPayload.global && typeof localPayload.global === 'object' ? localPayload.global : {}),
      }

  return {
    schemaVersion: 1,
    storageVersion,
    sourceDeviceId: topSourceDeviceId,
    global: deepClone(mergedGlobal),
    tasks: mergedTasks,
  }
}

/**
 * Apply remote meta/schedules.json safely onto local storages/schedule.json.
 * Enforces DSH 0.3/0.4 version compatibility, strict workspace remapping,
 * multi-device duplicate-execution protection, and strips temporary syncMeta.
 */
export async function applySchedulesModule(env, ctx, cfg, buffer, options = {}) {
  const warnings = []
  let remote = null
  try {
    remote = parseRemoteBuffer(buffer)
  } catch (err) {
    return {
      applied: false,
      skipped: true,
      warnings: [`解析远端定时任务数据失败: ${err?.message || String(err)}`],
      taskCount: 0,
      pausedCount: 0,
    }
  }

  if (!remote || typeof remote !== 'object') {
    return {
      applied: false,
      skipped: true,
      warnings: ['远端定时任务数据格式无效，已跳过写入'],
      taskCount: 0,
      pausedCount: 0,
    }
  }

  const scheduleJsonPath = path.join(env.dshHome, 'storages', 'schedule.json')
  const localDoc = await readJsonSafe(scheduleJsonPath, null)
  const localTasks = localDoc?.tables?.tasks && typeof localDoc.tables.tasks === 'object' ? localDoc.tables.tasks : {}
  const localStorageVersion = Number(localDoc?.unit?.version) || 0

  const localWsRaw = options.localWorkspaces || (await readWorkspacesCompat(env, ctx))
  const localWsList = extractWorkspaceList(localWsRaw)

  const wsJson =
    options.wsJson ||
    localWsRaw?.wsJson ||
    localWsRaw?.raw ||
    localWsRaw?.doc ||
    (await readJsonSafe(path.join(env.dshHome, 'storages', 'workspace.json'), null))

  const runtimeCaps = options.capabilities || (await detectDshRuntimeCapabilities(ctx, wsJson, env))
  const scheduleV3Cap =
    typeof runtimeCaps?.scheduleV3 === 'boolean'
      ? runtimeCaps.scheduleV3
      : typeof runtimeCaps?.capabilities?.scheduleV3 === 'boolean'
        ? runtimeCaps.capabilities.scheduleV3
        : undefined

  const remoteTasks = remote.tasks && typeof remote.tasks === 'object' ? remote.tasks : {}
  const remoteStorageVersion = Number(remote.storageVersion) || 0
  const hasWorkspaceDestination = Object.values(remoteTasks).some(
    (task) => task?.target?.create?.destination?.kind === 'workspace',
  )
  const remoteIsV3 = remoteStorageVersion >= 3 || hasWorkspaceDestination

  const isLegacyHost =
    (localStorageVersion > 0 && localStorageVersion < 3) ||
    scheduleV3Cap === false ||
    (scheduleV3Cap === undefined && localStorageVersion < 3)

  if (isLegacyHost && remoteIsV3) {
    return {
      applied: false,
      skipped: true,
      warnings: [
        '远端定时任务为 DSH 0.4 (v3) 格式，当前主机为旧版 DSH，已跳过写入以避免破坏本地 schedule.json',
      ],
      taskCount: 0,
      pausedCount: 0,
    }
  }

  const identityMap = options.identityMap || (await loadIdentityMap(env))
  const remap = buildWorkspaceIdRemapTable(identityMap)
  const remoteToLocal = remap?.remoteToLocal instanceof Map ? remap.remoteToLocal : new Map()
  const syncToLocal = remap?.syncToLocal instanceof Map ? remap.syncToLocal : new Map()

  const wsById = new Map()
  const wsByNormPath = new Map()
  for (const ws of localWsList) {
    if (!ws || !ws.id) continue
    const wsPath = getWorkspaceMainPath(ws)
    const entry = { ...ws, id: ws.id, path: wsPath, title: ws.title || '' }
    wsById.set(ws.id, entry)
    if (wsPath) {
      const key = normalizePathKey(wsPath, env)
      if (!wsByNormPath.has(key)) wsByNormPath.set(key, [])
      wsByNormPath.get(key).push(entry)
    }
  }

  const allowMultiDevice = cfg?.schedules?.allowMultiDeviceExecution === true
  const pathMappings = cfg?.pathMappings || {}
  const nextTasks = {}
  let pausedCount = 0

  for (const [taskId, rawTask] of Object.entries(remoteTasks)) {
    if (!rawTask || typeof rawTask !== 'object') continue
    const cloned = deepClone(rawTask)
    const syncMeta = cloned.syncMeta && typeof cloned.syncMeta === 'object' ? cloned.syncMeta : {}
    const title = getTaskTitle(cloned, taskId)

    const target = cloned.target
    if (target && (target.kind === 'new_once' || target.kind === 'new')) {
      const dest = target.create?.destination
      if (dest && dest.kind === 'workspace') {
        const origWsId = typeof dest.workspaceId === 'string' ? dest.workspaceId : (syncMeta.workspaceId || '')
        let resolvedWsId = null

        // 1) syncId -> local workspaceId
        if (typeof syncMeta.workspaceSyncId === 'string' && syncMeta.workspaceSyncId) {
          const candidate = syncToLocal.get(syncMeta.workspaceSyncId)
          if (candidate && wsById.has(candidate)) {
            resolvedWsId = candidate
          }
        }

        // 2) remote workspaceId -> local workspaceId
        if (!resolvedWsId && origWsId) {
          const candidate = remoteToLocal.get(origWsId)
          if (candidate && wsById.has(candidate)) {
            resolvedWsId = candidate
          }
        }

        // 3) exact local workspaceId match
        if (!resolvedWsId && origWsId && wsById.has(origWsId)) {
          resolvedWsId = origWsId
        }

        // 4) unique unambiguous strict path mapping
        if (!resolvedWsId && typeof syncMeta.workspacePortablePath === 'string' && syncMeta.workspacePortablePath) {
          const mapped = autoMapWorkspacePath(
            syncMeta.workspacePortablePath,
            '',
            env,
            localWsList,
            pathMappings,
            { strict: true },
          )
          if (mapped && (mapped.status === 'mapped' || mapped.status === 'matched') && mapped.localPath) {
            const matches = wsByNormPath.get(normalizePathKey(mapped.localPath, env)) || []
            if (matches.length === 1) {
              resolvedWsId = matches[0].id
            }
          }
        }

        if (resolvedWsId) {
          dest.workspaceId = resolvedWsId
        } else {
          cloned.active = false
          pausedCount += 1
          warnings.push(`定时任务 "${title}" 引用的工作区在本机未映射，已暂停该任务以防投递失败`)
        }
      } else if (dest && dest.kind === 'directory') {
        const portableCwd = typeof syncMeta.portableCwd === 'string' && syncMeta.portableCwd
          ? syncMeta.portableCwd
          : (typeof dest.cwd === 'string' ? dest.cwd : '')
        if (portableCwd) {
          dest.cwd = fromPortablePath(portableCwd, env, pathMappings)
        }
      } else if (target.create && (typeof syncMeta.portableCwd === 'string' || typeof target.create.cwd === 'string')) {
        const portableCwd = typeof syncMeta.portableCwd === 'string' && syncMeta.portableCwd
          ? syncMeta.portableCwd
          : (typeof target.create.cwd === 'string' ? target.create.cwd : '')
        if (portableCwd) {
          target.create.cwd = fromPortablePath(portableCwd, env, pathMappings)
        }
      }
    }

    // Multi-device duplicate execution safety
    const taskSourceDeviceId = syncMeta.sourceDeviceId || remote.sourceDeviceId || ''
    const originatedFromOtherDevice = Boolean(
      taskSourceDeviceId && cfg?.deviceId && taskSourceDeviceId !== cfg.deviceId,
    )
    const wasAlreadyLocallyActive = localTasks[taskId]?.active === true

    if (!allowMultiDevice && originatedFromOtherDevice && cloned.active === true && !wasAlreadyLocallyActive) {
      cloned.active = false
      pausedCount += 1
      warnings.push(
        `定时任务 "${title}" 来自其他设备，为避免多设备重复触发已默认暂停；如需多机同时执行请在设置中开启「允许多设备同时执行定时任务」`,
      )
    }

    delete cloned.syncMeta
    nextTasks[taskId] = cloned
  }

  const trashRoot = options.trashRoot !== undefined ? options.trashRoot : env?.trashDir
  if (trashRoot && fsSync.existsSync(scheduleJsonPath)) {
    await moveToTrash(trashRoot, SCHEDULE_REL_PATH, scheduleJsonPath, 'overwritten')
  }

  const outVersion = Math.max(
    localStorageVersion,
    remoteStorageVersion,
    hasWorkspaceDestination ? 3 : 0,
  ) || 2

  const nextDoc = {
    ...(localDoc && typeof localDoc === 'object' ? deepClone(localDoc) : {}),
    unit: {
      name: 'schedule',
      ...(localDoc?.unit && typeof localDoc.unit === 'object' ? deepClone(localDoc.unit) : {}),
      version: outVersion,
    },
    global: {
      ...(localDoc?.global && typeof localDoc.global === 'object' ? deepClone(localDoc.global) : {}),
      ...(remote.global && typeof remote.global === 'object' ? deepClone(remote.global) : {}),
    },
    tables: {
      ...(localDoc?.tables && typeof localDoc.tables === 'object' ? deepClone(localDoc.tables) : {}),
      tasks: nextTasks,
    },
  }

  await atomicWriteJson(scheduleJsonPath, nextDoc)

  return {
    applied: true,
    warnings,
    taskCount: Object.keys(nextTasks).length,
    pausedCount,
  }
}
