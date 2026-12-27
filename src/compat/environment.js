function normPathKey(p, isWin) {
  let s = String(p || '').trim().replace(/\\/g, '/')
  while (s.length > 1 && s.endsWith('/') && !/^[a-zA-Z]:\/$/.test(s)) {
    s = s.slice(0, -1)
  }
  return isWin ? s.toLowerCase() : s
}

export function normalizeResourceList(resources) {
  if (!Array.isArray(resources)) return []
  const cleaned = []
  for (const r of resources) {
    if (!r || typeof r !== 'object') continue
    if (r.kind && r.kind !== 'dir') continue
    if (typeof r.path !== 'string') continue
    const trimmed = r.path.trim()
    if (!trimmed) continue
    cleaned.push({ kind: 'dir', path: trimmed })
  }
  return cleaned
}

export function detectWorkspaceStorageVersion(wsJson) {
  if (!wsJson || typeof wsJson !== 'object') {
    return { version: null, isV2: false, isV3: false, known: false }
  }
  const rawVer = wsJson.unit?.version
  const parsed = typeof rawVer === 'number'
    ? rawVer
    : (rawVer != null && rawVer !== '' ? Number(rawVer) : NaN)
  const version = Number.isFinite(parsed) ? parsed : null
  const isV2 = version === 2
  const isV3 = version === 3
  return {
    version,
    isV2,
    isV3,
    known: isV2 || isV3,
  }
}

export function readWorkspaceEnvironment(wsReg, workspaceItem, wsJson = null) {
  if (!workspaceItem || typeof workspaceItem !== 'object') {
    return {
      ok: false,
      missingEnvironment: false,
      environmentId: null,
      mainDirectory: '',
      resources: [],
      error: 'Invalid workspace item',
    }
  }

  const envId = typeof workspaceItem.defaultEnvironmentId === 'string' && workspaceItem.defaultEnvironmentId.trim()
    ? workspaceItem.defaultEnvironmentId.trim()
    : null

  if (envId) {
    let envObj = null
    let mainDirectory = ''
    let lastError = null

    const envsSvc = wsReg?.environments
    if (envsSvc && typeof envsSvc === 'object') {
      if (typeof envsSvc.get === 'function') {
        try {
          envObj = envsSvc.get(envId) || null
        } catch (err) {
          lastError = err?.message || String(err)
        }
      }
      if (typeof envsSvc.mainDirectory === 'function') {
        try {
          const dir = envsSvc.mainDirectory(envId)
          if (typeof dir === 'string' && dir.trim()) {
            mainDirectory = dir.trim()
          }
        } catch (err) {
          lastError = lastError || (err?.message || String(err))
        }
      }
    }

    const diskEnv = wsJson?.tables?.environments?.[envId] || null
    if (!envObj && diskEnv) {
      envObj = diskEnv
    }

    let resources = normalizeResourceList(envObj?.resources)
    if (!resources.length && diskEnv && envObj !== diskEnv) {
      resources = normalizeResourceList(diskEnv.resources)
    }

    if (!mainDirectory && resources.length > 0) {
      mainDirectory = resources[0].path
    }
    if (mainDirectory && resources.length === 0) {
      resources = [{ kind: 'dir', path: mainDirectory }]
    }

    if (mainDirectory && resources.length > 0) {
      return {
        ok: true,
        missingEnvironment: false,
        environmentId: envId,
        mainDirectory,
        resources,
        error: null,
      }
    }

    return {
      ok: false,
      missingEnvironment: true,
      environmentId: envId,
      mainDirectory: '',
      resources: [],
      error: lastError || `Environment '${envId}' not found or has no directory resources`,
    }
  }

  if (typeof workspaceItem.path === 'string') {
    const trimmedPath = workspaceItem.path.trim()
    return {
      ok: true,
      missingEnvironment: false,
      environmentId: null,
      mainDirectory: trimmedPath,
      resources: trimmedPath ? [{ kind: 'dir', path: trimmedPath }] : [],
      error: null,
    }
  }

  return {
    ok: false,
    missingEnvironment: false,
    environmentId: null,
    mainDirectory: '',
    resources: [],
    error: 'Workspace has neither defaultEnvironmentId nor path',
  }
}

export async function syncWorkspaceEnvironmentResources(
  wsReg,
  envId,
  targetResources,
  { isWin = process.platform === 'win32' } = {},
) {
  if (!wsReg?.environments || typeof wsReg.environments.setResources !== 'function' || !envId) {
    return { updated: false, skipped: true, warnings: [] }
  }

  const normalized = normalizeResourceList(targetResources)
  const deduped = []
  const seen = new Set()
  for (const item of normalized) {
    const key = normPathKey(item.path, isWin)
    if (seen.has(key)) continue
    seen.add(key)
    deduped.push({ kind: 'dir', path: item.path })
  }

  if (deduped.length === 0) {
    return {
      updated: false,
      skipped: true,
      warnings: [`目标环境 ${envId} 的目录资源为空，已跳过 setResources`],
    }
  }

  let currentResources = null
  if (typeof wsReg.environments.get === 'function') {
    try {
      const currentEnv = wsReg.environments.get(envId)
      if (currentEnv && Array.isArray(currentEnv.resources)) {
        currentResources = normalizeResourceList(currentEnv.resources)
      }
    } catch {
      currentResources = null
    }
  }

  if (
    currentResources &&
    currentResources.length === deduped.length &&
    currentResources.every(
      (cur, idx) =>
        cur.kind === deduped[idx].kind &&
        normPathKey(cur.path, isWin) === normPathKey(deduped[idx].path, isWin),
    )
  ) {
    return { updated: false, skipped: false, resources: deduped, warnings: [] }
  }

  try {
    await wsReg.environments.setResources(envId, deduped)
    return { updated: true, resources: deduped, warnings: [] }
  } catch (err) {
    const error = err?.message || String(err)
    return {
      updated: false,
      error,
      warnings: [`更新工作区环境 ${envId} 目录资源失败: ${error}`],
    }
  }
}
