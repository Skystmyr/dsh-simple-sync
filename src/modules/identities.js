import crypto from 'node:crypto'
import path from 'node:path'
import { atomicWriteJson, ensureDir, readJsonSafe } from '../utils.js'

export const IDENTITIES_SCHEMA_VERSION = 1

const IDENTITIES_FILENAME = 'identities.json'

export function createEmptyIdentityMap() {
  return {
    schemaVersion: IDENTITIES_SCHEMA_VERSION,
    workspaces: {},
  }
}

export function generateSyncId() {
  return `sync-ws-${crypto.randomUUID()}`
}

function getIdentitiesPath(env) {
  if (!env?.dataRoot) return ''
  return path.join(env.dataRoot, IDENTITIES_FILENAME)
}

function normalizeRemoteEntry(raw) {
  if (!raw || typeof raw !== 'object') return null
  const remoteDeviceId = String(raw.remoteDeviceId || '').trim()
  const remoteWorkspaceId = String(raw.remoteWorkspaceId || '').trim()
  const remoteEnvironmentId = String(raw.remoteEnvironmentId || '').trim()
  if (!remoteDeviceId && !remoteWorkspaceId && !remoteEnvironmentId) return null
  return {
    remoteDeviceId,
    remoteWorkspaceId,
    remoteEnvironmentId,
    updatedAt: Number.isFinite(Number(raw.updatedAt)) ? Math.round(Number(raw.updatedAt)) : 0,
  }
}

function normalizeIdentityRecord(syncId, raw) {
  const sid = String(syncId || raw?.syncId || '').trim()
  if (!sid || !raw || typeof raw !== 'object') return null

  const remotes = {}
  if (raw.remotes && typeof raw.remotes === 'object' && !Array.isArray(raw.remotes)) {
    for (const [k, v] of Object.entries(raw.remotes)) {
      const norm = normalizeRemoteEntry(v)
      if (!norm) continue
      const key = String(k || '').trim() || makeRemoteKey(norm)
      if (key) remotes[key] = norm
    }
  }

  const topRemoteDeviceId = String(raw.remoteDeviceId || '').trim()
  const topRemoteWorkspaceId = String(raw.remoteWorkspaceId || '').trim()
  const topRemoteEnvironmentId = String(raw.remoteEnvironmentId || '').trim()
  if ((topRemoteDeviceId || topRemoteWorkspaceId || topRemoteEnvironmentId) && Object.keys(remotes).length === 0) {
    const fallbackEntry = normalizeRemoteEntry({
      remoteDeviceId: topRemoteDeviceId,
      remoteWorkspaceId: topRemoteWorkspaceId,
      remoteEnvironmentId: topRemoteEnvironmentId,
      updatedAt: raw.updatedAt,
    })
    if (fallbackEntry) {
      const key = makeRemoteKey(fallbackEntry)
      if (key) remotes[key] = fallbackEntry
    }
  }

  return {
    syncId: sid,
    localWorkspaceId: String(raw.localWorkspaceId || '').trim(),
    localEnvironmentId: String(raw.localEnvironmentId || '').trim(),
    localDeviceId: String(raw.localDeviceId || '').trim(),
    mainPath: String(raw.mainPath || '').trim(),
    remoteDeviceId: topRemoteDeviceId,
    remoteWorkspaceId: topRemoteWorkspaceId,
    remoteEnvironmentId: topRemoteEnvironmentId,
    remotes,
    createdAt: Number.isFinite(Number(raw.createdAt)) ? Math.round(Number(raw.createdAt)) : 0,
    updatedAt: Number.isFinite(Number(raw.updatedAt)) ? Math.round(Number(raw.updatedAt)) : 0,
  }
}

function makeRemoteKey({ remoteDeviceId, remoteWorkspaceId, remoteEnvironmentId }) {
  if (remoteDeviceId) return `dev:${remoteDeviceId}`
  if (remoteWorkspaceId) return `ws:${remoteWorkspaceId}`
  if (remoteEnvironmentId) return `env:${remoteEnvironmentId}`
  return ''
}

