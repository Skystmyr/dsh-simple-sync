import fsSync from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const PORTABLE_VARS = [
  { token: '${DSH_PROFILE_DIR}', envKey: 'profileDir', segTag: '@DSH_PROFILE_DIR@' },
  { token: '${DSH_HOME}', envKey: 'dshHome', segTag: '@DSH_HOME@' },
  { token: '${MNEMON_DIR}', envKey: 'mnemonDir', segTag: '@MNEMON_DIR@' },
  { token: '${USER_HOME}', envKey: 'userHome', segTag: '@USER_HOME@' },
  { token: '${DSH_APP_DIR}', envKey: 'appDir', segTag: '@DSH_APP_DIR@' },
]

const COMMON_WINDOWS_DRIVES = ['C:', 'D:', 'E:', 'F:', 'G:']

function isWinPlatform(env) {
  return (env?.platform || process.platform) === 'win32'
}

function toPosixSlashes(p) {
  return String(p || '').replace(/\\/g, '/')
}

function stripTrailingSlashes(p) {
  const s = toPosixSlashes(p)
  if (s === '/' || /^[A-Za-z]:\/?$/.test(s)) {
    return /^[A-Za-z]:\/?$/.test(s) ? `${s[0].toUpperCase()}:/` : '/'
  }
  return s.replace(/\/+$/, '')
}

function adaptPlatformSep(p, env) {
  const raw = String(p || '')
  if (!raw) return ''
  if (isWinPlatform(env)) {
    return path.win32.normalize(raw.replace(/\//g, '\\'))
  }
  return path.posix.normalize(raw.replace(/\\/g, '/'))
}

function dirExistsSync(dirPath) {
  if (!dirPath) return false
  try {
    return fsSync.statSync(dirPath).isDirectory()
  } catch {
    return false
  }
}

function pathBasenameAny(p) {
  const cleaned = toPosixSlashes(p).replace(/\/+$/, '')
  if (!cleaned || cleaned === '/' || /^[A-Za-z]:$/.test(cleaned)) return ''
  const idx = cleaned.lastIndexOf('/')
  return idx >= 0 ? cleaned.slice(idx + 1) : cleaned
}

function matchPrefix(normTarget, normPrefix, caseInsensitive) {
  if (!normPrefix) return null
  const cmpTarget = caseInsensitive ? normTarget.toLowerCase() : normTarget
  const cmpPrefix = caseInsensitive ? normPrefix.toLowerCase() : normPrefix
  if (cmpTarget === cmpPrefix) return ''
  const withSlash = cmpPrefix.endsWith('/') ? cmpPrefix : `${cmpPrefix}/`
  if (cmpTarget.startsWith(withSlash)) {
    return normTarget.slice(withSlash.length)
  }
  return null
}

/**
 * Auto-detect local DSH / user / plugin directories.
 */
export function detectEnvironment(overrides = {}) {
  const userHome = overrides.userHome || os.homedir()
  const dshHome = overrides.dshHome || process.env.DSH_HOME || path.join(userHome, '.dsh')
  const profileName = overrides.profileName || process.env.DSH_PROFILE || 'desktop'
  const profileDir = overrides.profileDir || process.env.DSH_PROFILE_DIR || path.join(dshHome, 'profiles', profileName)
  const appDir = overrides.appDir || path.dirname(process.execPath)
  const mnemonDir = overrides.mnemonDir || path.join(userHome, '.mnemon')
  const agentsDir = overrides.agentsDir || path.join(userHome, '.agents')
  const dataRoot = overrides.dataRoot || path.join(dshHome, 'simple-sync')
  const trashDir = overrides.trashDir || path.join(dataRoot, 'trash')
  const gitMirrorDir = overrides.gitMirrorDir || path.join(dataRoot, 'git-repo')
  const platform = overrides.platform || process.platform

  return {
    userHome,
    dshHome,
    profileName,
    profileDir,
    appDir,
    mnemonDir,
    agentsDir,
    dataRoot,
    trashDir,
    gitMirrorDir,
    platform,
  }
}

/**
 * Exact DSH session directory encoding (matches dsh-session-persistence-jsonl projectKey):
 * - Collapses separator runs ('/', '\\', ':') into a single '-'
 * - Preserves ASCII [A-Za-z0-9._-] (excluding '~')
 * - Encodes other characters (e.g. CJK, spaces, '~') as '~XXXX' (4-digit uppercase hex UTF-16 code unit)
 * - Strips leading '-', truncates to 251 chars, wraps in '--...--'
 */
export function encodeSessionCwd(absPath) {
  let raw = String(absPath || '').trim()
  if (!raw) return '--root--'
  if (raw.length > 1 && !/^[A-Za-z]:[\\/]*$/.test(raw)) {
    raw = raw.replace(/[\\/]+$/, '')
  }
  let readable = ''
  let separatorRun = false
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i)
    const ch = raw[i]
    if (ch === '/' || ch === '\\' || ch === ':') {
      if (!separatorRun) readable += '-'
      separatorRun = true
    } else if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) {
      readable += ch
      separatorRun = false
    } else {
      readable += '~' + code.toString(16).toUpperCase().padStart(4, '0')
      separatorRun = false
    }
  }
  return '--' + ((readable.replace(/^-+/, '') || 'root').slice(0, 251)) + '--'
}

