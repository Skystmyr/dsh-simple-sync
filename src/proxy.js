import { execFileSync } from 'node:child_process'
import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import tls from 'node:tls'

const DEFAULT_TIMEOUT_MS = 30000
const DEFAULT_MAX_REDIRECTS = 5
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])
const PROXY_SCHEMES = new Set(['http:', 'https:', 'socks5:', 'socks5h:', 'socks:'])

export function normalizeProxyUrl(raw) {
  const text = String(raw || '').trim()
  if (!text) return null
  let candidate = text
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(candidate)) {
    candidate = `http://${candidate}`
  }
  try {
    const parsed = new URL(candidate)
    if (parsed.protocol === 'socks:') {
      parsed.protocol = 'socks5:'
    }
    if (!PROXY_SCHEMES.has(parsed.protocol) || !parsed.hostname) {
      return null
    }
    return parsed.toString().replace(/\/$/, '')
  } catch {
    return null
  }
}

export function sanitizeProxyUrl(raw) {
  if (!raw) return null
  try {
    const parsed = new URL(raw)
    if (parsed.username || parsed.password) {
      parsed.username = '***'
      parsed.password = ''
    }
    return parsed.toString().replace(/\/$/, '')
  } catch {
    return String(raw).replace(/\/\/[^/@]+@/, '//***@')
  }
}

function parseWindowsProxyServer(raw) {
  const text = String(raw || '').trim()
  if (!text) return null
  if (!text.includes('=')) {
    return normalizeProxyUrl(text)
  }
  const map = new Map()
  for (const part of text.split(';')) {
    const idx = part.indexOf('=')
    if (idx <= 0) continue
    const key = part.slice(0, idx).trim().toLowerCase()
    const val = part.slice(idx + 1).trim()
    if (key && val) map.set(key, val)
  }
  const httpsVal = map.get('https')
  if (httpsVal) return normalizeProxyUrl(httpsVal)
  const httpVal = map.get('http')
  if (httpVal) return normalizeProxyUrl(httpVal)
  const socksVal = map.get('socks5') || map.get('socks')
  if (socksVal) {
    return normalizeProxyUrl(socksVal.includes('://') ? socksVal : `socks5://${socksVal}`)
  }
  return null
}

function queryWindowsRegistryProxy() {
  try {
    const output = execFileSync(
      'reg',
      ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'],
      {
        encoding: 'utf8',
        timeout: 2500,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      },
    )
    const enableMatch = output.match(/^\s*ProxyEnable\s+REG_DWORD\s+(0x[0-9a-fA-F]+|\d+)/m)
    const serverMatch = output.match(/^\s*ProxyServer\s+REG_SZ\s+(.+?)\s*$/m)
    const enabled = enableMatch ? Number(enableMatch[1]) !== 0 : false
    const detectedServer = serverMatch ? serverMatch[1].trim() : null
    if (!enabled && !detectedServer) {
      return { enabled: false, url: null, detectedServer: null, source: 'none' }
    }
    const normalized = detectedServer ? parseWindowsProxyServer(detectedServer) : null
    if (enabled && normalized) {
      return {
        enabled: true,
        url: normalized,
        detectedServer,
        source: 'windows-registry',
      }
    }
    return {
      enabled: false,
      url: null,
      detectedServer: detectedServer || null,
      source: detectedServer ? 'windows-registry' : 'none',
    }
  } catch {
    return { enabled: false, url: null, detectedServer: null, source: 'none' }
  }
}

export function detectSystemProxy() {
  const envKeys = [
    'HTTPS_PROXY',
    'https_proxy',
    'HTTP_PROXY',
    'http_proxy',
    'ALL_PROXY',
    'all_proxy',
  ]
  for (const key of envKeys) {
    const raw = process.env[key]
    if (raw && String(raw).trim()) {
      const normalized = normalizeProxyUrl(raw)
      if (normalized) {
        return {
          enabled: true,
          url: normalized,
          detectedServer: String(raw).trim(),
          source: 'env',
        }
      }
    }
  }

  if (process.platform === 'win32') {
    return queryWindowsRegistryProxy()
  }

  return {
    enabled: false,
    url: null,
    detectedServer: null,
    source: 'none',
  }
}

