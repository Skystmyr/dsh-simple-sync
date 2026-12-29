import { execFile } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  atomicWriteFile,
  atomicWriteJson,
  ensureDir,
  normalizeRelPath,
  readJsonSafe,
  removeEmptyParentDirs,
  sha256Buffer,
} from '../utils.js'
import { resolveProxyUrl, sanitizeProxyUrl } from '../proxy.js'

const DEFAULT_MAX_FILE_SIZE_MB = 50
const DEFAULT_GIT_TIMEOUT_MS = 120000
const DEFAULT_GIT_LOCAL_HEAVY_TIMEOUT_MS = 300000
const DEFAULT_GIT_TRANSFER_TIMEOUT_MS = 1200000
const DEFAULT_HTTP_POST_BUFFER_BYTES = 524288000
const DEFAULT_HTTP_LOW_SPEED_LIMIT = 1024
const DEFAULT_HTTP_LOW_SPEED_TIME = 90

function redactSecrets(text, secretValues) {
  let out = String(text || '')
  for (const raw of secretValues) {
    if (!raw) continue
    const s = String(raw)
    if (s.length < 2) continue
    out = out.split(s).join('***')
    const encoded = encodeURIComponent(s)
    if (encoded !== s) {
      out = out.split(encoded).join('***')
    }
  }
  out = out.replace(/(\bhttps?:\/\/)([^/\s:@]+):([^/\s@]+)@/gi, '$1$2:***@')
  return out
}

