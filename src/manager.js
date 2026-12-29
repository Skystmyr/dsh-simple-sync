import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import {
  atomicWriteJson,
  readJsonSafe,
  ensureDir,
  listTrash,
  restoreFromTrash,
  clearTrash,
  pruneTrash,
} from './utils.js'
import { detectEnvironment } from './paths.js'
import { detectSystemProxy } from './proxy.js'
import { createWebDavAdapter } from './adapters/webdav.js'
import { createGitAdapter } from './adapters/git.js'
import { runSyncEngine } from './engine.js'
import { diagnoseWarnings, analyzeSyncResult } from './diagnostics.js'
import {
  collectLocalItems,
  applyRemoteWrite,
  applyRemoteDelete,
  inspectLocalModules,
  discoverPluginData,
  isBackgroundSessionRelPath,
  mergeWorkspacesPayloads,
  mergeSchedulesPayloads,
  finalizeWorkspacesSync,
} from './modules/collector.js'
import { detectDshRuntimeCapabilities } from './compat/workspace.js'
import { detectSessionPersistenceBackend } from './compat/session.js'
import { reconcileDeletedSessionReferences } from './compat/session-sync.js'

const CRED_KEY_WEBDAV = 'simple-sync/webdav'
const CRED_KEY_GIT = 'simple-sync/git'

export function createDefaultConfig() {
  return {
    schemaVersion: 1,
    activeBackend: 'webdav',
    deviceName: os.hostname() || 'my-device',
    deviceId: '',
    webdav: {
      preset: 'jianguoyun',
      url: 'https://dav.jianguoyun.com/dav/',
      remotePath: 'dsh-simple-sync',
      username: '',
      concurrency: 2,
      proxy: { mode: 'direct', url: '' },
    },
    git: {
      repoUrl: '',
      branch: 'main',
      remoteSubdir: '',
      authType: 'token',
      username: '',
      maxFileSizeMB: 50,
      proxy: { mode: 'auto', url: '' },
    },
    modules: {
      plugins: true,
      sessions: true,
      workspaces: true,
      skills: true,
      config: true,
      configGroups: {
        settings: true,
        models: true,
        mcp: true,
        prompts: true,
      },
      pluginData: true,
      schedules: false,
      attachments: false,
      secrets: false,
    },
    excludeBackgroundSessions: true,
    autoCreateMissingWorkspaces: true,
    syncWorkspaceDeletions: true,
    syncMultiDirEnvironments: true,
    schedules: {
      allowMultiDeviceExecution: false,
    },
    attachmentMaxSizeMB: 25,
    pluginDataSelections: {
      mnemon: true,
      prompts: true,
      dreamSkin: true,
      costMeter: true,
      dshContext: true,
      cuwinRules: true,
      pluginDataDir: true,
      discoveredStorages: true,
    },
    customPaths: [],
    pathMappings: {},
    autoSync: {
      onStartup: false,
      startupDelaySec: 20,
      intervalMinutes: 0,
    },
    diagnostics: {
      autoAnalyzeOnFailure: false,
    },
  }
}

function deepMergeConfig(base, patch) {
  if (!patch || typeof patch !== 'object') return base
  const out = { ...base }
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) continue
    if (
      v !== null &&
      typeof v === 'object' &&
      !Array.isArray(v) &&
      base[k] !== null &&
      typeof base[k] === 'object' &&
      !Array.isArray(base[k]) &&
      k !== 'pathMappings'
    ) {
      out[k] = deepMergeConfig(base[k], v)
    } else {
      out[k] = v
    }
  }
  return out
}

