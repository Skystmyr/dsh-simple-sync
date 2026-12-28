import fs from 'node:fs/promises'
import path from 'node:path'

import { getService } from './workspace.js'

// A remote record identifies one file, not the whole session. Never infer a
// session deletion from a sidecar, a missing manifest entry, or a live copy.
export function sessionPathInfo(relPath) {
  if (typeof relPath !== 'string' || relPath.includes('\\')) return null
  const parts = relPath.split('/')
  if (parts.length < 4 || parts[0] !== 'sessions' || parts.some((p) => !p || p === '.' || p === '..')) return null
  return {
    sessionId: parts[2],
    isLog: parts.length === 4 && /^session(?:\.v[1-9]\d*)?\.jsonl(?:\.zstd|\.zst)?$/i.test(parts[3]),
  }
}

export function buildSessionDeletionPolicy(remoteFiles, plan, localItems, nowMs = Date.now(), isIgnored = null) {
  const remote = new Map()
  const pending = new Set()
  const deletePaths = new Set()
  for (const [relPath, entry] of Object.entries(remoteFiles || {})) {
    const info = sessionPathInfo(relPath)
    if (!info || !entry || typeof entry !== 'object') continue
    if (typeof isIgnored === 'function' && isIgnored(relPath)) {
      pending.add(info.sessionId)
      continue
    }
    const state = remote.get(info.sessionId) || { hasLogTombstone: false, hasLiveFile: false, hasUncertainTombstone: false }
    if (entry.deleted === true) {
      const deletedAt = Number(entry.deletedAtMs) || 0
      const fresh = deletedAt > 0 && nowMs - deletedAt <= 60 * 24 * 3600 * 1000 && deletedAt <= nowMs + 5 * 60 * 1000
      if (!fresh) state.hasUncertainTombstone = true
      else if (info.isLog) state.hasLogTombstone = true
    }
    if (entry.deleted !== true) state.hasLiveFile = true
    remote.set(info.sessionId, state)
  }
  for (const action of Array.isArray(plan) ? plan : []) {
    const info = sessionPathInfo(action?.relPath)
    if (!info) continue
    if (action.type === 'delete-local' && remoteFiles?.[action.relPath]?.deleted === true) {
      deletePaths.add(action.relPath)
    } else if (action.type !== 'delete-local' && action.type !== 'delete-remote') {
      pending.add(info.sessionId)
    }
  }
  // Every locally collected file must itself have an explicit remote tombstone
  // and a planned local delete. This protects new generations and local-only
  // files even when another path for the same id was removed remotely.
  for (const relPath of localItems instanceof Map ? localItems.keys() : []) {
    const info = sessionPathInfo(relPath)
    if (info && !deletePaths.has(relPath)) pending.add(info.sessionId)
  }
  const deletedSessionIds = new Set()
  for (const [sessionId, state] of remote) {
    if (state.hasLogTombstone && !state.hasLiveFile && !state.hasUncertainTombstone && !pending.has(sessionId)) {
      deletedSessionIds.add(sessionId)
    }
  }
  return { deletedSessionIds, deletePaths }
}

// Mirror the JSONL backend's directory segment encoding, but only accept ids
// whose spelling is unambiguous on both Windows and POSIX.
function sessionDirSegment(sessionId) {
  if (typeof sessionId !== 'string' || !/^[A-Za-z0-9_-][A-Za-z0-9._-]*$/.test(sessionId)) return null
  return sessionId
}

async function sessionsRootEntries(env) {
  if (!env?.dshHome) throw new Error('会话存储目录不可用')
  const root = path.join(env.dshHome, 'sessions')
  const entries = await fs.readdir(root, { withFileTypes: true })
  if (entries.some((entry) => entry.isSymbolicLink())) throw new Error('会话目录含符号链接，无法安全核对残留')
  return { root, projects: entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name) }
}

async function hasSessionArtifact(snapshot, sessionId) {
  const segment = sessionDirSegment(sessionId)
  if (!segment) return true
  for (const project of snapshot.projects) {
    try {
      await fs.lstat(path.join(snapshot.root, project, segment))
      return true // A directory, file, broken log, or symlink all block cleanup.
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
    }
  }
  return false
}

export async function sessionArtifactExists(env, sessionId) {
  return hasSessionArtifact(await sessionsRootEntries(env), sessionId)
}

