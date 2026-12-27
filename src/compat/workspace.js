import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import fsSync from 'node:fs'
import path from 'node:path'

import { atomicWriteJson } from '../utils.js'
import { getTimerService } from './timer.js'
import {
  detectWorkspaceStorageVersion,
  normalizeResourceList,
  readWorkspaceEnvironment,
} from './environment.js'

export function getService(ctx, name) {
  if (!ctx || !name) return null
  if (typeof ctx.get === 'function') {
    try {
      return ctx.get(name) || null
    } catch {
      return null
    }
  }
  try {
    return ctx[name] || null
  } catch {
    return null
  }
}

function readWorkspaceJsonSyncIfNeeded(wsJson, env) {
  if (wsJson && typeof wsJson === 'object') return wsJson
  if (!env?.dshHome) return null
  const wsJsonPath = path.join(env.dshHome, 'storages', 'workspace.json')
  try {
    if (!fsSync.existsSync(wsJsonPath)) return null
    return JSON.parse(fsSync.readFileSync(wsJsonPath, 'utf8'))
  } catch {
    return null
  }
}

export function detectDshRuntimeCapabilities(ctx, wsJson = null, env = null) {
  const wsReg = getService(ctx, 'workspaceRegistry')
  const timer = getTimerService(ctx)
  const persistence = getService(ctx, 'sessionPersistence')

  const hasEnvironments = Boolean(
    wsReg?.environments &&
    (typeof wsReg.environments.mainDirectory === 'function' ||
      typeof wsReg.environments.get === 'function')
  )
  const hasFindByMainDirectory = Boolean(typeof wsReg?.findByMainDirectory === 'function')
  const hasDeleteSession = Boolean(typeof wsReg?.deleteSession === 'function')

  const effectiveWsJson = readWorkspaceJsonSyncIfNeeded(wsJson, env)
  const storageInfo = detectWorkspaceStorageVersion(effectiveWsJson)

  let dshCompatVersion = 'offline'
  if (hasEnvironments || storageInfo.isV3 || timer.key === 'std:timer') {
    dshCompatVersion = '0.4'
  } else if (wsReg || storageInfo.isV2 || timer.key === 'timer' || persistence) {
    dshCompatVersion = '0.3'
  }

  const isV4Capable = hasEnvironments || storageInfo.isV3

  return {
    dshCompatVersion,
    hasEnvironments,
    hasFindByMainDirectory,
    hasDeleteSession,
    timerKey: timer.key,
    storageVersion: storageInfo.version,
    capabilities: {
      workspaceEnvironment: isV4Capable,
      multiDirectory: isV4Capable,
      workspaceIdentity: true,
      sessionEnvironment: isV4Capable,
      scheduleV3: isV4Capable,
    },
  }
}

function readSafeArrayProp(obj, prop) {
  if (!obj) return null
  try {
    const val = obj[prop]
    return Array.isArray(val) ? [...val] : null
  } catch {
    return null
  }
}

function readSafeStringProp(obj, prop) {
  if (!obj) return null
  try {
    const val = obj[prop]
    return typeof val === 'string' && val ? val : null
  } catch {
    return null
  }
}