function normalizeIdentityMap(raw) {
  const out = createEmptyIdentityMap()
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out
  const wsTable = raw.workspaces && typeof raw.workspaces === 'object' && !Array.isArray(raw.workspaces)
    ? raw.workspaces
    : {}
  for (const [k, v] of Object.entries(wsTable)) {
    const rec = normalizeIdentityRecord(k, v)
    if (rec) out.workspaces[rec.syncId] = rec
  }
  return out
}

export async function loadIdentityMap(env) {
  const filePath = getIdentitiesPath(env)
  if (!filePath) return createEmptyIdentityMap()
  const raw = await readJsonSafe(filePath, null)
  return normalizeIdentityMap(raw)
}

export async function saveIdentityMap(env, map) {
  const filePath = getIdentitiesPath(env)
  if (!filePath) return false
  await ensureDir(env.dataRoot)
  const normalized = normalizeIdentityMap(map)
  await atomicWriteJson(filePath, normalized)
  return true
}

export function findIdentityBySyncId(map, syncId) {
  const sid = String(syncId || '').trim()
  if (!sid || !map?.workspaces || typeof map.workspaces !== 'object') return null
  return map.workspaces[sid] || null
}

export function findIdentityByLocalWorkspaceId(map, localWsId) {
  const id = String(localWsId || '').trim()
  if (!id || !map?.workspaces || typeof map.workspaces !== 'object') return null
  for (const rec of Object.values(map.workspaces)) {
    if (rec && rec.localWorkspaceId === id) return rec
  }
  return null
}

export function findIdentityByRemoteWorkspaceId(map, remoteWsId) {
  const id = String(remoteWsId || '').trim()
  if (!id || !map?.workspaces || typeof map.workspaces !== 'object') return null
  for (const rec of Object.values(map.workspaces)) {
    if (!rec || typeof rec !== 'object') continue
    if (rec.remoteWorkspaceId === id) return rec
    if (rec.remotes && typeof rec.remotes === 'object') {
      for (const r of Object.values(rec.remotes)) {
        if (r && r.remoteWorkspaceId === id) return rec
      }
    }
  }
  return null
}

export function bindWorkspaceIdentity(
  map,
  {
    syncId,
    localWorkspaceId,
    localEnvironmentId,
    remoteDeviceId,
    remoteWorkspaceId,
    remoteEnvironmentId,
    mainPath,
  } = {},
) {
  if (!map || typeof map !== 'object') return null
  if (!map.schemaVersion) map.schemaVersion = IDENTITIES_SCHEMA_VERSION
  if (!map.workspaces || typeof map.workspaces !== 'object') map.workspaces = {}

  const sid = String(syncId || '').trim()
  if (!sid) return null

  const now = Date.now()
  let rec = map.workspaces[sid]
  if (!rec || typeof rec !== 'object') {
    rec = {
      syncId: sid,
      localWorkspaceId: '',
      localEnvironmentId: '',
      localDeviceId: '',
      mainPath: '',
      remoteDeviceId: '',
      remoteWorkspaceId: '',
      remoteEnvironmentId: '',
      remotes: {},
      createdAt: now,
      updatedAt: now,
    }
    map.workspaces[sid] = rec
  } else {
    rec.syncId = sid
    if (!rec.remotes || typeof rec.remotes !== 'object') rec.remotes = {}
    if (!rec.createdAt) rec.createdAt = now
  }

  const cleanLocalWsId = localWorkspaceId !== undefined && localWorkspaceId !== null
    ? String(localWorkspaceId).trim()
    : ''
  if (cleanLocalWsId) {
    // Ensure a localWorkspaceId only belongs to one syncId at a time
    for (const [otherSid, otherRec] of Object.entries(map.workspaces)) {
      if (otherSid !== sid && otherRec && otherRec.localWorkspaceId === cleanLocalWsId) {
        otherRec.localWorkspaceId = ''
      }
    }
    rec.localWorkspaceId = cleanLocalWsId
  }

  const cleanLocalEnvId = localEnvironmentId !== undefined && localEnvironmentId !== null
    ? String(localEnvironmentId).trim()
    : ''
  if (cleanLocalEnvId) {
    rec.localEnvironmentId = cleanLocalEnvId
  }

  const cleanMainPath = mainPath !== undefined && mainPath !== null
    ? String(mainPath).trim()
    : ''
  if (cleanMainPath) {
    rec.mainPath = cleanMainPath
  }

  const cleanRemoteDevId = remoteDeviceId !== undefined && remoteDeviceId !== null
    ? String(remoteDeviceId).trim()
    : ''
  const cleanRemoteWsId = remoteWorkspaceId !== undefined && remoteWorkspaceId !== null
    ? String(remoteWorkspaceId).trim()
    : ''
  const cleanRemoteEnvId = remoteEnvironmentId !== undefined && remoteEnvironmentId !== null
    ? String(remoteEnvironmentId).trim()
    : ''

  if (cleanRemoteDevId || cleanRemoteWsId || cleanRemoteEnvId) {
    const rKey = makeRemoteKey({
      remoteDeviceId: cleanRemoteDevId,
      remoteWorkspaceId: cleanRemoteWsId,
      remoteEnvironmentId: cleanRemoteEnvId,
    })
    if (rKey) {
      const prevRemote = rec.remotes[rKey] || {
        remoteDeviceId: '',
        remoteWorkspaceId: '',
        remoteEnvironmentId: '',
        updatedAt: 0,
      }
      rec.remotes[rKey] = {
        remoteDeviceId: cleanRemoteDevId || prevRemote.remoteDeviceId || '',
        remoteWorkspaceId: cleanRemoteWsId || prevRemote.remoteWorkspaceId || '',
        remoteEnvironmentId: cleanRemoteEnvId || prevRemote.remoteEnvironmentId || '',
        updatedAt: now,
      }
    }
    if (cleanRemoteDevId) rec.remoteDeviceId = cleanRemoteDevId
    if (cleanRemoteWsId) rec.remoteWorkspaceId = cleanRemoteWsId
    if (cleanRemoteEnvId) rec.remoteEnvironmentId = cleanRemoteEnvId
  }

  rec.updatedAt = now
  return rec
}