export function createSyncManager({ ctx = null, envOverrides = {}, fallbackSecrets = null } = {}) {
  const env = detectEnvironment(envOverrides)
  const configPath = path.join(env.dataRoot, 'config.json')
  const historyPath = path.join(env.dataRoot, 'history.json')
  const memSecrets = fallbackSecrets || new Map()

  let running = false
  let activeAbortController = null
  let stopRequested = false
  const instanceId = crypto.randomUUID()
  let refreshRevision = 0
  let progress = {
    running: false,
    backend: null,
    mode: null,
    phase: 'idle',
    current: 0,
    total: 0,
    message: '',
    startedAt: null,
  }
  let lastResult = null

  function baselinePathFor(backend) {
    const safe = backend === 'git' ? 'git' : 'webdav'
    return path.join(env.dataRoot, `baseline-${safe}.json`)
  }

  async function loadConfig() {
    const defaults = createDefaultConfig()
    const saved = await readJsonSafe(configPath, null)
    const merged = deepMergeConfig(defaults, saved || {})
    if (!merged.deviceId) {
      merged.deviceId = `${(merged.deviceName || 'dev').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 16) || 'dev'}-${crypto.randomBytes(4).toString('hex')}`
      await ensureDir(env.dataRoot)
      await atomicWriteJson(configPath, merged).catch(() => {})
    }
    return merged
  }

  async function saveConfig(patch) {
    const current = await loadConfig()
    const next = deepMergeConfig(current, patch)
    // Strip any accidentally passed secret fields from config
    if (next.webdav && 'password' in next.webdav) delete next.webdav.password
    if (next.git && 'token' in next.git) delete next.git.token
    await ensureDir(env.dataRoot)
    await atomicWriteJson(configPath, next)
    return next
  }

  function getCredentialsService() {
    return ctx?.get ? ctx.get('credentials') : ctx?.credentials
  }

  async function readSecret(key) {
    const svc = getCredentialsService()
    if (svc && typeof svc.readRecord === 'function') {
      try {
        const rec = await svc.readRecord(key)
        if (!rec) return ''
        if (rec.kind === 'api-key' && typeof rec.key === 'string') return rec.key
        if (rec.kind === 'grant' && rec.payload && typeof rec.payload.secret === 'string') return rec.payload.secret
      } catch {
        // Fallback below
      }
    }
    return memSecrets.get(key) || ''
  }

  async function writeSecret(key, value) {
    const svc = getCredentialsService()
    const trimmed = typeof value === 'string' ? value.trim() : ''
    if (svc && typeof svc.modifyRecord === 'function') {
      if (!trimmed) {
        await svc.deleteRecord(key)
      } else {
        await svc.modifyRecord(key, async () => ({
          kind: 'api-key',
          key: trimmed,
        }))
      }
      return
    }
    if (!trimmed) memSecrets.delete(key)
    else memSecrets.set(key, trimmed)
  }

  async function describeSecret(key) {
    const svc = getCredentialsService()
    if (svc && typeof svc.describeRecord === 'function') {
      try {
        const info = await svc.describeRecord(key)
        return Boolean(info?.configured)
      } catch {
        return false
      }
    }
    return Boolean(memSecrets.get(key))
  }

  async function getCredentialsStatus() {
    const [webdavConfigured, gitConfigured] = await Promise.all([
      describeSecret(CRED_KEY_WEBDAV),
      describeSecret(CRED_KEY_GIT),
    ])
    return { webdavConfigured, gitConfigured }
  }

  async function saveCredentials({ webdavPassword, gitToken } = {}) {
    if (webdavPassword !== undefined) {
      await writeSecret(CRED_KEY_WEBDAV, webdavPassword)
    }
    if (gitToken !== undefined) {
      await writeSecret(CRED_KEY_GIT, gitToken)
    }
    return getCredentialsStatus()
  }

  async function loadHistory() {
    const data = await readJsonSafe(historyPath, { items: [] })
    return Array.isArray(data?.items) ? data.items : []
  }

  async function appendHistory(result) {
    const items = await loadHistory()
    const rawWarnings = Array.isArray(result.warnings) ? result.warnings : []
    const record = {
      id: `${Date.now()}-${crypto.randomBytes(3).toString('hex')}`,
      ok: Boolean(result.ok),
      aborted: Boolean(result.aborted),
      rateLimited: Boolean(result.rateLimited),
      backend: result.backend,
      mode: result.mode,
      dryRun: Boolean(result.dryRun),
      startedAt: result.startedAt,
      finishedAt: result.finishedAt,
      durationMs: result.durationMs,
      stats: result.stats,
      warnings: rawWarnings.slice(0, 100),
      totalWarningsCount: rawWarnings.length,
      error: result.error || null,
      summaryText: result.summaryText || '',
      circuitBreakerTriggered: result.circuitBreakerTriggered || null,
    }
    items.unshift(record)
    await ensureDir(env.dataRoot)
    await atomicWriteJson(historyPath, { items: items.slice(0, 30) })
    lastResult = record
    return record
  }

  async function buildAdapter(backend, configOverride = null) {
    const baseCfg = await loadConfig()
    const cfg = configOverride ? deepMergeConfig(baseCfg, configOverride) : baseCfg
    if (backend === 'git') {
      const token = await readSecret(CRED_KEY_GIT)
      const adapter = createGitAdapter(cfg.git, { token }, {
        mirrorDir: env.gitMirrorDir,
        deviceName: cfg.deviceName,
      })
      return { adapter, cfg }
    }
    const password = await readSecret(CRED_KEY_WEBDAV)
    const adapter = createWebDavAdapter(cfg.webdav, { password })
    return { adapter, cfg }
  }

  async function testConnection({ backend, configOverride } = {}) {
    const cfg = await loadConfig()
    const targetBackend = backend || cfg.activeBackend || 'webdav'
    try {
      const { adapter } = await buildAdapter(targetBackend, configOverride)
      const res = await adapter.testConnection()
      return { ...res, backend: targetBackend }
    } catch (err) {
      return {
        ok: false,
        backend: targetBackend,
        latencyMs: 0,
        proxyUsed: null,
        message: err?.message || String(err),
      }
    }
  }

  async function runSync(options = {}) {
    if (running) {
      return {
        ok: false,
        busy: true,
        error: '同步正在进行中，请等待当前任务完成。',
        summaryText: '同步正在进行中',
      }
    }

    const startedAt = Date.now()
    let backend = options.backend || null
    const mode = options.mode || 'incremental'
    const dryRun = Boolean(options.dryRun)
    const bypassCircuitBreaker = Boolean(options.bypassCircuitBreaker)
    const secretsPassphrase = typeof options.secretsPassphrase === 'string' ? options.secretsPassphrase : ''

    running = true
    stopRequested = false
    activeAbortController = new AbortController()
    const signal = activeAbortController.signal
    progress = {
      running: true,
      backend,
      mode,
      phase: 'preparing',
      current: 0,
      total: 0,
      message: '正在准备同步环境…',
      startedAt,
    }

    try {
      const cfg = await loadConfig()
      backend = options.backend || cfg.activeBackend || 'webdav'
      progress = { ...progress, backend }
      const { adapter } = await buildAdapter(backend)
      if (typeof adapter.setSignal === 'function') {
        adapter.setSignal(signal)
      }
      const bPath = baselinePathFor(backend)
      const baseline = (await readJsonSafe(bPath, null)) || {
        schemaVersion: 1,
        deviceId: cfg.deviceId,
        entries: {},
      }

      progress = { ...progress, phase: 'scanning', message: '正在扫描本地数据模块…' }
      const { items: localItems, warnings: collectWarnings } = await collectLocalItems(env, ctx, cfg, {
        secretsPassphrase,
        baseline,
        bypassCircuitBreaker,
      })

      if (signal.aborted) {
        const finishedAt = Date.now()
        const abortedResult = {
          ok: false,
          aborted: true,
          rateLimited: false,
          backend,
          mode,
          dryRun,
          startedAt,
          finishedAt,
          durationMs: finishedAt - startedAt,
          stats: { uploaded: 0, downloaded: 0, deletedRemote: 0, deletedLocal: 0, conflictsResolved: 0, skipped: 0, failed: 0 },
          actions: [],
          warnings: [],
          error: '同步已手动停止',
          summaryText: '已停止同步（未改动任何文件）',
        }
        if (!dryRun) {
          await appendHistory(abortedResult)
        }
        return abortedResult
      }

      const applyWarnings = []
      let pendingWorkspaceState = null
      let workspaceAppliedInRun = false
      let latestDeletedWorkspaces = baseline?.entries?.['meta/workspaces.json']?.deletedWorkspaces || null
      // If local collection already generated new tombstones (or cleared old ones), seed latestDeletedWorkspaces from it
      const localWsItem = localItems.get('meta/workspaces.json')
      if (localWsItem && typeof localWsItem.readBuffer === 'function') {
        try {
          const parsedLocalWs = JSON.parse((await localWsItem.readBuffer()).toString('utf8'))
          if (parsedLocalWs && typeof parsedLocalWs === 'object') {
            latestDeletedWorkspaces = parsedLocalWs.deletedWorkspaces || {}
          }
        } catch {
          // Ignore parse errors
        }
      }
      const downloadedSessions = []
      let deletionPolicy = null
      let sessionDeletionTail = Promise.resolve()
      let effectiveCfg = cfg

      const sessionBackend = detectSessionPersistenceBackend(env, ctx)
      const sessionFileSyncBlocked = !sessionBackend.supportsFileSync || cfg.modules?.sessions === false

      const engineResult = await runSyncEngine({
        adapter,
        localItems,
        baseline,
        signal,
        trashRoot: env.trashDir,
        options: {
          mode,
          dryRun,
          deviceName: cfg.deviceName,
          deviceId: cfg.deviceId,
          bypassCircuitBreaker,
          concurrency: adapter.recommendedConcurrency || 2,
        },
        shouldIgnorePath: (relPath) => {
          if (sessionFileSyncBlocked && typeof relPath === 'string' && relPath.startsWith('sessions/')) {
            return true
          }
          if (cfg.excludeBackgroundSessions === true && isBackgroundSessionRelPath(relPath)) {
            return true
          }
          return false
        },
        canMergePath: (relPath) => relPath === 'meta/workspaces.json' || relPath === 'meta/schedules.json',
        mergeItem: async (relPath, { localBuffer, remoteBuffer, localMtimeMs, remoteMtimeMs, reason, sessionDeletionPolicy }) => {
          if (relPath === 'meta/schedules.json') {
            const localObj = localBuffer ? JSON.parse(localBuffer.toString('utf8')) : null
            const remoteObj = remoteBuffer ? JSON.parse(remoteBuffer.toString('utf8')) : null
            const merged = mergeSchedulesPayloads(localObj, remoteObj, {
              reason,
              localMtimeMs,
              remoteMtimeMs,
            })
            if (!merged) return null
            const mergedBuffer = Buffer.from(JSON.stringify(merged, null, 2) + '\n', 'utf8')
            return {
              mergedBuffer,
              applyLocal: reason !== 'local-modified',
              uploadRemote: true,
            }
          }
          if (relPath !== 'meta/workspaces.json') return null
          const localObj = localBuffer ? JSON.parse(localBuffer.toString('utf8')) : null
          const remoteObj = remoteBuffer ? JSON.parse(remoteBuffer.toString('utf8')) : null
          const deletedSessionIds = sessionFileSyncBlocked ? null : sessionDeletionPolicy?.deletedSessionIds || null
          const merged = mergeWorkspacesPayloads(localObj, remoteObj, {
            reason,
            localMtimeMs,
            remoteMtimeMs,
            env,
            pathMappings: effectiveCfg?.pathMappings || {},
            syncWorkspaceDeletions: effectiveCfg?.syncWorkspaceDeletions !== false,
            deletedSessionIds,
          })
          if (!merged) return null
          latestDeletedWorkspaces = merged.deletedWorkspaces || {}
          const mergedBuffer = Buffer.from(JSON.stringify(merged, null, 2) + '\n', 'utf8')
          // On local-modified (remote unchanged), only re-apply locally if merged actually added
          // sessions or environment resources into an existing local workspace, or converged a split syncId;
          // otherwise we only preserved unmapped remote workspaces or propagated tombstones for the upload.
          let shouldApplyLocal = true
          if (reason === 'local-modified' && localObj) {
            const localByIdentity = new Map()
            const localByPath = new Map()
            for (const lw of Array.isArray(localObj.workspaces) ? localObj.workspaces : []) {
              const info = {
                syncId: String(lw.syncId || '').trim(),
                sessions: new Set(Array.isArray(lw.sessionIds) ? lw.sessionIds : []),
                resourcesCount: Array.isArray(lw.environment?.resources) ? lw.environment.resources.length : 0,
              }
              if (lw.syncId) localByIdentity.set(`sync:${lw.syncId}`, info)
              if (Array.isArray(lw.syncIdAliases)) {
                for (const alias of lw.syncIdAliases) {
                  if (alias) localByIdentity.set(`sync:${alias}`, info)
                }
              }
              if (lw.id) localByIdentity.set(`id:${lw.id}`, info)
              const k = String(lw.portablePath || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
              if (k) {
                const list = localByPath.get(k) || []
                list.push(info)
                localByPath.set(k, list)
              }
            }
            shouldApplyLocal = false
            for (const mw of Array.isArray(merged.workspaces) ? merged.workspaces : []) {
              let match =
                (mw.syncId && localByIdentity.get(`sync:${mw.syncId}`)) ||
                null
              if (!match && Array.isArray(mw.syncIdAliases)) {
                for (const alias of mw.syncIdAliases) {
                  if (alias && localByIdentity.has(`sync:${alias}`)) {
                    match = localByIdentity.get(`sync:${alias}`)
                    break
                  }
                }
              }
              if (!match && mw.id) {
                match = localByIdentity.get(`id:${mw.id}`) || null
              }
              if (!match) {
                const k = String(mw.portablePath || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
                const list = k ? localByPath.get(k) : null
                if (list && list.length === 1) match = list[0]
              }
              if (!match) continue
              const hasNewSessions = (Array.isArray(mw.sessionIds) ? mw.sessionIds : []).some((sid) => !match.sessions.has(sid))
              const mergedResCount = Array.isArray(mw.environment?.resources) ? mw.environment.resources.length : 0
              const syncIdConverged = Boolean(mw.syncId && match.syncId && mw.syncId !== match.syncId)
              if (hasNewSessions || mergedResCount > match.resourcesCount || syncIdConverged) {
                shouldApplyLocal = true
                break
              }
            }
          }
          return {
            mergedBuffer,
            applyLocal: shouldApplyLocal,
            uploadRemote: true,
          }
        },
        onProgress: (p) => {
          progress = {
            ...progress,
            phase: p.phase || progress.phase,
            current: p.current ?? progress.current,
            total: p.total ?? progress.total,
            message: p.message || progress.message,
          }
        },
        onCheckpoint: async (nextBaseline) => {
          if (!dryRun) {
            await ensureDir(env.dataRoot)
            await atomicWriteJson(bPath, nextBaseline)
          }
        },
        applyLocalWrite: async (relPath, buffer, meta) => {
          const res = await applyRemoteWrite(env, ctx, effectiveCfg, relPath, buffer, {
            trashRoot: env.trashDir,
            mtimeMs: meta?.mtimeMs,
            secretsPassphrase,
            deferSessionMembership: true,
            bypassCircuitBreaker,
            prevKnownWorkspaces: baseline?.entries?.['meta/workspaces.json']?.knownWorkspaces || null,
            deletedSessionIds: sessionFileSyncBlocked ? null : meta?.sessionDeletionPolicy?.deletedSessionIds || null,
          })
          if (res?.warnings?.length) applyWarnings.push(...res.warnings)
          if (res?.updatedPathMappings) {
            await saveConfig({ pathMappings: res.updatedPathMappings })
            effectiveCfg = { ...effectiveCfg, pathMappings: res.updatedPathMappings }
          }
          if (relPath === 'meta/workspaces.json') {
            workspaceAppliedInRun = true
            if (res?.deletedWorkspaces) {
              latestDeletedWorkspaces = res.deletedWorkspaces
            }
            if (res?.pendingWorkspaceState) {
              pendingWorkspaceState = res.pendingWorkspaceState
            }
          }
          if (relPath.startsWith('sessions/') && res?.applied && res?.sessionId) {
            downloadedSessions.push({
              relPath,
              sessionId: res.sessionId,
              localEncodedWs: res.localEncodedWs,
              targetAbsPath: res.targetAbsPath,
            })
          }
          return res
        },
        applyLocalDelete: async (relPath, { sessionDeletionPolicy } = {}) => {
          const perform = () => applyRemoteDelete(env, ctx, effectiveCfg, relPath, {
            trashRoot: env.trashDir,
            sessionDeletionPolicy,
          })
          let res
          if (relPath.startsWith('sessions/')) {
            // Hold the ordering through the reservation and backup. Different
            // paths may refer to the same logical session.
            const current = sessionDeletionTail.then(perform)
            sessionDeletionTail = current.catch(() => {})
            res = await current
          } else {
            res = await perform()
          }
          if (res?.warnings?.length) applyWarnings.push(...res.warnings)
          return res
        },
        postSync: async ({ sessionDeletionPolicy }) => {
          if (!sessionFileSyncBlocked) deletionPolicy = sessionDeletionPolicy
          const shouldRun =
            Boolean(pendingWorkspaceState) ||
            downloadedSessions.length > 0 ||
            effectiveCfg.modules?.workspaces !== false ||
            effectiveCfg.modules?.sessions !== false
          if (!shouldRun) return null
          const postRes = await finalizeWorkspacesSync(env, ctx, effectiveCfg, {
            pendingWorkspaceState,
            downloadedSessions,
            deletedWorkspaces: latestDeletedWorkspaces,
            bypassCircuitBreaker,
            deletedSessionIds: sessionFileSyncBlocked ? null : sessionDeletionPolicy?.deletedSessionIds || null,
          })
          const baselineUpdates = {}
          if (postRes?.sessionBaselineUpdates && typeof postRes.sessionBaselineUpdates === 'object') {
            for (const [sKey, sPatch] of Object.entries(postRes.sessionBaselineUpdates)) {
              baselineUpdates[sKey] = sPatch
            }
          }
          if (effectiveCfg.modules?.workspaces !== false) {
            const wsPatch = {
              knownWorkspaces: postRes?.knownWorkspaces || {},
              deletedWorkspaces: postRes?.deletedWorkspaces || {},
            }
            if (workspaceAppliedInRun && postRes?.localHash) {
              wsPatch.localHash = postRes.localHash
              if (postRes.localSize != null) wsPatch.localSize = postRes.localSize
              if (postRes.localMtimeMs != null) wsPatch.localMtimeMs = Math.round(postRes.localMtimeMs)
            }
            baselineUpdates['meta/workspaces.json'] = wsPatch
          }
          return {
            warnings: postRes?.warnings || [],
            baselineUpdates,
          }
        },
      })

      // Only a completed, committed run may reconcile historical dangling
      // references. A failed or interrupted run leaves them for a retry.
      if (!dryRun && engineResult.ok && deletionPolicy) {
        const cleaned = await reconcileDeletedSessionReferences(env, ctx, deletionPolicy)
        if (cleaned.warnings.length) applyWarnings.push(...cleaned.warnings)
      }

      if (!dryRun && engineResult.baseline) {
        await ensureDir(env.dataRoot)
        await atomicWriteJson(bPath, engineResult.baseline)
      }

      if (!dryRun) {
        await pruneTrash(env.trashDir, 7, 200).catch(() => {})
      }

      const allWarnings = [...collectWarnings, ...applyWarnings, ...(engineResult.warnings || [])]
      const diagnostics = diagnoseWarnings(allWarnings, { error: engineResult.error || null })
      const finalResult = {
        ...engineResult,
        backend,
        warnings: allWarnings,
        diagnostics,
      }

      if (!dryRun && cfg.diagnostics?.autoAnalyzeOnFailure && (Number(engineResult.stats?.failed || 0) > 0 || engineResult.ok === false)) {
        finalResult.analysis = await analyzeSyncResult(ctx, finalResult, { useModel: true }).catch(() => null)
      }

      if (!dryRun) {
        await appendHistory(finalResult)
      }
      return finalResult
    } catch (err) {
      const finishedAt = Date.now()
      const errResult = {
        ok: false,
        backend,
        mode,
        dryRun,
        startedAt,
        finishedAt,
        durationMs: finishedAt - startedAt,
        stats: { uploaded: 0, downloaded: 0, deletedRemote: 0, deletedLocal: 0, conflictsResolved: 0, skipped: 0, failed: 1 },
        actions: [],
        warnings: [err?.message || String(err)],
        error: err?.message || String(err),
        summaryText: `同步失败：${err?.message || String(err)}`,
      }
      if (!dryRun) {
        await appendHistory(errResult)
      }
      return errResult
    } finally {
      running = false
      stopRequested = false
      activeAbortController = null
      if (!dryRun) refreshRevision++
      progress = {
        running: false,
        backend: null,
        mode: null,
        phase: 'idle',
        current: 0,
        total: 0,
        message: '',
        startedAt: null,
      }
    }
  }

  function stopSync() {
    if (!running || !activeAbortController) {
      return {
        ok: false,
        notRunning: true,
        message: '当前没有正在进行的同步任务。',
      }
    }
    if (stopRequested) {
      return {
        ok: true,
        stopping: true,
        message: '正在停止同步并保存已完成进度…',
      }
    }
    stopRequested = true
    progress = {
      ...progress,
      phase: 'stopping',
      message: '正在停止同步并保存已完成进度…',
    }
    try {
      activeAbortController.abort(new Error('USER_STOPPED'))
    } catch {
      // ignore
    }
    return {
      ok: true,
      stopping: true,
      message: '已发送停止指令，正在保存已完成进度…',
    }
  }

  async function getState() {
    const cfgLoaded = await loadConfig()
    const [credentialsStatus, history, modulesInfo, discoveredPluginData, systemProxy, wsJson] = await Promise.all([
      getCredentialsStatus(),
      loadHistory(),
      inspectLocalModules(env, ctx, cfgLoaded),
      discoverPluginData(env),
      detectSystemProxy(),
      readJsonSafe(path.join(env.dshHome, 'storages', 'workspace.json'), null),
    ])
    const caps = detectDshRuntimeCapabilities(ctx, wsJson, env)
    const sessionPersistence = detectSessionPersistenceBackend(env, ctx)
    const runtimeCompat = {
      dshCompatVersion: caps.dshCompatVersion,
      hasEnvironments: caps.hasEnvironments,
      hasFindByMainDirectory: caps.hasFindByMainDirectory,
      hasDeleteSession: caps.hasDeleteSession,
      timerKey: caps.timerKey,
      storageVersion: caps.storageVersion,
      sessionBackend: sessionPersistence.kind,
      sessionSupportsFileSync: sessionPersistence.supportsFileSync,
      sessionSupportsDelete: sessionPersistence.supportsDelete,
      capabilities: caps.capabilities,
    }
    return {
      config: cfgLoaded,
      env,
      runtimeCompat,
      credentialsStatus,
      progress,
      lastResult: lastResult || history[0] || null,
      history,
      modulesInfo,
      discoveredPluginData,
      systemProxy,
    }
  }

  async function getTrash() {
    const entries = await listTrash(env.trashDir)
    return { entries }
  }

  async function restoreTrash(id, targetPath = '') {
    return restoreFromTrash(env.trashDir, id, targetPath)
  }

  async function clearAllTrash() {
    const cleared = await clearTrash(env.trashDir)
    return { cleared }
  }

  async function analyzeResult({ id = null, useModel = true } = {}) {
    const history = await loadHistory()
    const target = id
      ? (history.find((h) => h.id === id) || (lastResult?.id === id ? lastResult : null))
      : (lastResult || history[0] || null)
    if (!target) {
      return { ok: false, error: '暂无可分析的同步记录。' }
    }
    return analyzeSyncResult(ctx, target, { useModel })
  }

  return {
    env,
    loadConfig,
    saveConfig,
    saveCredentials,
    getCredentialsStatus,
    testConnection,
    runSync,
    stopSync,
    getRefreshState: () => ({ instanceId, revision: refreshRevision, running }),
    getState,
    getTrash,
    restoreTrash,
    clearAllTrash,
    analyzeResult,
    isRunning: () => running,
  }
}