export async function readWorkspacesCompat(env, ctx) {
  const warnings = []
  const wsJsonPath = path.join(env.dshHome, 'storages', 'workspace.json')

  let wsJson = null
  let diskCorrupt = false
  if (fsSync.existsSync(wsJsonPath)) {
    try {
      const raw = await fs.readFile(wsJsonPath, 'utf8')
      wsJson = JSON.parse(raw)
    } catch (err) {
      diskCorrupt = true
      warnings.push(`workspace.json 解析失败，已暂停覆盖以保护本地数据: ${err?.message || String(err)}`)
    }
  }

  const storageInfo = detectWorkspaceStorageVersion(wsJson)
  const unknownStorageVersion = Boolean(wsJson && !storageInfo.known)
  if (unknownStorageVersion) {
    warnings.push(`检测到未知的 workspace.json 存储版本 (${storageInfo.version ?? 'unknown'})，已进入只读保护模式`)
  }

  const wsReg = getService(ctx, 'workspaceRegistry')
  let registrySucceeded = false
  let registryFailed = false
  let liveItems = []

  if (wsReg && typeof wsReg.list === 'function') {
    try {
      const listed = await wsReg.list()
      if (Array.isArray(listed)) {
        liveItems = listed
        registrySucceeded = true
      } else if (Array.isArray(listed?.workspaces)) {
        liveItems = listed.workspaces
        registrySucceeded = true
      } else {
        registryFailed = true
        warnings.push('workspaceRegistry.list() 返回值格式异常')
      }
    } catch (err) {
      registryFailed = true
      warnings.push(`workspaceRegistry.list() 调用失败: ${err?.message || String(err)}`)
    }
  }

  const tableWs = wsJson?.tables?.workspaces && typeof wsJson.tables.workspaces === 'object'
    ? wsJson.tables.workspaces
    : null

  const results = []
  let source = 'empty'

  if (registrySucceeded) {
    source = 'registry'
    for (const item of liveItems) {
      if (!item || typeof item !== 'object') continue
      const id = item.id || item.workspaceId || ''
      const diskRec = id && tableWs && tableWs[id] && typeof tableWs[id] === 'object'
        ? tableWs[id]
        : null

      let envRes = readWorkspaceEnvironment(wsReg, item, wsJson)
      if (!envRes.ok && !envRes.missingEnvironment && diskRec) {
        envRes = readWorkspaceEnvironment(wsReg, diskRec, wsJson)
      }
      if (envRes.missingEnvironment) {
        warnings.push(
          `工作区 ${item.title || id || '(unknown)'} 的环境 ${envRes.environmentId} 缺失或解析失败: ${envRes.error || 'unknown'}`
        )
      }

      const sessionIds = Array.isArray(item.sessionIds)
        ? [...item.sessionIds]
        : Array.isArray(diskRec?.sessionIds)
          ? [...diskRec.sessionIds]
          : []

      results.push({
        id,
        path: envRes.mainDirectory || '',
        title: item.title || diskRec?.title || '',
        sessionIds,
        createdAt: item.createdAt || diskRec?.createdAt || null,
        updatedAt: item.updatedAt || diskRec?.updatedAt || null,
        defaultEnvironmentId: envRes.environmentId || item.defaultEnvironmentId || diskRec?.defaultEnvironmentId || null,
        resources: envRes.resources || [],
        environmentMissing: Boolean(envRes.missingEnvironment),
      })
    }
  } else if (tableWs && !unknownStorageVersion) {
    source = 'disk'
    const orderIds = Array.isArray(wsJson?.global?.workspaceIds)
      ? wsJson.global.workspaceIds
      : Object.keys(tableWs)
    const seen = new Set()
    const orderedKeys = [...orderIds, ...Object.keys(tableWs)]

    for (const id of orderedKeys) {
      if (seen.has(id) || !tableWs[id] || typeof tableWs[id] !== 'object') continue
      seen.add(id)
      const rec = tableWs[id]
      const envRes = readWorkspaceEnvironment(null, rec, wsJson)
      if (envRes.missingEnvironment) {
        warnings.push(
          `工作区 ${rec.title || id} 的环境 ${envRes.environmentId} 缺失或无有效目录`
        )
      }
      results.push({
        id,
        path: envRes.mainDirectory || '',
        title: rec.title || '',
        sessionIds: Array.isArray(rec.sessionIds) ? [...rec.sessionIds] : [],
        createdAt: rec.createdAt || null,
        updatedAt: rec.updatedAt || null,
        defaultEnvironmentId: envRes.environmentId || rec.defaultEnvironmentId || null,
        resources: envRes.resources || [],
        environmentMissing: Boolean(envRes.missingEnvironment),
      })
    }
  }

  const archivedSessionIds =
    readSafeArrayProp(wsReg, 'archivedSessionIds') ??
    (Array.isArray(wsJson?.global?.archivedSessionIds) ? [...wsJson.global.archivedSessionIds] : [])

  const pinnedSessionIds =
    readSafeArrayProp(wsReg, 'pinnedSessionIds') ??
    (Array.isArray(wsJson?.global?.pinnedSessionIds) ? [...wsJson.global.pinnedSessionIds] : [])

  const defaultWorkspaceId =
    readSafeStringProp(wsReg, 'defaultWorkspaceId') ??
    (wsJson?.global?.defaultWorkspaceId || null)

  const workspaceIds = registrySucceeded
    ? results.map((w) => w.id).filter(Boolean)
    : Array.isArray(wsJson?.global?.workspaceIds)
      ? [...wsJson.global.workspaceIds]
      : results.map((w) => w.id).filter(Boolean)

  const ok = !((wsReg && registryFailed && !wsJson) || diskCorrupt || unknownStorageVersion)
  const complete = Boolean(
    ok &&
    !registryFailed &&
    !results.some((w) => w.environmentMissing || !w.path)
  )

  return {
    ok,
    complete,
    warnings,
    storageVersion: storageInfo.version,
    source,
    workspaces: results,
    wsJson,
    wsJsonPath,
    defaultWorkspaceId,
    workspaceIds,
    archivedSessionIds,
    pinnedSessionIds,
  }
}

