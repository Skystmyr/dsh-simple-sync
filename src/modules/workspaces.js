import fs from 'node:fs/promises'
import fsSync from 'node:fs'
import path from 'node:path'
import { moveToTrash, sha256Buffer } from '../utils.js'
import { autoMapWorkspacePath, encodeSessionCwd, fromPortablePath, toPortablePath } from '../paths.js'
import {
  detectDshRuntimeCapabilities,
  getService,
  readWorkspacesCompat,
  reorderWorkspacesCorrectly,
  writeWorkspacesDiskSafe,
} from '../compat/workspace.js'
import { normalizeResourceList, syncWorkspaceEnvironmentResources } from '../compat/environment.js'
import { remapSessionEnvironmentInFile } from '../compat/session.js'
import { backfillMissingProjCaches, deleteProjCacheEntry, refreshSessionProjCache } from '../compat/projection.js'
import {
  bindWorkspaceIdentity,
  buildEnvironmentIdRemapTable,
  buildWorkspaceIdRemapTable,
  ensureLocalWorkspaceSyncId,
  findIdentityByLocalWorkspaceId,
  findIdentityByRemoteWorkspaceId,
  findIdentityBySyncId,
  loadIdentityMap,
  rebindWorkspaceSyncId,
  saveIdentityMap,
} from './identities.js'

export const WS_PROTOCOL_VERSION = 2

const WS_TOMBSTONE_TTL_MS = 90 * 24 * 60 * 60 * 1000
const WS_TOMBSTONE_MAX_ENTRIES = 200

const PROTOCOL_V2_META = {
  version: 2,
  dshCompatVersion: '0.4',
  pluginVersion: '1.1.0',
  capabilities: {
    workspaceEnvironment: true,
    multiDirectory: true,
    workspaceIdentity: true,
    sessionEnvironment: true,
    scheduleV3: true,
  },
}

// ---- Shared low-level helpers ----------------------------------------------