export function resolveProxyUrl(proxyConfig) {
  const cfg = proxyConfig && typeof proxyConfig === 'object' ? proxyConfig : { mode: 'auto' }
  const mode = cfg.mode || 'auto'

  if (mode === 'direct') {
    return {
      mode: 'direct',
      enabled: false,
      url: null,
      detectedServer: null,
      source: 'direct',
    }
  }

  if (mode === 'custom') {
    const raw = String(cfg.url || '').trim()
    const normalized = normalizeProxyUrl(raw)
    return {
      mode: 'custom',
      enabled: Boolean(normalized),
      url: normalized,
      detectedServer: raw || null,
      source: normalized ? 'custom' : 'none',
    }
  }

  const detected = detectSystemProxy()
  return {
    mode: 'auto',
    ...detected,
  }
}

function getDefaultPort(protocol) {
  if (protocol === 'https:') return 443
  if (protocol === 'http:') return 80
  if (protocol === 'socks5:' || protocol === 'socks5h:' || protocol === 'socks:') return 1080
  return 80
}

function buildProxyAuthHeader(proxy) {
  if (!proxy.username && !proxy.password) return null
  const user = decodeURIComponent(proxy.username || '')
  const pass = decodeURIComponent(proxy.password || '')
  return `Basic ${Buffer.from(`${user}:${pass}`, 'utf8').toString('base64')}`
}

function normalizeHeaders(headers) {
  const out = {}
  if (!headers || typeof headers !== 'object') return out
  for (const [k, v] of Object.entries(headers)) {
    if (v === undefined || v === null) continue
    out[k.toLowerCase()] = v
  }
  return out
}

function parseIpv6Bytes(ip) {
  const clean = ip.replace(/^\[|\]$/g, '')
  const [head, tail] = clean.split('::')
  const headParts = head ? head.split(':').filter(Boolean) : []
  const tailParts = tail !== undefined && tail ? tail.split(':').filter(Boolean) : []
  const missing = 8 - headParts.length - tailParts.length
  const parts = tail !== undefined
    ? [...headParts, ...Array(Math.max(0, missing)).fill('0'), ...tailParts]
    : headParts
  const buf = Buffer.alloc(16)
  for (let i = 0; i < 8; i++) {
    buf.writeUInt16BE(parseInt(parts[i] || '0', 16) & 0xffff, i * 2)
  }
  return buf
}

function socks5ReplyMessage(code) {
  const map = {
    1: 'general SOCKS server failure',
    2: 'connection not allowed by ruleset',
    3: 'network unreachable',
    4: 'host unreachable',
    5: 'connection refused',
    6: 'TTL expired',
    7: 'command not supported',
    8: 'address type not supported',
  }
  return map[code] || `SOCKS5 error code 0x${code.toString(16)}`
}