export async function reorderWorkspacesCorrectly(wsReg, targetIds) {
  if (!wsReg || typeof wsReg.insertBefore !== 'function' || !Array.isArray(targetIds) || targetIds.length < 2) {
    return { reordered: false }
  }

  for (let i = targetIds.length - 2; i >= 0; i--) {
    const movingId = targetIds[i]
    const beforeId = targetIds[i + 1]
    if (!movingId || !beforeId || movingId === beforeId) continue
    try {
      await wsReg.insertBefore(movingId, beforeId)
    } catch {
      // Best-effort ordering
    }
  }

  return { reordered: true }
}

function buildOrderedResourcesForWorkspace(ws) {
  const resources = normalizeResourceList(ws.resources)
  const mainPath = typeof ws.path === 'string' ? ws.path.trim() : ''
  if (!mainPath) return resources
  if (resources.length === 0) return [{ kind: 'dir', path: mainPath }]

  const isWin = process.platform === 'win32'
  const norm = (p) => {
    let s = String(p || '').trim().replace(/\\/g, '/')
    while (s.length > 1 && s.endsWith('/') && !/^[a-zA-Z]:\/$/.test(s)) s = s.slice(0, -1)
    return isWin ? s.toLowerCase() : s
  }
  const mainKey = norm(mainPath)
  const rest = resources.filter((r) => norm(r.path) !== mainKey)
  return [{ kind: 'dir', path: mainPath }, ...rest]
}

