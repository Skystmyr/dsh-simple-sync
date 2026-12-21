import path from 'node:path'
import { normalizeRelPath, sleep } from '../utils.js'
import { httpRequest, resolveProxyUrl, sanitizeProxyUrl } from '../proxy.js'

const PROPFIND_BODY = Buffer.from(
  '<?xml version="1.0" encoding="utf-8"?>\n' +
  '<d:propfind xmlns:d="DAV:">\n' +
  '  <d:prop>\n' +
  '    <d:resourcetype/>\n' +
  '    <d:getcontentlength/>\n' +
  '    <d:getlastmodified/>\n' +
  '    <d:getetag/>\n' +
  '  </d:prop>\n' +
  '</d:propfind>\n',
  'utf8',
)

const RETRYABLE_HTTP_STATUSES = new Set([429, 503])
const RETRYABLE_NET_CODES = new Set([
  'ECONNRESET',
  'ETIMEDOUT',
  'EPIPE',
  'EAI_AGAIN',
  'ENETUNREACH',
  'ECONNABORTED',
])
const MAX_RETRIES = 3

function safeDecodeURIComponent(seg) {
  try {
    return decodeURIComponent(seg)
  } catch {
    return seg
  }
}

function splitPathSegments(rawPath) {
  return String(rawPath || '')
    .replace(/\\/g, '/')
    .split('/')
    .map((s) => s.trim())
    .filter((s) => s && s !== '.')
    .map(safeDecodeURIComponent)
}

function decodeXmlEntities(str) {
  return String(str || '').replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (_, entity) => {
    if (entity === 'amp') return '&'
    if (entity === 'lt') return '<'
    if (entity === 'gt') return '>'
    if (entity === 'quot') return '"'
    if (entity === 'apos') return "'"
    if (entity.startsWith('#x') || entity.startsWith('#X')) {
      return String.fromCodePoint(parseInt(entity.slice(2), 16))
    }
    if (entity.startsWith('#')) {
      return String.fromCodePoint(parseInt(entity.slice(1), 10))
    }
    return `&${entity};`
  })
}

function extractTagText(xml, localName) {
  const re = new RegExp(`<(?:[\\w-]+:)?${localName}\\b[^>]*>([\\s\\S]*?)<\\/(?:[\\w-]+:)?${localName}>`, 'i')
  const m = xml.match(re)
  return m ? decodeXmlEntities(m[1]).trim() : null
}

function cleanEtag(raw) {
  if (!raw) return ''
  return String(raw).trim().replace(/^W\//i, '').replace(/^"|"$/g, '')
}

function parseMultiStatusXml(xmlText) {
  const items = []
  const responseRe = /<(?:[\w-]+:)?response\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?response>/gi
  let match
  while ((match = responseRe.exec(xmlText)) !== null) {
    const block = match[1]
    const href = extractTagText(block, 'href')
    if (!href) continue

    const propstatRe = /<(?:[\w-]+:)?propstat\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?propstat>/gi
    let propSection = block
    let pm
    while ((pm = propstatRe.exec(block)) !== null) {
      const statusText = extractTagText(pm[1], 'status') || ''
      if (/\b200\b/.test(statusText)) {
        propSection = pm[1]
        break
      }
    }

    const rtMatch = propSection.match(/<(?:[\w-]+:)?resourcetype\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?resourcetype>/i)
    const isCollection = rtMatch
      ? /<(?:[\w-]+:)?collection\b/i.test(rtMatch[1])
      : href.endsWith('/')

    const sizeText = extractTagText(propSection, 'getcontentlength')
    const size = sizeText !== null && sizeText !== '' ? Number(sizeText) || 0 : 0
    const mtimeText = extractTagText(propSection, 'getlastmodified')
    const parsedMtime = mtimeText ? Date.parse(mtimeText) : NaN
    const mtimeMs = Number.isFinite(parsedMtime) ? parsedMtime : 0
    const etag = cleanEtag(extractTagText(propSection, 'getetag'))

    items.push({ href, isCollection, size, mtimeMs, etag })
  }
  return items
}

function parseRetryAfterMs(headerVal, attempt, { isJianguoyun = false } = {}) {
  const fallback = isJianguoyun
    ? Math.min(30000, 3000 * (2 ** attempt))
    : 1000 * (2 ** attempt)
  if (!headerVal) return fallback
  const text = String(Array.isArray(headerVal) ? headerVal[0] : headerVal).trim()
  if (/^\d+(\.\d+)?$/.test(text)) {
    return Math.max(500, Math.min(Math.round(Number(text) * 1000), 60000))
  }
  const dateMs = Date.parse(text)
  if (Number.isFinite(dateMs)) {
    return Math.max(500, Math.min(dateMs - Date.now(), 60000))
  }
  return fallback
}

function makeAbortError() {
  const err = new Error('同步已手动停止')
  err.name = 'AbortError'
  err.code = 'ABORT_ERR'
  return err
}

function sleepAbortable(ms, signal) {
  if (ms <= 0) return Promise.resolve()
  if (signal?.aborted) return Promise.reject(makeAbortError())
  return new Promise((resolve, reject) => {
    let settled = false
    const onAbort = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(makeAbortError())
    }
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      if (signal) signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true })
    }
  })
}