function openSocks5Tunnel(proxy, targetHost, targetPort, deadlineMs) {
  return new Promise((resolve, reject) => {
    const remaining = Math.max(100, deadlineMs - Date.now())
    const proxyPort = Number(proxy.port) || 1080
    const socket = net.connect({ host: proxy.hostname.replace(/^\[|\]$/g, ''), port: proxyPort })
    let buffer = Buffer.alloc(0)
    let waiter = null
    let closed = false

    const timer = setTimeout(() => {
      fail(Object.assign(new Error(`SOCKS5 proxy connection timed out (${sanitizeProxyUrl(proxy.href)})`), { code: 'ETIMEDOUT' }))
    }, remaining)

    function cleanup() {
      clearTimeout(timer)
      socket.removeListener('data', onData)
      socket.removeListener('error', onError)
      socket.removeListener('close', onClose)
    }

    function fail(err) {
      if (closed) return
      closed = true
      cleanup()
      socket.destroy()
      if (waiter) {
        const w = waiter
        waiter = null
        w.reject(err)
      }
      reject(err)
    }

    function onData(chunk) {
      buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk
      if (waiter && buffer.length >= waiter.needed) {
        const w = waiter
        waiter = null
        const slice = buffer.subarray(0, w.needed)
        buffer = buffer.subarray(w.needed)
        w.resolve(slice)
      }
    }

    function onError(err) {
      fail(err)
    }

    function onClose() {
      fail(new Error('SOCKS5 proxy closed connection during handshake'))
    }

    function readExact(needed) {
      if (buffer.length >= needed) {
        const slice = buffer.subarray(0, needed)
        buffer = buffer.subarray(needed)
        return Promise.resolve(slice)
      }
      return new Promise((res, rej) => {
        if (closed) return rej(new Error('SOCKS5 socket closed'))
        waiter = { needed, resolve: res, reject: rej }
      })
    }

    socket.on('data', onData)
    socket.on('error', onError)
    socket.on('close', onClose)

    socket.once('connect', async () => {
      try {
        const hasAuth = Boolean(proxy.username || proxy.password)
        socket.write(hasAuth ? Buffer.from([0x05, 0x02, 0x00, 0x02]) : Buffer.from([0x05, 0x01, 0x00]))
        const greeting = await readExact(2)
        if (greeting[0] !== 0x05 || greeting[1] === 0xff) {
          throw new Error('SOCKS5 proxy rejected authentication methods')
        }
        if (greeting[1] === 0x02) {
          const uBuf = Buffer.from(decodeURIComponent(proxy.username || ''), 'utf8')
          const pBuf = Buffer.from(decodeURIComponent(proxy.password || ''), 'utf8')
          socket.write(Buffer.concat([Buffer.from([0x01, uBuf.length]), uBuf, Buffer.from([pBuf.length]), pBuf]))
          const authReply = await readExact(2)
          if (authReply[1] !== 0x00) {
            throw new Error('SOCKS5 proxy authentication failed')
          }
        }

        const bareHost = targetHost.replace(/^\[|\]$/g, '')
        const ipKind = net.isIP(bareHost)
        let addrPart
        if (ipKind === 4) {
          addrPart = Buffer.from([0x01, ...bareHost.split('.').map((n) => Number(n) & 0xff)])
        } else if (ipKind === 6) {
          addrPart = Buffer.concat([Buffer.from([0x04]), parseIpv6Bytes(bareHost)])
        } else {
          const hostBuf = Buffer.from(bareHost, 'utf8')
          if (hostBuf.length > 255) throw new Error(`Target hostname too long for SOCKS5: ${bareHost}`)
          addrPart = Buffer.concat([Buffer.from([0x03, hostBuf.length]), hostBuf])
        }
        const portBuf = Buffer.alloc(2)
        portBuf.writeUInt16BE(targetPort, 0)
        socket.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00]), addrPart, portBuf]))

        const replyHead = await readExact(4)
        if (replyHead[0] !== 0x05) {
          throw new Error(`Invalid SOCKS5 reply version: ${replyHead[0]}`)
        }
        if (replyHead[1] !== 0x00) {
          throw new Error(`SOCKS5 CONNECT failed: ${socks5ReplyMessage(replyHead[1])}`)
        }
        if (replyHead[3] === 0x01) {
          await readExact(6)
        } else if (replyHead[3] === 0x03) {
          const lenBuf = await readExact(1)
          await readExact(lenBuf[0] + 2)
        } else if (replyHead[3] === 0x04) {
          await readExact(18)
        } else {
          throw new Error(`Unsupported SOCKS5 reply ATYP: ${replyHead[3]}`)
        }

        closed = true
        cleanup()
        if (buffer.length > 0) {
          socket.unshift(buffer)
          buffer = Buffer.alloc(0)
        }
        resolve(socket)
      } catch (err) {
        fail(err)
      }
    })
  })
}

