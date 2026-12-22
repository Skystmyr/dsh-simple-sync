import fs from 'node:fs/promises'
import fsSync from 'node:fs'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
import {
  atomicWriteFile,
  atomicWriteJson,
  ensureDir,
  isExcludedPath,
  moveToTrash,
  normalizeRelPath,
  readJsonSafe,
  removeEmptyParentDirs,
  sha256Buffer,
  walkFiles,
} from '../utils.js'
import {
  autoMapWorkspacePath,
  decodePortableWsSegment,
  decodeSessionCwd,
  encodePortableWsSegment,
  encodeSessionCwd,
  fromPortablePath,
  toPortablePath,
} from '../paths.js'
import { decryptPayload, encryptPayload } from './crypto.js'
import { checkProfilePnpmHealth } from '../diagnostics.js'

const SELF_PLUGIN_NAMES = new Set(['dsh-simple-sync', 'simple-sync'])

const SKIPPED_STORAGE_NAMES = new Set([
  'workspace.json',
  'dsh_prompt.json',
  'cost-meter',
  'dsh-context',
  'session_projcache',
  'session_projcache.json',
  'remote_config',
])

function getService(ctx, name) {
  if (!ctx) return null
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

async function statSafe(p) {
  try {
    return await fs.stat(p)
  } catch {
    return null
  }
}

function makeFileItem(relPath, absPath, size, mtimeMs) {
  return {
    relPath,
    absPath,
    size: Number(size) || 0,
    mtimeMs: Math.round(Number(mtimeMs) || 0),
    readBuffer: () => fs.readFile(absPath),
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

function sanitizeBucketName(raw) {
  const cleaned = String(raw || '')
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
  return cleaned || 'custom'
}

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

export function isBackgroundSessionRelPath(relPath) {
  const norm = normalizeRelPath(relPath)
  if (!norm.startsWith('sessions/')) return false
  const parts = norm.split('/')
  if (parts.length < 3) return false
  return isBackgroundSessionId(parts[2])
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

function normalizeSessionIdBare(sessionId) {
  const s = String(sessionId || '')
  return s.startsWith('session-') ? s.slice('session-'.length) : s
}

function isSelfRow(row) {
  if (!row || typeof row !== 'object') return false
  const id = String(row.id || '').toLowerCase()
  const name = String(row.name || '').toLowerCase()
  return (
    SELF_PLUGIN_NAMES.has(id) ||
    SELF_PLUGIN_NAMES.has(name) ||
    id.includes('simple-sync') ||
    name.includes('simple-sync')
  )
}

function stripNoiseFields(value) {
  if (Array.isArray(value)) {
    return value.map(stripNoiseFields)
  }
  if (value && typeof value === 'object') {
    const out = {}
    for (const [k, v] of Object.entries(value)) {
      if (k === 'revision' || k === '_revision') continue
      out[k] = stripNoiseFields(v)
    }
    return out
  }
  return value
}

function classifyConfigGroup(row) {
  const id = String(row?.id || '').toLowerCase()
  const rawName = String(row?.name || '').toLowerCase()
  const unscopedName = rawName.replace(/^@[^/]+\//, '')
  const combined = `${id} ${unscopedName}`
  if (/\bmcp\b|mcp-|dsh-mcp|connector/.test(combined)) return 'mcp'
  if (/\bllm\b|llm-|model|provider|openai|anthropic|deepseek|gemini|pi-ai|claude/.test(combined)) return 'models'
  if (/prompt|instruction|preset/.test(combined)) return 'prompts'
  return 'settings'
}

function getPluginDataSelections(cfg) {
  const sel = cfg?.pluginDataSelections && typeof cfg.pluginDataSelections === 'object' ? cfg.pluginDataSelections : {}
  const items = cfg?.pluginDataItems && typeof cfg.pluginDataItems === 'object' ? cfg.pluginDataItems : {}
  return { ...sel, ...items }
}

function isBucketSelected(selections, keys, defaultVal = true) {
  for (const k of keys) {
    if (typeof selections[k] === 'boolean') return selections[k]
  }
  return defaultVal
}

async function readWorkspaceListLocal(env, ctx) {
  const results = []
  const byId = new Map()
  const wsJsonPath = path.join(env.dshHome, 'storages', 'workspace.json')
  const wsJson = await readJsonSafe(wsJsonPath, null)

  const wsReg = getService(ctx, 'workspaceRegistry')
  if (wsReg && typeof wsReg.list === 'function') {
    try {
      const listed = await wsReg.list()
      const arr = Array.isArray(listed) ? listed : Array.isArray(listed?.workspaces) ? listed.workspaces : []
      for (const item of arr) {
        if (!item || typeof item !== 'object') continue
        const id = item.id || item.workspaceId || ''
        const entry = {
          id,
          path: item.path || '',
          title: item.title || '',
          sessionIds: Array.isArray(item.sessionIds) ? [...item.sessionIds] : [],
          createdAt: item.createdAt || null,
          updatedAt: item.updatedAt || null,
        }
        results.push(entry)
        if (id) byId.set(id, entry)
      }
    } catch {
      // Fall through to workspace.json
    }
  }

  const tableWs = wsJson?.tables?.workspaces
  if (tableWs && typeof tableWs === 'object') {
    const orderIds = Array.isArray(wsJson?.global?.workspaceIds) ? wsJson.global.workspaceIds : Object.keys(tableWs)
    const seen = new Set()
    const orderedKeys = [...orderIds, ...Object.keys(tableWs)]
    for (const id of orderedKeys) {
      if (seen.has(id) || !tableWs[id]) continue
      seen.add(id)
      const rec = tableWs[id]
      if (byId.has(id)) {
        const existing = byId.get(id)
        if (!existing.sessionIds.length && Array.isArray(rec.sessionIds)) {
          existing.sessionIds = [...rec.sessionIds]
        }
        if (!existing.title && rec.title) existing.title = rec.title
        if (!existing.path && rec.path) existing.path = rec.path
        if (!existing.createdAt && rec.createdAt) existing.createdAt = rec.createdAt
        if (!existing.updatedAt && rec.updatedAt) existing.updatedAt = rec.updatedAt
      } else {
        const entry = {
          id,
          path: rec.path || '',
          title: rec.title || '',
          sessionIds: Array.isArray(rec.sessionIds) ? [...rec.sessionIds] : [],
          createdAt: rec.createdAt || null,
          updatedAt: rec.updatedAt || null,
        }
        results.push(entry)
        byId.set(id, entry)
      }
    }
  }

  return {
    workspaces: results,
    wsJson,
    wsJsonPath,
    defaultWorkspaceId: wsJson?.global?.defaultWorkspaceId || null,
    workspaceIds: Array.isArray(wsJson?.global?.workspaceIds)
      ? [...wsJson.global.workspaceIds]
      : results.map((w) => w.id).filter(Boolean),
    archivedSessionIds: Array.isArray(wsJson?.global?.archivedSessionIds) ? [...wsJson.global.archivedSessionIds] : [],
    pinnedSessionIds: Array.isArray(wsJson?.global?.pinnedSessionIds) ? [...wsJson.global.pinnedSessionIds] : [],
  }
}

async function buildEncodedWorkspaceLookup(env, ctx, cfg, baseline = null) {
  const byEncoded = new Map()
  const { workspaces } = await readWorkspaceListLocal(env, ctx)

  const registerPath = (absPath, title = '') => {
    if (!absPath || typeof absPath !== 'string') return
    const encoded = encodeSessionCwd(absPath)
    if (!byEncoded.has(encoded)) {
      const portablePath = toPortablePath(absPath, env, cfg?.pathMappings)
      byEncoded.set(encoded, {
        absPath,
        portablePath,
        wsSegment: encodePortableWsSegment(portablePath),
        title,
      })
    }
  }

  for (const ws of workspaces) {
    registerPath(ws.path, ws.title)
  }

  // Enrich from prior baseline ws~ segments so unmapped workspace session directories
  // keep their canonical ws~... sync key instead of being re-uploaded under raw --...-- names
  if (baseline?.entries && typeof baseline.entries === 'object') {
    const seenSegments = new Set()
    for (const relPath of Object.keys(baseline.entries)) {
      if (!relPath.startsWith('sessions/ws~')) continue
      const seg = relPath.split('/')[1]
      if (!seg || seenSegments.has(seg)) continue
      seenSegments.add(seg)
      const portablePath = decodePortableWsSegment(seg)
      if (!portablePath) continue
      const mapped = autoMapWorkspacePath(portablePath, '', env, workspaces, cfg?.pathMappings)
      if (mapped?.localPath) {
        const encoded = encodeSessionCwd(mapped.localPath)
        if (!byEncoded.has(encoded)) {
          byEncoded.set(encoded, {
            absPath: mapped.localPath,
            portablePath,
            wsSegment: seg,
            title: '',
          })
        }
      }
    }
  }

  // Also enrich from session_projcache.json if available (best-effort)
  const projCache = await readJsonSafe(path.join(env.dshHome, 'storages', 'session_projcache.json'), null)
  const sessionsTable = projCache?.tables?.sessions
  if (sessionsTable && typeof sessionsTable === 'object') {
    for (const rec of Object.values(sessionsTable)) {
      const cwd = rec?.identity?.cwd
      if (typeof cwd === 'string' && cwd.trim()) {
        registerPath(cwd.trim(), '')
      }
    }
  }

  return { byEncoded, workspaces }
}

// ---- Plugin Data Discovery -------------------------------------------------

function getPresetPluginDataDefs(env) {
  return [
    {
      id: 'mnemon',
      selectionKeys: ['mnemon'],
      bucket: 'mnemon',
      label: 'Mnemon 记忆库 (~/.mnemon)',
      kind: 'dir',
      absPath: env.mnemonDir,
      defaultSelected: true,
      isPreset: true,
    },
    {
      id: 'prompts',
      selectionKeys: ['prompts'],
      bucket: 'prompts',
      label: '提示词库 (dsh_prompt.json)',
      kind: 'file',
      absPath: path.join(env.dshHome, 'storages', 'dsh_prompt.json'),
      defaultSelected: true,
      isPreset: true,
    },
    {
      id: 'dreamSkin',
      selectionKeys: ['dreamSkin', 'dream-skin'],
      bucket: 'dream-skin',
      label: 'Dream Skin 皮肤配置',
      kind: 'file',
      absPath: path.join(env.dshHome, 'dream-skin.json'),
      defaultSelected: true,
      isPreset: true,
    },
    {
      id: 'costMeter',
      selectionKeys: ['costMeter', 'cost-meter'],
      bucket: 'cost-meter',
      label: 'Cost Meter 用量统计',
      kind: 'dir',
      absPath: path.join(env.dshHome, 'storages', 'cost-meter'),
      defaultSelected: true,
      isPreset: true,
    },
    {
      id: 'dshContext',
      selectionKeys: ['dshContext', 'dsh-context'],
      bucket: 'dsh-context',
      label: 'DSH Context 上下文数据',
      kind: 'dir',
      absPath: path.join(env.dshHome, 'storages', 'dsh-context'),
      defaultSelected: true,
      isPreset: true,
    },
    {
      id: 'cuwinRules',
      selectionKeys: ['cuwinRules', 'cuwin-rules'],
      bucket: 'cuwin-rules',
      label: 'CUWin 桌面操作经验与规则',
      kind: 'multi-dir',
      absPath: path.join(env.dshHome, 'dsh-computer-use-win'),
      subDirs: [
        { subBucket: 'experience', absPath: path.join(env.dshHome, 'dsh-computer-use-win', 'experience') },
        { subBucket: 'recipes', absPath: path.join(env.dshHome, 'dsh-computer-use-win', 'recipes') },
      ],
      defaultSelected: true,
      isPreset: true,
    },
  ]
}

async function measureEntry(def) {
  if (def.kind === 'file') {
    const st = await statSafe(def.absPath)
    if (!st || !st.isFile()) return { exists: false, fileCount: 0, totalBytes: 0 }
    return { exists: true, fileCount: 1, totalBytes: st.size }
  }
  if (def.kind === 'multi-dir') {
    let fileCount = 0
    let totalBytes = 0
    let exists = false
    for (const sub of def.subDirs || []) {
      const files = await walkFiles(sub.absPath, { exclude: ['browser-host'] })
      if (files.length > 0 || fsSync.existsSync(sub.absPath)) exists = true
      fileCount += files.length
      totalBytes += files.reduce((acc, f) => acc + f.size, 0)
    }
    return { exists, fileCount, totalBytes }
  }
  const st = await statSafe(def.absPath)
  if (!st || !st.isDirectory()) return { exists: false, fileCount: 0, totalBytes: 0 }
  const files = await walkFiles(def.absPath)
  return {
    exists: true,
    fileCount: files.length,
    totalBytes: files.reduce((acc, f) => acc + f.size, 0),
  }
}

export async function discoverPluginData(env) {
  const discovered = []

  // 1) Presets
  for (const def of getPresetPluginDataDefs(env)) {
    const stats = await measureEntry(def)
    discovered.push({
      id: def.id,
      bucket: def.bucket,
      label: def.label,
      path: def.absPath,
      isPreset: true,
      defaultSelected: def.defaultSelected,
      ...stats,
    })
  }

  // 2) $dshHome/plugin-data/*
  const pluginDataRoot = path.join(env.dshHome, 'plugin-data')
  const pdStat = await statSafe(pluginDataRoot)
  if (pdStat && pdStat.isDirectory()) {
    try {
      const entries = await fs.readdir(pluginDataRoot, { withFileTypes: true })
      for (const entry of entries) {
        if (isExcludedPath(entry.name)) continue
        const absPath = path.join(pluginDataRoot, entry.name)
        const def = {
          kind: entry.isDirectory() ? 'dir' : 'file',
          absPath,
        }
        const stats = await measureEntry(def)
        discovered.push({
          id: `pluginData:${entry.name}`,
          bucket: `plugin-data-dir/${entry.name}`,
          label: `插件数据: ${entry.name}`,
          path: absPath,
          isPreset: false,
          group: 'pluginDataDir',
          defaultSelected: true,
          ...stats,
        })
      }
    } catch {
      // Ignore unreadable plugin-data dir
    }
  }

  // 3) Auto-discovered non-cache items under $dshHome/storages/*
  const storagesRoot = path.join(env.dshHome, 'storages')
  const stStat = await statSafe(storagesRoot)
  if (stStat && stStat.isDirectory()) {
    try {
      const entries = await fs.readdir(storagesRoot, { withFileTypes: true })
      for (const entry of entries) {
        const lower = entry.name.toLowerCase()
        if (SKIPPED_STORAGE_NAMES.has(lower) || lower.startsWith('session_projcache') || isExcludedPath(entry.name)) {
          continue
        }
        const absPath = path.join(storagesRoot, entry.name)
        const def = {
          kind: entry.isDirectory() ? 'dir' : 'file',
          absPath,
        }
        const stats = await measureEntry(def)
        discovered.push({
          id: `storage:${entry.name}`,
          bucket: `storage-${entry.name}`,
          label: `存储项: ${entry.name}`,
          path: absPath,
          isPreset: false,
          group: 'discoveredStorages',
          defaultSelected: true,
          ...stats,
        })
      }
    } catch {
      // Ignore unreadable storages dir
    }
  }

  return discovered
}

// ---- Module 1: meta/plugins.json -------------------------------------------

async function collectPluginsModule(env, ctx, cfg, items, warnings) {
  const pkgPath = path.join(env.profileDir, 'package.json')
  const pkgStat = await statSafe(pkgPath)
  const pkg = await readJsonSafe(pkgPath, null)
  const bundles = Array.isArray(pkg?.dsh?.profile?.bundles) ? [...pkg.dsh.profile.bundles] : []
  const rawDeps = pkg?.dependencies && typeof pkg.dependencies === 'object' ? pkg.dependencies : {}

  const dependencies = {}
  for (const [name, spec] of Object.entries(rawDeps)) {
    if (typeof spec !== 'string') continue
    if (spec.startsWith('link:')) {
      const targetRaw = spec.slice('link:'.length)
      const resolved = path.isAbsolute(targetRaw) ? targetRaw : path.resolve(env.profileDir, targetRaw)
      const portablePath = toPortablePath(resolved, env, cfg?.pathMappings)
      dependencies[name] = {
        spec,
        isLocalLink: true,
        portablePath,
      }
    } else if (spec.startsWith('file:')) {
      const targetRaw = spec.slice('file:'.length)
      const resolved = path.isAbsolute(targetRaw) ? targetRaw : path.resolve(env.profileDir, targetRaw)
      const portablePath = toPortablePath(resolved, env, cfg?.pathMappings)
      dependencies[name] = {
        spec,
        isLocalLink: true,
        portablePath,
      }
    } else {
      dependencies[name] = {
        spec,
        isLocalLink: false,
      }
    }
  }

  const bundlesState = {}
  const pluginsState = {}
  const pm = getService(ctx, 'pluginManager')
  if (pm) {
    try {
      if (typeof pm.listBundles === 'function') {
        const res = await pm.listBundles()
        const arr = Array.isArray(res) ? res : Array.isArray(res?.entries) ? res.entries : Array.isArray(res?.bundles) ? res.bundles : Array.isArray(res?.items) ? res.items : []
        for (const b of arr) {
          const bName = b?.name || b?.id || b?.packageName
          if (bName && (b.installed || b.enabled) && typeof b.enabled === 'boolean') {
            bundlesState[bName] = b.enabled
          }
        }
      }
    } catch (err) {
      warnings.push(`读取插件包状态失败: ${err?.message || String(err)}`)
    }
    try {
      if (typeof pm.listPlugins === 'function') {
        const res = await pm.listPlugins()
        const arr = Array.isArray(res) ? res : Array.isArray(res?.entries) ? res.entries : Array.isArray(res?.plugins) ? res.plugins : Array.isArray(res?.items) ? res.items : []
        for (const p of arr) {
          const pId = p?.entryId || p?.patchId || p?.id || p?.name
          if (pId && !p?.readOnlyReason && typeof p.enabled === 'boolean') {
            pluginsState[pId] = p.enabled
          }
        }
      }
    } catch (err) {
      warnings.push(`读取插件启停状态失败: ${err?.message || String(err)}`)
    }
  }

  if (!pkg && Object.keys(bundlesState).length === 0 && Object.keys(pluginsState).length === 0) {
    return
  }

  const payload = {
    schemaVersion: 1,
    bundles,
    dependencies,
    bundlesState,
    pluginsState,
  }
  items.set('meta/plugins.json', makeJsonItem('meta/plugins.json', payload, pkgStat?.mtimeMs || Date.now()))
}

async function handleLocalLinkPluginUpdate(bundleName, localDir, cfg, warnings) {
  const isGitRepo = fsSync.existsSync(path.join(localDir, '.git'))
  if (!isGitRepo) {
    warnings.push(`本地 link 插件 "${bundleName}" 仅同步清单与启停状态，源码目录 (${localDir}) 非 Git 仓库，需手动同步代码`)
    return
  }
  if (cfg?.autoPullLocalLinkPlugins === true) {
    try {
      const { stdout: statusOut } = await execFileAsync('git', ['-C', localDir, 'status', '--porcelain'], {
        timeout: 10000,
        windowsHide: true,
      })
      if (String(statusOut || '').trim()) {
        warnings.push(`本地 link 插件 "${bundleName}" 工作区有未提交改动，已跳过自动 git pull (${localDir})`)
        return
      }
      const { stdout: pullOut } = await execFileAsync('git', ['-C', localDir, 'pull', '--ff-only'], {
        timeout: 15000,
        windowsHide: true,
      })
      if (!/already up to date/i.test(String(pullOut || ''))) {
        warnings.push(`本地 link 插件 "${bundleName}" 已自动执行 git pull 更新源码，重启 DSH 后生效 (${localDir})`)
      }
    } catch (err) {
      warnings.push(`本地 link 插件 "${bundleName}" 自动 git pull 失败 (${err?.message || String(err)})，请手动在 ${localDir} 更新`)
    }
    return
  }
  warnings.push(`本地 link 插件 "${bundleName}" 仅同步清单与启停状态，源码需手动在 ${localDir} 执行 git pull（或在配置开启 autoPullLocalLinkPlugins）`)
}

async function applyPluginsModule(env, ctx, cfg, buffer, { trashRoot }) {
  const warnings = []
  const remote = JSON.parse(buffer.toString('utf8'))
  const pkgPath = path.join(env.profileDir, 'package.json')
  if (trashRoot && fsSync.existsSync(pkgPath)) {
    await moveToTrash(trashRoot, 'meta/plugins.json', pkgPath, 'overwritten')
  }

  const remoteBundles = Array.isArray(remote?.bundles) ? remote.bundles : []
  const remoteDeps = remote?.dependencies && typeof remote.dependencies === 'object' ? remote.dependencies : {}
  const remoteBundlesState = remote?.bundlesState && typeof remote.bundlesState === 'object' ? remote.bundlesState : {}
  const remotePluginsState = remote?.pluginsState && typeof remote.pluginsState === 'object' ? remote.pluginsState : {}

  const pm = getService(ctx, 'pluginManager')
  if (pm && (typeof pm.installBundle === 'function' || typeof pm.setBundleEnabled === 'function' || typeof pm.setPluginEnabled === 'function')) {
    // Live DSH runtime: invoke pluginManager strictly sequentially
    const currentBundlesMap = new Map()
    if (typeof pm.listBundles === 'function') {
      try {
        const res = await pm.listBundles()
        const arr = Array.isArray(res) ? res : Array.isArray(res?.entries) ? res.entries : Array.isArray(res?.bundles) ? res.bundles : Array.isArray(res?.items) ? res.items : []
        for (const b of arr) {
          const bName = b?.name || b?.id || b?.packageName
          if (bName) currentBundlesMap.set(bName, b)
        }
      } catch (err) {
        warnings.push(`列出当前已安装插件包失败: ${err?.message || String(err)}`)
      }
    }

    // Pre-check local pnpm store health before invoking pluginManager
    const pnpmHealth = checkProfilePnpmHealth(env.profileDir)
    if (!pnpmHealth.ok) {
      for (const issue of pnpmHealth.issues) {
        warnings.push(`pnpm 环境预检: ${issue.message}（${issue.hint}）`)
      }
    }

    const isStoreError = (text) => /ERR_PNPM_UNEXPECTED_STORE|Unexpected store location/i.test(String(text || ''))
    let abortStoreMismatch = false

    // 1) Install missing bundles sequentially
    const localPkgNow = await readJsonSafe(pkgPath, null)
    const localDeclaredBundles = new Set(
      Array.isArray(localPkgNow?.dsh?.profile?.bundles) ? localPkgNow.dsh.profile.bundles : [],
    )
    if (typeof pm.installBundle === 'function') {
      for (const bundleName of remoteBundles) {
        if (!bundleName || SELF_PLUGIN_NAMES.has(bundleName)) continue
        const existing = currentBundlesMap.get(bundleName)
        if (
          existing &&
          (existing.installed ||
            existing.builtIn ||
            existing.builtin ||
            existing.readOnlyReason ||
            existing.availability === 'installation' ||
            existing.availability === 'builtin' ||
            existing.availability === 'host')
        ) {
          continue
        }
        const dep = remoteDeps[bundleName]
        // Official @deepseek-ai/* host/built-in bundles have no npm dependency spec in package.json
        // and cannot be installed via installBundle; skip if already declared or host-managed
        if (bundleName.startsWith('@deepseek-ai/') && !dep?.spec) {
          continue
        }
        if (localDeclaredBundles.has(bundleName) && !dep?.spec) {
          continue
        }
        try {
          let res
          if (dep?.isLocalLink) {
            const expanded = fromPortablePath(dep.portablePath || '', env, cfg?.pathMappings)
            if (!expanded || !fsSync.existsSync(expanded)) {
              warnings.push(`本地 link 插件 "${bundleName}" 的目录在本机不存在 (${expanded || dep.portablePath})，已跳过安装`)
              continue
            }
            res = await pm.installBundle(expanded)
          } else {
            const rawSpec = String(dep?.spec || '')
            const isDirectSpec = /^(github:|git\+|https?:|file:|link:)/i.test(rawSpec)
            const spec = isDirectSpec ? rawSpec : rawSpec ? `${bundleName}@${rawSpec}` : bundleName
            res = await pm.installBundle(spec)
          }
          if (res && (res.ok === false || res.status === 'failed' || res.error)) {
            const reason = formatErrorReason(res.error ?? res.message ?? res.status ?? 'unknown error')
            if (isStoreError(reason)) {
              warnings.push(`安装插件包 "${bundleName}" 失败 (ERR_PNPM_UNEXPECTED_STORE): ${reason}。已中止后续批量插件安装。`)
              abortStoreMismatch = true
              break
            }
            warnings.push(`安装插件包 "${bundleName}" 失败: ${reason}`)
          }
        } catch (err) {
          const reason = formatErrorReason(err)
          if (isStoreError(reason)) {
            warnings.push(`安装插件包 "${bundleName}" 失败 (ERR_PNPM_UNEXPECTED_STORE): ${reason}。已中止后续批量插件安装。`)
            abortStoreMismatch = true
            break
          }
          warnings.push(`安装插件包 "${bundleName}" 失败: ${reason}`)
        }
      }
    }

    // 1.5) Notify or optionally auto-pull local link plugins (source code is not synced by meta/plugins.json)
    for (const [depName, dep] of Object.entries(remoteDeps)) {
      if (!dep?.isLocalLink) continue
      const expanded = fromPortablePath(dep.portablePath || '', env, cfg?.pathMappings)
      if (!expanded || !fsSync.existsSync(expanded)) continue
      await handleLocalLinkPluginUpdate(depName, expanded, cfg, warnings)
    }

    // 2) Remove profile-installed removable bundles removed remotely (never remove @deepseek-ai/* or self)
    if (!abortStoreMismatch && typeof pm.removeBundle === 'function' && remoteBundles.length > 0) {
      const remoteSet = new Set(remoteBundles)
      for (const [installedName, info] of currentBundlesMap.entries()) {
        if (
          !info?.installed ||
          !info?.removable ||
          remoteSet.has(installedName) ||
          SELF_PLUGIN_NAMES.has(installedName) ||
          installedName.startsWith('@deepseek-ai/')
        ) {
          continue
        }
        try {
          const res = await pm.removeBundle(installedName)
          if (res && (res.ok === false || res.status === 'failed' || res.error)) {
            const reason = res.error || res.message || res.status || 'unknown error'
            warnings.push(`卸载插件包 "${installedName}" 失败: ${reason}`)
            if (isStoreError(reason)) break
          }
        } catch (err) {
          const reason = err?.message || String(err)
          warnings.push(`卸载插件包 "${installedName}" 失败: ${reason}`)
          if (isStoreError(reason)) break
        }
      }
    }

    // 3) Sync bundle enabled states sequentially
    if (typeof pm.setBundleEnabled === 'function') {
      for (const [bName, enabled] of Object.entries(remoteBundlesState)) {
        if (SELF_PLUGIN_NAMES.has(bName) || typeof enabled !== 'boolean') continue
        const cur = currentBundlesMap.get(bName)
        if (!cur || cur.enabled === enabled || cur.readOnlyReason) continue
        try {
          await pm.setBundleEnabled(bName, enabled)
        } catch (err) {
          warnings.push(`设置插件包 "${bName}" 状态失败: ${err?.message || String(err)}`)
        }
      }
    }

    // 4) Sync plugin enabled states sequentially
    if (typeof pm.setPluginEnabled === 'function') {
      const currentPluginsMap = new Map()
      if (typeof pm.listPlugins === 'function') {
        try {
          const res = await pm.listPlugins()
          const arr = Array.isArray(res) ? res : Array.isArray(res?.entries) ? res.entries : Array.isArray(res?.plugins) ? res.plugins : Array.isArray(res?.items) ? res.items : []
          for (const p of arr) {
            const pId = p?.entryId || p?.patchId || p?.id || p?.name
            if (pId) currentPluginsMap.set(pId, p)
          }
        } catch {
          // Ignore
        }
      }
      for (const [pId, enabled] of Object.entries(remotePluginsState)) {
        if (SELF_PLUGIN_NAMES.has(pId) || pId.includes('simple-sync') || typeof enabled !== 'boolean') continue
        const cur = currentPluginsMap.get(pId)
        if (!cur || cur.enabled === enabled || cur.readOnlyReason) continue
        try {
          await pm.setPluginEnabled(cur.entryId || pId, enabled)
        } catch (err) {
          warnings.push(`设置插件 "${pId}" 状态失败: ${err?.message || String(err)}`)
        }
      }
    }

    const st = await statSafe(pkgPath)
    return { applied: true, warnings, localMtimeMs: st?.mtimeMs || Date.now() }
  }

  // Fallback for offline / unit-test environments without ctx.pluginManager
  const existingPkg = (await readJsonSafe(pkgPath, null)) || {
    name: `dsh-profile-${env.profileName || 'desktop'}`,
    private: true,
    dsh: { profile: { bundles: [] } },
    dependencies: {},
  }
  const nextDeps = { ...(existingPkg.dependencies || {}) }
  const appliedBundles = []

  for (const bundleName of remoteBundles) {
    const dep = remoteDeps[bundleName]
    if (dep?.isLocalLink) {
      const expanded = fromPortablePath(dep.portablePath || '', env, cfg?.pathMappings)
      if (!expanded || !fsSync.existsSync(expanded)) {
        warnings.push(`本地 link 插件 "${bundleName}" 的目录在本机不存在 (${expanded || dep.portablePath})，已跳过写入`)
        continue
      }
      nextDeps[bundleName] = `link:${expanded.replace(/\\/g, '/')}`
    } else if (dep?.spec) {
      nextDeps[bundleName] = dep.spec
    }
    appliedBundles.push(bundleName)
  }

  // Also expand any dependency not in bundles list
  for (const [depName, dep] of Object.entries(remoteDeps)) {
    if (nextDeps[depName]) continue
    if (dep?.isLocalLink) {
      const expanded = fromPortablePath(dep.portablePath || '', env, cfg?.pathMappings)
      if (!expanded || !fsSync.existsSync(expanded)) {
        warnings.push(`本地 link 依赖 "${depName}" 的目录在本机不存在 (${expanded || dep.portablePath})，已跳过`)
        continue
      }
      nextDeps[depName] = `link:${expanded.replace(/\\/g, '/')}`
    } else if (dep?.spec) {
      nextDeps[depName] = dep.spec
    }
  }

  existingPkg.dsh = existingPkg.dsh || {}
  existingPkg.dsh.profile = existingPkg.dsh.profile || {}
  existingPkg.dsh.profile.bundles = appliedBundles
  existingPkg.dependencies = nextDeps

  await atomicWriteJson(pkgPath, existingPkg)
  const st = await statSafe(pkgPath)
  return { applied: true, warnings, localMtimeMs: st?.mtimeMs || Date.now(), localSize: buffer.length }
}

// ---- Module 2: sessions/<wsKey>/<sessionId>/<filename> ---------------------

async function collectSessionsModule(env, ctx, cfg, items, warnings, baseline = null) {
  const persistence = getService(ctx, 'sessionPersistence')
  if (persistence && typeof persistence.flush === 'function') {
    try {
      await persistence.flush()
    } catch (err) {
      warnings.push(`会话落盘 flush 失败（仍将继续扫描）: ${err?.message || String(err)}`)
    }
  }

  const sessionsRoot = path.join(env.dshHome, 'sessions')
  const rootStat = await statSafe(sessionsRoot)
  if (!rootStat || !rootStat.isDirectory()) return

  const { byEncoded } = await buildEncodedWorkspaceLookup(env, ctx, cfg, baseline)
  const excludeBg = cfg?.excludeBackgroundSessions === true

  let wsDirs
  try {
    wsDirs = await fs.readdir(sessionsRoot, { withFileTypes: true })
  } catch {
    return
  }

  // Scan 100% of all historical sessions with NO count limit
  for (const wsDir of wsDirs) {
    if (!wsDir.isDirectory()) continue
    const encodedWs = wsDir.name
    if (isExcludedPath(encodedWs)) continue

    const known = byEncoded.get(encodedWs)
    const logicalWsSegment = known ? known.wsSegment : encodedWs
    const wsAbsDir = path.join(sessionsRoot, encodedWs)

    let sessEntries
    try {
      sessEntries = await fs.readdir(wsAbsDir, { withFileTypes: true })
    } catch {
      continue
    }

    for (const sessEntry of sessEntries) {
      const sessionId = sessEntry.name
      if (isExcludedPath(sessionId)) continue
      if (excludeBg && isBackgroundSessionId(sessionId)) continue

      const sessAbsPath = path.join(wsAbsDir, sessionId)
      if (sessEntry.isDirectory()) {
        const files = await walkFiles(sessAbsPath)
        for (const f of files) {
          const relPath = normalizeRelPath(`sessions/${logicalWsSegment}/${sessionId}/${f.relPath}`)
          items.set(relPath, makeFileItem(relPath, f.absPath, f.size, f.mtimeMs))
        }
      } else if (sessEntry.isFile()) {
        const st = await statSafe(sessAbsPath)
        if (!st) continue
        const relPath = normalizeRelPath(`sessions/${logicalWsSegment}/${sessionId}`)
        items.set(relPath, makeFileItem(relPath, sessAbsPath, st.size, st.mtimeMs))
      }
    }
  }
}

async function resolveSessionTargetPath(env, ctx, cfg, relPath) {
  const parts = normalizeRelPath(relPath).split('/')
  if (parts.length < 3 || parts[0] !== 'sessions') {
    throw new Error(`Invalid session sync path: ${relPath}`)
  }
  const wsSegment = parts[1]
  const sessionId = parts[2]
  const restParts = parts.slice(3)

  const { workspaces } = await readWorkspaceListLocal(env, ctx)
  let localEncodedWs = wsSegment
  let autoMappedWarning = null

  if (wsSegment.startsWith('ws~')) {
    const portablePath = decodePortableWsSegment(wsSegment)
    const mapped = autoMapWorkspacePath(portablePath, '', env, workspaces, cfg?.pathMappings)
    localEncodedWs = encodeSessionCwd(mapped.localPath)
    if (mapped.status === 'unmapped') {
      autoMappedWarning = `会话所属工作区 ${portablePath} 在本机未找到，已按路径 ${mapped.localPath} 编码存放`
    }
  } else {
    // Legacy or raw DSH encoded directory (--...--)
    const existingDir = path.join(env.dshHome, 'sessions', wsSegment)
    const matchesExistingWs = workspaces.some((ws) => ws.path && encodeSessionCwd(ws.path) === wsSegment)
    if (!matchesExistingWs && !fsSync.existsSync(existingDir)) {
      const decodedHint = decodeSessionCwd(wsSegment)
      if (decodedHint) {
        const mapped = autoMapWorkspacePath(decodedHint, '', env, workspaces, cfg?.pathMappings)
        if (mapped.status === 'mapped' || mapped.status === 'matched' || mapped.status === 'auto-mapped') {
          localEncodedWs = encodeSessionCwd(mapped.localPath)
        }
      }
    }
  }

  const targetAbsPath = path.join(env.dshHome, 'sessions', localEncodedWs, sessionId, ...restParts)
  return { sessionId, localEncodedWs, targetAbsPath, autoMappedWarning }
}

function isSessionCurrentlyActive(ctx, sessionId) {
  const sessionsSvc = getService(ctx, 'sessions')
  if (!sessionsSvc || typeof sessionsSvc.get !== 'function') return false
  const bare = normalizeSessionIdBare(sessionId)
  const candidates = [sessionId, bare, `session-${bare}`]
  for (const id of candidates) {
    try {
      if (sessionsSvc.get(id)) return true
    } catch {
      // Ignore lookup errors
    }
  }
  return false
}

function getProjCacheTable(ctx) {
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

async function deleteProjCacheEntry(env, ctx, sessionId) {
  const table = getProjCacheTable(ctx)
  if (table && typeof table.delete === 'function') {
    await table.delete(sessionId).catch(() => {})
  }
  const projCachePath = path.join(env.dshHome, 'storages', 'session_projcache', 'sessions', `${sessionId}.json`)
  if (fsSync.existsSync(projCachePath)) {
    await fs.unlink(projCachePath).catch(() => {})
  }
}

function buildSessionSummaryFromObservation(ctx, obs, states) {
  const header = obs?.header
  if (!header?.id) return null
  const metadata = states?.sessionListMetadata || obs?.projections?.values?.sessionListMetadata || null
  const lastPromptAt = typeof metadata?.lastPromptAt === 'number' && Number.isFinite(metadata.lastPromptAt)
    ? metadata.lastPromptAt
    : 0
  const updatedAt = Math.max(Number(header.createdAt) || 0, lastPromptAt)

  let projections
  const rawValues = obs?.projections?.values
  if (rawValues && typeof rawValues === 'object') {
    const projReg = getService(ctx, 'sessionProjections')
    const allowedKeys = projReg && typeof projReg.summaryKeys === 'function'
      ? projReg.summaryKeys()
      : null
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
          val: structuredClone(snapshot.states[key]),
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
      const projCachePath = path.join(env.dshHome, 'storages', 'session_projcache', 'sessions', `${header.id}.json`)
      await atomicWriteJson(projCachePath, { version: 7, record })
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

export async function backfillMissingProjCaches(env, ctx, cfg, { maxCount = 50 } = {}) {
  const table = getProjCacheTable(ctx)
  const query = getService(ctx, 'sessionQuery')
  if (!table || typeof table.get !== 'function' || !query || typeof query.observeSession !== 'function') {
    return 0
  }

  const sessionsRoot = path.join(env.dshHome, 'sessions')
  let wsDirs
  try {
    wsDirs = await fs.readdir(sessionsRoot, { withFileTypes: true })
  } catch {
    return 0
  }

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
      if (excludeBg && isBackgroundSessionId(sid)) continue
      if (isSessionCurrentlyActive(ctx, sid)) continue
      if (!table.get(sid)) {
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

async function applySessionWrite(env, ctx, cfg, relPath, buffer, { trashRoot, mtimeMs }) {
  const warnings = []
  const { sessionId, localEncodedWs, targetAbsPath, autoMappedWarning } = await resolveSessionTargetPath(env, ctx, cfg, relPath)
  if (cfg?.excludeBackgroundSessions === true && isBackgroundSessionId(sessionId)) {
    return { skipped: true, warnings }
  }
  if (isSessionCurrentlyActive(ctx, sessionId)) {
    warnings.push(`会话 ${sessionId} 当前正处于打开状态，已跳过覆盖 ${relPath} 以保护文件锁`)
    return { skipped: true, warnings }
  }
  if (autoMappedWarning) warnings.push(autoMappedWarning)
  const existedBefore = fsSync.existsSync(targetAbsPath)
  if (trashRoot && existedBefore) {
    await moveToTrash(trashRoot, relPath, targetAbsPath, 'overwritten')
  }
  await atomicWriteFile(targetAbsPath, buffer)
  if (mtimeMs) {
    const dt = new Date(mtimeMs)
    await fs.utimes(targetAbsPath, dt, dt).catch(() => {})
  }
  // Invalidate stale projection cache (both in-memory KvTable and disk) BEFORE rebuilding
  if (existedBefore) {
    await deleteProjCacheEntry(env, ctx, sessionId)
  }
  await refreshSessionProjCache(env, ctx, sessionId, { emitLive: true })
  const st = await statSafe(targetAbsPath)
  return {
    applied: true,
    warnings,
    sessionId,
    localEncodedWs,
    targetAbsPath,
    localSize: st?.size ?? buffer.length,
    localMtimeMs: st?.mtimeMs ?? mtimeMs ?? Date.now(),
  }
}

async function applySessionDelete(env, ctx, cfg, relPath, { trashRoot }) {
  const warnings = []
  const { sessionId, targetAbsPath } = await resolveSessionTargetPath(env, ctx, cfg, relPath)
  if (isSessionCurrentlyActive(ctx, sessionId)) {
    warnings.push(`会话 ${sessionId} 当前正处于打开状态，已跳过删除 ${relPath} 以保护文件锁`)
    return { skipped: true, warnings }
  }
  if (fsSync.existsSync(targetAbsPath)) {
    if (trashRoot) {
      await moveToTrash(trashRoot, relPath, targetAbsPath, 'deleted')
    }
    await fs.unlink(targetAbsPath).catch(() => {})
    await removeEmptyParentDirs(path.dirname(targetAbsPath), path.join(env.dshHome, 'sessions'))
  }
  // Also remove orphan projection cache from both memory and disk so deleted sessions do not reappear
  await deleteProjCacheEntry(env, ctx, sessionId)
  if (ctx && typeof ctx.emit === 'function') {
    try {
      ctx.emit('api-session/removed', sessionId)
    } catch {
      // Best-effort live notification
    }
  }
  return { deleted: true, warnings }
}

// ---- Module 3: attachments/<relPath> ---------------------------------------

async function collectAttachmentsModule(env, cfg, items) {
  const attRoot = path.join(env.dshHome, 'attachments', 'v1')
  const maxMB = cfg?.attachmentMaxSizeMB ?? 25
  const maxFileSizeBytes = maxMB > 0 ? maxMB * 1024 * 1024 : 0
  const files = await walkFiles(attRoot, { exclude: ['tmp'], maxFileSizeBytes })
  for (const f of files) {
    const relPath = normalizeRelPath(`attachments/${f.relPath}`)
    items.set(relPath, makeFileItem(relPath, f.absPath, f.size, f.mtimeMs))
  }
}

// ---- Module 4: meta/workspaces.json ----------------------------------------

const WS_TOMBSTONE_TTL_MS = 90 * 24 * 60 * 60 * 1000
const WS_TOMBSTONE_MAX_ENTRIES = 200

function parseTimestampMs(val) {
  if (typeof val === 'number' && Number.isFinite(val) && val > 0) return Math.round(val)
  if (typeof val === 'string' && val.trim()) {
    const ms = Date.parse(val)
    if (Number.isFinite(ms) && ms > 0) return Math.round(ms)
  }
  return 0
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

function normalizeDeletedWorkspacesMap(raw, nowMs = Date.now()) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const entries = []
  for (const [k, v] of Object.entries(raw)) {
    if (!v || typeof v !== 'object') continue
    const portablePath = String(v.portablePath || k || '').trim()
    const key = normWsPathKey(portablePath || k)
    if (!key) continue
    const deletedAtMs = parseTimestampMs(v.deletedAtMs)
    if (deletedAtMs <= 0) continue
    if (nowMs - deletedAtMs > WS_TOMBSTONE_TTL_MS) continue
    entries.push([
      key,
      {
        id: String(v.id || ''),
        portablePath: portablePath || key,
        title: String(v.title || ''),
        deletedAtMs,
        deletedBy: String(v.deletedBy || ''),
      },
    ])
  }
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
    const pKey = normWsPathKey(portablePath)
    if (!pKey) continue
    out[pKey] = {
      id: String(ws.id || ''),
      portablePath,
      title: String(ws.title || ''),
      createdAtMs: parseTimestampMs(ws.createdAtMs || ws.createdAt),
    }
  }
  return out
}

export async function collectWorkspacesPayload(env, ctx, cfg, options = {}) {
  const data = await readWorkspaceListLocal(env, ctx)
  const wsStat = await statSafe(data.wsJsonPath)
  const baselineEntry = options?.baseline?.entries?.['meta/workspaces.json'] || null
  const prevKnown = options?.knownWorkspaces ?? baselineEntry?.knownWorkspaces ?? null
  const prevDeleted = normalizeDeletedWorkspacesMap(
    options?.deletedWorkspaces ?? baselineEntry?.deletedWorkspaces ?? null,
  )

  const workspaces = data.workspaces.map((ws) => {
    const entry = {
      id: ws.id,
      title: ws.title || '',
      portablePath: toPortablePath(ws.path, env, cfg?.pathMappings),
      sessionIds: Array.isArray(ws.sessionIds) ? ws.sessionIds : [],
    }
    const createdAtMs = parseTimestampMs(ws.createdAt)
    if (createdAtMs > 0) entry.createdAtMs = createdAtMs
    return entry
  })

  // Detect explicit local workspace deletions by comparing against the last synced knownWorkspaces baseline.
  // Workspaces that were never in knownWorkspaces (e.g., unmapped remote workspaces or first run after upgrade)
  // are NEVER marked as deleted here.
  const deletedWorkspaces = { ...prevDeleted }
  const currentByKey = new Map()
  const currentIds = new Set()
  for (const ws of workspaces) {
    const pKey = normWsPathKey(ws.portablePath)
    if (pKey) currentByKey.set(pKey, ws)
    if (ws.id) currentIds.add(ws.id)
  }

  // If a previously deleted workspace was re-created locally (newer createdAtMs), clear its tombstone
  for (const [pKey, tomb] of Object.entries(deletedWorkspaces)) {
    const cur = currentByKey.get(pKey)
    if (cur && (cur.createdAtMs || 0) > tomb.deletedAtMs) {
      delete deletedWorkspaces[pKey]
    }
  }

  if (cfg?.syncWorkspaceDeletions !== false && prevKnown && typeof prevKnown === 'object') {
    const nowMs = Date.now()
    for (const [rawKey, prev] of Object.entries(prevKnown)) {
      if (!prev || typeof prev !== 'object') continue
      const pKey = normWsPathKey(prev.portablePath || rawKey)
      if (!pKey) continue
      const stillExists = currentByKey.has(pKey) || (prev.id && currentIds.has(prev.id))
      if (!stillExists && !deletedWorkspaces[pKey]) {
        const deletedAtMs = Math.max(nowMs, (parseTimestampMs(prev.createdAtMs) || 0) + 1)
        deletedWorkspaces[pKey] = {
          id: String(prev.id || ''),
          portablePath: String(prev.portablePath || rawKey),
          title: String(prev.title || ''),
          deletedAtMs,
          deletedBy: String(cfg?.deviceName || ''),
        }
      }
    }
  }

  const normalizedDeleted = normalizeDeletedWorkspacesMap(deletedWorkspaces)
  if (workspaces.length === 0 && !data.wsJson && Object.keys(normalizedDeleted).length === 0) return null

  const payload = {
    schemaVersion: 1,
    defaultWorkspaceId: data.defaultWorkspaceId ?? null,
    workspaceIds: data.workspaceIds,
    archivedSessionIds: data.archivedSessionIds,
    pinnedSessionIds: data.pinnedSessionIds,
    workspaces,
    ...(Object.keys(normalizedDeleted).length > 0 ? { deletedWorkspaces: normalizedDeleted } : {}),
  }
  const item = makeJsonItem('meta/workspaces.json', payload, wsStat?.mtimeMs || Date.now())
  return {
    payload,
    item,
    mtimeMs: wsStat?.mtimeMs || Date.now(),
    knownWorkspaces: buildKnownWorkspacesMap(workspaces, env, cfg),
    deletedWorkspaces: normalizedDeleted,
  }
}

async function collectWorkspacesModule(env, ctx, cfg, items, baseline = null) {
  const collected = await collectWorkspacesPayload(env, ctx, cfg, { baseline })
  if (!collected) return
  items.set('meta/workspaces.json', collected.item)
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

/**
 * Structurally merge two meta/workspaces.json payloads so two devices never wipe out
 * each other's workspace registrations, sessionIds memberships, or archivedSessionIds,
 * while propagating explicit workspace deletions via tombstones (`deletedWorkspaces`).
 *
 * - On conflict (both modified or no prior baseline): full union of workspaces,
 *   per-workspace sessionIds, archivedSessionIds, pinnedSessionIds, and deletedWorkspaces.
 * - On local-modified (remote unchanged): preserves any remote workspace whose
 *   directory does not exist locally (unmapped) unless it has an explicit tombstone,
 *   and preserves remote-only/background archivedSessionIds.
 * - Tombstone resolution: a tombstone removes a matching workspace if `deletedAtMs >= createdAtMs`;
 *   re-creating a workspace after deletion (`createdAtMs > deletedAtMs`) clears the older tombstone.
 */
export function mergeWorkspacesPayloads(localPayload, remotePayload, options = {}) {
  const {
    reason = 'conflict',
    localMtimeMs = 0,
    remoteMtimeMs = 0,
    env = {},
    pathMappings = {},
    syncWorkspaceDeletions = true,
  } = options
  const localObj = localPayload && typeof localPayload === 'object' ? localPayload : null
  const remoteObj = remotePayload && typeof remotePayload === 'object' ? remotePayload : null
  if (!localObj && !remoteObj) return null
  if (!remoteObj) return localObj
  if (!localObj) return remoteObj

  const isLocalOnlyEdit = reason === 'local-modified'
  const localWsList = Array.isArray(localObj.workspaces) ? localObj.workspaces : []
  const remoteWsList = Array.isArray(remoteObj.workspaces) ? remoteObj.workspaces : []

  // Merge workspace deletion tombstones (keep newest deletedAtMs per portablePath key)
  const mergedDeleted = normalizeDeletedWorkspacesMap(remoteObj.deletedWorkspaces)
  const localDeleted = normalizeDeletedWorkspacesMap(localObj.deletedWorkspaces)
  for (const [k, tomb] of Object.entries(localDeleted)) {
    if (!mergedDeleted[k] || tomb.deletedAtMs > mergedDeleted[k].deletedAtMs) {
      mergedDeleted[k] = tomb
    }
  }

  const mergedWorkspaces = []
  const byPathKey = new Map()
  const byId = new Map()

  const addOrMergeWs = (ws, preferNewerMeta = false) => {
    if (!ws || typeof ws !== 'object') return
    const pKey = normWsPathKey(ws.portablePath)
    const existing = (pKey && byPathKey.get(pKey)) || (ws.id && byId.get(ws.id)) || null
    const incomingIds = dedupeStrings(ws.sessionIds)
    const incomingCreatedMs = parseTimestampMs(ws.createdAtMs || ws.createdAt)
    if (!existing) {
      const entry = {
        id: ws.id || '',
        title: ws.title || '',
        portablePath: ws.portablePath || '',
        sessionIds: incomingIds,
        ...(incomingCreatedMs > 0 ? { createdAtMs: incomingCreatedMs } : {}),
      }
      mergedWorkspaces.push(entry)
      if (pKey) byPathKey.set(pKey, entry)
      if (entry.id) byId.set(entry.id, entry)
    } else {
      if (preferNewerMeta) {
        if (ws.title) existing.title = ws.title
        if (ws.portablePath) existing.portablePath = ws.portablePath
      } else {
        if (!existing.title && ws.title) existing.title = ws.title
        if (!existing.portablePath && ws.portablePath) existing.portablePath = ws.portablePath
      }
      if (!existing.id && ws.id) {
        existing.id = ws.id
        byId.set(existing.id, existing)
      }
      const prevCreatedMs = parseTimestampMs(existing.createdAtMs)
      const bestCreatedMs = Math.max(prevCreatedMs, incomingCreatedMs)
      if (bestCreatedMs > 0) existing.createdAtMs = bestCreatedMs
      existing.sessionIds = dedupeStrings([...existing.sessionIds, ...incomingIds])
    }
  }

  if (isLocalOnlyEdit) {
    // Local is authoritative for workspaces that exist locally, but preserve remote workspaces
    // whose folders are absent on this machine (unmapped) unless explicitly tombstoned.
    for (const lws of localWsList) {
      addOrMergeWs(lws, true)
    }
    const localForAutoMap = localWsList.map((w) => ({
      id: w.id,
      title: w.title,
      path: fromPortablePath(w.portablePath || '', env, pathMappings),
    }))
    for (const rws of remoteWsList) {
      const pKey = normWsPathKey(rws.portablePath)
      if (syncWorkspaceDeletions && pKey && mergedDeleted[pKey]) {
        const rCreated = parseTimestampMs(rws.createdAtMs || rws.createdAt)
        if (rCreated <= mergedDeleted[pKey].deletedAtMs) {
          continue
        }
      }
      const matchedLocally = (pKey && byPathKey.has(pKey)) || (rws.id && byId.has(rws.id))
      if (matchedLocally) {
        // Keep union of sessionIds if remote had sessions not yet reflected locally
        addOrMergeWs(rws, false)
        continue
      }
      const mapped = autoMapWorkspacePath(rws.portablePath, rws.title, env, localForAutoMap, pathMappings)
      if (mapped.status === 'unmapped') {
        addOrMergeWs(rws, false)
      }
    }
  } else {
    // True conflict or first-time merge: prefer newer side's ordering, union everything
    const remoteNewer = Number(remoteMtimeMs) > Number(localMtimeMs)
    const primary = remoteNewer ? remoteWsList : localWsList
    const secondary = remoteNewer ? localWsList : remoteWsList
    for (const ws of primary) addOrMergeWs(ws, true)
    for (const ws of secondary) addOrMergeWs(ws, false)
  }

  // Resolve tombstones against alive workspaces:
  // - If workspace was re-created AFTER deletion (createdAtMs > deletedAtMs), clear tombstone and keep alive.
  // - Otherwise (deletedAtMs >= createdAtMs), tombstone wins and removes workspace.
  let finalWorkspaces = mergedWorkspaces
  if (syncWorkspaceDeletions && Object.keys(mergedDeleted).length > 0) {
    finalWorkspaces = mergedWorkspaces.filter((ws) => {
      const pKey = normWsPathKey(ws.portablePath)
      let tombKey = pKey && mergedDeleted[pKey] ? pKey : null
      if (!tombKey && ws.id) {
        for (const [k, t] of Object.entries(mergedDeleted)) {
          if (t.id && t.id === ws.id) {
            tombKey = k
            break
          }
        }
      }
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

  // Merge archivedSessionIds:
  // - On conflict: always union so neither device unarchives the other's archived/background tasks.
  // - On local-modified: keep all local archived IDs, PLUS any remote archived background session IDs
  //   (never accidentally unarchive mnemon-* tasks) and any remote archived IDs belonging to unmapped workspaces.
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
      // Never drop background task archives or sessions that weren't explicitly restored to a local workspace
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

  const archivedSet = new Set(mergedArchived)
  const mergedPinned = dedupeStrings([
    ...(Array.isArray(localObj.pinnedSessionIds) ? localObj.pinnedSessionIds : []),
    ...(isLocalOnlyEdit ? [] : Array.isArray(remoteObj.pinnedSessionIds) ? remoteObj.pinnedSessionIds : []),
  ]).filter((sid) => !archivedSet.has(sid))

  const mergedWorkspaceIds = dedupeStrings(finalWorkspaces.map((w) => w.id).filter(Boolean))
  const finalDeleted = normalizeDeletedWorkspacesMap(mergedDeleted)

  return {
    schemaVersion: 1,
    defaultWorkspaceId: localObj.defaultWorkspaceId ?? remoteObj.defaultWorkspaceId ?? null,
    workspaceIds: mergedWorkspaceIds,
    archivedSessionIds: mergedArchived,
    pinnedSessionIds: mergedPinned,
    workspaces: finalWorkspaces,
    ...(Object.keys(finalDeleted).length > 0 ? { deletedWorkspaces: finalDeleted } : {}),
  }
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

async function applyWorkspaceSessionMembership(env, ctx, cfg, pendingState, downloadedSessions = [], warnings = []) {
  const wsReg = getService(ctx, 'workspaceRegistry')
  const mappedWorkspaceSessions = Array.isArray(pendingState?.mappedWorkspaceSessions)
    ? pendingState.mappedWorkspaceSessions
    : []
  const remoteArchived = new Set(Array.isArray(pendingState?.remoteArchived) ? pendingState.remoteArchived : [])
  const remotePinned = new Set(Array.isArray(pendingState?.remotePinned) ? pendingState.remotePinned : [])
  const hasRemoteState = Boolean(pendingState)
  const localState = await readWorkspaceListLocal(env, ctx)

  if (wsReg && typeof wsReg.list === 'function') {
    const liveWorkspaces = (await wsReg.list()) || []
    const liveById = new Map()
    const liveByEncoded = new Map()
    const attachedAnywhere = new Set()

    for (const lw of liveWorkspaces) {
      const lwId = lw?.id || lw?.workspaceId
      if (lwId) liveById.set(lwId, lw)
      if (lw?.path) liveByEncoded.set(encodeSessionCwd(lw.path), lw)
      const curIds = Array.isArray(lw.record?.sessionIds)
        ? lw.record.sessionIds
        : Array.isArray(lw.sessionIds)
          ? lw.sessionIds
          : []
      for (const sid of curIds) attachedAnywhere.add(String(sid))
    }

    // Also include workspace.json sessionIds (since liveWs.sessionIds getter may filter by startup header index)
    for (const ws of localState.workspaces) {
      for (const sid of Array.isArray(ws.sessionIds) ? ws.sessionIds : []) {
        attachedAnywhere.add(String(sid))
      }
    }

    // 1) Attach sessions declared in remote/merged meta/workspaces.json
    for (const entry of mappedWorkspaceSessions) {
      const liveWs = liveById.get(entry.wsId)
      if (!liveWs || typeof liveWs.attachSession !== 'function') continue
      const wsTableRec = localState.wsJson?.tables?.workspaces?.[entry.wsId]
      const curSet = new Set([
        ...(Array.isArray(liveWs.record?.sessionIds) ? liveWs.record.sessionIds : []),
        ...(Array.isArray(liveWs.sessionIds) ? liveWs.sessionIds : []),
        ...(Array.isArray(wsTableRec?.sessionIds) ? wsTableRec.sessionIds : []),
      ])
      // Iterate in reverse because DSH's WorkspaceEntity.attachSession prepends to the front of sessionIds
      for (let idx = entry.sessionIds.length - 1; idx >= 0; idx--) {
        const sid = entry.sessionIds[idx]
        if (!sid || curSet.has(sid) || remoteArchived.has(sid) || isBackgroundSessionId(sid)) continue
        try {
          await liveWs.attachSession(sid)
          wsReg.sessionPaths?.set?.(sid, entry.localPath)
          curSet.add(sid)
          attachedAnywhere.add(sid)
        } catch (err) {
          const msg = formatErrorReason(err)
          if (!/hold no such session|not found/i.test(msg) || sessionExistsOnDiskSync(env, sid)) {
            warnings.push(`绑定会话 ${sid} 到工作区失败: ${msg}`)
          }
        }
      }
    }

    // 2) Fallback auto-grouping: ensure any freshly downloaded non-background, non-archived session
    //    is attached to its matching local workspace by encoded cwd
    const localArchivedNow = new Set([...(localState.archivedSessionIds || []), ...remoteArchived])
    for (const dl of downloadedSessions) {
      const sid = dl?.sessionId
      const encWs = dl?.localEncodedWs
      if (!sid || !encWs || isBackgroundSessionId(sid) || localArchivedNow.has(sid) || attachedAnywhere.has(sid)) {
        continue
      }
      const liveWs = liveByEncoded.get(encWs)
      if (!liveWs || typeof liveWs.attachSession !== 'function') continue
      try {
        await liveWs.attachSession(sid)
        wsReg.sessionPaths?.set?.(sid, liveWs.path)
        attachedAnywhere.add(sid)
      } catch {
        // Best-effort fallback attachment
      }
    }

    if (hasRemoteState) {
      // 3) Sync pinned sessions
      const localPinned = new Set(localState.pinnedSessionIds || [])
      if (typeof wsReg.pinSession === 'function') {
        for (const sid of remotePinned) {
          if (!localPinned.has(sid) && !remoteArchived.has(sid)) {
            await wsReg.pinSession(sid).catch((err) => {
              const msg = formatErrorReason(err)
              if (!/hold no such session|not found/i.test(msg)) {
                warnings.push(`置顶会话 ${sid} 失败: ${msg}`)
              }
            })
          }
        }
      }
      if (typeof wsReg.unpinSession === 'function') {
        for (const sid of localPinned) {
          if (!remotePinned.has(sid)) {
            await wsReg.unpinSession(sid).catch((err) => warnings.push(`取消置顶会话 ${sid} 失败: ${formatErrorReason(err)}`))
          }
        }
      }

      // 4) Sync archived sessions (AFTER sessions have landed on disk!)
      const localArchived = new Set(localState.archivedSessionIds || [])
      if (typeof wsReg.archiveSession === 'function') {
        for (const sid of remoteArchived) {
          if (localArchived.has(sid)) continue
          if (cfg?.excludeBackgroundSessions === true && isBackgroundSessionId(sid) && !sessionExistsOnDiskSync(env, sid)) {
            continue
          }
          await wsReg.archiveSession(sid).catch((err) => {
            const msg = formatErrorReason(err)
            // Silently ignore missing-session errors for unmapped or filtered background sessions
            if (/hold no such session|not found/i.test(msg) && (isBackgroundSessionId(sid) || !sessionExistsOnDiskSync(env, sid))) {
              return
            }
            warnings.push(`归档会话 ${sid} 失败: ${msg}`)
          })
        }
      }
      if (typeof wsReg.unarchiveSession === 'function') {
        for (const sid of localArchived) {
          if (!remoteArchived.has(sid)) {
            // NEVER automatically unarchive Mnemon background task sessions!
            if (isBackgroundSessionId(sid)) continue
            await wsReg.unarchiveSession(sid).catch((err) => warnings.push(`取消归档会话 ${sid} 失败: ${formatErrorReason(err)}`))
          }
        }
      }
    }
    return
  }

  // Offline / unit-test fallback: reconcile any downloaded session not yet listed in workspace.json
  if (downloadedSessions.length > 0 && localState.wsJson?.tables?.workspaces) {
    const wsTable = localState.wsJson.tables.workspaces
    const byEncoded = new Map()
    const attachedAnywhere = new Set()
    for (const [id, rec] of Object.entries(wsTable)) {
      if (rec?.path) byEncoded.set(encodeSessionCwd(rec.path), { id, rec })
      for (const sid of Array.isArray(rec?.sessionIds) ? rec.sessionIds : []) {
        attachedAnywhere.add(String(sid))
      }
    }
    const archivedSet = new Set(localState.wsJson?.global?.archivedSessionIds || [])
    let dirty = false
    for (const dl of downloadedSessions) {
      const sid = dl?.sessionId
      const encWs = dl?.localEncodedWs
      if (!sid || !encWs || isBackgroundSessionId(sid) || archivedSet.has(sid) || attachedAnywhere.has(sid)) {
        continue
      }
      const target = byEncoded.get(encWs)
      if (!target) continue
      if (!Array.isArray(target.rec.sessionIds)) target.rec.sessionIds = []
      target.rec.sessionIds.push(sid)
      attachedAnywhere.add(sid)
      dirty = true
    }
    if (dirty) {
      await atomicWriteJson(localState.wsJsonPath, localState.wsJson)
    }
  }
}

export async function finalizeWorkspacesSync(
  env,
  ctx,
  cfg,
  { pendingWorkspaceState = null, downloadedSessions = [], deletedWorkspaces = null } = {},
) {
  const warnings = []
  if (pendingWorkspaceState || (downloadedSessions && downloadedSessions.length > 0)) {
    await applyWorkspaceSessionMembership(env, ctx, cfg, pendingWorkspaceState, downloadedSessions, warnings)
  }
  if (cfg?.modules?.sessions !== false) {
    await backfillMissingProjCaches(env, ctx, cfg).catch(() => 0)
  }
  const normalizedDeleted = normalizeDeletedWorkspacesMap(deletedWorkspaces)
  const collected = await collectWorkspacesPayload(env, ctx, cfg, {
    knownWorkspaces: null,
    deletedWorkspaces: normalizedDeleted,
  })
  return {
    warnings,
    localHash: collected?.item?.sha256 || null,
    localMtimeMs: collected?.mtimeMs || null,
    localSize: collected?.item?.size || null,
    knownWorkspaces: collected?.knownWorkspaces || {},
    deletedWorkspaces: collected?.deletedWorkspaces || normalizedDeleted,
  }
}

async function applyWorkspacesModule(
  env,
  ctx,
  cfg,
  buffer,
  { trashRoot, deferSessionMembership = false, prevKnownWorkspaces = null },
) {
  const warnings = []
  const unmappedWorkspaces = []
  const newPathMappings = {}
  const remote = JSON.parse(buffer.toString('utf8'))
  const remoteWorkspaces = Array.isArray(remote?.workspaces) ? remote.workspaces : []
  const remoteDeleted = normalizeDeletedWorkspacesMap(remote?.deletedWorkspaces)
  const autoCreateMissing = cfg?.autoCreateMissingWorkspaces !== false
  const syncDeletions = cfg?.syncWorkspaceDeletions !== false
  const wsJsonPath = path.join(env.dshHome, 'storages', 'workspace.json')

  if (trashRoot && fsSync.existsSync(wsJsonPath)) {
    await moveToTrash(trashRoot, 'meta/workspaces.json', wsJsonPath, 'overwritten')
  }

  const localState = await readWorkspaceListLocal(env, ctx)
  const wsReg = getService(ctx, 'workspaceRegistry')
  const isWin = (env?.platform || process.platform) === 'win32'
  const normCmp = (p) => {
    const s = String(p || '').replace(/\\/g, '/').replace(/\/+$/, '')
    return isWin ? s.toLowerCase() : s
  }

  const resolveOrCreateWorkspacePath = async (rws, existingWorkspaces, skipVerb) => {
    const mapped = autoMapWorkspacePath(
      rws.portablePath,
      rws.title,
      env,
      existingWorkspaces,
      cfg?.pathMappings,
    )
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

  if (wsReg && typeof wsReg.create === 'function') {
    // Live DSH runtime: ALWAYS use official workspaceRegistry API, never overwrite workspace.json directly!
    const currentByPath = new Map()
    const currentById = new Map()
    for (const ws of localState.workspaces) {
      if (ws.path) currentByPath.set(normCmp(ws.path), ws)
      if (ws.id) currentById.set(ws.id, ws)
    }

    const liveListBefore = typeof wsReg.list === 'function' ? (await wsReg.list()) || [] : []
    const liveByIdBefore = new Map()
    for (const lw of liveListBefore) {
      const lwId = lw?.id || lw?.workspaceId
      if (lwId) liveByIdBefore.set(lwId, lw)
    }

    // 1) Delete locally registered workspaces that have an effective remote tombstone (keeps disk folder intact)
    const deletedLocalIds = new Set()
    if (syncDeletions && Object.keys(remoteDeleted).length > 0 && typeof wsReg.delete === 'function') {
      const activeRemoteKeys = new Set(remoteWorkspaces.map((w) => normWsPathKey(w.portablePath)).filter(Boolean))
      const activeRemoteIds = new Set(remoteWorkspaces.map((w) => w.id).filter(Boolean))
      for (const lws of localState.workspaces) {
        if (!lws?.id) continue
        const lPortable = lws.path ? toPortablePath(lws.path, env, cfg?.pathMappings) : ''
        const lKey = normWsPathKey(lPortable)
        if ((lKey && activeRemoteKeys.has(lKey)) || activeRemoteIds.has(lws.id)) continue
        const tomb = (lKey && remoteDeleted[lKey]) || Object.values(remoteDeleted).find((t) => t.id && t.id === lws.id)
        if (!tomb) continue
        const lCreatedMs = parseTimestampMs(lws.createdAt)
        const prevKnown = (lKey && prevKnownWorkspaces?.[lKey]) || null
        const sameAsLastSync = Boolean(
          prevKnown &&
          (lCreatedMs === 0 || (parseTimestampMs(prevKnown.createdAtMs) > 0 && parseTimestampMs(prevKnown.createdAtMs) === lCreatedMs)),
        )
        if (!sameAsLastSync && lCreatedMs > tomb.deletedAtMs) continue
        try {
          await wsReg.delete(lws.id)
          deletedLocalIds.add(lws.id)
          if (lws.path) currentByPath.delete(normCmp(lws.path))
          currentById.delete(lws.id)
        } catch (err) {
          warnings.push(`同步删除工作区 "${lws.title || lws.path}" 失败: ${formatErrorReason(err)}`)
        }
      }
    }

    const remainingLocalWorkspaces = localState.workspaces.filter((w) => !deletedLocalIds.has(w.id))

    const mappedOrderIds = []
    const mappedWorkspaceSessions = []
    for (const rws of remoteWorkspaces) {
      const mapped = await resolveOrCreateWorkspacePath(rws, remainingLocalWorkspaces, '创建')
      if (!mapped) continue
      if (mapped.status === 'auto-mapped') {
        newPathMappings[rws.portablePath] = mapped.localPath
      }

      const existing = currentByPath.get(normCmp(mapped.localPath)) || (rws.id ? currentById.get(rws.id) : null)
      let targetWsId = existing?.id || null
      if (!existing) {
        try {
          // Official DSH signature: workspaceRegistry.create(path: string, title?: string)
          const created = await wsReg.create(mapped.localPath, rws.title || undefined)
          const createdId = created?.id || created?.workspaceId || rws.id
          if (createdId) {
            targetWsId = createdId
            mappedOrderIds.push(createdId)
            currentByPath.set(normCmp(mapped.localPath), { id: createdId, path: mapped.localPath, title: rws.title })
          }
        } catch (err) {
          warnings.push(`创建工作区 "${rws.title || mapped.localPath}" 失败: ${formatErrorReason(err)}`)
        }
      } else {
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
      if (targetWsId && Array.isArray(rws.sessionIds) && rws.sessionIds.length > 0) {
        mappedWorkspaceSessions.push({
          wsId: targetWsId,
          localPath: mapped.localPath,
          sessionIds: rws.sessionIds,
        })
      }
    }

    // Reorder workspaces if insertBefore is available
    if (typeof wsReg.insertBefore === 'function' && mappedOrderIds.length > 1) {
      for (let i = 0; i < mappedOrderIds.length - 1; i++) {
        try {
          await wsReg.insertBefore(mappedOrderIds[i], mappedOrderIds[i + 1])
        } catch {
          // Best-effort ordering
        }
      }
    }

    const pendingWorkspaceState = {
      mappedWorkspaceSessions,
      remoteArchived: Array.isArray(remote?.archivedSessionIds) ? remote.archivedSessionIds : [],
      remotePinned: Array.isArray(remote?.pinnedSessionIds) ? remote.pinnedSessionIds : [],
    }

    if (!deferSessionMembership) {
      await applyWorkspaceSessionMembership(env, ctx, cfg, pendingWorkspaceState, [], warnings)
    }

    const updatedPathMappings =
      Object.keys(newPathMappings).length > 0
        ? { ...(cfg?.pathMappings || {}), ...newPathMappings }
        : undefined
    const effectiveCfg = updatedPathMappings ? { ...cfg, pathMappings: updatedPathMappings } : cfg
    const collectedAfter = await collectWorkspacesPayload(env, ctx, effectiveCfg, {
      knownWorkspaces: null,
      deletedWorkspaces: remoteDeleted,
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
    }
  }

  // Offline / unit-test fallback (no ctx.workspaceRegistry): write storages/workspace.json safely
  const existingJson = localState.wsJson || {
    unit: { name: 'workspace', version: 2 },
    global: {
      initialized: true,
      defaultWorkspaceId: null,
      workspaceIds: [],
      archivedSessionIds: [],
      pinnedSessionIds: [],
    },
    tables: { workspaces: {} },
  }

  const existingTable = existingJson.tables?.workspaces || {}
  const existingByPath = new Map()
  for (const [id, rec] of Object.entries(existingTable)) {
    if (rec?.path) existingByPath.set(normCmp(rec.path), { id, rec })
  }

  const nextTables = {}
  const nextIds = []
  for (const rws of remoteWorkspaces) {
    const mapped = await resolveOrCreateWorkspacePath(rws, localState.workspaces, '写入')
    if (!mapped) continue
    if (mapped.status === 'auto-mapped') {
      newPathMappings[rws.portablePath] = mapped.localPath
    }
    const prevRec = existingByPath.get(normCmp(mapped.localPath))?.rec || (rws.id ? existingTable[rws.id] : null)
    const id = rws.id || `ws-${nextIds.length + 1}`
    nextIds.push(id)
    const createdAtIso = prevRec?.createdAt
      || (parseTimestampMs(rws.createdAtMs) > 0 ? new Date(parseTimestampMs(rws.createdAtMs)).toISOString() : new Date().toISOString())
    nextTables[id] = {
      path: mapped.localPath,
      title: rws.title || path.basename(mapped.localPath),
      sessionIds: Array.isArray(rws.sessionIds) ? rws.sessionIds : [],
      createdAt: createdAtIso,
      updatedAt: new Date().toISOString(),
    }
  }

  const nextDoc = {
    unit: existingJson.unit || { name: 'workspace', version: 2 },
    global: {
      initialized: true,
      defaultWorkspaceId: remote?.defaultWorkspaceId ?? null,
      workspaceIds: nextIds,
      archivedSessionIds: Array.isArray(remote?.archivedSessionIds) ? remote.archivedSessionIds : [],
      pinnedSessionIds: Array.isArray(remote?.pinnedSessionIds) ? remote.pinnedSessionIds : [],
    },
    tables: {
      ...(existingJson.tables || {}),
      workspaces: nextTables,
    },
  }

  await atomicWriteJson(wsJsonPath, nextDoc)
  const st = await statSafe(wsJsonPath)
  const updatedPathMappings =
    Object.keys(newPathMappings).length > 0
      ? { ...(cfg?.pathMappings || {}), ...newPathMappings }
      : undefined
  const effectiveCfg = updatedPathMappings ? { ...cfg, pathMappings: updatedPathMappings } : cfg
  const collectedAfter = await collectWorkspacesPayload(env, ctx, effectiveCfg, {
    knownWorkspaces: null,
    deletedWorkspaces: remoteDeleted,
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
  }
}

// ---- Module 5: skills/<relPath> --------------------------------------------

async function collectSkillsModule(env, items) {
  const skillsRoot = path.join(env.dshHome, 'skills')
  const files = await walkFiles(skillsRoot)
  for (const f of files) {
    const relPath = normalizeRelPath(`skills/${f.relPath}`)
    items.set(relPath, makeFileItem(relPath, f.absPath, f.size, f.mtimeMs))
  }
}

// ---- Module 6: config/<group>.json -----------------------------------------

function fallbackConfigFile(env, group) {
  return path.join(env.profileDir, '.dsh-simple-sync-config', `${group}.json`)
}

async function readConfigEditorRows(ctx) {
  const editor = getService(ctx, 'configEditor')
  if (!editor || typeof editor.configuration !== 'function') return null
  const raw = await editor.configuration()
  const list = Array.isArray(raw) ? raw : []
  const rows = []
  for (const item of list) {
    if (!item || typeof item !== 'object') continue
    const entry = item.entry || item
    const id = String(entry?.id || entry?.options?.id || item.id || '')
    const name = String(entry?.name || entry?.moduleName || item.name || '')
    if (!id && !name) continue
    if (isSelfRow({ id, name })) continue
    const override = item.override !== undefined ? item.override : item.config
    // Only sync rows that actually have explicit user overrides
    if (!override || typeof override !== 'object' || Object.keys(override).length === 0) continue
    rows.push({
      id,
      name,
      inserted: Boolean(item.inserted),
      config: stripNoiseFields(override),
      _entry: item.entry || null,
    })
  }
  return rows
}

async function collectConfigModule(env, ctx, cfg, items, warnings) {
  const groupsCfg = cfg?.modules?.configGroups || { settings: true, models: true, mcp: true, prompts: true }
  const groupNames = ['settings', 'models', 'mcp', 'prompts']
  const patchStat = await statSafe(path.join(env.profileDir, 'cordis.patch.yml'))

  let editorRows = null
  try {
    editorRows = await readConfigEditorRows(ctx)
  } catch (err) {
    warnings.push(`读取 configEditor 配置失败: ${err?.message || String(err)}`)
  }

  if (editorRows !== null) {
    const grouped = { settings: [], models: [], mcp: [], prompts: [] }
    for (const row of editorRows) {
      const g = classifyConfigGroup(row)
      grouped[g].push({
        id: row.id,
        name: row.name,
        inserted: row.inserted,
        config: row.config,
      })
    }
    for (const g of groupNames) {
      if (groupsCfg[g] === false) continue
      if (grouped[g].length === 0) continue
      const payload = {
        schemaVersion: 1,
        group: g,
        rows: grouped[g],
      }
      items.set(`config/${g}.json`, makeJsonItem(`config/${g}.json`, payload, patchStat?.mtimeMs || Date.now()))
    }
    return
  }

  // Fallback when configEditor is unavailable (offline / unit tests)
  for (const g of groupNames) {
    if (groupsCfg[g] === false) continue
    const fbPath = fallbackConfigFile(env, g)
    const fbStat = await statSafe(fbPath)
    const fbData = await readJsonSafe(fbPath, null)
    if (!fbData) continue
    const payload = {
      schemaVersion: 1,
      group: g,
      rows: Array.isArray(fbData?.rows) ? fbData.rows.filter((r) => !isSelfRow(r)).map(stripNoiseFields) : [],
    }
    items.set(`config/${g}.json`, makeJsonItem(`config/${g}.json`, payload, fbStat?.mtimeMs || Date.now()))
  }
}

async function applyConfigModule(env, ctx, relPath, buffer, { trashRoot }) {
  const warnings = []
  const m = /^config\/(settings|models|mcp|prompts)\.json$/.exec(normalizeRelPath(relPath))
  if (!m) {
    warnings.push(`未识别的配置分组路径: ${relPath}`)
    return { skipped: true, warnings }
  }
  const group = m[1]
  const remote = JSON.parse(buffer.toString('utf8'))
  const rows = Array.isArray(remote?.rows) ? remote.rows : []

  const editor = getService(ctx, 'configEditor')
  if (editor && (typeof editor.editRow === 'function' || typeof editor.insert === 'function')) {
    const rawEntries = typeof editor.configuration === 'function'
      ? await Promise.resolve().then(() => editor.configuration()).catch(() => [])
      : []
    const entryById = new Map()
    for (const item of Array.isArray(rawEntries) ? rawEntries : []) {
      const e = item?.entry
      const eid = String(e?.id || e?.options?.id || '')
      if (eid && e) entryById.set(eid, e)
    }

    for (const row of rows) {
      if (!row || typeof row !== 'object' || isSelfRow(row)) continue
      try {
        const cleanConfig = stripNoiseFields(row.config || {})
        const targetEntry = row.id ? entryById.get(row.id) : null
        if (targetEntry && typeof editor.editRow === 'function') {
          await editor.editRow(targetEntry, () => cleanConfig)
        } else if (row.inserted && row.id && row.name && typeof editor.insert === 'function') {
          await editor.insert({ id: row.id, name: row.name, config: cleanConfig })
        }
      } catch (err) {
        warnings.push(`应用配置行 "${row.id || row.name || 'unknown'}" 失败: ${err?.message || String(err)}`)
      }
    }
    const patchStat = await statSafe(path.join(env.profileDir, 'cordis.patch.yml'))
    return { applied: true, warnings, localMtimeMs: patchStat?.mtimeMs || Date.now(), localSize: buffer.length }
  }

  // Fallback for offline / unit tests without configEditor
  const fbPath = fallbackConfigFile(env, group)
  if (trashRoot && fsSync.existsSync(fbPath)) {
    await moveToTrash(trashRoot, relPath, fbPath, 'overwritten')
  }
  await atomicWriteJson(fbPath, { schemaVersion: 1, group, rows: rows.filter((r) => !isSelfRow(r)).map(stripNoiseFields) })
  const st = await statSafe(fbPath)
  return { applied: true, warnings, localMtimeMs: st?.mtimeMs || Date.now(), localSize: buffer.length }
}

// ---- Module 7: plugin-data/<bucket>/<relPath> + customPaths ----------------

function normalizeCustomPaths(cfg, env) {
  const list = Array.isArray(cfg?.customPaths) ? cfg.customPaths : []
  const normalized = []
  const usedIds = new Set()
  for (let i = 0; i < list.length; i++) {
    const entry = list[i]
    const rawPath = typeof entry === 'string' ? entry : entry?.path
    if (!rawPath || typeof rawPath !== 'string' || !rawPath.trim()) continue
    if (typeof entry === 'object' && entry.enabled === false) continue
    const absPath = fromPortablePath(rawPath.trim(), env, cfg?.pathMappings)
    let id = sanitizeBucketName(
      (typeof entry === 'object' && (entry.id || entry.name)) || path.basename(absPath) || `path-${i + 1}`,
    )
    if (usedIds.has(id)) id = `${id}-${i + 1}`
    usedIds.add(id)
    normalized.push({ id, bucket: `custom-${id}`, absPath, rawPath: rawPath.trim() })
  }
  return normalized
}

async function collectPluginDataModule(env, cfg, items) {
  const selections = getPluginDataSelections(cfg)

  // 1) Presets
  for (const def of getPresetPluginDataDefs(env)) {
    if (!isBucketSelected(selections, def.selectionKeys, def.defaultSelected)) continue
    if (def.kind === 'file') {
      const st = await statSafe(def.absPath)
      if (!st || !st.isFile()) continue
      const relPath = normalizeRelPath(`plugin-data/${def.bucket}/${path.basename(def.absPath)}`)
      items.set(relPath, makeFileItem(relPath, def.absPath, st.size, st.mtimeMs))
    } else if (def.kind === 'multi-dir') {
      for (const sub of def.subDirs || []) {
        const files = await walkFiles(sub.absPath, { exclude: ['browser-host'] })
        for (const f of files) {
          const relPath = normalizeRelPath(`plugin-data/${def.bucket}/${sub.subBucket}/${f.relPath}`)
          items.set(relPath, makeFileItem(relPath, f.absPath, f.size, f.mtimeMs))
        }
      }
    } else {
      const files = await walkFiles(def.absPath)
      for (const f of files) {
        const relPath = normalizeRelPath(`plugin-data/${def.bucket}/${f.relPath}`)
        items.set(relPath, makeFileItem(relPath, f.absPath, f.size, f.mtimeMs))
      }
    }
  }

  // 2) $dshHome/plugin-data/*
  if (isBucketSelected(selections, ['pluginDataDir', 'plugin-data-dir'], true)) {
    const pdRoot = path.join(env.dshHome, 'plugin-data')
    const pdFiles = await walkFiles(pdRoot)
    for (const f of pdFiles) {
      const topSeg = f.relPath.split('/')[0]
      if (!isBucketSelected(selections, [`pluginData:${topSeg}`], true)) continue
      const relPath = normalizeRelPath(`plugin-data/plugin-data-dir/${f.relPath}`)
      items.set(relPath, makeFileItem(relPath, f.absPath, f.size, f.mtimeMs))
    }
  }

  // 3) Auto-discovered non-cache storages/*
  if (isBucketSelected(selections, ['discoveredStorages', 'discovered-storages'], true)) {
    const storagesRoot = path.join(env.dshHome, 'storages')
    const stRootStat = await statSafe(storagesRoot)
    if (stRootStat && stRootStat.isDirectory()) {
      try {
        const entries = await fs.readdir(storagesRoot, { withFileTypes: true })
        for (const entry of entries) {
          const lower = entry.name.toLowerCase()
          if (SKIPPED_STORAGE_NAMES.has(lower) || lower.startsWith('session_projcache') || isExcludedPath(entry.name)) {
            continue
          }
          if (!isBucketSelected(selections, [`storage:${entry.name}`, `storage-${entry.name}`], true)) continue
          const absEntry = path.join(storagesRoot, entry.name)
          if (entry.isDirectory()) {
            const files = await walkFiles(absEntry)
            for (const f of files) {
              const relPath = normalizeRelPath(`plugin-data/storage-${entry.name}/${f.relPath}`)
              items.set(relPath, makeFileItem(relPath, f.absPath, f.size, f.mtimeMs))
            }
          } else if (entry.isFile()) {
            const st = await statSafe(absEntry)
            if (!st) continue
            const relPath = normalizeRelPath(`plugin-data/storage-${entry.name}/${entry.name}`)
            items.set(relPath, makeFileItem(relPath, absEntry, st.size, st.mtimeMs))
          }
        }
      } catch {
        // Ignore unreadable storages dir
      }
    }
  }

  // 4) User customPaths[]
  for (const custom of normalizeCustomPaths(cfg, env)) {
    const st = await statSafe(custom.absPath)
    if (!st) continue
    if (st.isFile()) {
      const relPath = normalizeRelPath(`plugin-data/${custom.bucket}/${path.basename(custom.absPath)}`)
      items.set(relPath, makeFileItem(relPath, custom.absPath, st.size, st.mtimeMs))
    } else if (st.isDirectory()) {
      const files = await walkFiles(custom.absPath)
      for (const f of files) {
        const relPath = normalizeRelPath(`plugin-data/${custom.bucket}/${f.relPath}`)
        items.set(relPath, makeFileItem(relPath, f.absPath, f.size, f.mtimeMs))
      }
    }
  }
}

function resolvePluginDataTargetPath(env, cfg, relPath) {
  const parts = normalizeRelPath(relPath).split('/')
  if (parts.length < 3 || parts[0] !== 'plugin-data') {
    return null
  }
  const bucket = parts[1]
  const subParts = parts.slice(2)

  if (bucket === 'mnemon') {
    return { targetAbsPath: path.join(env.mnemonDir, ...subParts), stopDir: env.mnemonDir }
  }
  if (bucket === 'prompts') {
    return { targetAbsPath: path.join(env.dshHome, 'storages', 'dsh_prompt.json'), stopDir: path.join(env.dshHome, 'storages') }
  }
  if (bucket === 'dream-skin') {
    return { targetAbsPath: path.join(env.dshHome, 'dream-skin.json'), stopDir: env.dshHome }
  }
  if (bucket === 'cost-meter') {
    const root = path.join(env.dshHome, 'storages', 'cost-meter')
    return { targetAbsPath: path.join(root, ...subParts), stopDir: root }
  }
  if (bucket === 'dsh-context') {
    const root = path.join(env.dshHome, 'storages', 'dsh-context')
    return { targetAbsPath: path.join(root, ...subParts), stopDir: root }
  }
  if (bucket === 'cuwin-rules') {
    const subBucket = subParts[0]
    if (subBucket !== 'experience' && subBucket !== 'recipes') return null
    const root = path.join(env.dshHome, 'dsh-computer-use-win', subBucket)
    return { targetAbsPath: path.join(root, ...subParts.slice(1)), stopDir: root }
  }
  if (bucket === 'plugin-data-dir') {
    const root = path.join(env.dshHome, 'plugin-data')
    return { targetAbsPath: path.join(root, ...subParts), stopDir: root }
  }
  if (bucket.startsWith('storage-')) {
    const storageName = bucket.slice('storage-'.length)
    if (!storageName || storageName.includes('..') || storageName.includes('/') || storageName.includes('\\')) return null
    const root = path.join(env.dshHome, 'storages')
    // Single-file storage has subParts = [storageName]; dir storage has subParts = [...nested]
    if (subParts.length === 1 && subParts[0] === storageName) {
      return { targetAbsPath: path.join(root, storageName), stopDir: root }
    }
    const dirRoot = path.join(root, storageName)
    return { targetAbsPath: path.join(dirRoot, ...subParts), stopDir: dirRoot }
  }
  if (bucket.startsWith('custom-')) {
    const custom = normalizeCustomPaths(cfg, env).find((c) => c.bucket === bucket)
    if (!custom) return null
    const st = fsSync.existsSync(custom.absPath) ? fsSync.statSync(custom.absPath) : null
    if (st && st.isFile()) {
      return { targetAbsPath: custom.absPath, stopDir: path.dirname(custom.absPath) }
    }
    if (subParts.length === 1 && path.basename(custom.absPath) === subParts[0] && !fsSync.existsSync(custom.absPath) && path.extname(custom.absPath)) {
      return { targetAbsPath: custom.absPath, stopDir: path.dirname(custom.absPath) }
    }
    return { targetAbsPath: path.join(custom.absPath, ...subParts), stopDir: custom.absPath }
  }

  return null
}

// ---- Module 8 (Optional): meta/secrets.enc.json ----------------------------

async function collectSecretsModule(env, cfg, items, warnings, secretsPassphrase) {
  if (cfg?.modules?.secrets !== true) return
  if (!secretsPassphrase) {
    warnings.push('已启用凭据加密同步，但本次未提供加密口令，已跳过 meta/secrets.enc.json')
    return
  }
  const credPath = path.join(env.dshHome, '.credentials.yaml')
  const st = await statSafe(credPath)
  if (!st || !st.isFile()) return

  const plainBuf = await fs.readFile(credPath)
  const envelope = await encryptPayload(plainBuf, secretsPassphrase)
  const buf = Buffer.from(JSON.stringify(envelope, null, 2) + '\n', 'utf8')
  items.set('meta/secrets.enc.json', {
    relPath: 'meta/secrets.enc.json',
    absPath: credPath,
    size: buf.length,
    mtimeMs: Math.round(st.mtimeMs),
    readBuffer: async () => buf,
  })
}

async function applySecretsModule(env, cfg, buffer, { trashRoot, secretsPassphrase }) {
  const warnings = []
  if (cfg?.modules?.secrets !== true) {
    warnings.push('本机未开启凭据加密同步，已跳过还原 meta/secrets.enc.json')
    return { skipped: true, warnings }
  }
  if (!secretsPassphrase) {
    warnings.push('远端存在加密凭据，但本次未提供解密口令，已跳过还原 .credentials.yaml')
    return { skipped: true, warnings }
  }
  const envelope = JSON.parse(buffer.toString('utf8'))
  // Decrypt BEFORE touching disk so wrong passphrase never harms existing credentials
  const plainBuf = await decryptPayload(envelope, secretsPassphrase)
  const credPath = path.join(env.dshHome, '.credentials.yaml')
  if (trashRoot && fsSync.existsSync(credPath)) {
    await moveToTrash(trashRoot, 'meta/secrets.enc.json', credPath, 'overwritten')
  }
  await atomicWriteFile(credPath, plainBuf)
  const st = await statSafe(credPath)
  return { applied: true, warnings, localSize: buffer.length, localMtimeMs: st?.mtimeMs || Date.now() }
}

// ---- Generic file write / delete helper ------------------------------------

async function writeLocalFileSafe(relPath, targetAbsPath, buffer, { trashRoot, mtimeMs }) {
  if (trashRoot && fsSync.existsSync(targetAbsPath)) {
    await moveToTrash(trashRoot, relPath, targetAbsPath, 'overwritten')
  }
  await atomicWriteFile(targetAbsPath, buffer)
  if (mtimeMs) {
    const dt = new Date(mtimeMs)
    await fs.utimes(targetAbsPath, dt, dt).catch(() => {})
  }
  const st = await statSafe(targetAbsPath)
  return { applied: true, warnings: [], localSize: st?.size ?? buffer.length, localMtimeMs: st?.mtimeMs ?? mtimeMs ?? Date.now() }
}

async function deleteLocalFileSafe(relPath, targetAbsPath, stopDir, { trashRoot }) {
  if (fsSync.existsSync(targetAbsPath)) {
    if (trashRoot) {
      await moveToTrash(trashRoot, relPath, targetAbsPath, 'deleted')
    }
    await fs.unlink(targetAbsPath).catch(() => {})
    if (stopDir) {
      await removeEmptyParentDirs(path.dirname(targetAbsPath), stopDir)
    }
  }
  return { deleted: true, warnings: [] }
}

// ---- Public Collector API --------------------------------------------------

export async function collectLocalItems(env, ctx, cfg = {}, options = {}) {
  const items = new Map()
  const warnings = []
  const mods = cfg?.modules || {}
  const secretsPassphrase = options?.secretsPassphrase || ''

  if (mods.plugins !== false) {
    await collectPluginsModule(env, ctx, cfg, items, warnings)
  }
  if (mods.workspaces !== false) {
    await collectWorkspacesModule(env, ctx, cfg, items, options?.baseline || null)
  }
  if (mods.sessions !== false) {
    await collectSessionsModule(env, ctx, cfg, items, warnings, options?.baseline || null)
  }
  if (mods.attachments === true) {
    await collectAttachmentsModule(env, cfg, items)
  }
  if (mods.skills !== false) {
    await collectSkillsModule(env, items)
  }
  if (mods.config !== false) {
    await collectConfigModule(env, ctx, cfg, items, warnings)
  }
  if (mods.pluginData !== false) {
    await collectPluginDataModule(env, cfg, items)
  }
  if (mods.secrets === true) {
    await collectSecretsModule(env, cfg, items, warnings, secretsPassphrase)
  }

  return { items, warnings }
}

export async function applyRemoteWrite(env, ctx, cfg, relPath, buffer, options = {}) {
  const norm = normalizeRelPath(relPath)
  const {
    trashRoot = env.trashDir,
    mtimeMs,
    secretsPassphrase = '',
    deferSessionMembership = false,
    prevKnownWorkspaces = null,
  } = options

  if (norm === 'meta/plugins.json') {
    return applyPluginsModule(env, ctx, cfg, buffer, { trashRoot })
  }
  if (norm === 'meta/workspaces.json') {
    return applyWorkspacesModule(env, ctx, cfg, buffer, { trashRoot, deferSessionMembership, prevKnownWorkspaces })
  }
  if (norm === 'meta/secrets.enc.json') {
    return applySecretsModule(env, cfg, buffer, { trashRoot, secretsPassphrase })
  }
  if (norm.startsWith('config/')) {
    return applyConfigModule(env, ctx, norm, buffer, { trashRoot })
  }
  if (norm.startsWith('sessions/')) {
    return applySessionWrite(env, ctx, cfg, norm, buffer, { trashRoot, mtimeMs })
  }
  if (norm.startsWith('attachments/')) {
    const subParts = norm.split('/').slice(1)
    const targetAbsPath = path.join(env.dshHome, 'attachments', 'v1', ...subParts)
    return writeLocalFileSafe(norm, targetAbsPath, buffer, { trashRoot, mtimeMs })
  }
  if (norm.startsWith('skills/')) {
    const subParts = norm.split('/').slice(1)
    const targetAbsPath = path.join(env.dshHome, 'skills', ...subParts)
    return writeLocalFileSafe(norm, targetAbsPath, buffer, { trashRoot, mtimeMs })
  }
  if (norm.startsWith('plugin-data/')) {
    const resolved = resolvePluginDataTargetPath(env, cfg, norm)
    if (!resolved) {
      return { skipped: true, warnings: [`未匹配的插件数据路径，已跳过写入: ${norm}`] }
    }
    return writeLocalFileSafe(norm, resolved.targetAbsPath, buffer, { trashRoot, mtimeMs })
  }

  return { skipped: true, warnings: [`未识别的同步模块路径，已跳过写入: ${norm}`] }
}

export async function applyRemoteDelete(env, ctx, cfg, relPath, options = {}) {
  const norm = normalizeRelPath(relPath)
  const { trashRoot = env.trashDir } = options

  // Protect core metadata files from accidental remote deletion
  if (norm === 'meta/plugins.json' || norm === 'meta/workspaces.json' || norm === 'meta/secrets.enc.json' || norm.startsWith('config/')) {
    return { skipped: true, warnings: [`保护核心元数据文件，已跳过删除: ${norm}`] }
  }
  if (norm.startsWith('sessions/')) {
    return applySessionDelete(env, ctx, cfg, norm, { trashRoot })
  }
  if (norm.startsWith('attachments/')) {
    const subParts = norm.split('/').slice(1)
    const stopDir = path.join(env.dshHome, 'attachments', 'v1')
    const targetAbsPath = path.join(stopDir, ...subParts)
    return deleteLocalFileSafe(norm, targetAbsPath, stopDir, { trashRoot })
  }
  if (norm.startsWith('skills/')) {
    const subParts = norm.split('/').slice(1)
    const stopDir = path.join(env.dshHome, 'skills')
    const targetAbsPath = path.join(stopDir, ...subParts)
    return deleteLocalFileSafe(norm, targetAbsPath, stopDir, { trashRoot })
  }
  if (norm.startsWith('plugin-data/')) {
    const resolved = resolvePluginDataTargetPath(env, cfg, norm)
    if (!resolved) {
      return { skipped: true, warnings: [`未匹配的插件数据路径，已跳过删除: ${norm}`] }
    }
    return deleteLocalFileSafe(norm, resolved.targetAbsPath, resolved.stopDir, { trashRoot })
  }

  return { skipped: true, warnings: [`未识别的同步模块路径，已跳过删除: ${norm}`] }
}

export async function inspectLocalModules(env, ctx, cfg = {}) {
  const mods = cfg?.modules || {}
  const pkg = await readJsonSafe(path.join(env.profileDir, 'package.json'), null)
  const bundleCount = Array.isArray(pkg?.dsh?.profile?.bundles) ? pkg.dsh.profile.bundles.length : 0

  const wsData = await readWorkspaceListLocal(env, ctx)

  // Count sessions
  let sessionCount = 0
  let sessionFileCount = 0
  let sessionBytes = 0
  const sessionsRoot = path.join(env.dshHome, 'sessions')
  try {
    const wsDirs = await fs.readdir(sessionsRoot, { withFileTypes: true })
    for (const wsDir of wsDirs) {
      if (!wsDir.isDirectory() || isExcludedPath(wsDir.name)) continue
      const sessEntries = await fs.readdir(path.join(sessionsRoot, wsDir.name), { withFileTypes: true }).catch(() => [])
      for (const s of sessEntries) {
        if (isExcludedPath(s.name)) continue
        if (cfg?.excludeBackgroundSessions === true && isBackgroundSessionId(s.name)) continue
        sessionCount++
        const p = path.join(sessionsRoot, wsDir.name, s.name)
        if (s.isDirectory()) {
          const files = await walkFiles(p)
          sessionFileCount += files.length
          sessionBytes += files.reduce((acc, f) => acc + f.size, 0)
        } else {
          const st = await statSafe(p)
          if (st) {
            sessionFileCount++
            sessionBytes += st.size
          }
        }
      }
    }
  } catch {
    // No sessions dir yet
  }

  const attFiles = await walkFiles(path.join(env.dshHome, 'attachments', 'v1'), {
    exclude: ['tmp'],
    maxFileSizeBytes: (cfg?.attachmentMaxSizeMB ?? 25) > 0 ? (cfg?.attachmentMaxSizeMB ?? 25) * 1024 * 1024 : 0,
  })
  const attBytes = attFiles.reduce((acc, f) => acc + f.size, 0)

  const skillFiles = await walkFiles(path.join(env.dshHome, 'skills'))
  const skillBytes = skillFiles.reduce((acc, f) => acc + f.size, 0)

  const editorRows = await readConfigEditorRows(ctx).catch(() => null)
  const patchExists = fsSync.existsSync(path.join(env.profileDir, 'cordis.patch.yml'))
  const configRowCount = editorRows ? editorRows.length : 0

  const pdItems = await discoverPluginData(env)
  const pdFiles = pdItems.reduce((acc, d) => acc + (d.fileCount || 0), 0)
  const pdBytes = pdItems.reduce((acc, d) => acc + (d.totalBytes || 0), 0)

  const credStat = await statSafe(path.join(env.dshHome, '.credentials.yaml'))

  return {
    plugins: { enabled: mods.plugins !== false, count: bundleCount, fileCount: pkg ? 1 : 0 },
    sessions: { enabled: mods.sessions !== false, count: sessionCount, fileCount: sessionFileCount, totalBytes: sessionBytes },
    workspaces: { enabled: mods.workspaces !== false, count: wsData.workspaces.length, fileCount: wsData.workspaces.length > 0 ? 1 : 0 },
    skills: { enabled: mods.skills !== false, fileCount: skillFiles.length, totalBytes: skillBytes },
    config: { enabled: mods.config !== false, rowCount: configRowCount, patchExists, groups: mods.configGroups || { settings: true, models: true, mcp: true, prompts: true } },
    pluginData: { enabled: mods.pluginData !== false, bucketCount: pdItems.filter((d) => d.exists).length, fileCount: pdFiles, totalBytes: pdBytes },
    attachments: { enabled: mods.attachments === true, fileCount: attFiles.length, totalBytes: attBytes },
    secrets: { enabled: mods.secrets === true, exists: Boolean(credStat?.isFile()), totalBytes: credStat?.size || 0 },
  }
}
