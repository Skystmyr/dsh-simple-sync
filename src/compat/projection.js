import fs from 'node:fs/promises'
import fsSync from 'node:fs'
import path from 'node:path'

import { atomicWriteJson, isExcludedPath } from '../utils.js'
import { getService } from './workspace.js'

const DEFAULT_PROJCACHE_VERSION = 7

function normalizeSessionIdBare(sessionId) {
  const s = String(sessionId || '')
  return s.startsWith('session-') ? s.slice('session-'.length) : s
}

function defaultIsBackgroundSessionId(sessionId) {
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

function safeClone(value) {
  try {
    return structuredClone(value)
  } catch {
    try {
      return JSON.parse(JSON.stringify(value))
    } catch {
      return value
    }
  }
}

export function isSessionCurrentlyActive(ctx, sessionId) {
  const sessionsSvc = getService(ctx, 'sessions')
  if (!sessionsSvc || typeof sessionsSvc.get !== 'function' || !sessionId) return false
  const bare = normalizeSessionIdBare(sessionId)
  const candidates = new Set([sessionId, bare, `session-${bare}`])
  for (const id of candidates) {
    if (!id) continue
    try {
      if (sessionsSvc.get(id)) return true
    } catch {
      // Ignore lookup errors
    }
  }
  return false
}

export function getProjCacheVersion(ctx) {
  const storageDomain = getService(ctx, 'storageDomain')
  if (!storageDomain || typeof storageDomain.get !== 'function') {
    return DEFAULT_PROJCACHE_VERSION
  }
  try {
    const domain = storageDomain.get('session_projcache')
    const rawVer = domain?.version ?? domain?.spec?.version
    if (typeof rawVer === 'number' && Number.isFinite(rawVer) && rawVer > 0) {
      return rawVer
    }
  } catch {
    // Fall back to default version
  }
  return DEFAULT_PROJCACHE_VERSION
}

export function getProjCacheTable(ctx) {
  const storageDomain = getService(ctx, 'storageDomain')
  if (!storageDomain || typeof storageDomain.get !== 'function') return null
  try {
    const domain = storageDomain.get('session_projcache')
    if (!domain || typeof domain.table !== 'function') return null
    return domain.table('sessions') || null
  } catch {
    return null
  }
}

export async function deleteProjCacheEntry(env, ctx, sessionId) {
  if (!sessionId) return
  const table = getProjCacheTable(ctx)
  if (table && typeof table.delete === 'function') {
    await Promise.resolve(table.delete(sessionId)).catch(() => {})
  }
  if (env?.dshHome) {
    const projCachePath = path.join(
      env.dshHome,
      'storages',
      'session_projcache',
      'sessions',
      `${sessionId}.json`,
    )
    if (fsSync.existsSync(projCachePath)) {
      await fs.unlink(projCachePath).catch(() => {})
    }
  }
}

export function buildSessionSummaryFromObservation(ctx, obs, states) {
  const header = obs?.header
  if (!header?.id) return null

  const metadata = states?.sessionListMetadata || obs?.projections?.values?.sessionListMetadata || null
  const lastPromptAt =
    typeof metadata?.lastPromptAt === 'number' && Number.isFinite(metadata.lastPromptAt)
      ? metadata.lastPromptAt
      : 0
  const updatedAt = Math.max(Number(header.createdAt) || 0, lastPromptAt)

  let projections
  const rawValues = obs?.projections?.values
  if (rawValues && typeof rawValues === 'object') {
    const projReg = getService(ctx, 'sessionProjections')
    let allowedKeys = null
    if (projReg && typeof projReg.summaryKeys === 'function') {
      try {
        allowedKeys = projReg.summaryKeys()
      } catch {
        allowedKeys = null
      }
    }
    const values = {}
    for (const [k, v] of Object.entries(rawValues)) {
      if (allowedKeys && typeof allowedKeys.has === 'function' && !allowedKeys.has(k)) continue
      values[k] = v
    }
    if (Object.keys(values).length > 0) {
      projections = {
        kind: 'cached',
        asOfSeq: obs.projections.asOfSeq ?? -1,
        values,
      }
    }
  }

  return {
    sessionId: header.id,
    updatedAt,
    agentAvailable: false,
    running: false,
    blank: metadata?.blank ?? false,
    ...(header.parentSession !== undefined ? { parentSessionId: header.parentSession } : {}),
    ...(header.origin !== undefined ? { origin: header.origin } : {}),
    ...(header.cwd !== undefined ? { cwd: header.cwd } : {}),
    ...(projections !== undefined ? { projections } : {}),
  }
}

export async function refreshSessionProjCache(env, ctx, sessionId, { emitLive = true } = {}) {
  if (!ctx || !sessionId || isSessionCurrentlyActive(ctx, sessionId)) {
    return { refreshed: false }
  }
  const query = getService(ctx, 'sessionQuery')
  if (!query || typeof query.observeSession !== 'function') {
    return { refreshed: false }
  }

  let obs = null
  try {
    obs = await query.observeSession(sessionId, { projectionMode: 'all' })
    const header = obs?.header
    if (!header?.id) return { refreshed: false }

    const snapshot = typeof obs.data?.getStates === 'function' ? obs.data.getStates() : null
    const rows = {}
    if (snapshot?.meta && snapshot?.states) {
      for (const [key, meta] of Object.entries(snapshot.meta)) {
        if (meta?.stateVersion === undefined) continue
        rows[key] = {
          ver: meta.stateVersion,
          seq: meta.seq,
          val: safeClone(snapshot.states[key]),
        }
      }
    }

    const identity = {
      formatVersion: header.version,
      createdAt: header.createdAt,
      ...(header.cwd === undefined ? {} : { cwd: header.cwd }),
      isSeeded: Boolean(header.isSeeded),
      inheritedEventCount: Number(obs.inheritedEventCount) || 0,
    }
    const record = { identity, rows }

    const table = getProjCacheTable(ctx)
    if (table && typeof table.put === 'function') {
      await table.put(header.id, record)
    } else if (env?.dshHome) {
      const projCachePath = path.join(
        env.dshHome,
        'storages',
        'session_projcache',
        'sessions',
        `${header.id}.json`,
      )
      const version = getProjCacheVersion(ctx)
      await atomicWriteJson(projCachePath, { version, record })
    }

    const summary = buildSessionSummaryFromObservation(ctx, obs, snapshot?.states)
    if (emitLive && summary && typeof ctx.emit === 'function') {
      try {
        ctx.emit('api-session/added', summary)
        if (summary.updatedAt > 0) {
          ctx.emit('api-session/activity', header.id, summary.updatedAt)
        }
      } catch {
        // Best-effort live sidebar notification
      }
    }

    return {
      refreshed: true,
      sessionId: header.id,
      updatedAt: summary?.updatedAt || header.createdAt || 0,
    }
  } catch {
    // Best-effort projection cache rebuild
    return { refreshed: false }
  } finally {
    try {
      obs?.[Symbol.dispose]?.()
    } catch {
      // Ignore disposal errors
    }
  }
}

export async function backfillMissingProjCaches(
  env,
  ctx,
  cfg,
  { maxCount = 50, isBackgroundSessionId } = {},
) {
  const table = getProjCacheTable(ctx)
  const query = getService(ctx, 'sessionQuery')
  if (
    !env?.dshHome ||
    !table ||
    typeof table.get !== 'function' ||
    !query ||
    typeof query.observeSession !== 'function'
  ) {
    return 0
  }

  const sessionsRoot = path.join(env.dshHome, 'sessions')
  let wsDirs
  try {
    wsDirs = await fs.readdir(sessionsRoot, { withFileTypes: true })
  } catch {
    return 0
  }

  const checkBg = typeof isBackgroundSessionId === 'function'
    ? isBackgroundSessionId
    : defaultIsBackgroundSessionId
  const excludeBg = cfg?.excludeBackgroundSessions !== false
  const missing = []

  for (const wsDir of wsDirs) {
    if (!wsDir.isDirectory() || isExcludedPath(wsDir.name)) continue
    let sessEntries
    try {
      sessEntries = await fs.readdir(path.join(sessionsRoot, wsDir.name), { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of sessEntries) {
      const sid = entry.name
      if (!entry.isDirectory() || isExcludedPath(sid)) continue
      if (excludeBg && checkBg(sid)) continue
      if (isSessionCurrentlyActive(ctx, sid)) continue
      let existing = null
      try {
        existing = await table.get(sid)
      } catch {
        existing = null
      }
      if (!existing) {
        missing.push(sid)
        if (missing.length >= maxCount) break
      }
    }
    if (missing.length >= maxCount) break
  }

  let rebuilt = 0
  for (const sid of missing) {
    const res = await refreshSessionProjCache(env, ctx, sid, { emitLive: true })
    if (res?.refreshed) rebuilt++
  }
  return rebuilt
}