function openHttpConnectTunnel(proxy, targetHost, targetPort, deadlineMs, rejectUnauthorized) {
  return new Promise((resolve, reject) => {
    const remaining = Math.max(100, deadlineMs - Date.now())
    const proxyPort = Number(proxy.port) || getDefaultPort(proxy.protocol)
    const authority = `${targetHost}:${targetPort}`
    const headers = { Host: authority }
    const proxyAuth = buildProxyAuthHeader(proxy)
    if (proxyAuth) headers['Proxy-Authorization'] = proxyAuth

    const mod = proxy.protocol === 'https:' ? https : http
    let settled = false
    const req = mod.request({
      host: proxy.hostname.replace(/^\[|\]$/g, ''),
      port: proxyPort,
      method: 'CONNECT',
      path: authority,
      headers,
      agent: false,
      rejectUnauthorized,
    })

    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      req.destroy()
      reject(Object.assign(new Error(`HTTP proxy CONNECT timed out (${sanitizeProxyUrl(proxy.href)})`), { code: 'ETIMEDOUT' }))
    }, remaining)

    req.once('connect', (res, socket, head) => {
      if (settled) {
        socket.destroy()
        return
      }
      settled = true
      clearTimeout(timer)
      if (res.statusCode !== 200) {
        socket.destroy()
        reject(new Error(`Proxy CONNECT failed: HTTP ${res.statusCode} ${res.statusMessage || ''}`.trim()))
        return
      }
      if (head && head.length > 0) {
        socket.unshift(head)
      }
      resolve(socket)
    })

    req.once('error', (err) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(err)
    })

    req.end()
  })
}

function upgradeToTls(socket, targetHostname, rejectUnauthorized, deadlineMs) {
  return new Promise((resolve, reject) => {
    const remaining = Math.max(100, deadlineMs - Date.now())
    const bareHost = targetHostname.replace(/^\[|\]$/g, '')
    const tlsOptions = {
      socket,
      rejectUnauthorized,
    }
    if (!net.isIP(bareHost)) {
      tlsOptions.servername = bareHost
    }
    let settled = false
    const tlsSocket = tls.connect(tlsOptions)
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      tlsSocket.destroy()
      reject(Object.assign(new Error(`TLS handshake timed out for ${bareHost}`), { code: 'ETIMEDOUT' }))
    }, remaining)

    tlsSocket.once('secureConnect', () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(tlsSocket)
    })

    tlsSocket.once('error', (err) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(err)
    })
  })
}

async function singleHttpAttempt(targetUrl, options) {
  const {
    method,
    headers,
    bodyBuffer,
    proxyUrl,
    timeoutMs,
    rejectUnauthorized,
  } = options

  const deadlineMs = Date.now() + timeoutMs
  const targetPort = Number(targetUrl.port) || getDefaultPort(targetUrl.protocol)
  const reqHeaders = { ...headers }

  if (!reqHeaders['user-agent']) {
    reqHeaders['user-agent'] = 'dsh-simple-sync/1.0'
  }
  if (bodyBuffer && reqHeaders['content-length'] === undefined) {
    reqHeaders['content-length'] = String(bodyBuffer.length)
  }

  let transportMod = targetUrl.protocol === 'https:' ? https : http
  let reqOptions = {
    protocol: targetUrl.protocol,
    hostname: targetUrl.hostname.replace(/^\[|\]$/g, ''),
    port: targetPort,
    method,
    path: `${targetUrl.pathname}${targetUrl.search}`,
    headers: reqHeaders,
    rejectUnauthorized,
  }

  if (proxyUrl) {
    const proxy = new URL(proxyUrl)
    const isSocks = proxy.protocol === 'socks5:' || proxy.protocol === 'socks5h:' || proxy.protocol === 'socks:'

    if (isSocks) {
      const rawSocket = await openSocks5Tunnel(proxy, targetUrl.hostname, targetPort, deadlineMs)
      const finalSocket = targetUrl.protocol === 'https:'
        ? await upgradeToTls(rawSocket, targetUrl.hostname, rejectUnauthorized, deadlineMs)
        : rawSocket
      reqOptions = {
        ...reqOptions,
        agent: false,
        createConnection: () => finalSocket,
      }
    } else if (proxy.protocol === 'http:' || proxy.protocol === 'https:') {
      if (targetUrl.protocol === 'https:') {
        const tunnelSocket = await openHttpConnectTunnel(
          proxy,
          targetUrl.hostname,
          targetPort,
          deadlineMs,
          rejectUnauthorized,
        )
        const tlsSocket = await upgradeToTls(tunnelSocket, targetUrl.hostname, rejectUnauthorized, deadlineMs)
        reqOptions = {
          ...reqOptions,
          agent: false,
          createConnection: () => tlsSocket,
        }
      } else {
        transportMod = proxy.protocol === 'https:' ? https : http
        const proxyAuth = buildProxyAuthHeader(proxy)
        const forwardHeaders = { ...reqHeaders, host: targetUrl.host }
        if (proxyAuth) forwardHeaders['proxy-authorization'] = proxyAuth
        reqOptions = {
          protocol: proxy.protocol,
          hostname: proxy.hostname.replace(/^\[|\]$/g, ''),
          port: Number(proxy.port) || getDefaultPort(proxy.protocol),
          method,
          path: targetUrl.href,
          headers: forwardHeaders,
          agent: false,
          rejectUnauthorized,
        }
      }
    } else {
      throw new Error(`Unsupported proxy protocol: ${proxy.protocol}`)
    }
  }

  return new Promise((resolve, reject) => {
    const remaining = Math.max(100, deadlineMs - Date.now())
    let settled = false
    const req = transportMod.request(reqOptions, (res) => {
      const chunks = []
      res.on('data', (chunk) => chunks.push(chunk))
      res.on('end', () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        const resHeaders = {}
        for (const [k, v] of Object.entries(res.headers || {})) {
          resHeaders[k.toLowerCase()] = v
        }
        resolve({
          status: res.statusCode || 0,
          statusText: res.statusMessage || '',
          headers: resHeaders,
          body: Buffer.concat(chunks),
        })
      })
      res.on('error', (err) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        reject(err)
      })
    })

    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      const err = Object.assign(new Error(`HTTP request timed out after ${timeoutMs}ms: ${method} ${targetUrl.origin}${targetUrl.pathname}`), {
        code: 'ETIMEDOUT',
      })
      req.destroy(err)
      reject(err)
    }, remaining)

    req.on('error', (err) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(err)
    })

    if (bodyBuffer && bodyBuffer.length > 0) {
      req.write(bodyBuffer)
    }
    req.end()
  })
}