export function rebindWorkspaceSyncId(map, oldSyncId, canonicalSyncId) {
  if (!map?.workspaces || typeof map.workspaces !== 'object') return null
  const oldSid = String(oldSyncId || '').trim()
  const nextSid = String(canonicalSyncId || '').trim()
  if (!oldSid || !nextSid || oldSid === nextSid) {
    return map.workspaces[nextSid] || null
  }
  const oldRec = map.workspaces[oldSid]
  if (!oldRec || typeof oldRec !== 'object') {
    return map.workspaces[nextSid] || null
  }

  const now = Date.now()
  let target = map.workspaces[nextSid]
  if (!target || typeof target !== 'object') {
    target = {
      ...oldRec,
      syncId: nextSid,
      remotes: { ...(oldRec.remotes || {}) },
      updatedAt: now,
    }
    map.workspaces[nextSid] = target
  } else {
    target.syncId = nextSid
    if (!target.localWorkspaceId && oldRec.localWorkspaceId) target.localWorkspaceId = oldRec.localWorkspaceId
    if (!target.localEnvironmentId && oldRec.localEnvironmentId) target.localEnvironmentId = oldRec.localEnvironmentId
    if (!target.localDeviceId && oldRec.localDeviceId) target.localDeviceId = oldRec.localDeviceId
    if (!target.mainPath && oldRec.mainPath) target.mainPath = oldRec.mainPath
    if (!target.remoteDeviceId && oldRec.remoteDeviceId) target.remoteDeviceId = oldRec.remoteDeviceId
    if (!target.remoteWorkspaceId && oldRec.remoteWorkspaceId) target.remoteWorkspaceId = oldRec.remoteWorkspaceId
    if (!target.remoteEnvironmentId && oldRec.remoteEnvironmentId) target.remoteEnvironmentId = oldRec.remoteEnvironmentId
    if (!target.createdAt || (oldRec.createdAt && oldRec.createdAt < target.createdAt)) {
      target.createdAt = oldRec.createdAt || target.createdAt || now
    }
    if (!target.remotes || typeof target.remotes !== 'object') target.remotes = {}
    if (oldRec.remotes && typeof oldRec.remotes === 'object') {
      for (const [k, v] of Object.entries(oldRec.remotes)) {
        if (!v || typeof v !== 'object') continue
        if (!target.remotes[k]) {
          target.remotes[k] = { ...v }
        }
      }
    }
    target.updatedAt = now
  }

  delete map.workspaces[oldSid]
  return target
}