/**
 * Best-effort decode of a DSH session workspace directory name back to a path.
 * If `knownPaths` is supplied, returns the exact original path whose encoded form matches.
 */
export function decodeSessionCwd(encodedName, knownPaths = []) {
  const raw = String(encodedName || '').trim()
  if (!raw) return ''

  if (Array.isArray(knownPaths) && knownPaths.length > 0) {
    for (const candidate of knownPaths) {
      if (candidate && encodeSessionCwd(candidate) === raw) {
        return candidate
      }
    }
  }

  let inner = raw
  if (inner.startsWith('--') && inner.endsWith('--') && inner.length >= 4) {
    inner = inner.slice(2, -2)
  }
  if (!inner || inner === 'root') return '/'

  const decoded = inner.replace(/~([0-9A-Fa-f]{4})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)))

  const winMatch = /^([A-Za-z])-(.*)$/.exec(decoded)
  if (winMatch) {
    const drive = winMatch[1].toUpperCase()
    const rest = winMatch[2].replace(/-/g, '/')
    return rest ? `${drive}:/${rest}` : `${drive}:/`
  }

  return '/' + decoded.replace(/-/g, '/')
}

/**
 * Losslessly encode a portable workspace path into a single cross-platform directory segment
 * safe for Windows, POSIX, WebDAV, and Git paths.
 */
export function encodePortableWsSegment(portablePath) {
  let text = toPosixSlashes(String(portablePath || '').trim())
  if (!text) return 'ws~root'
  for (const v of PORTABLE_VARS) {
    if (text.startsWith(v.token)) {
      text = v.segTag + text.slice(v.token.length)
      break
    }
  }
  let out = ''
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    const code = text.charCodeAt(i)
    if (ch === '/') {
      out += '+'
    } else if (
      ch === '@' &&
      PORTABLE_VARS.some((v) => text.startsWith(v.segTag, i) || (i > 0 && text.slice(0, i + 1).endsWith(v.segTag)))
    ) {
      out += '@'
    } else if (/^[A-Za-z0-9._-]$/.test(ch)) {
      out += ch
    } else {
      out += '~' + code.toString(16).toUpperCase().padStart(4, '0')
    }
  }
  return `ws~${out}`
}

/**
 * Decode a segment produced by `encodePortableWsSegment` back to the exact portable path.
 * Returns null if `segment` is not a `ws~`-prefixed portable segment.
 */