export async function writeWorkspacesDiskSafe(
  wsJsonPath,
  existingJson,
  { workspaces, defaultWorkspaceId, archivedSessionIds, pinnedSessionIds },
  { preferV3 = false } = {},
) {
  const info = detectWorkspaceStorageVersion(existingJson)
  if (existingJson && !info.known) {
    return {
      written: false,
      version: info.version,
      doc: null,
      warning: `未知的 workspace.json 存储版本 (${info.version})，已拒绝离线覆盖以保护数据`,
    }
  }

  const targetVersion = info.isV3 ? 3 : (info.isV2 ? 2 : (preferV3 ? 3 : 2))
  const wsList = Array.isArray(workspaces) ? workspaces : []
  const existingWsTable = existingJson?.tables?.workspaces || {}
  const existingEnvTable = existingJson?.tables?.environments || {}
  const nowIso = new Date().toISOString()

  const nextWorkspacesTable = {}
  const nextIds = []
  let nextDoc

  if (targetVersion === 3) {
    const nextEnvironmentsTable = {}
    const prevOwnedEnvIds = new Set(
      Object.values(existingWsTable)
        .map((rec) => rec?.defaultEnvironmentId)
        .filter(Boolean)
    )

    for (const ws of wsList) {
      const id = ws.id || `ws-${nextIds.length + 1}`
      nextIds.push(id)
      const prevRec = existingWsTable[id] || null
      let envId = ws.defaultEnvironmentId || prevRec?.defaultEnvironmentId || crypto.randomUUID()
      if (nextEnvironmentsTable[envId]) {
        envId = crypto.randomUUID()
      }

      const resources = buildOrderedResourcesForWorkspace(ws)
      const mainPath = resources[0]?.path || ws.path || ''
      const prevEnv = existingEnvTable[envId] || null
      const createdAt = ws.createdAt || prevRec?.createdAt || nowIso
      const updatedAt = ws.updatedAt || nowIso

      nextWorkspacesTable[id] = {
        title: ws.title || (mainPath ? path.basename(mainPath) : id),
        defaultEnvironmentId: envId,
        sessionIds: Array.isArray(ws.sessionIds) ? [...ws.sessionIds] : [],
        createdAt,
        updatedAt,
      }

      nextEnvironmentsTable[envId] = {
        resources,
        createdAt: prevEnv?.createdAt || createdAt,
        updatedAt,
      }
    }

    // Preserve unreferenced non-workspace-owned environments (e.g. session-specific environments)
    for (const [eid, erec] of Object.entries(existingEnvTable)) {
      if (!nextEnvironmentsTable[eid] && !prevOwnedEnvIds.has(eid)) {
        nextEnvironmentsTable[eid] = erec
      }
    }

    nextDoc = {
      unit: { name: 'workspace', version: 3 },
      global: {
        ...(existingJson?.global || {}),
        initialized: true,
        defaultWorkspaceId: defaultWorkspaceId ?? null,
        workspaceIds: nextIds,
        archivedSessionIds: Array.isArray(archivedSessionIds) ? [...archivedSessionIds] : [],
        pinnedSessionIds: Array.isArray(pinnedSessionIds) ? [...pinnedSessionIds] : [],
      },
      tables: {
        ...(existingJson?.tables || {}),
        workspaces: nextWorkspacesTable,
        environments: nextEnvironmentsTable,
      },
    }
  } else {
    for (const ws of wsList) {
      const id = ws.id || `ws-${nextIds.length + 1}`
      nextIds.push(id)
      const prevRec = existingWsTable[id] || null
      const wsPath =
        (typeof ws.path === 'string' && ws.path.trim()) ||
        (Array.isArray(ws.resources) && ws.resources[0]?.path) ||
        prevRec?.path ||
        ''
      nextWorkspacesTable[id] = {
        path: wsPath,
        title: ws.title || (wsPath ? path.basename(wsPath) : id),
        sessionIds: Array.isArray(ws.sessionIds) ? [...ws.sessionIds] : [],
        createdAt: ws.createdAt || prevRec?.createdAt || nowIso,
        updatedAt: ws.updatedAt || nowIso,
      }
    }

    nextDoc = {
      unit: { name: 'workspace', version: 2 },
      global: {
        ...(existingJson?.global || {}),
        initialized: true,
        defaultWorkspaceId: defaultWorkspaceId ?? null,
        workspaceIds: nextIds,
        archivedSessionIds: Array.isArray(archivedSessionIds) ? [...archivedSessionIds] : [],
        pinnedSessionIds: Array.isArray(pinnedSessionIds) ? [...pinnedSessionIds] : [],
      },
      tables: {
        ...(existingJson?.tables || {}),
        workspaces: nextWorkspacesTable,
      },
    }
  }

  await atomicWriteJson(wsJsonPath, nextDoc)
  return {
    written: true,
    version: targetVersion,
    doc: nextDoc,
    warning: null,
  }
}