export function isBackgroundSessionId(sessionId) {
  const s = String(sessionId || '').toLowerCase()
  return (
    s.startsWith('mnemon-task-') ||
    s.startsWith('mnemon-review-') ||
    s.startsWith('mnemon-run-') ||
    s.startsWith('session-mnemon-task-') ||
    s.startsWith('session-mnemon-review-') ||
    s.startsWith('session-mnemon-run-')
  )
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

function formatErrorReason(val) {
  if (val == null) return 'unknown error'
  if (typeof val === 'string') return val
  if (val instanceof Error) return val.message || String(val)
  if (typeof val === 'object') {
    if (typeof val.message === 'string' && val.message) {
      return val.code ? `[${val.code}] ${val.message}` : val.message
    }
    if (val.error !== undefined) return formatErrorReason(val.error)
    try {
      return JSON.stringify(val)
    } catch {
      return String(val)
    }
  }
  return String(val)
}

function parseTimestampMs(val) {
  if (typeof val === 'number' && Number.isFinite(val) && val > 0) return Math.round(val)
  if (typeof val === 'string' && val.trim()) {
    const ms = Date.parse(val)
    if (Number.isFinite(ms) && ms > 0) return Math.round(ms)
  }
  return 0
}

function dedupeStrings(arr) {
  const out = []
  const seen = new Set()
  for (const v of Array.isArray(arr) ? arr : []) {
    const s = String(v || '').trim()
    if (!s || seen.has(s)) continue
    seen.add(s)
    out.push(s)
  }
  return out
}

function normWsPathKey(p) {
  return String(p || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
}

function makeNormCmp(env) {
  const isWin = (env?.platform || process.platform) === 'win32'
  return (p) => {
    const s = String(p || '').replace(/\\/g, '/').replace(/\/+$/, '')
    return isWin ? s.toLowerCase() : s
  }
}

function canAutoCreateDirectory(localPath, env = {}) {
  const raw = String(localPath || '').trim()
  if (!raw) return { ok: false, reason: 'empty-path' }
  if (/\$\{[A-Z0-9_]+\}/.test(raw)) return { ok: false, reason: 'unexpanded-var' }
  const isWin = (env?.platform || process.platform) === 'win32'
  if (isWin) {
    if (!/^[A-Za-z]:[\\/]/.test(raw)) {
      return { ok: false, reason: 'not-absolute-win' }
    }
    const trimmed = raw.replace(/[\\/]+$/, '')
    if (trimmed.length <= 2) {
      return { ok: false, reason: 'drive-root' }
    }
    const driveRoot = `${raw[0].toUpperCase()}:\\`
    if (!fsSync.existsSync(driveRoot)) {
      return { ok: false, reason: 'missing-drive', driveRoot }
    }
    return { ok: true }
  }
  if (!raw.startsWith('/') || raw === '/') {
    return { ok: false, reason: 'not-absolute-posix' }
  }
  return { ok: true }
}

function sessionExistsOnDiskSync(env, sessionId) {
  const sessionsRoot = path.join(env.dshHome, 'sessions')
  try {
    const wsDirs = fsSync.readdirSync(sessionsRoot, { withFileTypes: true })
    for (const d of wsDirs) {
      if (!d.isDirectory()) continue
      if (fsSync.existsSync(path.join(sessionsRoot, d.name, sessionId))) return true
    }
  } catch {
    // Ignore
  }
  return false
}

function makeTombstoneKey(syncId, portablePath, fallbackKey = '') {
  const sid = String(syncId || '').trim()
  const pKey = normWsPathKey(portablePath)
  if (pKey && sid) return `${pKey}#${sid}`
  if (sid) return sid
  if (pKey) return pKey
  return normWsPathKey(fallbackKey)
}

function shouldTripWorkspaceDeletionBreaker(deleteCount, totalCount, bypassCircuitBreaker = false) {
  if (bypassCircuitBreaker) return false
  if (deleteCount >= 3) return true
  if (deleteCount >= 2 && totalCount >= 2 && deleteCount / totalCount >= 0.5) return true
  return false
}

function normalizePortableResources(rawResources, fallbackPortablePath = '') {
  const out = []
  const seen = new Set()
  const list = Array.isArray(rawResources) ? rawResources : []
  for (const r of list) {
    if (!r || typeof r !== 'object') continue
    const kind = String(r.kind || 'dir').trim() || 'dir'
    const portablePath = String(r.portablePath || '').trim()
    if (!portablePath) continue
    const key = `${kind}:${normWsPathKey(portablePath)}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ kind, portablePath })
  }
  if (out.length === 0 && fallbackPortablePath) {
    out.push({ kind: 'dir', portablePath: String(fallbackPortablePath).trim() })
  }
  return out
}

function normalizeWorkspaceEnvironment(rawEnv, fallbackPortablePath = '') {
  if (!rawEnv || typeof rawEnv !== 'object') {
    return {
      id: null,
      resources: normalizePortableResources([], fallbackPortablePath),
    }
  }
  const id = rawEnv.id ? String(rawEnv.id).trim() : null
  const resources = normalizePortableResources(rawEnv.resources, fallbackPortablePath)
  return {
    id: id || null,
    resources,
  }
}

function hasRichEnvironment(envObj) {
  if (!envObj || typeof envObj !== 'object') return false
  if (envObj.id) return true
  if (Array.isArray(envObj.resources) && envObj.resources.length > 1) return true
  return false
}

function mergeWorkspaceEnvironments(existingEnv, incomingEnv, { preferIncoming = false, isLocalOnlyEdit = false } = {}) {
  const cur = normalizeWorkspaceEnvironment(existingEnv)
  const inc = normalizeWorkspaceEnvironment(incomingEnv)

  const curRich = hasRichEnvironment(existingEnv)
  const incRich = hasRichEnvironment(incomingEnv)

  // Never let a v1 / DSH 0.3 entry strip a DSH 0.4 environment id or extra resources!
  if (curRich && !incRich) {
    return cur
  }
  if (incRich && !curRich) {
    return inc
  }

  const mergedId = preferIncoming ? inc.id || cur.id || null : cur.id || inc.id || null

  // If both are rich DSH 0.4 environments on a local-only edit, local (existing) resources win
  if (isLocalOnlyEdit && !preferIncoming) {
    return {
      id: mergedId,
      resources: cur.resources.length > 0 ? cur.resources : inc.resources,
    }
  }

  // On conflict or when merging incoming as primary: union resources preserving primary order
  const primaryRes = preferIncoming ? inc.resources : cur.resources
  const secondaryRes = preferIncoming ? cur.resources : inc.resources
  const mergedResources = normalizePortableResources([...primaryRes, ...secondaryRes])

  return {
    id: mergedId,
    resources: mergedResources,
  }
}

function countByPortablePath(workspaces = []) {
  const counts = new Map()
  for (const ws of Array.isArray(workspaces) ? workspaces : []) {
    const pKey = normWsPathKey(ws?.portablePath)
    if (!pKey) continue
    counts.set(pKey, (counts.get(pKey) || 0) + 1)
  }
  return counts
}

function findMatchingTombstoneKey(ws, tombMap, { pathCounts = null } = {}) {
  if (!ws || !tombMap || typeof tombMap !== 'object') return null
  const wsSyncId = String(ws.syncId || '').trim()
  const wsId = String(ws.id || '').trim()
  const pKey = normWsPathKey(ws.portablePath)

  // 1) Match by syncId first
  if (wsSyncId) {
    for (const [k, t] of Object.entries(tombMap)) {
      if (t && t.syncId && t.syncId === wsSyncId) return k
    }
  }

  // 2) Match by workspace id when there is no conflicting syncId
  if (wsId) {
    for (const [k, t] of Object.entries(tombMap)) {
      if (!t || !t.id || t.id !== wsId) continue
      if (wsSyncId && t.syncId && wsSyncId !== t.syncId) continue
      return k
    }
  }

  // 3) Match by portablePath ONLY when unambiguous and no conflicting syncId
  if (pKey && (!pathCounts || (pathCounts.get(pKey) || 0) <= 1)) {
    if (tombMap[pKey]) {
      const t = tombMap[pKey]
      if (!(wsSyncId && t.syncId && wsSyncId !== t.syncId)) return pKey
    }
    for (const [k, t] of Object.entries(tombMap)) {
      if (!t) continue
      if (wsSyncId && t.syncId && wsSyncId !== t.syncId) continue
      if (normWsPathKey(t.portablePath) === pKey) return k
    }
  }

  return null
}

// ---- Public Normalization & Known-Workspaces Helpers -----------------------

export function normalizeDeletedWorkspacesMap(raw, nowMs = Date.now()) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const deduped = new Map()

  for (const [k, v] of Object.entries(raw)) {
    if (!v || typeof v !== 'object') continue
    const syncId = String(v.syncId || '').trim()
    const rawKeyPath = k.includes('#sync-ws-') ? k.slice(0, k.indexOf('#sync-ws-')) : k
    const portablePath = String(v.portablePath || (rawKeyPath.startsWith('sync-ws-') ? '' : rawKeyPath) || '').trim()
    const key = makeTombstoneKey(syncId, portablePath, k)
    if (!key) continue
    const deletedAtMs = parseTimestampMs(v.deletedAtMs)
    if (deletedAtMs <= 0) continue
    if (nowMs - deletedAtMs > WS_TOMBSTONE_TTL_MS) continue

    const entry = {
      ...(syncId ? { syncId } : {}),
      id: String(v.id || ''),
      portablePath: portablePath || normWsPathKey(rawKeyPath),
      title: String(v.title || ''),
      deletedAtMs,
      deletedBy: String(v.deletedBy || ''),
    }

    const prev = deduped.get(key)
    if (!prev || entry.deletedAtMs > prev.deletedAtMs) {
      deduped.set(key, entry)
    }
  }

  const entries = Array.from(deduped.entries())
  entries.sort((a, b) => b[1].deletedAtMs - a[1].deletedAtMs || a[0].localeCompare(b[0]))
  const kept = entries.slice(0, WS_TOMBSTONE_MAX_ENTRIES)
  kept.sort((a, b) => a[0].localeCompare(b[0]))

  const out = {}
  for (const [k, v] of kept) {
    out[k] = v
  }
  return out
}

export function buildKnownWorkspacesMap(workspaces = [], env = {}, cfg = {}) {
  const out = {}
  for (const ws of Array.isArray(workspaces) ? workspaces : []) {
    if (!ws || typeof ws !== 'object') continue
    const portablePath = ws.portablePath || (ws.path ? toPortablePath(ws.path, env, cfg?.pathMappings) : '')
    const syncId = String(ws.syncId || '').trim()
    const pKey = normWsPathKey(portablePath)
    const key = syncId || pKey || (ws.id ? `id:${ws.id}` : '')
    if (!key) continue
    out[key] = {
      ...(syncId ? { syncId } : {}),
      id: String(ws.id || ''),
      portablePath,
      title: String(ws.title || ''),
      createdAtMs: parseTimestampMs(ws.createdAtMs || ws.createdAt),
    }
  }
  return out
}

// ---- Collect Local Workspaces (Protocol v2) --------------------------------

export async function collectWorkspacesPayload(env, ctx, cfg, options = {}) {
  const data = await readWorkspacesCompat(env, ctx)
  const warnings = [...(Array.isArray(data?.warnings) ? data.warnings : [])]
  const wsStat = data?.wsJsonPath ? await statSafe(data.wsJsonPath) : null
  const baselineEntry = options?.baseline?.entries?.['meta/workspaces.json'] || null
  const prevKnown = options?.knownWorkspaces !== undefined
    ? options.knownWorkspaces
    : (baselineEntry?.knownWorkspaces ?? null)
  const prevDeleted = normalizeDeletedWorkspacesMap(
    options?.deletedWorkspaces !== undefined
      ? options.deletedWorkspaces
      : (baselineEntry?.deletedWorkspaces ?? null),
  )

  const identityMap = options?.identityMap || (await loadIdentityMap(env))
  const identityBeforeJson = JSON.stringify(identityMap)

  const complete = Boolean(data?.ok && data?.complete)
  const rawList = Array.isArray(data?.workspaces) ? data.workspaces : []

  const workspaces = rawList.map((ws) => {
    const syncId = ensureLocalWorkspaceSyncId(identityMap, ws, {
      deviceId: cfg?.deviceId || '',
      prevKnown,
    })
    const portablePath = toPortablePath(ws.path, env, cfg?.pathMappings)
    const normRes = normalizeResourceList(
      Array.isArray(ws.resources) && ws.resources.length > 0
        ? ws.resources
        : ws.path
          ? [{ kind: 'dir', path: ws.path }]
          : [],
    )
    const portableResources = []
    for (const r of normRes) {
      const rp = toPortablePath(r.path, env, cfg?.pathMappings)
      if (!rp) continue
      portableResources.push({ kind: r.kind || 'dir', portablePath: rp })
    }
    const entry = {
      syncId,
      id: ws.id,
      title: ws.title || '',
      portablePath,
      environment: {
        id: ws.defaultEnvironmentId || null,
        resources: portableResources.length > 0
          ? portableResources
          : portablePath
            ? [{ kind: 'dir', portablePath }]
            : [],
      },
      sessionIds: Array.isArray(ws.sessionIds) ? ws.sessionIds : [],
    }
    const createdAtMs = parseTimestampMs(ws.createdAt)
    if (createdAtMs > 0) entry.createdAtMs = createdAtMs
    return entry
  })

  if (env?.dataRoot && !options?.dryRun && JSON.stringify(identityMap) !== identityBeforeJson) {
    await saveIdentityMap(env, identityMap).catch(() => {})
  }

  // Layer 1-4 Deletion Protection
  const deletedWorkspaces = { ...prevDeleted }
  const currentBySyncId = new Map()
  const currentById = new Map()
  const currentByPathKey = new Map()
  for (const ws of workspaces) {
    if (ws.syncId) currentBySyncId.set(ws.syncId, ws)
    if (ws.id) currentById.set(ws.id, ws)
    const pKey = normWsPathKey(ws.portablePath)
    if (pKey) {
      const list = currentByPathKey.get(pKey) || []
      list.push(ws)
      currentByPathKey.set(pKey, list)
    }
  }

  // Clear older tombstones if a workspace was re-created locally (newer createdAtMs)
  for (const [tKey, tomb] of Object.entries(deletedWorkspaces)) {
    let recreated = false
    if (tomb.syncId && currentBySyncId.has(tomb.syncId)) {
      const cur = currentBySyncId.get(tomb.syncId)
      if ((cur.createdAtMs || 0) > tomb.deletedAtMs) recreated = true
    }
    if (!recreated && tomb.id && currentById.has(tomb.id)) {
      const cur = currentById.get(tomb.id)
      if ((!tomb.syncId || !cur.syncId || cur.syncId === tomb.syncId) && (cur.createdAtMs || 0) > tomb.deletedAtMs) {
        recreated = true
      }
    }
    if (!recreated) {
      const pKey = normWsPathKey(tomb.portablePath)
      const samePathList = pKey ? currentByPathKey.get(pKey) || [] : []
      // Only clear by portablePath when unambiguous (single active workspace at this path recreated after deletion)
      if (samePathList.length === 1 && (samePathList[0].createdAtMs || 0) > tomb.deletedAtMs) {
        recreated = true
      }
    }
    if (recreated) {
      delete deletedWorkspaces[tKey]
    }
  }

  if (!complete) {
    // Layer 1: incomplete read -> NEVER emit new workspace deletion tombstones
    if (data?.wsJson || (prevKnown && Object.keys(prevKnown).length > 0)) {
      warnings.push('工作区读取不完整，已暂停生成工作区删除标记以防止误删')
    }
  } else if (
    cfg?.syncWorkspaceDeletions !== false &&
    prevKnown &&
    typeof prevKnown === 'object' &&
    Object.keys(prevKnown).length > 0
  ) {
    // Layer 2 (Identity) + Layer 3 (Migration) + Layer 4 (Circuit Breaker)
    const nowMs = Date.now()
    const prevEntries = Object.entries(prevKnown).filter(([, v]) => v && typeof v === 'object')
    const totalKnown = prevEntries.length
    const candidateNewDeletions = []

    for (const [rawKey, prev] of prevEntries) {
      const prevSyncId = String(prev.syncId || (rawKey.startsWith('sync-ws-') ? rawKey : '')).trim()
      const prevId = String(prev.id || '').trim()
      const prevPortablePath = String(
        prev.portablePath || (rawKey.startsWith('sync-ws-') ? '' : rawKey),
      ).trim()
      const prevPKey = normWsPathKey(prevPortablePath)

      // Layer 2: Same syncId or same id means workspace still exists (even if moved to a new directory!)
      let stillExists = false
      if (prevSyncId && currentBySyncId.has(prevSyncId)) {
        stillExists = true
      } else if (prevId && currentById.has(prevId)) {
        stillExists = true
      } else if (!prevSyncId && prevPKey && currentByPathKey.has(prevPKey)) {
        // Layer 3: Migration from v1 knownWorkspaces without syncId
        stillExists = true
      }

      if (stillExists) continue

      const tombKey = makeTombstoneKey(prevSyncId, prevPortablePath, rawKey)
      if (!tombKey) continue

      // Check if already tombstoned (by exact key or by syncId/id)
      const alreadyTombstoned =
        Boolean(deletedWorkspaces[tombKey]) ||
        (prevSyncId && Object.values(deletedWorkspaces).some((t) => t.syncId === prevSyncId)) ||
        (!prevSyncId && prevPKey && Boolean(deletedWorkspaces[prevPKey]))
      if (alreadyTombstoned) continue

      const deletedAtMs = Math.max(nowMs, (parseTimestampMs(prev.createdAtMs) || 0) + 1)
      candidateNewDeletions.push({
        key: tombKey,
        record: {
          ...(prevSyncId ? { syncId: prevSyncId } : {}),
          id: prevId,
          portablePath: prevPortablePath || prevPKey,
          title: String(prev.title || ''),
          deletedAtMs,
          deletedBy: String(cfg?.deviceName || ''),
        },
      })
    }

    // Layer 4: Workspace deletion circuit breaker
    if (
      shouldTripWorkspaceDeletionBreaker(
        candidateNewDeletions.length,
        totalKnown,
        Boolean(options?.bypassCircuitBreaker),
      )
    ) {
      warnings.push(
        `工作区删除熔断（workspace-deletion-breaker）：检测到本地一次性缺失 ${candidateNewDeletions.length}/${totalKnown} 个已知工作区，已暂停生成批量工作区删除标记以防误删；请确认工作区列表正常后再同步，或使用解除熔断选项继续`,
      )
    } else {
      for (const cand of candidateNewDeletions) {
        deletedWorkspaces[cand.key] = cand.record
      }
    }
  }

  const normalizedDeleted = normalizeDeletedWorkspacesMap(deletedWorkspaces)
  if (workspaces.length === 0 && !data?.wsJson && Object.keys(normalizedDeleted).length === 0 && complete) {
    return null
  }

  const currentKnown = buildKnownWorkspacesMap(workspaces, env, cfg)
  const knownWorkspaces = complete
    ? currentKnown
    : { ...(prevKnown && typeof prevKnown === 'object' ? prevKnown : {}), ...currentKnown }

  if (!data?.ok && workspaces.length === 0) {
    return {
      payload: null,
      item: null,
      mtimeMs: wsStat?.mtimeMs || Date.now(),
      knownWorkspaces,
      deletedWorkspaces: normalizedDeleted,
      warnings,
      complete: false,
      identityMap,
    }
  }

  const payload = {
    schemaVersion: WS_PROTOCOL_VERSION,
    protocol: PROTOCOL_V2_META,
    defaultWorkspaceId: data?.defaultWorkspaceId ?? null,
    workspaceIds: Array.isArray(data?.workspaceIds) ? data.workspaceIds : workspaces.map((w) => w.id).filter(Boolean),
    archivedSessionIds: Array.isArray(data?.archivedSessionIds) ? data.archivedSessionIds : [],
    pinnedSessionIds: Array.isArray(data?.pinnedSessionIds) ? data.pinnedSessionIds : [],
    workspaces,
    ...(Object.keys(normalizedDeleted).length > 0 ? { deletedWorkspaces: normalizedDeleted } : {}),
  }

  const mtimeMs = wsStat?.mtimeMs || Date.now()
  const item = makeJsonItem('meta/workspaces.json', payload, mtimeMs)
  return {
    payload,
    item,
    mtimeMs,
    knownWorkspaces,
    deletedWorkspaces: normalizedDeleted,
    warnings,
    complete,
    identityMap,
  }
}

// ---- Split-Twin Detection & Consolidation Helpers --------------------------

function toDeletedSessionIdSet(deletedSessionIds) {
  const out = new Set()
  if (!deletedSessionIds) return out
  const iter = deletedSessionIds instanceof Set || Array.isArray(deletedSessionIds) ? deletedSessionIds : []
  for (const sid of iter) {
    const clean = String(sid || '').trim()
    if (clean) out.add(clean)
  }
  return out
}

function getWorkspaceSyncIds(ws) {
  if (!ws || typeof ws !== 'object') return []
  const out = []
  const seen = new Set()
  const primary = String(ws.syncId || '').trim()
  if (primary) {
    seen.add(primary)
    out.push(primary)
  }
  if (Array.isArray(ws.syncIdAliases)) {
    for (const alias of ws.syncIdAliases) {
      const s = String(alias || '').trim()
      if (!s || seen.has(s)) continue
      seen.add(s)
      out.push(s)
    }
  }
  return out
}

function chooseCanonicalSyncId(aSyncId, bSyncId) {
  const a = String(aSyncId || '').trim()
  const b = String(bSyncId || '').trim()
  if (!a) return b
  if (!b) return a
  return a <= b ? a : b
}

function mergeSyncIdAliases(existing, incoming, canonicalSyncId) {
  const canonical = String(canonicalSyncId || '').trim()
  const all = dedupeStrings([...getWorkspaceSyncIds(existing), ...getWorkspaceSyncIds(incoming)])
    .filter((sid) => sid && sid !== canonical)
    .sort((a, b) => a.localeCompare(b))
  return all
}

function hasSharedNonBackgroundSession(listA, listB) {
  if (!Array.isArray(listA) || !Array.isArray(listB) || listA.length === 0 || listB.length === 0) {
    return false
  }
  const setA = new Set()
  for (const sid of listA) {
    const s = String(sid || '').trim()
    if (s && !isBackgroundSessionId(s)) setA.add(s)
  }
  if (setA.size === 0) return false
  for (const sid of listB) {
    const s = String(sid || '').trim()
    if (s && !isBackgroundSessionId(s) && setA.has(s)) return true
  }
  return false
}

/**
 * Determine whether two workspace entries sharing the same directory are
 * split twins of the SAME logical workspace (e.g. two devices independently
 * generated distinct syncIds during v1->v2 migration) rather than two
 * intentionally separate same-directory workspaces.
 */
export function areSplitTwinWorkspaces(a, b) {
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false
  const pA = normWsPathKey(a.portablePath)
  const pB = normWsPathKey(b.portablePath)
  if (!pA || !pB || pA !== pB) return false

  // 1) Overlapping syncId / syncIdAliases
  const sidsA = getWorkspaceSyncIds(a)
  const sidsB = getWorkspaceSyncIds(b)
  if (sidsA.length > 0 && sidsB.length > 0) {
    const setA = new Set(sidsA)
    if (sidsB.some((s) => setA.has(s))) return true
  }

  // 2) Same DSH workspace UUID at the same directory -> impossible for two distinct workspaces
  const idA = String(a.id || '').trim()
  const idB = String(b.id || '').trim()
  if (idA && idB && idA === idB) return true

  // 3) Same title (or missing on one side) PLUS strong lineage proof:
  //    - at least one shared non-background sessionId (a session belongs to at most one workspace in DSH), OR
  //    - identical millisecond createdAtMs (> 0)
  const titleA = String(a.title || '').trim().toLowerCase()
  const titleB = String(b.title || '').trim().toLowerCase()
  const titlesCompatible = !titleA || !titleB || titleA === titleB
  if (!titlesCompatible) return false

  if (hasSharedNonBackgroundSession(a.sessionIds, b.sessionIds)) return true

  const createdA = parseTimestampMs(a.createdAtMs || a.createdAt)
  const createdB = parseTimestampMs(b.createdAtMs || b.createdAt)
  if (createdA > 0 && createdB > 0 && createdA === createdB) return true

  return false
}

function consolidateSplitTwinWorkspaces(rawList = []) {
  const out = []
  for (const raw of Array.isArray(rawList) ? rawList : []) {
    if (!raw || typeof raw !== 'object') continue
    const incomingEnv = raw.environment ? normalizeWorkspaceEnvironment(raw.environment, raw.portablePath) : null
    const incomingSyncId = String(raw.syncId || '').trim()
    const incomingCreatedMs = parseTimestampMs(raw.createdAtMs || raw.createdAt)
    const incomingRemoteRef = {
      remoteWorkspaceId: String(raw.id || '').trim(),
      remoteEnvironmentId: String(raw.environment?.id || '').trim(),
    }

    const existing = out.find((cand) => areSplitTwinWorkspaces(raw, cand))
    if (!existing) {
      const aliases = mergeSyncIdAliases(null, raw, incomingSyncId)
      const entry = {
        ...(incomingSyncId ? { syncId: incomingSyncId } : {}),
        ...(aliases.length > 0 ? { syncIdAliases: aliases } : {}),
        id: raw.id || '',
        title: raw.title || '',
        portablePath: raw.portablePath || '',
        ...(incomingEnv ? { environment: incomingEnv } : {}),
        sessionIds: dedupeStrings(raw.sessionIds),
        ...(incomingCreatedMs > 0 ? { createdAtMs: incomingCreatedMs } : {}),
        _absorbedRemotes:
          incomingRemoteRef.remoteWorkspaceId || incomingRemoteRef.remoteEnvironmentId
            ? [incomingRemoteRef]
            : [],
      }
      out.push(entry)
      continue
    }

    const canonical = chooseCanonicalSyncId(existing.syncId, incomingSyncId)
    const aliases = mergeSyncIdAliases(existing, raw, canonical)
    if (canonical) existing.syncId = canonical
    if (aliases.length > 0) existing.syncIdAliases = aliases
    else delete existing.syncIdAliases

    if (!existing.id && raw.id) existing.id = raw.id
    if (!existing.title && raw.title) existing.title = raw.title
    if (!existing.portablePath && raw.portablePath) existing.portablePath = raw.portablePath
    if (existing.environment || incomingEnv) {
      existing.environment = mergeWorkspaceEnvironments(existing.environment, incomingEnv, {
        preferIncoming: false,
        isLocalOnlyEdit: false,
      })
    }
    const prevCreatedMs = parseTimestampMs(existing.createdAtMs)
    const bestCreatedMs = Math.max(prevCreatedMs, incomingCreatedMs)
    if (bestCreatedMs > 0) existing.createdAtMs = bestCreatedMs
    existing.sessionIds = dedupeStrings([...existing.sessionIds, ...dedupeStrings(raw.sessionIds)])
    if (incomingRemoteRef.remoteWorkspaceId || incomingRemoteRef.remoteEnvironmentId) {
      existing._absorbedRemotes.push(incomingRemoteRef)
    }
  }
  return out
}

// ---- Structural Merge (v1 & v2 compatible, Identity-first) -----------------

export function mergeWorkspacesPayloads(localPayload, remotePayload, options = {}) {
  const {
    reason = 'conflict',
    localMtimeMs = 0,
    remoteMtimeMs = 0,
    env = {},
    pathMappings = {},
    syncWorkspaceDeletions = true,
    deletedSessionIds = null,
  } = options

  const localObj = localPayload && typeof localPayload === 'object' ? localPayload : null
  const remoteObj = remotePayload && typeof remotePayload === 'object' ? remotePayload : null
  if (!localObj && !remoteObj) return null
  if (!remoteObj) return localObj
  if (!localObj) return remoteObj

  const deletedSessionSet = toDeletedSessionIdSet(deletedSessionIds)
  const isLocalOnlyEdit = reason === 'local-modified'
  const localWsList = Array.isArray(localObj.workspaces) ? localObj.workspaces : []
  const remoteWsList = Array.isArray(remoteObj.workspaces) ? remoteObj.workspaces : []

  // Merge workspace deletion tombstones (keep newest deletedAtMs per tombstone key)
  const mergedDeleted = normalizeDeletedWorkspacesMap(remoteObj.deletedWorkspaces)
  const localDeleted = normalizeDeletedWorkspacesMap(localObj.deletedWorkspaces)
  for (const [k, tomb] of Object.entries(localDeleted)) {
    if (!mergedDeleted[k] || tomb.deletedAtMs > mergedDeleted[k].deletedAtMs) {
      mergedDeleted[k] = tomb
    }
  }

  const localPathCounts = countByPortablePath(localWsList)
  const remotePathCounts = countByPortablePath(remoteWsList)

  const mergedWorkspaces = []
  const bySyncId = new Map()
  const byId = new Map()
  const byPathKeyList = new Map()

  const indexSyncIdsForEntry = (entry) => {
    for (const sid of getWorkspaceSyncIds(entry)) {
      bySyncId.set(sid, entry)
    }
  }

  const registerEntry = (entry) => {
    mergedWorkspaces.push(entry)
    indexSyncIdsForEntry(entry)
    if (entry.id) {
      const idList = byId.get(entry.id) || []
      idList.push(entry)
      byId.set(entry.id, idList)
    }
    const pKey = normWsPathKey(entry.portablePath)
    if (pKey) {
      const pList = byPathKeyList.get(pKey) || []
      pList.push(entry)
      byPathKeyList.set(pKey, pList)
    }
  }

  const findExistingMatch = (ws, { allowCrossSidePathMatch = true, originSide = '' } = {}) => {
    const wsSyncIds = getWorkspaceSyncIds(ws)
    const wsSyncId = String(ws.syncId || '').trim()
    const wsId = String(ws.id || '').trim()
    const pKey = normWsPathKey(ws.portablePath)

    // 1) Same syncId or known alias (highest priority)
    for (const sid of wsSyncIds) {
      if (bySyncId.has(sid)) {
        return bySyncId.get(sid)
      }
    }

    // 2) Same id (allow when no conflicting syncId OR proven split twin at same path)
    if (wsId && byId.has(wsId)) {
      const candidates = byId.get(wsId)
      for (const cand of candidates) {
        if (wsSyncId && cand.syncId && wsSyncId !== cand.syncId && !areSplitTwinWorkspaces(ws, cand)) {
          continue
        }
        return cand
      }
    }

    // 2.5) Proven split-twin workspace at the same directory (same id, shared session lineage, or identical createdAtMs)
    if (pKey) {
      const pathCands = byPathKeyList.get(pKey) || []
      for (const cand of pathCands) {
        if (areSplitTwinWorkspaces(ws, cand)) {
          return cand
        }
      }
    }

    // 3) Same portablePath ONLY for unambiguous v1<->v2 / v1<->v1 migration match:
    //    - across different sides (never collapse two entries from the same list)
    //    - at least one side lacks syncId AND no conflicting syncId
    //    - portablePath appears at most once in localWsList AND at most once in remoteWsList
    if (
      allowCrossSidePathMatch &&
      pKey &&
      (localPathCounts.get(pKey) || 0) <= 1 &&
      (remotePathCounts.get(pKey) || 0) <= 1
    ) {
      const candidates = byPathKeyList.get(pKey) || []
      for (const cand of candidates) {
        if (originSide && cand._originSide === originSide) continue
        if (wsSyncId && cand.syncId) continue // both have distinct syncIds -> keep separate!
        return cand
      }
    }

    return null
  }

  const addOrMergeWs = (ws, { preferIncoming = false, allowCrossSidePathMatch = true, originSide = '' } = {}) => {
    if (!ws || typeof ws !== 'object') return null
    const existing = findExistingMatch(ws, { allowCrossSidePathMatch, originSide })
    const incomingSyncId = String(ws.syncId || '').trim()
    const incomingIds = dedupeStrings(ws.sessionIds)
    const incomingCreatedMs = parseTimestampMs(ws.createdAtMs || ws.createdAt)
    const incomingEnv = ws.environment ? normalizeWorkspaceEnvironment(ws.environment, ws.portablePath) : null

    if (!existing) {
      const initAliases = mergeSyncIdAliases(null, ws, incomingSyncId)
      const entry = {
        ...(incomingSyncId ? { syncId: incomingSyncId } : {}),
        ...(initAliases.length > 0 ? { syncIdAliases: initAliases } : {}),
        id: ws.id || '',
        title: ws.title || '',
        portablePath: ws.portablePath || '',
        ...(incomingEnv ? { environment: incomingEnv } : {}),
        sessionIds: incomingIds,
        ...(incomingCreatedMs > 0 ? { createdAtMs: incomingCreatedMs } : {}),
        _originSide: originSide,
      }
      registerEntry(entry)
      return entry
    }

    if (preferIncoming) {
      if (ws.title) existing.title = ws.title
      if (ws.portablePath) existing.portablePath = ws.portablePath
    } else {
      if (!existing.title && ws.title) existing.title = ws.title
      if (!existing.portablePath && ws.portablePath) existing.portablePath = ws.portablePath
    }

    // Converge syncId deterministically when split twins merge, preserving absorbed syncId(s) in syncIdAliases
    const canonicalSyncId = chooseCanonicalSyncId(existing.syncId, incomingSyncId)
    const mergedAliases = mergeSyncIdAliases(existing, ws, canonicalSyncId)
    if (canonicalSyncId) {
      existing.syncId = canonicalSyncId
    }
    if (mergedAliases.length > 0) {
      existing.syncIdAliases = mergedAliases
    } else {
      delete existing.syncIdAliases
    }
    indexSyncIdsForEntry(existing)

    if (!existing.id && ws.id) {
      existing.id = ws.id
      const idList = byId.get(existing.id) || []
      idList.push(existing)
      byId.set(existing.id, idList)
    }

    if (existing.environment || incomingEnv) {
      existing.environment = mergeWorkspaceEnvironments(existing.environment, incomingEnv, {
        preferIncoming,
        isLocalOnlyEdit,
      })
    }

    const prevCreatedMs = parseTimestampMs(existing.createdAtMs)
    const bestCreatedMs = Math.max(prevCreatedMs, incomingCreatedMs)
    if (bestCreatedMs > 0) existing.createdAtMs = bestCreatedMs
    existing.sessionIds = dedupeStrings([...existing.sessionIds, ...incomingIds])
    return existing
  }

  if (isLocalOnlyEdit) {
    for (const lws of localWsList) {
      addOrMergeWs(lws, { preferIncoming: true, allowCrossSidePathMatch: false, originSide: 'local' })
    }

    const localForAutoMap = localWsList.map((w) => ({
      id: w.id,
      title: w.title,
      path: fromPortablePath(w.portablePath || '', env, pathMappings),
    }))

    for (const rws of remoteWsList) {
      if (syncWorkspaceDeletions && Object.keys(mergedDeleted).length > 0) {
        const tombKey = findMatchingTombstoneKey(rws, mergedDeleted, { pathCounts: remotePathCounts })
        if (tombKey) {
          const rCreated = parseTimestampMs(rws.createdAtMs || rws.createdAt)
          if (rCreated <= mergedDeleted[tombKey].deletedAtMs) {
            continue
          }
        }
      }

      const matchedLocally = findExistingMatch(rws, { allowCrossSidePathMatch: true, originSide: 'remote' })
      if (matchedLocally) {
        addOrMergeWs(rws, { preferIncoming: false, allowCrossSidePathMatch: true, originSide: 'remote' })
        continue
      }

      const mapped = autoMapWorkspacePath(rws.portablePath, rws.title, env, localForAutoMap, pathMappings)
      if (mapped.status === 'unmapped' || mapped.status === 'ambiguous') {
        addOrMergeWs(rws, { preferIncoming: false, allowCrossSidePathMatch: false, originSide: 'remote' })
        continue
      }

      // Preserve a remote same-directory sibling workspace (distinct syncId at a path also held locally)
      // that was skipped locally due to DSH same-dir conflict rather than explicitly deleted
      const rKey = normWsPathKey(rws.portablePath)
      if (rws.syncId && rKey && (localPathCounts.get(rKey) || 0) > 0) {
        addOrMergeWs(rws, { preferIncoming: false, allowCrossSidePathMatch: false, originSide: 'remote' })
      }
    }
  } else {
    const remoteNewer = Number(remoteMtimeMs) > Number(localMtimeMs)
    const primary = remoteNewer ? remoteWsList : localWsList
    const primarySide = remoteNewer ? 'remote' : 'local'
    const secondary = remoteNewer ? localWsList : remoteWsList
    const secondarySide = remoteNewer ? 'local' : 'remote'

    for (const ws of primary) {
      addOrMergeWs(ws, { preferIncoming: true, allowCrossSidePathMatch: false, originSide: primarySide })
    }
    for (const ws of secondary) {
      addOrMergeWs(ws, { preferIncoming: false, allowCrossSidePathMatch: true, originSide: secondarySide })
    }
  }

  // Strip internal _originSide markers and prune confirmed-deleted session references
  for (const ws of mergedWorkspaces) {
    delete ws._originSide
    if (Array.isArray(ws.syncIdAliases) && ws.syncIdAliases.length === 0) {
      delete ws.syncIdAliases
    }
    if (deletedSessionSet.size > 0 && Array.isArray(ws.sessionIds) && ws.sessionIds.length > 0) {
      ws.sessionIds = ws.sessionIds.filter((sid) => !deletedSessionSet.has(sid))
    }
  }

  // Resolve tombstones against alive workspaces
  let finalWorkspaces = mergedWorkspaces
  if (syncWorkspaceDeletions && Object.keys(mergedDeleted).length > 0) {
    const mergedPathCounts = countByPortablePath(mergedWorkspaces)
    finalWorkspaces = mergedWorkspaces.filter((ws) => {
      const tombKey = findMatchingTombstoneKey(ws, mergedDeleted, { pathCounts: mergedPathCounts })
      if (!tombKey) return true
      const tomb = mergedDeleted[tombKey]
      const wsCreated = parseTimestampMs(ws.createdAtMs || ws.createdAt)
      if (wsCreated > tomb.deletedAtMs) {
        delete mergedDeleted[tombKey]
        return true
      }
      return false
    })
  }

  // Merge archivedSessionIds
  let mergedArchived
  if (isLocalOnlyEdit) {
    const localArch = dedupeStrings(localObj.archivedSessionIds)
    const localArchSet = new Set(localArch)
    const localSessionSet = new Set()
    for (const lws of localWsList) {
      for (const sid of Array.isArray(lws.sessionIds) ? lws.sessionIds : []) {
        localSessionSet.add(String(sid))
      }
    }
    const preservedRemoteArch = []
    for (const sid of dedupeStrings(remoteObj.archivedSessionIds)) {
      if (localArchSet.has(sid)) continue
      if (isBackgroundSessionId(sid) || !localSessionSet.has(sid)) {
        preservedRemoteArch.push(sid)
      }
    }
    mergedArchived = dedupeStrings([...localArch, ...preservedRemoteArch])
  } else {
    mergedArchived = dedupeStrings([
      ...(Array.isArray(localObj.archivedSessionIds) ? localObj.archivedSessionIds : []),
      ...(Array.isArray(remoteObj.archivedSessionIds) ? remoteObj.archivedSessionIds : []),
    ])
  }

  if (deletedSessionSet.size > 0) {
    mergedArchived = mergedArchived.filter((sid) => !deletedSessionSet.has(sid))
  }

  const archivedSet = new Set(mergedArchived)
  const mergedPinned = dedupeStrings([
    ...(Array.isArray(localObj.pinnedSessionIds) ? localObj.pinnedSessionIds : []),
    ...(isLocalOnlyEdit ? [] : Array.isArray(remoteObj.pinnedSessionIds) ? remoteObj.pinnedSessionIds : []),
  ]).filter((sid) => !archivedSet.has(sid) && !deletedSessionSet.has(sid))

  const mergedWorkspaceIds = dedupeStrings(finalWorkspaces.map((w) => w.id).filter(Boolean))
  const finalDeleted = normalizeDeletedWorkspacesMap(mergedDeleted)

  return {
    schemaVersion: WS_PROTOCOL_VERSION,
    protocol: PROTOCOL_V2_META,
    defaultWorkspaceId: localObj.defaultWorkspaceId ?? remoteObj.defaultWorkspaceId ?? null,
    workspaceIds: mergedWorkspaceIds,
    archivedSessionIds: mergedArchived,
    pinnedSessionIds: mergedPinned,
    workspaces: finalWorkspaces,
    ...(Object.keys(finalDeleted).length > 0 ? { deletedWorkspaces: finalDeleted } : {}),
  }
}

// ---- Phase 2: Session Membership, Archive & Pin Sync -----------------------

export async function applyWorkspaceSessionMembership(
  env,
  ctx,
  cfg,
  pendingState,
  downloadedSessions = [],
  warnings = [],
  options = {},
) {
  const wsReg = getService(ctx, 'workspaceRegistry')
  const mappedWorkspaceSessions = Array.isArray(pendingState?.mappedWorkspaceSessions)
    ? pendingState.mappedWorkspaceSessions
    : []
  const deletedSessionSet = toDeletedSessionIdSet(
    options?.deletedSessionIds ?? pendingState?.deletedSessionIds ?? null,
  )
  const remoteArchived = new Set(
    (Array.isArray(pendingState?.remoteArchived) ? pendingState.remoteArchived : []).filter(
      (sid) => !deletedSessionSet.has(sid),
    ),
  )
  const remotePinned = new Set(
    (Array.isArray(pendingState?.remotePinned) ? pendingState.remotePinned : []).filter(
      (sid) => !deletedSessionSet.has(sid),
    ),
  )
  const remoteStandalone = new Set(
    Array.isArray(pendingState?.remoteStandaloneSessionIds) ? pendingState.remoteStandaloneSessionIds : [],
  )
  const hasRemoteState = Boolean(pendingState)
  const localState = await readWorkspacesCompat(env, ctx)

  if (wsReg && typeof wsReg.list === 'function') {
    const liveWorkspaces = (await wsReg.list()) || []
    const liveById = new Map()
    const liveByEncoded = new Map()
    const attachedAnywhere = new Set()

    const localById = new Map()
    for (const ws of localState.workspaces || []) {
      if (ws?.id) localById.set(ws.id, ws)
      for (const sid of Array.isArray(ws?.sessionIds) ? ws.sessionIds : []) {
        attachedAnywhere.add(String(sid))
      }
    }

    for (const lw of liveWorkspaces) {
      const lwId = lw?.id || lw?.workspaceId
      if (lwId) liveById.set(lwId, lw)
      const lwPath = lw?.path || localById.get(lwId)?.path || ''
      if (lwPath) {
        const enc = encodeSessionCwd(lwPath)
        const list = liveByEncoded.get(enc) || []
        list.push(lw)
        liveByEncoded.set(enc, list)
      }
      const curIds = Array.isArray(lw.record?.sessionIds)
        ? lw.record.sessionIds
        : Array.isArray(lw.sessionIds)
          ? lw.sessionIds
          : []
      for (const sid of curIds) attachedAnywhere.add(String(sid))
    }

    // 1) Attach sessions declared in remote/merged meta/workspaces.json.
    //    Attach archived (non-background) sessions FIRST so archive state preserves owning workspace membership!
    for (const entry of mappedWorkspaceSessions) {
      const liveWs = liveById.get(entry.wsId)
      if (!liveWs || typeof liveWs.attachSession !== 'function') continue
      const wsTableRec = localState.wsJson?.tables?.workspaces?.[entry.wsId]
      const curSet = new Set([
        ...(Array.isArray(liveWs.record?.sessionIds) ? liveWs.record.sessionIds : []),
        ...(Array.isArray(liveWs.sessionIds) ? liveWs.sessionIds : []),
        ...(Array.isArray(wsTableRec?.sessionIds) ? wsTableRec.sessionIds : []),
      ])
      // Iterate in reverse because DSH's WorkspaceEntity.attachSession prepends to sessionIds
      for (let idx = entry.sessionIds.length - 1; idx >= 0; idx--) {
        const sid = entry.sessionIds[idx]
        if (!sid || curSet.has(sid) || isBackgroundSessionId(sid) || deletedSessionSet.has(sid)) continue
        try {
          await liveWs.attachSession(sid)
          curSet.add(sid)
          attachedAnywhere.add(sid)
        } catch (err) {
          const msg = formatErrorReason(err)
          if (!/holds?\s+no such session|not found/i.test(msg) || sessionExistsOnDiskSync(env, sid)) {
            warnings.push(`绑定会话 ${sid} 到工作区失败: ${msg}`)
          }
        }
      }
    }

    // 2) Fallback auto-grouping: ONLY when an encoded directory maps unambiguously to a single local workspace
    const localArchivedNow = new Set([...(localState.archivedSessionIds || []), ...remoteArchived])
    for (const dl of Array.isArray(downloadedSessions) ? downloadedSessions : []) {
      const sid = dl?.sessionId
      const encWs = dl?.localEncodedWs
      if (
        !sid ||
        !encWs ||
        isBackgroundSessionId(sid) ||
        deletedSessionSet.has(sid) ||
        localArchivedNow.has(sid) ||
        attachedAnywhere.has(sid) ||
        remoteStandalone.has(sid)
      ) {
        continue
      }
      const candidates = liveByEncoded.get(encWs) || []
      if (candidates.length !== 1) continue // Never guess when multiple workspaces share the same directory!
      const liveWs = candidates[0]
      if (!liveWs || typeof liveWs.attachSession !== 'function') continue
      try {
        await liveWs.attachSession(sid)
        attachedAnywhere.add(sid)
      } catch (err) {
        const msg = formatErrorReason(err)
        if (!/holds?\s+no such session|not found/i.test(msg) || sessionExistsOnDiskSync(env, sid)) {
          warnings.push(`自动归组会话 ${sid} 到工作区失败: ${msg}`)
        }
      }
    }

    if (hasRemoteState) {
      // 3) Sync pinned sessions
      const localPinned = new Set(localState.pinnedSessionIds || [])
      if (typeof wsReg.pinSession === 'function') {
        for (const sid of remotePinned) {
          if (!localPinned.has(sid) && !remoteArchived.has(sid) && !deletedSessionSet.has(sid)) {
            await wsReg.pinSession(sid).catch((err) => {
              const msg = formatErrorReason(err)
              if (!/holds?\s+no such session|not found/i.test(msg)) {
                warnings.push(`置顶会话 ${sid} 失败: ${msg}`)
              }
            })
          }
        }
      }
      if (typeof wsReg.unpinSession === 'function') {
        for (const sid of localPinned) {
          if (!remotePinned.has(sid)) {
            await wsReg.unpinSession(sid).catch((err) =>
              warnings.push(`取消置顶会话 ${sid} 失败: ${formatErrorReason(err)}`),
            )
          }
        }
      }

      // 4) Sync archived sessions (AFTER attaching sessions to their owning workspaces!)
      const localArchived = new Set(localState.archivedSessionIds || [])
      if (typeof wsReg.archiveSession === 'function') {
        for (const sid of remoteArchived) {
          if (localArchived.has(sid) || deletedSessionSet.has(sid)) continue
          if (cfg?.excludeBackgroundSessions === true && isBackgroundSessionId(sid) && !sessionExistsOnDiskSync(env, sid)) {
            continue
          }
          await wsReg.archiveSession(sid).catch((err) => {
            const msg = formatErrorReason(err)
            if (/holds?\s+no such session|not found/i.test(msg) && (isBackgroundSessionId(sid) || !sessionExistsOnDiskSync(env, sid))) {
              return
            }
            warnings.push(`归档会话 ${sid} 失败: ${msg}`)
          })
        }
      }
      if (typeof wsReg.unarchiveSession === 'function') {
        for (const sid of localArchived) {
          if (!remoteArchived.has(sid)) {
            if (isBackgroundSessionId(sid)) continue
            await wsReg.unarchiveSession(sid).catch((err) =>
              warnings.push(`取消归档会话 ${sid} 失败: ${formatErrorReason(err)}`),
            )
          }
        }
      }
    }
    return
  }

  // Offline / unit-test fallback: reconcile freshly downloaded unattached sessions safely
  if (Array.isArray(downloadedSessions) && downloadedSessions.length > 0 && localState.wsJson?.tables?.workspaces) {
    const byEncoded = new Map()
    const attachedAnywhere = new Set()
    for (const ws of localState.workspaces || []) {
      if (ws?.path) {
        const enc = encodeSessionCwd(ws.path)
        const list = byEncoded.get(enc) || []
        list.push(ws)
        byEncoded.set(enc, list)
      }
      for (const sid of Array.isArray(ws?.sessionIds) ? ws.sessionIds : []) {
        attachedAnywhere.add(String(sid))
      }
    }

    const archivedSet = new Set(localState.archivedSessionIds || [])
    let dirty = false
    const updatedWorkspaces = (localState.workspaces || []).map((ws) => ({
      ...ws,
      sessionIds: Array.isArray(ws.sessionIds) ? [...ws.sessionIds] : [],
    }))
    const updatedById = new Map(updatedWorkspaces.map((w) => [w.id, w]))

    for (const dl of downloadedSessions) {
      const sid = dl?.sessionId
      const encWs = dl?.localEncodedWs
      if (
        !sid ||
        !encWs ||
        isBackgroundSessionId(sid) ||
        archivedSet.has(sid) ||
        attachedAnywhere.has(sid) ||
        remoteStandalone.has(sid)
      ) {
        continue
      }
      const candidates = byEncoded.get(encWs) || []
      if (candidates.length !== 1) continue
      const target = updatedById.get(candidates[0].id)
      if (!target) continue
      target.sessionIds.push(sid)
      attachedAnywhere.add(sid)
      dirty = true
    }

    if (dirty && localState.wsJsonPath) {
      await writeWorkspacesDiskSafe(
        localState.wsJsonPath,
        localState.wsJson,
        {
          workspaces: updatedWorkspaces,
          defaultWorkspaceId: localState.defaultWorkspaceId ?? null,
          archivedSessionIds: localState.archivedSessionIds || [],
          pinnedSessionIds: localState.pinnedSessionIds || [],
        },
        { preferV3: localState.storageVersion >= 3 },
      )
    }
  }
}

// ---- Phase 3: Finalize Sync (Session Env Remap + Membership + ProjCache) ---

export async function finalizeWorkspacesSync(env, ctx, cfg, options = {}) {
  const {
    pendingWorkspaceState = null,
    downloadedSessions = [],
    deletedWorkspaces = null,
    bypassCircuitBreaker = false,
    deletedSessionIds = null,
  } = options || {}

  const warnings = []
  const sessionBaselineUpdates = {}

  // 1) Remap session environmentId in freshly downloaded session files using identity map
  const dlList = Array.isArray(downloadedSessions) ? downloadedSessions : []
  if (dlList.some((d) => d?.targetAbsPath)) {
    try {
      const identityMap = await loadIdentityMap(env)
      const envIdMap = buildEnvironmentIdRemapTable(identityMap)
      if (pendingWorkspaceState?.envIdMap && typeof pendingWorkspaceState.envIdMap === 'object') {
        for (const [remoteEnvId, localEnvId] of Object.entries(pendingWorkspaceState.envIdMap)) {
          if (remoteEnvId && localEnvId && remoteEnvId !== localEnvId && !envIdMap.has(remoteEnvId)) {
            envIdMap.set(remoteEnvId, localEnvId)
          }
        }
      }

      const sessionToLocalEnvId = new Map()
      for (const entry of Array.isArray(pendingWorkspaceState?.mappedWorkspaceSessions)
        ? pendingWorkspaceState.mappedWorkspaceSessions
        : []) {
        if (!entry?.localEnvironmentId) continue
        for (const sid of Array.isArray(entry.sessionIds) ? entry.sessionIds : []) {
          if (sid) sessionToLocalEnvId.set(String(sid), String(entry.localEnvironmentId))
        }
      }

      const localState = await readWorkspacesCompat(env, ctx)
      const envByEncodedCandidates = new Map()
      for (const ws of localState.workspaces || []) {
        if (!ws?.path || !ws?.defaultEnvironmentId) continue
        const enc = encodeSessionCwd(ws.path)
        const set = envByEncodedCandidates.get(enc) || new Set()
        set.add(String(ws.defaultEnvironmentId))
        envByEncodedCandidates.set(enc, set)
      }

      for (const dl of dlList) {
        if (!dl?.targetAbsPath) continue
        let fallbackTargetEnvId = dl.sessionId ? sessionToLocalEnvId.get(String(dl.sessionId)) || null : null
        if (!fallbackTargetEnvId && dl.localEncodedWs) {
          const cands = envByEncodedCandidates.get(dl.localEncodedWs)
          if (cands && cands.size === 1) {
            fallbackTargetEnvId = Array.from(cands)[0]
          }
        }
        if (envIdMap.size > 0 || fallbackTargetEnvId) {
          try {
            const remapRes = await remapSessionEnvironmentInFile(dl.targetAbsPath, envIdMap, { fallbackTargetEnvId })
            if (Array.isArray(remapRes?.warnings) && remapRes.warnings.length > 0) {
              for (const w of remapRes.warnings) {
                if (!warnings.includes(w)) warnings.push(w)
              }
            }
            if (remapRes?.remapped) {
              // Recompute localHash/size/mtime so baseline reflects the locally remapped bytes (prevents cross-device ping-pong)
              if (dl.relPath) {
                try {
                  const buf = await fs.readFile(dl.targetAbsPath)
                  const st = await statSafe(dl.targetAbsPath)
                  sessionBaselineUpdates[dl.relPath] = {
                    localHash: sha256Buffer(buf),
                    localSize: st?.size ?? buf.length,
                    localMtimeMs: Math.round(st?.mtimeMs ?? Date.now()),
                  }
                } catch {
                  // Best-effort baseline refresh
                }
              }
              if (dl.sessionId) {
                await deleteProjCacheEntry(env, ctx, dl.sessionId).catch(() => {})
                await refreshSessionProjCache(env, ctx, dl.sessionId, { emitLive: true }).catch(() => {})
              }
            }
          } catch (err) {
            warnings.push(`重写会话 ${dl.sessionId || dl.targetAbsPath} 的环境 ID 失败: ${formatErrorReason(err)}`)
          }
        }
      }
    } catch (err) {
      warnings.push(`准备会话环境 ID 映射表失败: ${formatErrorReason(err)}`)
    }
  }

  // 2) Apply workspace session membership, pins, and archives
  if (pendingWorkspaceState || dlList.length > 0) {
    await applyWorkspaceSessionMembership(env, ctx, cfg, pendingWorkspaceState, dlList, warnings, {
      deletedSessionIds,
    })
  }

  // 3) Backfill missing session projection caches (DSH 0.3 / 0.4 compat)
  if (cfg?.modules?.sessions !== false) {
    await backfillMissingProjCaches(env, ctx, cfg, { isBackgroundSessionId }).catch(() => 0)
  }

  // 4) Re-collect local workspace state to refresh baseline metadata
  const normalizedDeleted = normalizeDeletedWorkspacesMap(deletedWorkspaces)
  const collected = await collectWorkspacesPayload(env, ctx, cfg, {
    knownWorkspaces: null,
    deletedWorkspaces: normalizedDeleted,
    bypassCircuitBreaker,
  })
  if (Array.isArray(collected?.warnings) && collected.warnings.length > 0) {
    for (const w of collected.warnings) {
      if (!warnings.includes(w)) warnings.push(w)
    }
  }

  return {
    warnings,
    localHash: collected?.item?.sha256 || null,
    localMtimeMs: collected?.mtimeMs || null,
    localSize: collected?.item?.size || null,
    knownWorkspaces: collected?.knownWorkspaces || {},
    deletedWorkspaces: collected?.deletedWorkspaces || normalizedDeleted,
    sessionBaselineUpdates,
  }
}

// ---- Apply Remote Workspaces Module ----------------------------------------

export async function applyWorkspacesModule(env, ctx, cfg, buffer, options = {}) {
  const {
    trashRoot,
    deferSessionMembership = false,
    prevKnownWorkspaces = null,
    bypassCircuitBreaker = false,
    remoteDeviceId = '',
    deletedSessionIds = null,
  } = options || {}

  const warnings = []
  const unmappedWorkspaces = []
  const newPathMappings = {}
  const remote = JSON.parse(buffer.toString('utf8'))
  const deletedSessionSet = toDeletedSessionIdSet(deletedSessionIds)
  const remoteWorkspaces = consolidateSplitTwinWorkspaces(
    Array.isArray(remote?.workspaces) ? remote.workspaces : [],
  )
  if (deletedSessionSet.size > 0) {
    for (const rws of remoteWorkspaces) {
      if (Array.isArray(rws.sessionIds) && rws.sessionIds.length > 0) {
        rws.sessionIds = rws.sessionIds.filter((sid) => !deletedSessionSet.has(sid))
      }
    }
  }
  const remoteDeleted = normalizeDeletedWorkspacesMap(remote?.deletedWorkspaces)
  const autoCreateMissing = cfg?.autoCreateMissingWorkspaces !== false
  const syncDeletions = cfg?.syncWorkspaceDeletions !== false
  const syncMultiDir = cfg?.syncMultiDirEnvironments !== false
  const isWin = (env?.platform || process.platform) === 'win32'
  const normCmp = makeNormCmp(env)

  const localState = await readWorkspacesCompat(env, ctx)
  const wsJsonPath = localState.wsJsonPath || path.join(env.dshHome, 'storages', 'workspace.json')
  const caps = detectDshRuntimeCapabilities(ctx, localState.wsJson, env)

  if (trashRoot && fsSync.existsSync(wsJsonPath)) {
    await moveToTrash(trashRoot, 'meta/workspaces.json', wsJsonPath, 'overwritten')
  }

  const identityMap = await loadIdentityMap(env)
  const wsReg = getService(ctx, 'workspaceRegistry')

  // Helper: resolve or create main workspace directory
  const resolveOrCreateWorkspacePath = async (rws, existingWorkspaces, skipVerb) => {
    const mapped = autoMapWorkspacePath(
      rws.portablePath,
      rws.title,
      env,
      existingWorkspaces,
      cfg?.pathMappings,
    )
    if (mapped.status === 'ambiguous') {
      unmappedWorkspaces.push({
        title: rws.title || '',
        portablePath: rws.portablePath,
        attemptedLocalPath: mapped.localPath || '',
        reason: 'ambiguous',
      })
      warnings.push(
        `工作区 "${rws.title || rws.portablePath}" 存在多个候选本地目录（路径歧义），已跳过${skipVerb}，请在路径映射中手动指定目标目录`,
      )
      return null
    }
    if (mapped.status !== 'unmapped') return mapped
    if (!autoCreateMissing) {
      unmappedWorkspaces.push({
        title: rws.title || '',
        portablePath: rws.portablePath,
        attemptedLocalPath: mapped.localPath,
      })
      warnings.push(`工作区 "${rws.title || rws.portablePath}" 目录在本机不存在 (${mapped.localPath})，已跳过${skipVerb}`)
      return null
    }
    const dirCheck = canAutoCreateDirectory(mapped.localPath, env)
    if (!dirCheck.ok) {
      unmappedWorkspaces.push({
        title: rws.title || '',
        portablePath: rws.portablePath,
        attemptedLocalPath: mapped.localPath,
      })
      if (dirCheck.reason === 'missing-drive') {
        warnings.push(
          `工作区 "${rws.title || rws.portablePath}" 目标盘符 ${dirCheck.driveRoot} 在本机不存在 (${mapped.localPath})，已跳过${skipVerb}，可在路径映射中手动指定本地目录`,
        )
      } else {
        warnings.push(`工作区 "${rws.title || rws.portablePath}" 目录在本机不存在 (${mapped.localPath})，已跳过${skipVerb}`)
      }
      return null
    }
    try {
      await fs.mkdir(mapped.localPath, { recursive: true })
      return { localPath: mapped.localPath, status: 'created' }
    } catch (err) {
      unmappedWorkspaces.push({
        title: rws.title || '',
        portablePath: rws.portablePath,
        attemptedLocalPath: mapped.localPath,
      })
      warnings.push(`自动创建工作区目录 "${mapped.localPath}" 失败: ${formatErrorReason(err)}`)
      return null
    }
  }

  // Helper: resolve additional environment directories in STRICT mode (never guess by basename/title!)
  const resolveLocalResourcesForWorkspace = (rws, mainLocalPath) => {
    const mappedLocalResources = [{ kind: 'dir', path: mainLocalPath }]
    const seenPaths = new Set([normCmp(mainLocalPath)])
    const remoteResources = Array.isArray(rws?.environment?.resources) ? rws.environment.resources : []
    if (!syncMultiDir || remoteResources.length <= 1) {
      return { mappedLocalResources, hasRemoteResources: remoteResources.length > 0 }
    }

    for (const extraRes of remoteResources.slice(1)) {
      if (!extraRes || !extraRes.portablePath) continue
      const extraMapped = autoMapWorkspacePath(
        extraRes.portablePath,
        '',
        env,
        [],
        cfg?.pathMappings,
        { strict: true },
      )
      if ((extraMapped.status === 'mapped' || extraMapped.status === 'matched') && extraMapped.localPath) {
        const cmp = normCmp(extraMapped.localPath)
        if (!seenPaths.has(cmp)) {
          seenPaths.add(cmp)
          mappedLocalResources.push({ kind: extraRes.kind || 'dir', path: extraMapped.localPath })
        }
      } else {
        warnings.push(
          `工作区 "${rws.title || rws.portablePath}" 的附加目录 "${extraRes.portablePath}" 在本机未找到且严格模式不自动猜测，已跳过该附加目录（可在路径映射中手动配置）`,
        )
      }
    }

    return { mappedLocalResources, hasRemoteResources: remoteResources.length > 0 }
  }

  // Compute candidate local workspace deletions from remoteDeleted (with 4-layer protection)
  const computeCandidateDeletions = () => {
    if (!syncDeletions || Object.keys(remoteDeleted).length === 0) {
      return { candidates: [], breakerTripped: false }
    }

    const activeRemoteSyncIds = new Set(remoteWorkspaces.map((w) => String(w?.syncId || '').trim()).filter(Boolean))
    const activeRemoteIds = new Set(remoteWorkspaces.map((w) => String(w?.id || '').trim()).filter(Boolean))
    const activeRemotePathCounts = countByPortablePath(remoteWorkspaces)

    const localPortableById = new Map()
    const localPathCounts = new Map()
    for (const lws of localState.workspaces || []) {
      const lp = lws?.path ? toPortablePath(lws.path, env, cfg?.pathMappings) : ''
      const lk = normWsPathKey(lp)
      if (lws?.id) localPortableById.set(lws.id, { portable: lp, pKey: lk })
      if (lk) localPathCounts.set(lk, (localPathCounts.get(lk) || 0) + 1)
    }

    const candidates = []
    for (const lws of localState.workspaces || []) {
      if (!lws?.id) continue
      const lIdentity = findIdentityByLocalWorkspaceId(identityMap, lws.id)
      const lSyncId = String(lIdentity?.syncId || '').trim()
      const lKey = localPortableById.get(lws.id)?.pKey || ''

      // Never delete a workspace that is still active in remoteWorkspaces
      if (lSyncId && activeRemoteSyncIds.has(lSyncId)) continue
      if (!lSyncId && activeRemoteIds.has(lws.id)) continue
      if (!lSyncId && lKey && (activeRemotePathCounts.get(lKey) || 0) > 0) continue

      // Find matching tombstone: syncId -> id (or mapped remote id) -> unambiguous portablePath
      let tomb = null
      if (lSyncId) {
        tomb = Object.values(remoteDeleted).find((t) => t?.syncId && t.syncId === lSyncId) || null
      }
      if (!tomb) {
        tomb =
          Object.values(remoteDeleted).find((t) => {
            if (!t?.id) return false
            if (lSyncId && t.syncId && lSyncId !== t.syncId) return false
            if (t.id === lws.id) return true
            const mappedRec = findIdentityByRemoteWorkspaceId(identityMap, t.id)
            return Boolean(mappedRec && mappedRec.localWorkspaceId === lws.id)
          }) || null
      }
      if (!tomb && lKey && !activeRemotePathCounts.get(lKey) && (localPathCounts.get(lKey) || 0) <= 1) {
        tomb =
          (remoteDeleted[lKey] && !(lSyncId && remoteDeleted[lKey].syncId && lSyncId !== remoteDeleted[lKey].syncId)
            ? remoteDeleted[lKey]
            : null) ||
          Object.values(remoteDeleted).find((t) => {
            if (!t) return false
            if (lSyncId && t.syncId && lSyncId !== t.syncId) return false
            return normWsPathKey(t.portablePath) === lKey
          }) ||
          null
      }

      if (!tomb) continue

      const lCreatedMs = parseTimestampMs(lws.createdAt)
      let prevKnown = null
      if (prevKnownWorkspaces && typeof prevKnownWorkspaces === 'object') {
        prevKnown =
          (lSyncId && prevKnownWorkspaces[lSyncId]) ||
          (lKey && prevKnownWorkspaces[lKey]) ||
          Object.values(prevKnownWorkspaces).find(
            (pk) => pk && ((lSyncId && pk.syncId === lSyncId) || (pk.id && pk.id === lws.id)),
          ) ||
          null
      }
      const sameAsLastSync = Boolean(
        prevKnown &&
          (lCreatedMs === 0 ||
            (parseTimestampMs(prevKnown.createdAtMs) > 0 && parseTimestampMs(prevKnown.createdAtMs) === lCreatedMs)),
      )
      if (!sameAsLastSync && lCreatedMs > tomb.deletedAtMs) continue

      candidates.push({ lws, tomb })
    }

    const totalLocal = (localState.workspaces || []).length
    if (shouldTripWorkspaceDeletionBreaker(candidates.length, totalLocal, Boolean(bypassCircuitBreaker))) {
      warnings.push(
        `工作区删除熔断（workspace-deletion-breaker）：远端请求批量删除本机 ${candidates.length}/${totalLocal} 个工作区，已拦截以防误删；请确认远端工作区状态正常后再同步，或使用解除熔断选项继续`,
      )
      return { candidates: [], breakerTripped: true }
    }

    return { candidates, breakerTripped: false }
  }

  // ---- Branch 1: Live DSH runtime via official workspaceRegistry API -------
  if (wsReg && typeof wsReg.create === 'function') {
    const liveListBefore = typeof wsReg.list === 'function' ? (await wsReg.list()) || [] : []
    const liveByIdBefore = new Map()
    for (const lw of liveListBefore) {
      const lwId = lw?.id || lw?.workspaceId
      if (lwId) liveByIdBefore.set(lwId, lw)
    }

    // 1) Apply remote workspace deletions (keeps disk folder & user files intact!)
    const deletedLocalIds = new Set()
    if (typeof wsReg.delete === 'function') {
      const { candidates } = computeCandidateDeletions()
      for (const { lws } of candidates) {
        try {
          await wsReg.delete(lws.id)
          deletedLocalIds.add(lws.id)
          const oldIdentity = findIdentityByLocalWorkspaceId(identityMap, lws.id)
          if (oldIdentity) oldIdentity.localWorkspaceId = ''
        } catch (err) {
          warnings.push(`同步删除工作区 "${lws.title || lws.path}" 失败: ${formatErrorReason(err)}`)
        }
      }
    }

    const remainingLocalWorkspaces = (localState.workspaces || []).filter((w) => !deletedLocalIds.has(w.id))

    const currentById = new Map()
    const currentBySyncId = new Map()
    const currentByPath = new Map()
    for (const ws of remainingLocalWorkspaces) {
      if (ws.id) currentById.set(ws.id, ws)
      const rec = ws.id ? findIdentityByLocalWorkspaceId(identityMap, ws.id) : null
      if (rec?.syncId) currentBySyncId.set(rec.syncId, ws)
      if (ws.path) {
        const cmp = normCmp(ws.path)
        const list = currentByPath.get(cmp) || []
        list.push(ws)
        currentByPath.set(cmp, list)
      }
    }

    const claimedLocalIds = new Set()
    const mappedOrderIds = []
    const mappedWorkspaceSessions = []

    const toLocalComparableEntry = (ws) => ({
      syncId: ws?.id ? findIdentityByLocalWorkspaceId(identityMap, ws.id)?.syncId || '' : '',
      id: ws?.id || '',
      title: ws?.title || '',
      portablePath: ws?.path ? toPortablePath(ws.path, env, cfg?.pathMappings) : '',
      sessionIds: Array.isArray(ws?.sessionIds) ? ws.sessionIds : [],
      createdAt: ws?.createdAt || null,
    })

    const findMatchingLocalWorkspace = (rws, localPath) => {
      const rSyncIds = getWorkspaceSyncIds(rws)
      const rSyncId = String(rws?.syncId || '').trim()
      const candidateRemoteIds = dedupeStrings([
        rws?.id,
        ...(Array.isArray(rws?._absorbedRemotes) ? rws._absorbedRemotes.map((ar) => ar?.remoteWorkspaceId) : []),
      ])

      // Priority 1: syncId or known syncIdAliases
      for (const sid of rSyncIds) {
        if (currentBySyncId.has(sid)) {
          const cand = currentBySyncId.get(sid)
          if (cand && !claimedLocalIds.has(cand.id)) return cand
        }
      }

      // Priority 2: exact local id or recorded remote->local identity mapping
      for (const rId of candidateRemoteIds) {
        const direct = currentById.get(rId)
        if (direct && !claimedLocalIds.has(direct.id)) {
          const directSyncId = findIdentityByLocalWorkspaceId(identityMap, direct.id)?.syncId || ''
          if (
            !(rSyncId && directSyncId && rSyncId !== directSyncId) ||
            areSplitTwinWorkspaces(rws, toLocalComparableEntry(direct))
          ) {
            return direct
          }
        }
        const byRemote = findIdentityByRemoteWorkspaceId(identityMap, rId)
        if (byRemote?.localWorkspaceId && !claimedLocalIds.has(byRemote.localWorkspaceId)) {
          const mappedWs = currentById.get(byRemote.localWorkspaceId)
          if (
            mappedWs &&
            (!(rSyncId && byRemote.syncId && rSyncId !== byRemote.syncId) ||
              areSplitTwinWorkspaces(rws, toLocalComparableEntry(mappedWs)))
          ) {
            return mappedWs
          }
        }
      }

      // Priority 3: unclaimed local workspace at same directory without conflicting syncId (or proven split twin)
      const pathCands = (currentByPath.get(normCmp(localPath)) || []).filter((cand) => {
        if (!cand || claimedLocalIds.has(cand.id)) return false
        const candSyncId = findIdentityByLocalWorkspaceId(identityMap, cand.id)?.syncId || ''
        if (rSyncId && candSyncId && rSyncId !== candSyncId) {
          return areSplitTwinWorkspaces(rws, toLocalComparableEntry(cand))
        }
        return true
      })

      if (pathCands.length === 1) return pathCands[0]
      if (pathCands.length > 1 && rws.title) {
        const tLower = String(rws.title).trim().toLowerCase()
        const titleMatches = pathCands.filter((c) => String(c.title || '').trim().toLowerCase() === tLower)
        if (titleMatches.length === 1) return titleMatches[0]
      }
      if (pathCands.length > 0 && !rSyncId) return pathCands[0]
      return null
    }

    // 2) Create/update local workspaces
    for (const rws of remoteWorkspaces) {
      const mapped = await resolveOrCreateWorkspacePath(rws, remainingLocalWorkspaces, '创建')
      if (!mapped) continue
      if (mapped.status === 'auto-mapped') {
        newPathMappings[rws.portablePath] = mapped.localPath
      }

      const existing = findMatchingLocalWorkspace(rws, mapped.localPath)
      let targetWsId = existing?.id || null
      let targetEnvId =
        existing?.defaultEnvironmentId ||
        (existing?.id ? liveByIdBefore.get(existing.id)?.defaultEnvironmentId : null) ||
        null

      if (!existing) {
        try {
          // Official DSH signature: workspaceRegistry.create(path: string, title?: string)
          const created = await wsReg.create(mapped.localPath, rws.title || undefined)
          const createdId = created?.id || created?.workspaceId || null
          const createdEnvId = created?.defaultEnvironmentId || created?.record?.defaultEnvironmentId || null

          // Same-directory multi-workspace conflict detection:
          // DSH 0.4 createCanonical() reuses the first existing workspace in that directory.
          const boundToOtherSyncId = (() => {
            if (!createdId) return false
            if (claimedLocalIds.has(createdId)) return true
            const boundRec = findIdentityByLocalWorkspaceId(identityMap, createdId)
            return Boolean(boundRec?.syncId && rws.syncId && boundRec.syncId !== rws.syncId)
          })()

          if (boundToOtherSyncId) {
            warnings.push(
              `同目录多工作区冲突：工作区 "${rws.title || rws.portablePath}" 与已有工作区共享主目录 (${mapped.localPath})，当前 DSH 公开 API create() 会复用首个工作区，已跳过合并以保护原工作区边界`,
            )
            continue
          }

          targetWsId = createdId || rws.id || null
          targetEnvId = createdEnvId || null
          if (targetWsId) {
            claimedLocalIds.add(targetWsId)
            mappedOrderIds.push(targetWsId)
            const newEntry = {
              id: targetWsId,
              path: mapped.localPath,
              title: rws.title || path.basename(mapped.localPath),
              defaultEnvironmentId: targetEnvId,
            }
            currentById.set(targetWsId, newEntry)
            const cmp = normCmp(mapped.localPath)
            const list = currentByPath.get(cmp) || []
            list.push(newEntry)
            currentByPath.set(cmp, list)
          }
        } catch (err) {
          warnings.push(`创建工作区 "${rws.title || mapped.localPath}" 失败: ${formatErrorReason(err)}`)
          continue
        }
      } else {
        claimedLocalIds.add(existing.id)
        mappedOrderIds.push(existing.id)
        if (rws.title && existing.title !== rws.title) {
          const liveWs = liveByIdBefore.get(existing.id)
          try {
            if (liveWs && typeof liveWs.setTitle === 'function') {
              await liveWs.setTitle(rws.title)
            } else if (typeof wsReg.setTitle === 'function') {
              await wsReg.setTitle(existing.id, rws.title)
            }
          } catch (err) {
            warnings.push(`更新工作区标题 "${rws.title}" 失败: ${formatErrorReason(err)}`)
          }
        }
      }

      if (!targetWsId) continue

      // 3) Sync multi-directory environment resources (DSH 0.4+)
      const { mappedLocalResources, hasRemoteResources } = resolveLocalResourcesForWorkspace(rws, mapped.localPath)
      if (
        syncMultiDir &&
        hasRemoteResources &&
        targetEnvId &&
        typeof wsReg.environments?.setResources === 'function'
      ) {
        try {
          await syncWorkspaceEnvironmentResources(wsReg, targetEnvId, mappedLocalResources, { isWin })
        } catch (err) {
          warnings.push(`同步工作区 "${rws.title || mapped.localPath}" 的多目录环境失败: ${formatErrorReason(err)}`)
        }
      }

      // 4) Record cross-device identity mapping (and converge old alias syncId if split twins merged)
      const prevLocalIdentity = findIdentityByLocalWorkspaceId(identityMap, targetWsId)
      const effectiveSyncId =
        String(rws.syncId || '').trim() ||
        prevLocalIdentity?.syncId ||
        ensureLocalWorkspaceSyncId(identityMap, {
          id: targetWsId,
          path: mapped.localPath,
          defaultEnvironmentId: targetEnvId,
        })

      if (prevLocalIdentity?.syncId && prevLocalIdentity.syncId !== effectiveSyncId) {
        rebindWorkspaceSyncId(identityMap, prevLocalIdentity.syncId, effectiveSyncId)
        currentBySyncId.delete(prevLocalIdentity.syncId)
        if (existing) currentBySyncId.set(effectiveSyncId, existing)
      }

      bindWorkspaceIdentity(identityMap, {
        syncId: effectiveSyncId,
        localWorkspaceId: targetWsId,
        localEnvironmentId: targetEnvId || '',
        remoteDeviceId: String(remoteDeviceId || remote?.deviceId || '').trim(),
        remoteWorkspaceId: String(rws.id || '').trim(),
        remoteEnvironmentId: String(rws.environment?.id || '').trim(),
        mainPath: mapped.localPath,
      })

      for (const ar of Array.isArray(rws._absorbedRemotes) ? rws._absorbedRemotes : []) {
        const absorbedEnvId = String(ar?.remoteEnvironmentId || '').trim()
        const absorbedWsId = String(ar?.remoteWorkspaceId || '').trim()
        if (absorbedEnvId && absorbedEnvId !== targetEnvId) {
          bindWorkspaceIdentity(identityMap, {
            syncId: effectiveSyncId,
            localWorkspaceId: targetWsId,
            localEnvironmentId: targetEnvId || '',
            remoteDeviceId: '',
            remoteWorkspaceId: '',
            remoteEnvironmentId: absorbedEnvId,
            mainPath: mapped.localPath,
          })
        }
        if (absorbedWsId && absorbedWsId !== String(rws.id || '').trim()) {
          bindWorkspaceIdentity(identityMap, {
            syncId: effectiveSyncId,
            localWorkspaceId: targetWsId,
            localEnvironmentId: targetEnvId || '',
            remoteDeviceId: '',
            remoteWorkspaceId: absorbedWsId,
            remoteEnvironmentId: absorbedEnvId,
            mainPath: mapped.localPath,
          })
        }
      }

      if (Array.isArray(rws.sessionIds) && rws.sessionIds.length > 0) {
        mappedWorkspaceSessions.push({
          wsId: targetWsId,
          syncId: effectiveSyncId,
          localPath: mapped.localPath,
          localEnvironmentId: targetEnvId || null,
          remoteEnvironmentId: rws.environment?.id || null,
          sessionIds: rws.sessionIds,
        })
      }
    }

    if (env?.dataRoot) {
      await saveIdentityMap(env, identityMap).catch(() => {})
    }

    // 5) Reorder workspaces properly
    if (mappedOrderIds.length > 1) {
      await reorderWorkspacesCorrectly(wsReg, mappedOrderIds).catch(() => {})
    }

    const pendingWorkspaceState = {
      mappedWorkspaceSessions,
      remoteArchived: Array.isArray(remote?.archivedSessionIds) ? remote.archivedSessionIds : [],
      remotePinned: Array.isArray(remote?.pinnedSessionIds) ? remote.pinnedSessionIds : [],
      deletedSessionIds: [...deletedSessionSet],
      remoteProtocolVersion: Number(remote?.protocol?.version || remote?.schemaVersion || 1),
      envIdMap: Object.fromEntries(buildEnvironmentIdRemapTable(identityMap)),
    }

    if (!deferSessionMembership) {
      await applyWorkspaceSessionMembership(env, ctx, cfg, pendingWorkspaceState, [], warnings, {
        deletedSessionIds: deletedSessionSet,
      })
    }

    const updatedPathMappings =
      Object.keys(newPathMappings).length > 0
        ? { ...(cfg?.pathMappings || {}), ...newPathMappings }
        : undefined
    const effectiveCfg = updatedPathMappings ? { ...cfg, pathMappings: updatedPathMappings } : cfg
    const collectedAfter = await collectWorkspacesPayload(env, ctx, effectiveCfg, {
      knownWorkspaces: null,
      deletedWorkspaces: remoteDeleted,
      identityMap,
    })
    const st = await statSafe(wsJsonPath)
    return {
      applied: true,
      warnings,
      unmappedWorkspaces,
      updatedPathMappings,
      deletedWorkspaces: remoteDeleted,
      knownWorkspaces: collectedAfter?.knownWorkspaces || {},
      pendingWorkspaceState: deferSessionMembership ? pendingWorkspaceState : null,
      localHash: collectedAfter?.item?.sha256 || null,
      localMtimeMs: st?.mtimeMs || Date.now(),
      localSize: collectedAfter?.item?.size ?? buffer.length,
      identityMap,
    }
  }

  // ---- Branch 2: Offline / unit-test disk fallback -------------------------
  const { candidates: offlineDeleteCands, breakerTripped } = computeCandidateDeletions()
  const offlineDeletedIds = new Set(offlineDeleteCands.map((c) => c.lws.id))

  const existingById = new Map()
  const existingBySyncId = new Map()
  const existingByPath = new Map()
  for (const ws of localState.workspaces || []) {
    if (offlineDeletedIds.has(ws.id)) continue
    if (ws.id) existingById.set(ws.id, ws)
    const rec = ws.id ? findIdentityByLocalWorkspaceId(identityMap, ws.id) : null
    if (rec?.syncId) existingBySyncId.set(rec.syncId, ws)
    if (ws.path) {
      const cmp = normCmp(ws.path)
      const list = existingByPath.get(cmp) || []
      list.push(ws)
      existingByPath.set(cmp, list)
    }
  }

  const remainingLocal = (localState.workspaces || []).filter((w) => !offlineDeletedIds.has(w.id))
  const claimedIds = new Set()
  const nextWorkspaces = []

  for (const rws of remoteWorkspaces) {
    const mapped = await resolveOrCreateWorkspacePath(rws, remainingLocal, '写入')
    if (!mapped) continue
    if (mapped.status === 'auto-mapped') {
      newPathMappings[rws.portablePath] = mapped.localPath
    }

    const rSyncIds = getWorkspaceSyncIds(rws)
    const rSyncId = String(rws?.syncId || '').trim()
    let prevRec = null
    for (const sid of rSyncIds) {
      if (existingBySyncId.has(sid)) {
        const c = existingBySyncId.get(sid)
        if (!claimedIds.has(c.id)) {
          prevRec = c
          break
        }
      }
    }
    if (!prevRec && rws.id && existingById.has(rws.id) && !claimedIds.has(rws.id)) {
      const c = existingById.get(rws.id)
      const cSync = findIdentityByLocalWorkspaceId(identityMap, c.id)?.syncId || ''
      if (
        !(rSyncId && cSync && rSyncId !== cSync) ||
        areSplitTwinWorkspaces(rws, {
          syncId: cSync,
          id: c.id,
          title: c.title,
          portablePath: c.path ? toPortablePath(c.path, env, cfg?.pathMappings) : '',
          sessionIds: c.sessionIds,
          createdAt: c.createdAt,
        })
      ) {
        prevRec = c
      }
    }
    if (!prevRec) {
      const pathCands = (existingByPath.get(normCmp(mapped.localPath)) || []).filter((c) => {
        if (claimedIds.has(c.id)) return false
        const cSync = findIdentityByLocalWorkspaceId(identityMap, c.id)?.syncId || ''
        if (rSyncId && cSync && rSyncId !== cSync) {
          return areSplitTwinWorkspaces(rws, {
            syncId: cSync,
            id: c.id,
            title: c.title,
            portablePath: c.path ? toPortablePath(c.path, env, cfg?.pathMappings) : '',
            sessionIds: c.sessionIds,
            createdAt: c.createdAt,
          })
        }
        return true
      })
      if (pathCands.length >= 1) prevRec = pathCands[0]
    }

    const id = prevRec?.id || (rws.id && !claimedIds.has(rws.id) ? rws.id : `ws-${nextWorkspaces.length + 1}`)
    claimedIds.add(id)

    const { mappedLocalResources, hasRemoteResources } = resolveLocalResourcesForWorkspace(rws, mapped.localPath)
    const finalResources =
      !hasRemoteResources && Array.isArray(prevRec?.resources) && prevRec.resources.length > 1
        ? prevRec.resources
        : mappedLocalResources
    const createdAtIso =
      prevRec?.createdAt ||
      (parseTimestampMs(rws.createdAtMs) > 0
        ? new Date(parseTimestampMs(rws.createdAtMs)).toISOString()
        : new Date().toISOString())
    const targetEnvId = prevRec?.defaultEnvironmentId || rws.environment?.id || undefined

    nextWorkspaces.push({
      id,
      path: mapped.localPath,
      title: rws.title || path.basename(mapped.localPath),
      defaultEnvironmentId: targetEnvId,
      resources: finalResources,
      sessionIds: Array.isArray(rws.sessionIds) ? rws.sessionIds : [],
      createdAt: createdAtIso,
      updatedAt: new Date().toISOString(),
    })

    const prevOfflineIdentity = findIdentityByLocalWorkspaceId(identityMap, id)
    const effectiveSyncId =
      rSyncId ||
      prevOfflineIdentity?.syncId ||
      ensureLocalWorkspaceSyncId(identityMap, {
        id,
        path: mapped.localPath,
        defaultEnvironmentId: targetEnvId || '',
      })

    if (prevOfflineIdentity?.syncId && prevOfflineIdentity.syncId !== effectiveSyncId) {
      rebindWorkspaceSyncId(identityMap, prevOfflineIdentity.syncId, effectiveSyncId)
    }

    bindWorkspaceIdentity(identityMap, {
      syncId: effectiveSyncId,
      localWorkspaceId: id,
      localEnvironmentId: targetEnvId || '',
      remoteDeviceId: String(remoteDeviceId || remote?.deviceId || '').trim(),
      remoteWorkspaceId: String(rws.id || '').trim(),
      remoteEnvironmentId: String(rws.environment?.id || '').trim(),
      mainPath: mapped.localPath,
    })

    for (const ar of Array.isArray(rws._absorbedRemotes) ? rws._absorbedRemotes : []) {
      const absorbedEnvId = String(ar?.remoteEnvironmentId || '').trim()
      const absorbedWsId = String(ar?.remoteWorkspaceId || '').trim()
      if (absorbedEnvId && absorbedEnvId !== targetEnvId) {
        bindWorkspaceIdentity(identityMap, {
          syncId: effectiveSyncId,
          localWorkspaceId: id,
          localEnvironmentId: targetEnvId || '',
          remoteDeviceId: '',
          remoteWorkspaceId: '',
          remoteEnvironmentId: absorbedEnvId,
          mainPath: mapped.localPath,
        })
      }
      if (absorbedWsId && absorbedWsId !== String(rws.id || '').trim()) {
        bindWorkspaceIdentity(identityMap, {
          syncId: effectiveSyncId,
          localWorkspaceId: id,
          localEnvironmentId: targetEnvId || '',
          remoteDeviceId: '',
          remoteWorkspaceId: absorbedWsId,
          remoteEnvironmentId: absorbedEnvId,
          mainPath: mapped.localPath,
        })
      }
    }
  }

  // If circuit breaker tripped in offline mode, preserve local workspaces that weren't claimed
  if (breakerTripped) {
    for (const lws of localState.workspaces || []) {
      if (!lws?.id || claimedIds.has(lws.id)) continue
      claimedIds.add(lws.id)
      nextWorkspaces.push({
        id: lws.id,
        path: lws.path,
        title: lws.title || path.basename(lws.path || ''),
        defaultEnvironmentId: lws.defaultEnvironmentId || undefined,
        resources: Array.isArray(lws.resources) && lws.resources.length > 0
          ? lws.resources
          : lws.path
            ? [{ kind: 'dir', path: lws.path }]
            : [],
        sessionIds: Array.isArray(lws.sessionIds) ? lws.sessionIds : [],
        createdAt: lws.createdAt || new Date().toISOString(),
        updatedAt: lws.updatedAt || new Date().toISOString(),
      })
    }
  }

  if (env?.dataRoot) {
    await saveIdentityMap(env, identityMap).catch(() => {})
  }

  const idRemap = buildWorkspaceIdRemapTable(identityMap)
  const mappedDefaultWsId = remote?.defaultWorkspaceId
    ? idRemap.remoteToLocal.get(remote.defaultWorkspaceId) || remote.defaultWorkspaceId
    : null

  const preferV3 = localState.storageVersion >= 3 || Boolean(caps?.hasEnvironments && localState.storageVersion !== 2)
  const writeRes = await writeWorkspacesDiskSafe(
    wsJsonPath,
    localState.wsJson,
    {
      workspaces: nextWorkspaces,
      defaultWorkspaceId: mappedDefaultWsId,
      archivedSessionIds: Array.isArray(remote?.archivedSessionIds) ? remote.archivedSessionIds : [],
      pinnedSessionIds: Array.isArray(remote?.pinnedSessionIds) ? remote.pinnedSessionIds : [],
    },
    { preferV3 },
  )

  if (writeRes && (writeRes.written === false || writeRes.ok === false)) {
    if (writeRes.warning) warnings.push(writeRes.warning)
    if (Array.isArray(writeRes.warnings)) warnings.push(...writeRes.warnings)
    return {
      applied: false,
      warnings,
      unmappedWorkspaces,
      updatedPathMappings: undefined,
      deletedWorkspaces: remoteDeleted,
      knownWorkspaces: buildKnownWorkspacesMap(localState.workspaces || [], env, cfg),
      pendingWorkspaceState: null,
      localHash: null,
      localMtimeMs: Date.now(),
      localSize: buffer.length,
      identityMap,
    }
  }

  const st = await statSafe(wsJsonPath)
  const updatedPathMappings =
    Object.keys(newPathMappings).length > 0
      ? { ...(cfg?.pathMappings || {}), ...newPathMappings }
      : undefined
  const effectiveCfg = updatedPathMappings ? { ...cfg, pathMappings: updatedPathMappings } : cfg
  const collectedAfter = await collectWorkspacesPayload(env, ctx, effectiveCfg, {
    knownWorkspaces: null,
    deletedWorkspaces: remoteDeleted,
    identityMap,
  })
  return {
    applied: true,
    warnings,
    unmappedWorkspaces,
    updatedPathMappings,
    deletedWorkspaces: remoteDeleted,
    knownWorkspaces: collectedAfter?.knownWorkspaces || {},
    pendingWorkspaceState: null,
    localHash: collectedAfter?.item?.sha256 || null,
    localMtimeMs: st?.mtimeMs || Date.now(),
    localSize: collectedAfter?.item?.size ?? buffer.length,
    identityMap,
  }
}