export function decodePortableWsSegment(segment) {
  const raw = String(segment || '')
  if (!raw.startsWith('ws~')) return null
  const body = raw.slice(3)
  if (body === 'root') return '/'
  let text = body
    .replace(/\+/g, '/')
    .replace(/~([0-9A-Fa-f]{4})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
  for (const v of PORTABLE_VARS) {
    if (text.startsWith(v.segTag)) {
      text = v.token + text.slice(v.segTag.length)
      break
    }
  }
  return text
}

/**
 * Normalize an absolute local path into a portable path using well-known variables
 * (${DSH_PROFILE_DIR}, ${DSH_HOME}, ${MNEMON_DIR}, ${USER_HOME}, ${DSH_APP_DIR})
 * and optional user `pathMappings` (key: alias/remote portable path -> value: local absolute path).
 */
export function toPortablePath(absPath, env = {}, pathMappings = {}) {
  const raw = String(absPath || '').trim()
  if (!raw) return ''
  // Already portable
  if (PORTABLE_VARS.some((v) => raw.startsWith(v.token))) {
    return toPosixSlashes(raw)
  }

  const normTarget = stripTrailingSlashes(raw)
  const caseInsensitive = isWinPlatform(env) || /^[A-Za-z]:/.test(normTarget)

  // 1) Reverse-check user pathMappings (longest local value wins)
  if (pathMappings && typeof pathMappings === 'object') {
    const mapEntries = Object.entries(pathMappings)
      .filter(([k, v]) => typeof k === 'string' && k.trim() && typeof v === 'string' && v.trim())
      .map(([k, v]) => ({ key: stripTrailingSlashes(k.trim()), local: stripTrailingSlashes(v.trim()) }))
      .sort((a, b) => b.local.length - a.local.length)

    for (const entry of mapEntries) {
      const rest = matchPrefix(normTarget, entry.local, caseInsensitive || /^[A-Za-z]:/.test(entry.local))
      if (rest !== null) {
        return rest ? `${entry.key}/${rest}` : entry.key
      }
    }
  }

  // 2) Check environment roots (longest prefix wins so profileDir > dshHome > userHome)
  const envRoots = PORTABLE_VARS
    .map((v) => ({ token: v.token, root: env?.[v.envKey] ? stripTrailingSlashes(env[v.envKey]) : '' }))
    .filter((item) => Boolean(item.root))
    .sort((a, b) => b.root.length - a.root.length)

  for (const item of envRoots) {
    const rest = matchPrefix(normTarget, item.root, caseInsensitive || /^[A-Za-z]:/.test(item.root))
    if (rest !== null) {
      return rest ? `${item.token}/${rest}` : item.token
    }
  }

  // Normalize Windows drive letter to uppercase for deterministic cross-machine comparison
  if (/^[a-z]:\//.test(normTarget)) {
    return normTarget[0].toUpperCase() + normTarget.slice(1)
  }
  return normTarget
}

/**
 * Expand a portable path back to a local OS-native absolute path.
 */
export function fromPortablePath(portablePath, env = {}, pathMappings = {}) {
  const raw = String(portablePath || '').trim()
  if (!raw) return ''
  const norm = stripTrailingSlashes(raw)

  // 1) Check explicit pathMappings (exact or prefix match, longest key wins)
  if (pathMappings && typeof pathMappings === 'object') {
    if (typeof pathMappings[raw] === 'string' && pathMappings[raw].trim()) {
      return adaptPlatformSep(pathMappings[raw].trim(), env)
    }
    const entries = Object.entries(pathMappings)
      .filter(([k, v]) => typeof k === 'string' && k.trim() && typeof v === 'string' && v.trim())
      .map(([k, v]) => ({ key: stripTrailingSlashes(k.trim()), local: v.trim() }))
      .sort((a, b) => b.key.length - a.key.length)

    for (const entry of entries) {
      const rest = matchPrefix(norm, entry.key, /^[A-Za-z]:/.test(entry.key))
      if (rest !== null) {
        const joined = rest ? `${toPosixSlashes(entry.local).replace(/\/+$/, '')}/${rest}` : entry.local
        return adaptPlatformSep(joined, env)
      }
    }
  }

  // 2) Expand well-known environment variables
  let expanded = norm
  for (const v of PORTABLE_VARS) {
    if (expanded === v.token || expanded.startsWith(`${v.token}/`)) {
      const base = env?.[v.envKey]
      if (base) {
        const rest = expanded.slice(v.token.length)
        expanded = `${toPosixSlashes(base).replace(/\/+$/, '')}${rest}`
      }
      break
    }
  }

  return adaptPlatformSep(expanded, env)
}

/**
 * Automatically map a portable workspace path onto the local machine without throwing.
 * Returns { localPath, status: 'mapped' | 'matched' | 'auto-mapped' | 'ambiguous' | 'unmapped', reason?, candidates? }.
 */
export function autoMapWorkspacePath(
  portablePath,
  title = '',
  env = {},
  existingWorkspaces = [],
  pathMappings = {},
  options = {},
) {
  try {
    const rawPortable = String(portablePath || '').trim()
    const normPortable = stripTrailingSlashes(rawPortable)
    const opts = options && typeof options === 'object' ? options : {}
    const strict = opts.strict === true
    const allowBasenameGuess = opts.allowBasenameGuess !== undefined ? Boolean(opts.allowBasenameGuess) : !strict
    const allowTitleGuess = opts.allowTitleGuess !== undefined ? Boolean(opts.allowTitleGuess) : !strict
    const allowDriveProbe = opts.allowDriveProbe !== undefined ? Boolean(opts.allowDriveProbe) : !strict

    // 1) Explicit user mapping exists and points to an existing local directory
    if (pathMappings && typeof pathMappings === 'object') {
      const directMapped = pathMappings[rawPortable] || pathMappings[normPortable]
      if (typeof directMapped === 'string' && directMapped.trim()) {
        const adapted = adaptPlatformSep(directMapped.trim(), env)
        if (dirExistsSync(adapted)) {
          return { localPath: adapted, status: 'mapped' }
        }
      }
    }

    // 2) Direct expansion via fromPortablePath exists locally
    const expandedPath = fromPortablePath(rawPortable, env, pathMappings)
    if (dirExistsSync(expandedPath)) {
      return { localPath: expandedPath, status: 'matched' }
    }

    // Helper: deduplicate matched workspace paths by normalized local path
    const collectDistinctPaths = (matches) => {
      const seenKeys = new Set()
      const distinct = []
      for (const ws of matches) {
        const adapted = adaptPlatformSep(ws.path, env)
        const key = isWinPlatform(env) ? adapted.toLowerCase() : adapted
        if (!seenKeys.has(key)) {
          seenKeys.add(key)
          distinct.push(adapted)
        }
      }
      return distinct
    }

    // 3) Match against existingWorkspaces by folder basename (case-insensitive) or title
    const targetBase = pathBasenameAny(expandedPath || rawPortable).toLowerCase()
    const targetTitle = String(title || '').trim().toLowerCase()
    const wsList = Array.isArray(existingWorkspaces) ? existingWorkspaces : []

    if (allowBasenameGuess && targetBase) {
      const baseMatches = wsList.filter((ws) => {
        if (!ws || typeof ws.path !== 'string' || !ws.path.trim()) return false
        return pathBasenameAny(ws.path).toLowerCase() === targetBase
      })
      const distinctPaths = collectDistinctPaths(baseMatches)
      const distinctExistingPaths = distinctPaths.filter((p) => dirExistsSync(p))
      if (distinctExistingPaths.length > 1) {
        return {
          localPath: expandedPath || rawPortable,
          status: 'ambiguous',
          reason: 'multiple-basename-matches',
          candidates: distinctExistingPaths,
        }
      }
      if (distinctExistingPaths.length === 1) {
        return { localPath: distinctExistingPaths[0], status: 'auto-mapped' }
      }
      if (distinctPaths.length > 1) {
        return {
          localPath: expandedPath || rawPortable,
          status: 'ambiguous',
          reason: 'multiple-basename-matches',
          candidates: distinctPaths,
        }
      }
      if (distinctPaths.length === 1) {
        return { localPath: distinctPaths[0], status: 'auto-mapped' }
      }
    }

    if (allowTitleGuess && targetTitle) {
      const titleMatches = wsList.filter((ws) => {
        if (!ws || typeof ws.path !== 'string' || !ws.path.trim()) return false
        return String(ws.title || '').trim().toLowerCase() === targetTitle
      })
      const distinctPaths = collectDistinctPaths(titleMatches)
      const distinctExistingPaths = distinctPaths.filter((p) => dirExistsSync(p))
      if (distinctExistingPaths.length > 1) {
        return {
          localPath: expandedPath || rawPortable,
          status: 'ambiguous',
          reason: 'multiple-title-matches',
          candidates: distinctExistingPaths,
        }
      }
      if (distinctExistingPaths.length === 1) {
        return { localPath: distinctExistingPaths[0], status: 'auto-mapped' }
      }
      if (distinctPaths.length > 1) {
        return {
          localPath: expandedPath || rawPortable,
          status: 'ambiguous',
          reason: 'multiple-title-matches',
          candidates: distinctPaths,
        }
      }
      if (distinctPaths.length === 1) {
        return { localPath: distinctPaths[0], status: 'auto-mapped' }
      }
    }

    // 4) Probe relative-to-drive path across common Windows drives and userHome
    if (allowDriveProbe) {
      const relCandidates = []
      const winDriveMatch = /^[A-Za-z]:\/(.*)$/.exec(normPortable)
      if (winDriveMatch && winDriveMatch[1]) {
        relCandidates.push(winDriveMatch[1])
      } else if (normPortable.startsWith('/') && normPortable.length > 1) {
        relCandidates.push(normPortable.slice(1))
      }
      if (targetBase && !relCandidates.includes(targetBase)) {
        relCandidates.push(targetBase)
      }

      const probePaths = []
      const seen = new Set()
      const addProbe = (candidate) => {
        if (!candidate) return
        const adapted = adaptPlatformSep(candidate, env)
        const key = isWinPlatform(env) ? adapted.toLowerCase() : adapted
        if (!seen.has(key)) {
          seen.add(key)
          probePaths.push(adapted)
        }
      }

      if (isWinPlatform(env)) {
        for (const rel of relCandidates) {
          for (const drive of COMMON_WINDOWS_DRIVES) {
            addProbe(`${drive}/${rel}`)
          }
        }
      }
      if (env?.userHome) {
        for (const rel of relCandidates) {
          addProbe(path.join(env.userHome, ...rel.split('/')))
        }
      }

      for (const candidate of probePaths) {
        if (dirExistsSync(candidate)) {
          return { localPath: candidate, status: 'auto-mapped' }
        }
      }
    }

    // 5) Nothing found locally — return expanded path with unmapped status (never throw)
    return { localPath: expandedPath || rawPortable, status: 'unmapped' }
  } catch {
    return { localPath: String(portablePath || ''), status: 'unmapped' }
  }
}

/**
 * Strictly map an additional environment directory path without guessing by basename, title, or drive probing.
 */
export function mapAdditionalDirectoryPath(portablePath, env = {}, pathMappings = {}) {
  return autoMapWorkspacePath(portablePath, '', env, [], pathMappings, { strict: true })
}