export async function httpRequest(urlString, options = {}) {
  const {
    method = 'GET',
    headers = {},
    body = null,
    proxyUrl = null,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    maxRedirects = DEFAULT_MAX_REDIRECTS,
    rejectUnauthorized = true,
  } = options

  let currentUrl = new URL(urlString)
  let currentMethod = String(method || 'GET').toUpperCase()
  let currentHeaders = normalizeHeaders(headers)
  let currentBody = null
  if (body !== null && body !== undefined) {
    if (Buffer.isBuffer(body)) {
      currentBody = body
    } else if (body instanceof Uint8Array) {
      currentBody = Buffer.from(body.buffer, body.byteOffset, body.byteLength)
    } else {
      currentBody = Buffer.from(String(body), 'utf8')
    }
  }

  const normalizedProxy = proxyUrl ? normalizeProxyUrl(proxyUrl) : null

  for (let redirectCount = 0; ; redirectCount++) {
    const res = await singleHttpAttempt(currentUrl, {
      method: currentMethod,
      headers: currentHeaders,
      bodyBuffer: currentBody,
      proxyUrl: normalizedProxy,
      timeoutMs,
      rejectUnauthorized,
    })

    const location = res.headers.location
    if (
      location &&
      REDIRECT_STATUSES.has(res.status) &&
      redirectCount < maxRedirects
    ) {
      const nextUrl = new URL(Array.isArray(location) ? location[0] : location, currentUrl)
      const nextHeaders = { ...currentHeaders }
      delete nextHeaders.host
      if (nextUrl.origin !== currentUrl.origin) {
        delete nextHeaders.authorization
        delete nextHeaders.cookie
      }
      if (res.status === 303 || ((res.status === 301 || res.status === 302) && currentMethod === 'POST')) {
        currentMethod = 'GET'
        currentBody = null
        delete nextHeaders['content-length']
        delete nextHeaders['content-type']
      }
      currentUrl = nextUrl
      currentHeaders = nextHeaders
      continue
    }

    return res
  }
}