function stripUrlCredentials(repoUrl) {
  const raw = String(repoUrl || '').trim()
  if (!/^https?:\/\//i.test(raw)) return raw
  try {
    const parsed = new URL(raw)
    if (parsed.username || parsed.password) {
      parsed.username = ''
      parsed.password = ''
      return parsed.toString()
    }
    return raw
  } catch {
    return raw
  }
}

function isHttpRepoUrl(repoUrl) {
  return /^https?:\/\//i.test(String(repoUrl || '').trim())
}

async function createAskPassScript() {
  const id = `${process.pid}-${crypto.randomBytes(8).toString('hex')}`
  const isWin = process.platform === 'win32'
  const filePath = path.join(os.tmpdir(), `dsh-sync-askpass-${id}${isWin ? '.cmd' : '.sh'}`)
  if (isWin) {
    const content = [
      '@echo off',
      'setlocal EnableDelayedExpansion',
      'set "P=%~1"',
      'echo(!P!| findstr /I "username" >nul',
      'if !errorlevel! equ 0 (',
      '  echo(!DSH_SYNC_GIT_USER!',
      ') else (',
      '  echo(!DSH_SYNC_GIT_TOKEN!',
      ')',
      '',
    ].join('\r\n')
    await fs.writeFile(filePath, content, { encoding: 'utf8', mode: 0o600 })
  } else {
    const content = [
      '#!/bin/sh',
      'case "$1" in',
      '  *[Uu]sername*) printf "%s\\n" "$DSH_SYNC_GIT_USER" ;;',
      '  *) printf "%s\\n" "$DSH_SYNC_GIT_TOKEN" ;;',
      'esac',
      '',
    ].join('\n')
    await fs.writeFile(filePath, content, { encoding: 'utf8', mode: 0o700 })
  }
  return filePath
}

function killProcessTree(child) {
  if (!child || !child.pid) return
  if (process.platform === 'win32') {
    try {
      execFile('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, () => {})
      return
    } catch {
      // Fallback below
    }
  }
  try {
    child.kill('SIGTERM')
  } catch {
    // Ignore already exited
  }
}

function execFileAsync(command, args, opts = {}) {
  const { timeout = 0, ...restOpts } = opts
  return new Promise((resolve, reject) => {
    let timedOut = false
    let timer = null
    const child = execFile(
      command,
      args,
      {
        encoding: 'utf8',
        maxBuffer: 16 * 1024 * 1024,
        windowsHide: true,
        ...restOpts,
        timeout: 0,
      },
      (err, stdout, stderr) => {
        if (timer) {
          clearTimeout(timer)
          timer = null
        }
        if (err || timedOut) {
          const finalErr = err || new Error(`Command timed out: ${command}`)
          finalErr.stdout = stdout || ''
          finalErr.stderr = stderr || ''
          if (timedOut) {
            finalErr.killed = true
            finalErr.timedOut = true
            if (!finalErr.signal) finalErr.signal = 'SIGTERM'
          }
          reject(finalErr)
          return
        }
        resolve({ stdout: stdout || '', stderr: stderr || '' })
      },
    )

    if (Number(timeout) > 0) {
      timer = setTimeout(() => {
        timedOut = true
        killProcessTree(child)
      }, Number(timeout))
      if (typeof timer.unref === 'function') timer.unref()
    }
  })
}

async function walkMirrorFiles(filesRoot) {
  const results = []
  let st
  try {
    st = await fs.stat(filesRoot)
  } catch {
    return results
  }
  if (!st.isDirectory()) return results

  async function visit(dirAbs, prefix) {
    const entries = await fs.readdir(dirAbs, { withFileTypes: true })
    for (const entry of entries) {
      if (entry.name === '.git') continue
      const abs = path.join(dirAbs, entry.name)
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name
      if (entry.isDirectory()) {
        await visit(abs, rel)
      } else if (entry.isFile()) {
        try {
          const stat = await fs.stat(abs)
          results.push({
            relPath: normalizeRelPath(rel),
            size: stat.size,
            mtimeMs: Math.round(stat.mtimeMs),
            etag: '',
          })
        } catch {
          // Ignore transient unreadable file
        }
      }
    }
  }

  await visit(filesRoot, '')
  results.sort((a, b) => a.relPath.localeCompare(b.relPath))
  return results
}

export function createGitAdapter(config = {}, credentials = {}, options = {}) {
  const cleanRepoUrl = stripUrlCredentials(config.repoUrl || '')
  if (!cleanRepoUrl) {
    throw new Error('Git repoUrl is required')
  }

  const branch = String(config.branch || 'main').trim() || 'main'
  const authType = config.authType === 'ssh' ? 'ssh' : 'token'
  const username = String(config.username || 'x-access-token').trim() || 'x-access-token'
  const token = String(credentials?.token || '')
  const rawSubdir = String(config.remoteSubdir || '').trim().replace(/^\/+|\/+$/g, '')
  const remoteSubdir = rawSubdir ? normalizeRelPath(rawSubdir) : ''
  const maxFileSizeMB =
    Number(config.maxFileSizeMB) > 0 ? Number(config.maxFileSizeMB) : DEFAULT_MAX_FILE_SIZE_MB
  const maxFileSizeBytes = Math.round(maxFileSizeMB * 1024 * 1024)
  const transferTimeoutMs =
    Number(config.transferTimeoutMs) > 0
      ? Number(config.transferTimeoutMs)
      : Number(options.transferTimeoutMs) > 0
        ? Number(options.transferTimeoutMs)
        : DEFAULT_GIT_TRANSFER_TIMEOUT_MS

  const mirrorDir = options.mirrorDir ? path.resolve(options.mirrorDir) : ''
  const deviceName = String(options.deviceName || os.hostname() || 'DSH-Device').trim()
  const baseRootDir = mirrorDir
    ? (remoteSubdir ? path.join(mirrorDir, ...remoteSubdir.split('/')) : mirrorDir)
    : ''
  const filesDir = baseRootDir ? path.join(baseRootDir, 'files') : ''

  const secretList = token ? [token] : []
  let resolvedProxy = null

  function getProxyResolution(refresh = false) {
    if (!resolvedProxy || refresh) {
      resolvedProxy = resolveProxyUrl(config.proxy)
    }
    return resolvedProxy
  }

  function requireMirrorDir() {
    if (!mirrorDir) {
      throw new Error('Git adapter requires options.mirrorDir')
    }
  }

  function resolveInsideFiles(remoteRelPath) {
    requireMirrorDir()
    const norm = normalizeRelPath(remoteRelPath)
    const target = path.resolve(filesDir, ...norm.split('/'))
    const filesRootResolved = path.resolve(filesDir)
    if (target !== filesRootResolved && !target.startsWith(`${filesRootResolved}${path.sep}`)) {
      throw new Error(`Resolved path escapes files directory: ${remoteRelPath}`)
    }
    return { norm, target }
  }

  async function runGit(args, runOpts = {}) {
    const {
      cwd = mirrorDir || process.cwd(),
      timeoutMs = DEFAULT_GIT_TIMEOUT_MS,
      useAuth = false,
      useProxy = false,
      refreshProxy = false,
      isTransfer = false,
    } = runOpts

    const proxy = useProxy ? getProxyResolution(refreshProxy) : null
    const env = {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0',
      GCM_INTERACTIVE: 'never',
      LC_ALL: 'C',
    }

    const prefixArgs = []

    if (useProxy && proxy) {
      if (proxy.mode === 'direct') {
        delete env.HTTP_PROXY
        delete env.http_proxy
        delete env.HTTPS_PROXY
        delete env.https_proxy
        delete env.ALL_PROXY
        delete env.all_proxy
        prefixArgs.push('-c', 'http.proxy=', '-c', 'https.proxy=')
      } else if (proxy.url) {
        prefixArgs.push('-c', `http.proxy=${proxy.url}`, '-c', `https.proxy=${proxy.url}`)
      }
    }

    if (isTransfer && isHttpRepoUrl(cleanRepoUrl)) {
      prefixArgs.push(
        '-c', `http.postBuffer=${DEFAULT_HTTP_POST_BUFFER_BYTES}`,
        '-c', `http.lowSpeedLimit=${DEFAULT_HTTP_LOW_SPEED_LIMIT}`,
        '-c', `http.lowSpeedTime=${DEFAULT_HTTP_LOW_SPEED_TIME}`,
      )
    }

    let askPassPath = null
    const needAskPass = useAuth && authType !== 'ssh' && Boolean(token) && isHttpRepoUrl(cleanRepoUrl)
    const startedAt = Date.now()
    try {
      if (needAskPass) {
        askPassPath = await createAskPassScript()
        env.GIT_ASKPASS = askPassPath
        env.SSH_ASKPASS = ''
        env.DSH_SYNC_GIT_USER = username
        env.DSH_SYNC_GIT_TOKEN = token
        prefixArgs.push('-c', 'credential.helper=')
      }

      const res = await execFileAsync('git', [...prefixArgs, ...args], {
        cwd,
        env,
        timeout: timeoutMs,
      })
      return {
        stdout: redactSecrets(res.stdout, secretList),
        stderr: redactSecrets(res.stderr, secretList),
      }
    } catch (err) {
      const elapsedMs = Date.now() - startedAt
      const timedOut = Boolean(
        err &&
          (err.timedOut ||
            (err.killed && (err.signal === 'SIGTERM' || err.signal === 'SIGKILL' || elapsedMs >= timeoutMs * 0.9))),
      )
      const stderrText = redactSecrets((err.stderr || '').trim(), secretList)
      const detail = timedOut
        ? `timed out after ${Math.round(elapsedMs / 1000)}s (limit ${Math.round(timeoutMs / 1000)}s)${stderrText ? `: ${stderrText}` : ''}`
        : redactSecrets(
            (err.stderr || err.stdout || err.message || 'git command failed').trim(),
            secretList,
          )
      const wrapped = new Error(`git ${args[0] || ''} failed: ${detail}`.trim())
      wrapped.code = timedOut ? 'GIT_TIMEOUT' : err.code
      wrapped.exitCode = err.code
      wrapped.timedOut = timedOut
      wrapped.elapsedMs = elapsedMs
      wrapped.timeoutMs = timeoutMs
      wrapped.stderr = redactSecrets(err.stderr || '', secretList)
      wrapped.stdout = redactSecrets(err.stdout || '', secretList)
      throw wrapped
    } finally {
      if (askPassPath) {
        await fs.unlink(askPassPath).catch(() => {})
      }
    }
  }

  async function cleanStaleTmpPacks() {
    if (!mirrorDir) return
    const packDir = path.join(mirrorDir, '.git', 'objects', 'pack')
    let entries
    try {
      entries = await fs.readdir(packDir)
    } catch {
      return
    }
    for (const name of entries) {
      if (!name.startsWith('tmp_pack_')) continue
      await fs.unlink(path.join(packDir, name)).catch(() => {})
    }
  }

  async function hasLocalHead() {
    try {
      await runGit(['rev-parse', '--verify', 'HEAD'], { cwd: mirrorDir })
      return true
    } catch {
      return false
    }
  }

  async function checkRemoteBranchExists(cwd, refreshProxy = false) {
    const res = await runGit(['ls-remote', '--heads', cleanRepoUrl], {
      cwd,
      timeoutMs: 25000,
      useAuth: true,
      useProxy: true,
      refreshProxy,
    })
    const refTarget = `refs/heads/${branch}`
    const lines = res.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
    const branchExists = lines.some((line) => {
      const parts = line.split(/\s+/)
      return parts[1] === refTarget
    })
    return { branchExists, refCount: lines.length }
  }

  function formatCommitMessage(summary) {
    if (typeof summary === 'string' && summary.trim()) {
      return summary.trim()
    }
    if (summary && typeof summary === 'object') {
      if (typeof summary.message === 'string' && summary.message.trim()) {
        return summary.message.trim()
      }
      const parts = []
      if (summary.uploaded) parts.push(`+${summary.uploaded} uploaded`)
      if (summary.deleted) parts.push(`-${summary.deleted} deleted`)
      if (summary.downloaded) parts.push(`${summary.downloaded} downloaded`)
      const suffix = parts.length ? parts.join(', ') : 'incremental sync'
      return `sync(${deviceName}): ${suffix} [${new Date().toISOString()}]`
    }
    return `sync(${deviceName}): ${new Date().toISOString()}`
  }

  function isNonFastForwardError(err) {
    const text = `${err?.message || ''}\n${err?.stderr || ''}`
    return /non-fast-forward|fetch first|failed to push some refs|\[rejected\]/i.test(text)
  }

  return {
    name: 'git',
    recommendedConcurrency: 8,

    getServerClockOffsetMs() {
      return 0
    },

    async testConnection() {
      const proxy = getProxyResolution(true)
      const proxyUsed = sanitizeProxyUrl(proxy.url)
      const started = Date.now()
      try {
        const { branchExists, refCount } = await checkRemoteBranchExists(os.tmpdir(), false)
        const latencyMs = Date.now() - started
        const message = branchExists
          ? `Git connection succeeded (branch "${branch}" exists)`
          : refCount === 0
            ? `Git connection succeeded (empty repository; branch "${branch}" will be initialized on first sync)`
            : `Git connection succeeded (branch "${branch}" will be created on first sync)`
        return {
          ok: true,
          latencyMs,
          proxyUsed,
          branchExists,
          message,
        }
      } catch (err) {
        return {
          ok: false,
          latencyMs: Date.now() - started,
          proxyUsed,
          branchExists: false,
          message: redactSecrets(err?.message || String(err), secretList),
        }
      }
    },

    async prepareSession() {
      requireMirrorDir()
      const proxy = getProxyResolution(true)
      await ensureDir(mirrorDir)

      let isGitRepo = false
      try {
        const st = await fs.stat(path.join(mirrorDir, '.git'))
        isGitRepo = st.isDirectory() || st.isFile()
      } catch {
        isGitRepo = false
      }

      if (!isGitRepo) {
        await runGit(['init'], { cwd: mirrorDir })
      }

      let currentOrigin = ''
      try {
        const out = await runGit(['remote', 'get-url', 'origin'], { cwd: mirrorDir })
        currentOrigin = out.stdout.trim()
      } catch {
        currentOrigin = ''
      }

      if (!currentOrigin) {
        await runGit(['remote', 'add', 'origin', cleanRepoUrl], { cwd: mirrorDir })
      } else if (currentOrigin !== cleanRepoUrl) {
        await runGit(['remote', 'set-url', 'origin', cleanRepoUrl], { cwd: mirrorDir })
      }

      await runGit(['config', 'user.name', deviceName || 'DSH Simple Sync'], { cwd: mirrorDir })
      await runGit(['config', 'user.email', 'dsh-simple-sync@local'], { cwd: mirrorDir })
      await runGit(['config', 'core.quotepath', 'false'], { cwd: mirrorDir })
      await runGit(['config', 'core.autocrlf', 'false'], { cwd: mirrorDir })
      if (process.platform === 'win32') {
        await runGit(['config', 'core.longpaths', 'true'], { cwd: mirrorDir }).catch(() => {})
      }

      await runGit(['rebase', '--abort'], { cwd: mirrorDir }).catch(() => {})

      const { branchExists } = await checkRemoteBranchExists(mirrorDir, false)
      if (branchExists) {
        await cleanStaleTmpPacks()
        await runGit(
          ['fetch', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`],
          { cwd: mirrorDir, useAuth: true, useProxy: true, timeoutMs: transferTimeoutMs, isTransfer: true },
        )
        await runGit(['checkout', '-B', branch, `origin/${branch}`], { cwd: mirrorDir })
        await runGit(['reset', '--hard', `origin/${branch}`], { cwd: mirrorDir })
        await runGit(['clean', '-fd'], { cwd: mirrorDir })
      } else {
        const hasHead = await hasLocalHead()
        if (hasHead) {
          await runGit(['checkout', '--orphan', branch], { cwd: mirrorDir })
          await runGit(['rm', '-rf', '--cached', '--ignore-unmatch', '.'], { cwd: mirrorDir })
          await runGit(['clean', '-fd'], { cwd: mirrorDir })
        } else {
          await runGit(['checkout', '-B', branch], { cwd: mirrorDir })
          await runGit(['clean', '-fd'], { cwd: mirrorDir })
        }
      }

      await ensureDir(filesDir)

      return {
        ok: true,
        branch,
        branchExists,
        proxyUsed: sanitizeProxyUrl(proxy.url),
      }
    },

    async readMarker() {
      requireMirrorDir()
      return readJsonSafe(path.join(baseRootDir, '.sync-marker.json'), null)
    },

    async writeMarker(marker) {
      requireMirrorDir()
      await atomicWriteJson(path.join(baseRootDir, '.sync-marker.json'), marker)
      return { ok: true }
    },

    async readManifest() {
      requireMirrorDir()
      return readJsonSafe(path.join(baseRootDir, 'manifest.json'), null)
    },

    async writeManifest(manifest) {
      requireMirrorDir()
      await atomicWriteJson(path.join(baseRootDir, 'manifest.json'), manifest)
      return { ok: true }
    },

    async getFile(remoteRelPath) {
      const { target } = resolveInsideFiles(remoteRelPath)
      try {
        return await fs.readFile(target)
      } catch (err) {
        if (err && err.code === 'ENOENT') return null
        throw err
      }
    },

    async putFile(remoteRelPath, buffer) {
      const { norm, target } = resolveInsideFiles(remoteRelPath)
      const bodyBuf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer)
      if (bodyBuf.length > maxFileSizeBytes) {
        const sizeMB = (bodyBuf.length / (1024 * 1024)).toFixed(2)
        const err = new Error(
          `File "${norm}" (${sizeMB} MB) exceeds Git maxFileSizeMB limit (${maxFileSizeMB} MB)`,
        )
        err.code = 'FILE_TOO_LARGE_FOR_GIT'
        err.relPath = norm
        err.size = bodyBuf.length
        err.maxBytes = maxFileSizeBytes
        throw err
      }
      await atomicWriteFile(target, bodyBuf)
      return {
        etag: sha256Buffer(bodyBuf),
        remoteMtimeMs: Date.now(),
      }
    },

    async deleteFile(remoteRelPath) {
      const { target } = resolveInsideFiles(remoteRelPath)
      try {
        await fs.unlink(target)
      } catch (err) {
        if (!err || err.code !== 'ENOENT') throw err
      }
      await removeEmptyParentDirs(path.dirname(target), filesDir)
      return { deleted: true }
    },

    async listFiles() {
      requireMirrorDir()
      return walkMirrorFiles(filesDir)
    },

    async flushCommit(summary) {
      requireMirrorDir()
      await runGit(['add', '-A'], { cwd: mirrorDir, timeoutMs: DEFAULT_GIT_LOCAL_HEAVY_TIMEOUT_MS })
      const statusRes = await runGit(['status', '--porcelain'], { cwd: mirrorDir })
      const hasChanges = Boolean(statusRes.stdout.trim())

      if (!hasChanges) {
        const hasHead = await hasLocalHead()
        if (!hasHead) {
          return { committed: false, pushed: false, message: 'No changes to commit' }
        }
        let unpushed = 0
        try {
          const ahead = await runGit(['rev-list', '--count', `origin/${branch}..HEAD`], { cwd: mirrorDir })
          unpushed = Number(ahead.stdout.trim()) || 0
        } catch {
          unpushed = 1
        }
        if (unpushed === 0) {
          return { committed: false, pushed: false, message: 'No changes to commit' }
        }
      } else {
        const msg = formatCommitMessage(summary)
        await runGit(['commit', '-m', msg], { cwd: mirrorDir, timeoutMs: DEFAULT_GIT_LOCAL_HEAVY_TIMEOUT_MS })
      }

      const headOut = await runGit(['rev-parse', '--short', 'HEAD'], { cwd: mirrorDir }).catch(() => ({ stdout: '' }))
      const commitHash = headOut.stdout.trim()

      try {
        await runGit(['push', '-u', 'origin', branch], {
          cwd: mirrorDir,
          useAuth: true,
          useProxy: true,
          timeoutMs: transferTimeoutMs,
          isTransfer: true,
        })
        return {
          committed: true,
          pushed: true,
          retried: false,
          commitHash,
          message: `Committed and pushed ${commitHash || branch}`,
        }
      } catch (pushErr) {
        if (!isNonFastForwardError(pushErr)) {
          throw pushErr
        }

        try {
          await runGit(
            ['fetch', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`],
            { cwd: mirrorDir, useAuth: true, useProxy: true, timeoutMs: transferTimeoutMs, isTransfer: true },
          )
          await runGit(['rebase', '-X', 'theirs', `origin/${branch}`], { cwd: mirrorDir })
          await runGit(['push', '-u', 'origin', branch], {
            cwd: mirrorDir,
            useAuth: true,
            useProxy: true,
            timeoutMs: transferTimeoutMs,
            isTransfer: true,
          })
          const newHead = await runGit(['rev-parse', '--short', 'HEAD'], { cwd: mirrorDir }).catch(() => ({ stdout: '' }))
          return {
            committed: true,
            pushed: true,
            retried: true,
            commitHash: newHead.stdout.trim() || commitHash,
            message: 'Rebased over concurrent remote commit and pushed successfully',
          }
        } catch (retryErr) {
          await runGit(['rebase', '--abort'], { cwd: mirrorDir }).catch(() => {})
          const conflictErr = new Error(
            `Git push rejected (non-fast-forward) and automatic rebase retry failed: ${retryErr.message}`,
          )
          conflictErr.code = 'GIT_NON_FAST_FORWARD'
          conflictErr.conflict = true
          throw conflictErr
        }
      }
    },
  }
}