function isRetryableNetworkError(err) {
  if (!err) return false
  if (RETRYABLE_NET_CODES.has(err.code)) return true
  const msg = String(err.message || '')
  return /ECONNRESET|ETIMEDOUT|socket hang up|timed out/i.test(msg)
}

export function createWebDavAdapter(config = {}, credentials = {}) {
  const rawUrl = String(config.url || '').trim()
  if (!rawUrl) {
    throw new Error('WebDAV url is required')
  }

  let parsedBase
  try {
    parsedBase = new URL(rawUrl)
  } catch {
    throw new Error(`Invalid WebDAV url: ${rawUrl}`)
  }

  const origin = parsedBase.origin
  const baseSegments = splitPathSegments(parsedBase.pathname)
  const remotePathSegments = splitPathSegments(config.remotePath || '')
  const rootSegments = [...baseSegments, ...remotePathSegments]

  const isJianguoyun =
    config.preset === 'jianguoyun' ||
    /jianguoyun\.com/i.test(parsedBase.hostname)

  const defaultConcurrency = isJianguoyun ? 1 : 4
  const configuredConcurrency = Number(config.concurrency)
  const recommendedConcurrency =
    Number.isFinite(configuredConcurrency) && configuredConcurrency >= 1
      ? Math.min(Math.floor(configuredConcurrency), isJianguoyun ? 4 : 16)
      : defaultConcurrency
  const minIntervalMs = isJianguoyun
    ? Math.max(0, Number.isFinite(Number(config.minIntervalMs)) ? Number(config.minIntervalMs) : 350)
    : 0
  const maxConsecutiveRateLimits = isJianguoyun ? 6 : 12

  const username = String(config.username || '')
  const password = String(credentials?.password || '')
  const authHeader = `Basic ${Buffer.from(`${username}:${password}`, 'utf8').toString('base64')}`

  let resolvedProxy = null
  let clockOffsetMs = 0
  let lastServerDateMs = null
  let activeSignal = null
  let nextSlotAtMs = 0
  let cooldownUntilMs = 0
  let consecutiveRateLimitHits = 0
  const ensuredDirs = new Set()
  const inFlightDirs = new Map()

  function getProxyResolution(refresh = false) {
    if (!resolvedProxy || refresh) {
      resolvedProxy = resolveProxyUrl(config.proxy)
    }
    return resolvedProxy
  }

  function buildUrlFromSegments(segments, trailingSlash = false) {
    const encoded = segments.map((s) => encodeURIComponent(s)).join('/')
    const base = encoded ? `${origin}/${encoded}` : origin
    return trailingSlash ? `${base}/` : base
  }

  function buildRootUrl(relPath = '', trailingSlash = false) {
    const extra = relPath ? splitPathSegments(relPath) : []
    return buildUrlFromSegments([...rootSegments, ...extra], trailingSlash)
  }

  function recordServerDate(res) {
    const dateHeader = res?.headers?.date
    if (!dateHeader) return
    const ms = Date.parse(Array.isArray(dateHeader) ? dateHeader[0] : dateHeader)
    if (Number.isFinite(ms)) {
      lastServerDateMs = ms
      clockOffsetMs = ms - Date.now()
    }
  }

  async function davRequest(url, options = {}) {
    const {
      method = 'GET',
      headers = {},
      body = null,
      timeoutMs = 30000,
      maxRedirects = 5,
      refreshProxy = false,
    } = options

    const proxy = getProxyResolution(refreshProxy)
    const reqHeaders = {
      Authorization: authHeader,
      ...headers,
    }

    let lastErr = null
    for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
      if (activeSignal?.aborted) throw makeAbortError()

      const now = Date.now()
      const waitCooldown = Math.max(0, cooldownUntilMs - now)
      if (waitCooldown > 0) {
        await sleepAbortable(waitCooldown, activeSignal)
      }
      if (minIntervalMs > 0) {
        const slotNow = Date.now()
        const scheduled = Math.max(slotNow, nextSlotAtMs)
        nextSlotAtMs = scheduled + minIntervalMs
        const waitSlot = scheduled - slotNow
        if (waitSlot > 0) {
          await sleepAbortable(waitSlot, activeSignal)
        }
      }

      try {
        const res = await httpRequest(url, {
          method,
          headers: reqHeaders,
          body,
          proxyUrl: proxy.url,
          timeoutMs,
          maxRedirects,
        })
        recordServerDate(res)

        if (RETRYABLE_HTTP_STATUSES.has(res.status)) {
          consecutiveRateLimitHits++
          const delayMs = parseRetryAfterMs(res.headers['retry-after'], attempt, { isJianguoyun })
          cooldownUntilMs = Math.max(cooldownUntilMs, Date.now() + delayMs)

          if (attempt < MAX_RETRIES && consecutiveRateLimitHits < maxConsecutiveRateLimits) {
            await sleepAbortable(delayMs, activeSignal)
            continue
          }
          if (consecutiveRateLimitHits >= maxConsecutiveRateLimits) {
            const detail = res.body?.toString('utf8', 0, 200).trim()
            const err = new Error(
              `WebDAV 连续触发限流（HTTP ${res.status}，已连续 ${consecutiveRateLimitHits} 次），已自动暂停以防长时间失败。建议等待几分钟后再继续增量同步，或切换到 GitHub 通道。${detail ? ` 详情: ${detail}` : ''}`,
            )
            err.status = res.status
            err.code = 'WEBDAV_RATE_LIMITED'
            throw err
          }
          return res
        }

        consecutiveRateLimitHits = 0
        return res
      } catch (err) {
        if (err?.code === 'WEBDAV_RATE_LIMITED' || err?.name === 'AbortError' || err?.code === 'ABORT_ERR') {
          throw err
        }
        lastErr = err
        if (isRetryableNetworkError(err) && attempt < MAX_RETRIES) {
          await sleepAbortable(1000 * (2 ** attempt), activeSignal)
          continue
        }
        throw err
      }
    }
    throw lastErr
  }

  async function mkcolSegments(segments) {
    const url = buildUrlFromSegments(segments, true)
    const res = await davRequest(url, { method: 'MKCOL', maxRedirects: 0 })
    if (
      res.status === 201 ||
      res.status === 200 ||
      res.status === 204 ||
      res.status === 405 ||
      res.status === 301
    ) {
      return res
    }
    const detail = res.body?.toString('utf8', 0, 200).trim()
    throw Object.assign(
      new Error(`WebDAV MKCOL failed (HTTP ${res.status}) for ${url}${detail ? `: ${detail}` : ''}`),
      { status: res.status },
    )
  }

  async function ensureRootDir() {
    if (ensuredDirs.has('')) return
    const key = '__root__'
    if (inFlightDirs.has(key)) return inFlightDirs.get(key)

    const p = (async () => {
      const rootUrl = buildUrlFromSegments(rootSegments, true)
      const probe = await davRequest(rootUrl, {
        method: 'PROPFIND',
        headers: { Depth: '0', 'Content-Type': 'application/xml; charset=utf-8' },
        body: PROPFIND_BODY,
      })
      if (probe.status === 207 || probe.status === 200) {
        ensuredDirs.add('')
        return
      }
      if (probe.status === 401 || probe.status === 403) {
        throw Object.assign(new Error(`WebDAV authentication/permission error (HTTP ${probe.status})`), {
          status: probe.status,
        })
      }
      if (probe.status !== 404) {
        throw Object.assign(new Error(`WebDAV PROPFIND root failed (HTTP ${probe.status})`), {
          status: probe.status,
        })
      }

      const startIdx = remotePathSegments.length > 0
        ? baseSegments.length
        : (rootSegments.length > 1 ? 1 : 0)
      for (let i = startIdx; i < rootSegments.length; i++) {
        await mkcolSegments(rootSegments.slice(0, i + 1))
      }
      ensuredDirs.add('')
    })()

    inFlightDirs.set(key, p)
    try {
      await p
    } finally {
      inFlightDirs.delete(key)
    }
  }

  async function ensureRemoteDir(dirRelPath) {
    const clean = String(dirRelPath || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
    if (!clean) {
      await ensureRootDir()
      return
    }
    const norm = normalizeRelPath(clean)
    if (ensuredDirs.has(norm)) return

    await ensureRootDir()

    const parts = norm.split('/')
    let current = ''
    for (const part of parts) {
      current = current ? `${current}/${part}` : part
      if (ensuredDirs.has(current)) continue

      if (inFlightDirs.has(current)) {
        await inFlightDirs.get(current)
        continue
      }

      const targetSegments = [...rootSegments, ...current.split('/')]
      const dirKey = current
      const promise = (async () => {
        await mkcolSegments(targetSegments)
        ensuredDirs.add(dirKey)
      })()
      inFlightDirs.set(dirKey, promise)
      try {
        await promise
      } finally {
        inFlightDirs.delete(dirKey)
      }
    }
  }

  function clearDirCacheForPath(relDir) {
    if (!relDir) {
      ensuredDirs.clear()
      return
    }
    const parts = relDir.split('/')
    let cur = ''
    for (const part of parts) {
      cur = cur ? `${cur}/${part}` : part
      ensuredDirs.delete(cur)
    }
  }

  async function readJsonAtRoot(fileName) {
    const url = buildRootUrl(fileName, false)
    const res = await davRequest(url, { method: 'GET' })
    if (res.status === 404) return null
    if (res.status < 200 || res.status >= 300) {
      throw Object.assign(new Error(`WebDAV GET ${fileName} failed (HTTP ${res.status})`), {
        status: res.status,
      })
    }
    try {
      return JSON.parse(res.body.toString('utf8'))
    } catch (err) {
      throw new Error(`Invalid JSON in remote ${fileName}: ${err.message}`)
    }
  }

  async function writeJsonAtRoot(fileName, value) {
    await ensureRootDir()
    const url = buildRootUrl(fileName, false)
    const buf = Buffer.from(`${JSON.stringify(value, null, 2)}\n`, 'utf8')
    const res = await davRequest(url, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: buf,
    })
    if (res.status < 200 || res.status >= 300) {
      throw Object.assign(new Error(`WebDAV PUT ${fileName} failed (HTTP ${res.status})`), {
        status: res.status,
      })
    }
    return { ok: true, etag: cleanEtag(res.headers.etag) }
  }

  return {
    name: 'webdav',
    recommendedConcurrency,

    setSignal(signal) {
      activeSignal = signal || null
    },

    getServerClockOffsetMs() {
      return clockOffsetMs
    },

    async prepareSession() {
      getProxyResolution(true)
      ensuredDirs.clear()
      consecutiveRateLimitHits = 0
      cooldownUntilMs = 0
      nextSlotAtMs = 0
      await ensureRootDir()
      await ensureRemoteDir('files')
      return {
        ok: true,
        serverClockOffsetMs: clockOffsetMs,
        proxyUsed: sanitizeProxyUrl(getProxyResolution().url),
      }
    },

    async testConnection() {
      const proxy = getProxyResolution(true)
      const proxyUsed = sanitizeProxyUrl(proxy.url)
      const started = Date.now()
      try {
        const rootUrl = buildUrlFromSegments(rootSegments, true)
        const res = await davRequest(rootUrl, {
          method: 'PROPFIND',
          headers: { Depth: '0', 'Content-Type': 'application/xml; charset=utf-8' },
          body: PROPFIND_BODY,
          timeoutMs: 15000,
        })
        const latencyMs = Date.now() - started

        if (res.status === 207 || res.status === 200) {
          ensuredDirs.add('')
          return {
            ok: true,
            latencyMs,
            proxyUsed,
            serverDateMs: lastServerDateMs,
            message: 'WebDAV connection succeeded',
          }
        }

        if (res.status === 404 && (remotePathSegments.length > 0 || rootSegments.length > 1)) {
          const fallbackSegments = remotePathSegments.length > 0
            ? baseSegments
            : rootSegments.slice(0, -1)
          const parentUrl = buildUrlFromSegments(fallbackSegments, true)
          const parentRes = await davRequest(parentUrl, {
            method: 'PROPFIND',
            headers: { Depth: '0', 'Content-Type': 'application/xml; charset=utf-8' },
            body: PROPFIND_BODY,
            timeoutMs: 15000,
          })
          const totalLatency = Date.now() - started
          if (parentRes.status === 207 || parentRes.status === 200) {
            return {
              ok: true,
              latencyMs: totalLatency,
              proxyUsed,
              serverDateMs: lastServerDateMs,
              message: 'WebDAV connection succeeded (remote directory will be created automatically on first sync)',
            }
          }
          return {
            ok: false,
            latencyMs: totalLatency,
            proxyUsed,
            serverDateMs: lastServerDateMs,
            message: `WebDAV server returned HTTP ${parentRes.status}`,
          }
        }

        if (res.status === 401 || res.status === 403) {
          return {
            ok: false,
            latencyMs,
            proxyUsed,
            serverDateMs: lastServerDateMs,
            message: `Authentication failed (HTTP ${res.status}): check username and app password`,
          }
        }

        return {
          ok: false,
          latencyMs,
          proxyUsed,
          serverDateMs: lastServerDateMs,
          message: `WebDAV server returned HTTP ${res.status} ${res.statusText || ''}`.trim(),
        }
      } catch (err) {
        return {
          ok: false,
          latencyMs: Date.now() - started,
          proxyUsed,
          serverDateMs: lastServerDateMs,
          message: err?.message || String(err),
        }
      }
    },

    async readMarker() {
      return readJsonAtRoot('.sync-marker.json')
    },

    async writeMarker(marker) {
      return writeJsonAtRoot('.sync-marker.json', marker)
    },

    async readManifest() {
      return readJsonAtRoot('manifest.json')
    },

    async writeManifest(manifest) {
      return writeJsonAtRoot('manifest.json', manifest)
    },

    async getFile(remoteRelPath) {
      const norm = normalizeRelPath(remoteRelPath)
      const url = buildRootUrl(`files/${norm}`, false)
      const res = await davRequest(url, { method: 'GET' })
      if (res.status === 404) return null
      if (res.status < 200 || res.status >= 300) {
        throw Object.assign(new Error(`WebDAV GET files/${norm} failed (HTTP ${res.status})`), {
          status: res.status,
        })
      }
      return res.body
    },

    async putFile(remoteRelPath, buffer) {
      const norm = normalizeRelPath(remoteRelPath)
      const bodyBuf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer)
      const relDir = path.posix.dirname(norm)
      const fullRemoteDir = relDir === '.' ? 'files' : `files/${relDir}`

      await ensureRemoteDir(fullRemoteDir)

      const url = buildRootUrl(`files/${norm}`, false)
      let res = await davRequest(url, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: bodyBuf,
      })

      if (res.status === 409 || res.status === 404) {
        clearDirCacheForPath(fullRemoteDir)
        await ensureRemoteDir(fullRemoteDir)
        res = await davRequest(url, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/octet-stream' },
          body: bodyBuf,
        })
      }

      if (res.status < 200 || res.status >= 300) {
        throw Object.assign(new Error(`WebDAV PUT files/${norm} failed (HTTP ${res.status})`), {
          status: res.status,
        })
      }

      const dateMs = res.headers.date ? Date.parse(res.headers.date) : NaN
      const remoteMtimeMs = Number.isFinite(dateMs) ? dateMs : Date.now() + clockOffsetMs
      return {
        etag: cleanEtag(res.headers.etag),
        remoteMtimeMs,
      }
    },

    async deleteFile(remoteRelPath) {
      const norm = normalizeRelPath(remoteRelPath)
      const url = buildRootUrl(`files/${norm}`, false)
      const res = await davRequest(url, { method: 'DELETE' })
      if (res.status === 404 || (res.status >= 200 && res.status < 300)) {
        return { deleted: true }
      }
      throw Object.assign(new Error(`WebDAV DELETE files/${norm} failed (HTTP ${res.status})`), {
        status: res.status,
      })
    },

    async listFiles() {
      const filesPrefixSegments = [...rootSegments, 'files']
      const results = []
      const visitedDirs = new Set()
      const queue = ['']

      while (queue.length > 0) {
        const subDir = queue.shift()
        if (visitedDirs.has(subDir)) continue
        visitedDirs.add(subDir)

        const dirSegments = subDir
          ? [...filesPrefixSegments, ...subDir.split('/')]
          : filesPrefixSegments
        const dirUrl = buildUrlFromSegments(dirSegments, true)

        const res = await davRequest(dirUrl, {
          method: 'PROPFIND',
          headers: { Depth: '1', 'Content-Type': 'application/xml; charset=utf-8' },
          body: PROPFIND_BODY,
        })

        if (res.status === 404) {
          if (subDir === '') return []
          continue
        }
        if (res.status !== 207 && (res.status < 200 || res.status >= 300)) {
          throw Object.assign(new Error(`WebDAV PROPFIND failed (HTTP ${res.status}) for ${dirUrl}`), {
            status: res.status,
          })
        }

        const dirCacheKey = subDir ? `files/${subDir}` : 'files'
        ensuredDirs.add(dirCacheKey)

        const entries = parseMultiStatusXml(res.body.toString('utf8'))
        for (const entry of entries) {
          let entryPath
          try {
            entryPath = new URL(entry.href, origin).pathname
          } catch {
            continue
          }
          const entrySegs = splitPathSegments(entryPath)
          if (entrySegs.length <= dirSegments.length) continue

          let underFiles = true
          for (let i = 0; i < filesPrefixSegments.length; i++) {
            if (entrySegs[i] !== filesPrefixSegments[i]) {
              underFiles = false
              break
            }
          }
          if (!underFiles) continue

          const relSegments = entrySegs.slice(filesPrefixSegments.length)
          if (relSegments.length === 0) continue

          let relPath
          try {
            relPath = normalizeRelPath(relSegments.join('/'))
          } catch {
            continue
          }

          if (entry.isCollection) {
            ensuredDirs.add(`files/${relPath}`)
            if (!visitedDirs.has(relPath)) {
              queue.push(relPath)
            }
          } else {
            results.push({
              relPath,
              size: entry.size,
              mtimeMs: entry.mtimeMs,
              etag: entry.etag,
            })
          }
        }
      }

      results.sort((a, b) => a.relPath.localeCompare(b.relPath))
      return results
    },

    async flushCommit() {
      return { committed: false }
    },
  }
}