function liveSessionExists(sessions, sessionId) {
  // Exceptions indicate unknown status, never absence.
  return sessions.get(sessionId) != null
}

/** Remove only registry references proven obsolete by a remote log tombstone.
 * Workspace.detachSession also prunes unindexed ids, so it is called only if
 * every hidden id in that workspace is independently proven safe to remove.
 */
export async function reconcileDeletedSessionReferences(env, ctx, policy) {
  const warnings = []
  const removed = new Set()
  const candidates = policy?.deletedSessionIds
  if (!(candidates instanceof Set) || candidates.size === 0) return { warnings, removedSessionIds: [] }
  const persistence = getService(ctx, 'sessionPersistence')
  const sessions = getService(ctx, 'sessions')
  const registry = getService(ctx, 'workspaceRegistry')
  const storage = getService(ctx, 'storageDomain')
  if (typeof persistence?.stat !== 'function' || typeof sessions?.get !== 'function' ||
      typeof registry?.list !== 'function' || typeof storage?.get !== 'function') {
    return { warnings: ['会话删除后的工作区引用核验不可用，已保留原记录。'], removedSessionIds: [] }
  }
  let workspaceTable
  let scan
  try {
    workspaceTable = storage.get('workspace')?.table('workspaces')
    if (!workspaceTable || typeof workspaceTable.get !== 'function') throw new Error('工作区账本不可用')
    scan = await sessionsRootEntries(env)
  } catch (error) {
    return { warnings: [`会话删除后的工作区引用核验失败，已保留原记录: ${error?.message || String(error)}`], removedSessionIds: [] }
  }

  const eligible = new Set()
  const confirmedMissing = async (id) => {
    if (!candidates.has(id) || liveSessionExists(sessions, id)) return false
    if (await persistence.stat(id) !== undefined) return false
    return !(await hasSessionArtifact(scan, id))
  }
  for (const id of candidates) {
    try {
      if (await confirmedMissing(id)) eligible.add(id)
    } catch (error) {
      warnings.push(`会话 ${id} 的删除状态无法核验，已保留记录: ${error?.message || String(error)}`)
    }
  }
  let workspaces
  try {
    workspaces = registry.list()
    if (!Array.isArray(workspaces)) throw new Error('工作区列表格式异常')
  } catch (error) {
    return { warnings: [...warnings, `读取工作区失败，已保留原记录: ${error?.message || String(error)}`], removedSessionIds: [] }
  }
  for (const ws of workspaces) {
    if (!ws?.id || typeof ws.detachSession !== 'function') continue
    try {
      let raw = workspaceTable.get(ws.id)
      if (!Array.isArray(raw?.sessionIds) || !Array.isArray(ws.sessionIds)) continue
      for (const id of [...raw.sessionIds].filter((sid) => eligible.has(sid))) {
        raw = workspaceTable.get(ws.id)
        if (!Array.isArray(raw?.sessionIds) || !raw.sessionIds.includes(id)) continue
        const visible = new Set(ws.sessionIds)
        const hidden = raw.sessionIds.filter((sid) => !visible.has(sid))
        if (hidden.some((sid) => !eligible.has(sid))) {
          warnings.push(`工作区 ${ws.title || ws.id} 含其他未能确认的会话引用，已保留其原始记录。`)
          break
        }
        let safe = await confirmedMissing(id)
        for (const hiddenId of hidden) {
          if (safe && !await confirmedMissing(hiddenId)) safe = false
        }
        if (!safe) continue
        await ws.detachSession(id)
        removed.add(id)
      }
    } catch (error) {
      warnings.push(`清理工作区 ${ws.title || ws.id} 的已删除会话引用失败: ${error?.message || String(error)}`)
    }
  }
  for (const id of eligible) {
    try {
      if (!await confirmedMissing(id)) continue
      if (typeof registry.unarchiveSession === 'function') await registry.unarchiveSession(id)
      if (typeof registry.unpinSession === 'function') await registry.unpinSession(id)
      if (typeof ctx.emit === 'function') ctx.emit('api-session/removed', id)
      removed.add(id)
    } catch (error) {
      warnings.push(`清理会话 ${id} 的归档或置顶标记失败: ${error?.message || String(error)}`)
    }
  }
  return { warnings, removedSessionIds: [...removed] }
}