export function ensureLocalWorkspaceSyncId(map, localWs, { deviceId = '', prevKnown = null } = {}) {
  if (!map || typeof map !== 'object') {
    return String(localWs?.syncId || '').trim() || generateSyncId()
  }
  if (!map.schemaVersion) map.schemaVersion = IDENTITIES_SCHEMA_VERSION
  if (!map.workspaces || typeof map.workspaces !== 'object') map.workspaces = {}

  const localWsId = String(localWs?.id || '').trim()
  const localEnvId = String(localWs?.defaultEnvironmentId || localWs?.environment?.id || '').trim()
  const mainPath = String(localWs?.path || '').trim()

  let syncId = String(localWs?.syncId || '').trim()

  if (!syncId && localWsId) {
    const existing = findIdentityByLocalWorkspaceId(map, localWsId)
    if (existing?.syncId) syncId = existing.syncId
  }

  if (!syncId && localWsId && prevKnown && typeof prevKnown === 'object') {
    for (const [k, entry] of Object.entries(prevKnown)) {
      if (!entry || typeof entry !== 'object') continue
      if (String(entry.id || '').trim() !== localWsId) continue
      const candidate = String(entry.syncId || (k.startsWith('sync-ws-') ? k : '')).trim()
      if (!candidate) continue
      const bound = findIdentityBySyncId(map, candidate)
      if (!bound || !bound.localWorkspaceId || bound.localWorkspaceId === localWsId) {
        syncId = candidate
        break
      }
    }
  }

  if (!syncId) {
    syncId = generateSyncId()
  }

  const rec = bindWorkspaceIdentity(map, {
    syncId,
    localWorkspaceId: localWsId,
    localEnvironmentId: localEnvId,
    mainPath,
  })
  if (rec && deviceId) {
    rec.localDeviceId = String(deviceId).trim()
  }
  return syncId
}

export function buildEnvironmentIdRemapTable(map) {
  const remap = new Map()
  if (!map?.workspaces || typeof map.workspaces !== 'object') return remap

  for (const rec of Object.values(map.workspaces)) {
    if (!rec || typeof rec !== 'object') continue
    const localEnvId = String(rec.localEnvironmentId || '').trim()
    if (!localEnvId) continue

    if (rec.remotes && typeof rec.remotes === 'object') {
      for (const r of Object.values(rec.remotes)) {
        const remoteEnvId = String(r?.remoteEnvironmentId || '').trim()
        if (remoteEnvId && remoteEnvId !== localEnvId) {
          remap.set(remoteEnvId, localEnvId)
        }
      }
    }

    const topRemoteEnvId = String(rec.remoteEnvironmentId || '').trim()
    if (topRemoteEnvId && topRemoteEnvId !== localEnvId && !remap.has(topRemoteEnvId)) {
      remap.set(topRemoteEnvId, localEnvId)
    }
  }

  return remap
}

export function buildWorkspaceIdRemapTable(map) {
  const remoteToLocal = new Map()
  const syncToLocal = new Map()
  const localToSync = new Map()
  if (!map?.workspaces || typeof map.workspaces !== 'object') {
    return { remoteToLocal, syncToLocal, localToSync }
  }

  for (const rec of Object.values(map.workspaces)) {
    if (!rec || typeof rec !== 'object') continue
    const syncId = String(rec.syncId || '').trim()
    const localWsId = String(rec.localWorkspaceId || '').trim()
    if (syncId && localWsId) {
      syncToLocal.set(syncId, localWsId)
      localToSync.set(localWsId, syncId)
    }
    if (!localWsId) continue

    if (rec.remotes && typeof rec.remotes === 'object') {
      for (const r of Object.values(rec.remotes)) {
        const remoteWsId = String(r?.remoteWorkspaceId || '').trim()
        if (remoteWsId) {
          remoteToLocal.set(remoteWsId, localWsId)
        }
      }
    }

    const topRemoteWsId = String(rec.remoteWorkspaceId || '').trim()
    if (topRemoteWsId && !remoteToLocal.has(topRemoteWsId)) {
      remoteToLocal.set(topRemoteWsId, localWsId)
    }
  }

  return { remoteToLocal, syncToLocal, localToSync }
}
