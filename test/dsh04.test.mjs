import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import fsSync from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import zlib from 'node:zlib'

import { setupAutoSyncTimers } from '../src/compat/timer.js'
import {
  detectDshRuntimeCapabilities,
  readWorkspacesCompat,
  reorderWorkspacesCorrectly,
  writeWorkspacesDiskSafe,
} from '../src/compat/workspace.js'
import { detectSessionPersistenceBackend } from '../src/compat/session.js'
import {
  bindWorkspaceIdentity,
  createEmptyIdentityMap,
  saveIdentityMap,
} from '../src/modules/identities.js'
import {
  applyWorkspacesModule,
  applyWorkspaceSessionMembership,
  collectWorkspacesPayload,
  mergeWorkspacesPayloads,
} from '../src/modules/workspaces.js'
import {
  applySchedulesModule,
  collectSchedulesPayload,
} from '../src/modules/schedules.js'
import {
  applyRemoteDelete,
  collectLocalItems,
  discoverPluginData,
} from '../src/modules/collector.js'
import { createSyncManager } from '../src/manager.js'
import {
  autoMapWorkspacePath,
  detectEnvironment,
  encodeSessionCwd,
  toPortablePath,
} from '../src/paths.js'
import { diagnoseWarnings } from '../src/diagnostics.js'

// ---- Test Harness Helpers --------------------------------------------------

async function mkTempDir(prefix) {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix))
}

function normCmpPath(p) {
  let s = String(p || '').trim().replace(/\\/g, '/')
  while (s.length > 1 && s.endsWith('/') && !/^[a-zA-Z]:\/$/.test(s)) {
    s = s.slice(0, -1)
  }
  return process.platform === 'win32' ? s.toLowerCase() : s
}

function createMockWebDavServer(rootDir) {
  function resolveSafe(urlPath) {
    const clean = decodeURIComponent(urlPath.split('?')[0])
      .replace(/^\/dav\/?/, '')
      .replace(/^\/+/, '')
    const full = path.resolve(rootDir, clean)
    if (!full.startsWith(path.resolve(rootDir))) throw new Error('Path escape')
    return { clean, full }
  }

  const server = http.createServer(async (req, res) => {
    try {
      const { clean, full } = resolveSafe(req.url || '/')
      const method = (req.method || 'GET').toUpperCase()
      const auth = req.headers.authorization || ''
      if (auth !== `Basic ${Buffer.from('testuser:testpass').toString('base64')}`) {
        res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="mock"' })
        res.end('Unauthorized')
        return
      }

      if (method === 'PROPFIND') {
        const depth = String(req.headers.depth ?? '1').toLowerCase()
        if (depth === 'infinity') {
          res.writeHead(403)
          res.end('Depth infinity not supported')
          return
        }
        let st
        try {
          st = await fs.stat(full)
        } catch {
          res.writeHead(404)
          res.end('Not found')
          return
        }
        const entries = []
        const baseHref = `/dav/${clean}`.replace(/\/+/g, '/')
        entries.push({
          href: st.isDirectory() && !baseHref.endsWith('/') ? `${baseHref}/` : baseHref,
          st,
        })
        if (st.isDirectory() && depth === '1') {
          const children = await fs.readdir(full)
          for (const child of children) {
            const cst = await fs.stat(path.join(full, child))
            const childHref = `${baseHref.replace(/\/$/, '')}/${encodeURIComponent(child)}${cst.isDirectory() ? '/' : ''}`
            entries.push({ href: childHref, st: cst })
          }
        }
        const xml = `<?xml version="1.0" encoding="utf-8"?>
<d:multistatus xmlns:d="DAV:">
${entries
  .map(
    (e) => `<d:response>
  <d:href>${e.href}</d:href>
  <d:propstat>
    <d:prop>
      <d:resourcetype>${e.st.isDirectory() ? '<d:collection/>' : ''}</d:resourcetype>
      <d:getcontentlength>${e.st.isFile() ? e.st.size : 0}</d:getcontentlength>
      <d:getlastmodified>${new Date(e.st.mtimeMs).toUTCString()}</d:getlastmodified>
      <d:getetag>"${e.st.size}-${Math.round(e.st.mtimeMs)}"</d:getetag>
    </d:prop>
    <d:status>HTTP/1.1 200 OK</d:status>
  </d:propstat>
</d:response>`,
  )
  .join('\n')}
</d:multistatus>`
        res.writeHead(207, {
          'Content-Type': 'application/xml; charset=utf-8',
          Date: new Date().toUTCString(),
        })
        res.end(xml)
        return
      }

      if (method === 'MKCOL') {
        try {
          const st = await fs.stat(full)
          if (st.isDirectory()) {
            res.writeHead(405)
            res.end('Already exists')
            return
          }
        } catch {}
        await fs.mkdir(full, { recursive: true })
        res.writeHead(201, { Date: new Date().toUTCString() })
        res.end('Created')
        return
      }

      if (method === 'GET' || method === 'HEAD') {
        let buf
        let st
        try {
          st = await fs.stat(full)
          if (!st.isFile()) {
            res.writeHead(404)
            res.end('Not a file')
            return
          }
          buf = method === 'GET' ? await fs.readFile(full) : Buffer.alloc(0)
        } catch {
          res.writeHead(404)
          res.end('Not found')
          return
        }
        res.writeHead(200, {
          'Content-Length': String(st.size),
          'Last-Modified': new Date(st.mtimeMs).toUTCString(),
          ETag: `"${st.size}-${Math.round(st.mtimeMs)}"`,
          Date: new Date().toUTCString(),
        })
        res.end(buf)
        return
      }

      if (method === 'PUT') {
        const chunks = []
        for await (const ch of req) chunks.push(ch)
        const body = Buffer.concat(chunks)
        await fs.mkdir(path.dirname(full), { recursive: true })
        await fs.writeFile(full, body)
        const st = await fs.stat(full)
        res.writeHead(201, {
          ETag: `"${st.size}-${Math.round(st.mtimeMs)}"`,
          'Last-Modified': new Date(st.mtimeMs).toUTCString(),
          Date: new Date().toUTCString(),
        })
        res.end('Stored')
        return
      }

      if (method === 'DELETE') {
        try {
          await fs.rm(full, { recursive: true, force: true })
          res.writeHead(204, { Date: new Date().toUTCString() })
          res.end()
        } catch {
          res.writeHead(404)
          res.end('Not found')
        }
        return
      }

      res.writeHead(405)
      res.end('Method not allowed')
    } catch (err) {
      res.writeHead(500)
      res.end(String(err))
    }
  })

  return {
    start: () =>
      new Promise((resolve) => {
        server.listen(0, '127.0.0.1', () => {
          const addr = server.address()
          resolve(`http://127.0.0.1:${addr.port}/dav/`)
        })
      }),
    stop: () => new Promise((resolve) => server.close(() => resolve())),
  }
}

async function setupFakeDevice(baseDir, label) {
  const userHome = path.join(baseDir, `${label}-user`)
  const dshHome = path.join(userHome, '.dsh')
  const profileDir = path.join(dshHome, 'profiles', 'desktop')
  const mnemonDir = path.join(userHome, '.mnemon')
  const wsDir = path.join(baseDir, `${label}-drive`, 'MainProject')

  await fs.mkdir(profileDir, { recursive: true })
  await fs.mkdir(path.join(dshHome, 'skills'), { recursive: true })
  await fs.mkdir(path.join(dshHome, 'sessions'), { recursive: true })
  await fs.mkdir(path.join(dshHome, 'storages'), { recursive: true })
  await fs.mkdir(path.join(dshHome, 'attachments', 'v1', 'objects'), { recursive: true })
  await fs.mkdir(path.join(mnemonDir, 'runtime'), { recursive: true })
  await fs.mkdir(wsDir, { recursive: true })

  await fs.writeFile(
    path.join(profileDir, 'package.json'),
    JSON.stringify(
      {
        name: 'dsh-profile-desktop',
        private: true,
        dsh: { profile: { bundles: ['@deepseek-ai/dsh-base'] } },
        dependencies: {},
      },
      null,
      2,
    ),
  )

  const envOverrides = {
    userHome,
    dshHome,
    profileName: 'desktop',
    profileDir,
    mnemonDir,
    agentsDir: path.join(userHome, '.agents'),
    appDir: path.join(baseDir, `${label}-app`),
  }

  return {
    userHome,
    dshHome,
    profileDir,
    mnemonDir,
    wsDir,
    envOverrides,
    env: detectEnvironment(envOverrides),
  }
}

/**
 * Realistic DSH 0.4 workspaceRegistry mock:
 * - Workspace entities have NO `.path` property at all (only id, title, defaultEnvironmentId, sessionIds, setTitle, attachSession)
 * - `wsReg.environments` exposes get(envId), mainDirectory(envId), setResources(envId, resources)
 * - `wsReg.create(mainDir, title)` mirrors DSH 0.4 `createCanonical()`: reuses first existing workspace on the same mainDirectory
 */
function createMockDsh04WorkspaceRegistry({
  idPrefix = 'ws',
  envPrefix = 'env',
  initialWorkspaces = [],
  initialEnvironments = {},
  callLog = null,
} = {}) {
  const envs = new Map()
  for (const [eid, rec] of Object.entries(initialEnvironments)) {
    envs.set(eid, {
      id: eid,
      resources: (rec.resources || []).map((r) => ({ kind: r.kind || 'dir', path: r.path })),
    })
  }

  let nextSeq = 1
  const order = []
  const byId = new Map()
  const archived = new Set()
  const pinned = new Set()
  let defaultWorkspaceId = null

  const setResourcesCalls = []
  const deleteSessionCalls = []
  const attachCalls = []

  function makeEntity(rec) {
    // Strictly NO `.path` property on DSH 0.4 Workspace entity!
    const entity = {
      id: rec.id,
      get title() {
        return rec.title
      },
      get defaultEnvironmentId() {
        return rec.defaultEnvironmentId
      },
      get sessionIds() {
        return [...rec.sessionIds]
      },
      get createdAt() {
        return rec.createdAt
      },
      get updatedAt() {
        return rec.updatedAt
      },
      async setTitle(nextTitle) {
        rec.title = nextTitle
        rec.updatedAt = new Date().toISOString()
        if (callLog) callLog.push(`setTitle:${rec.id}:${nextTitle}`)
      },
      async attachSession(sid) {
        attachCalls.push({ wsId: rec.id, sessionId: sid })
        if (callLog) callLog.push(`attach:${rec.id}:${sid}`)
        if (!rec.sessionIds.includes(sid)) {
          // Real DSH WorkspaceEntity.attachSession prepends
          rec.sessionIds.unshift(sid)
        }
      },
    }
    return entity
  }

  for (const w of initialWorkspaces) {
    const rec = {
      id: w.id,
      title: w.title || '',
      defaultEnvironmentId: w.defaultEnvironmentId,
      sessionIds: Array.isArray(w.sessionIds) ? [...w.sessionIds] : [],
      createdAt: w.createdAt || new Date().toISOString(),
      updatedAt: w.updatedAt || new Date().toISOString(),
    }
    byId.set(rec.id, { rec, entity: makeEntity(rec) })
    order.push(rec.id)
    if (!defaultWorkspaceId) defaultWorkspaceId = rec.id
  }

  const environments = {
    get(envId) {
      const e = envs.get(envId)
      if (!e) {
        const err = new Error(`EnvironmentUnknownError: environment '${envId}' not found`)
        err.name = 'EnvironmentUnknownError'
        throw err
      }
      return {
        id: e.id,
        resources: e.resources.map((r) => ({ ...r })),
      }
    },
    mainDirectory(envId) {
      const e = environments.get(envId)
      return e.resources[0]?.path || ''
    },
    async setResources(envId, resources) {
      const e = envs.get(envId)
      if (!e) {
        const err = new Error(`EnvironmentUnknownError: environment '${envId}' not found`)
        err.name = 'EnvironmentUnknownError'
        throw err
      }
      const cloned = resources.map((r) => ({ kind: r.kind || 'dir', path: r.path }))
      e.resources = cloned
      setResourcesCalls.push({ envId, resources: cloned })
      if (callLog) callLog.push(`setResources:${envId}:${cloned.map((r) => r.path).join('|')}`)
    },
  }

  const wsReg = {
    environments,
    get archivedSessionIds() {
      return [...archived]
    },
    get pinnedSessionIds() {
      return [...pinned]
    },
    get defaultWorkspaceId() {
      return defaultWorkspaceId
    },
    async list() {
      return order.map((id) => byId.get(id).entity)
    },
    findByMainDirectory(dirPath) {
      const targetKey = normCmpPath(dirPath)
      for (const id of order) {
        const entry = byId.get(id)
        try {
          const md = environments.mainDirectory(entry.rec.defaultEnvironmentId)
          if (normCmpPath(md) === targetKey) return entry.entity
        } catch {}
      }
      return null
    },
    async create(mainDir, title) {
      // Mirrors DSH 0.4 createCanonical(): returns FIRST existing workspace sharing mainDir
      const existing = wsReg.findByMainDirectory(mainDir)
      if (existing) {
        if (callLog) callLog.push(`create:reuse:${existing.id}`)
        return existing
      }
      const id = `${idPrefix}-${nextSeq}`
      const envId = `${envPrefix}-${nextSeq}`
      nextSeq++
      envs.set(envId, {
        id: envId,
        resources: [{ kind: 'dir', path: mainDir }],
      })
      const now = new Date().toISOString()
      const rec = {
        id,
        title: title || path.basename(mainDir),
        defaultEnvironmentId: envId,
        sessionIds: [],
        createdAt: now,
        updatedAt: now,
      }
      const entity = makeEntity(rec)
      byId.set(id, { rec, entity })
      order.push(id)
      if (!defaultWorkspaceId) defaultWorkspaceId = id
      if (callLog) callLog.push(`create:new:${id}:${envId}`)
      return entity
    },
    async delete(id) {
      const idx = order.indexOf(id)
      if (idx >= 0) order.splice(idx, 1)
      byId.delete(id)
      if (defaultWorkspaceId === id) defaultWorkspaceId = order[0] || null
    },
    async insertBefore(movingId, beforeId) {
      const fromIdx = order.indexOf(movingId)
      if (fromIdx < 0) return
      order.splice(fromIdx, 1)
      const toIdx = order.indexOf(beforeId)
      if (toIdx < 0) {
        order.push(movingId)
      } else {
        order.splice(toIdx, 0, movingId)
      }
    },
    async archiveSession(sid) {
      archived.add(sid)
      if (callLog) callLog.push(`archive:${sid}`)
    },
    async unarchiveSession(sid) {
      archived.delete(sid)
      if (callLog) callLog.push(`unarchive:${sid}`)
    },
    async pinSession(sid) {
      pinned.add(sid)
      if (callLog) callLog.push(`pin:${sid}`)
    },
    async unpinSession(sid) {
      pinned.delete(sid)
      if (callLog) callLog.push(`unpin:${sid}`)
    },
    async deleteSession(sid) {
      deleteSessionCalls.push(sid)
      for (const { rec } of byId.values()) {
        rec.sessionIds = rec.sessionIds.filter((s) => s !== sid)
      }
    },
    _debug: {
      order,
      byId,
      envs,
      setResourcesCalls,
      deleteSessionCalls,
      attachCalls,
    },
  }

  return wsReg
}

function makeMockCtx(services = {}, logger = null) {
  const map = new Map(Object.entries(services))
  return {
    get(name) {
      return map.has(name) ? map.get(name) : null
    },
    logger: logger || { warn() {}, info() {}, error() {} },
    emit() {},
  }
}

// ---- Test 1: DSH 0.4 Workspace without .path + Multi-Directory E2E ---------

test('1. DSH 0.4 workspace without .path + multi-directory environment E2E (WebDAV)', async () => {
  const tmp = await mkTempDir('ssync-dsh04-multidir-')
  const davRoot = path.join(tmp, 'dav-root')
  await fs.mkdir(davRoot, { recursive: true })
  const davServer = createMockWebDavServer(davRoot)
  const davUrl = await davServer.start()

  try {
    const devA = await setupFakeDevice(tmp, 'devA')
    const devB = await setupFakeDevice(tmp, 'devB')

    const mainDirA = devA.wsDir
    const extraDirA = path.join(tmp, 'devA-drive', 'ExtraLib')
    const unmappedRemoteExtra = 'Z:\\UnmappedExtra'
    await fs.mkdir(extraDirA, { recursive: true })

    const mainDirB = devB.wsDir
    const extraDirB = path.join(tmp, 'devB-drive', 'ExtraLibB')
    // Decoy local directory sharing the exact basename 'UnmappedExtra' (and placed in userHome too)
    // to prove strict mode NEVER guesses extra directories by basename or drive probe!
    const decoyLocalDir = path.join(devB.userHome, 'UnmappedExtra')
    await fs.mkdir(extraDirB, { recursive: true })
    await fs.mkdir(decoyLocalDir, { recursive: true })

    const wsRegA = createMockDsh04WorkspaceRegistry({
      idPrefix: 'wsA',
      envPrefix: 'envA',
      initialWorkspaces: [
        {
          id: 'wsA-1',
          title: 'MultiDir Workspace',
          defaultEnvironmentId: 'envA-1',
          sessionIds: [],
        },
      ],
      initialEnvironments: {
        'envA-1': {
          resources: [
            { kind: 'dir', path: mainDirA },
            { kind: 'dir', path: extraDirA },
            { kind: 'dir', path: unmappedRemoteExtra },
          ],
        },
      },
    })

    // Assert our DSH 0.4 Workspace entity truly has NO `.path` property
    const listA = await wsRegA.list()
    assert.equal('path' in listA[0], false)

    const wsRegB = createMockDsh04WorkspaceRegistry({
      idPrefix: 'wsB',
      envPrefix: 'envB',
    })

    const ctxA = makeMockCtx({
      workspaceRegistry: wsRegA,
      'std:timer': { timeout: () => () => {}, interval: () => () => {} },
    })
    const ctxB = makeMockCtx({
      workspaceRegistry: wsRegB,
      'std:timer': { timeout: () => () => {}, interval: () => () => {} },
    })

    const mgrA = createSyncManager({ ctx: ctxA, envOverrides: devA.envOverrides })
    await mgrA.saveCredentials({ webdavPassword: 'testpass' })
    await mgrA.saveConfig({
      activeBackend: 'webdav',
      deviceName: 'Device-A',
      webdav: { url: davUrl, remotePath: 'dsh-sync', username: 'testuser', proxy: { mode: 'direct' } },
      modules: { plugins: false, sessions: false, workspaces: true, skills: false, config: false, pluginData: false },
      syncMultiDirEnvironments: true,
    })

    const resA = await mgrA.runSync({ mode: 'incremental' })
    assert.equal(resA.ok, true)

    const mgrB = createSyncManager({ ctx: ctxB, envOverrides: devB.envOverrides })
    await mgrB.saveCredentials({ webdavPassword: 'testpass' })
    await mgrB.saveConfig({
      activeBackend: 'webdav',
      deviceName: 'Device-B',
      webdav: { url: davUrl, remotePath: 'dsh-sync', username: 'testuser', proxy: { mode: 'direct' } },
      modules: { plugins: false, sessions: false, workspaces: true, skills: false, config: false, pluginData: false },
      syncMultiDirEnvironments: true,
      pathMappings: {
        [mainDirA]: mainDirB,
        [extraDirA]: extraDirB,
      },
    })

    const resB = await mgrB.runSync({ mode: 'incremental' })
    assert.equal(resB.ok, true)

    // Verify Device B created the workspace and called setResources with [mainDirB, extraDirB] in exact order
    const listB = await wsRegB.list()
    assert.equal(listB.length, 1)
    assert.equal('path' in listB[0], false)
    assert.equal(listB[0].title, 'MultiDir Workspace')

    const envIdB = listB[0].defaultEnvironmentId
    assert.equal(wsRegB._debug.setResourcesCalls.length, 1)
    assert.equal(wsRegB._debug.setResourcesCalls[0].envId, envIdB)
    assert.deepEqual(
      wsRegB._debug.setResourcesCalls[0].resources.map((r) => normCmpPath(r.path)),
      [normCmpPath(mainDirB), normCmpPath(extraDirB)],
    )

    // Strict mode MUST NOT guess decoyLocalDir or expand sandbox write root to Z:\UnmappedExtra
    const envBResources = wsRegB.environments.get(envIdB).resources
    assert.equal(envBResources.length, 2)
    assert.equal(
      envBResources.some((r) => /UnmappedExtra/i.test(r.path)),
      false,
    )
    assert.ok(
      resB.warnings.some((w) => w.includes('UnmappedExtra') && w.includes('严格模式')),
      `Expected strict-mode warning for UnmappedExtra, got: ${JSON.stringify(resB.warnings)}`,
    )

    // Verify remote meta/workspaces.json on WebDAV still preserves Z:/UnmappedExtra
    const remoteWsRaw = await fs.readFile(path.join(davRoot, 'dsh-sync', 'files', 'meta', 'workspaces.json'), 'utf8')
    const remoteWsJson = JSON.parse(remoteWsRaw)
    const remoteResPaths = remoteWsJson.workspaces[0].environment.resources.map((r) => r.portablePath)
    assert.ok(
      remoteResPaths.some((p) => /Z:\/UnmappedExtra/i.test(p)),
      `Expected Z:/UnmappedExtra preserved in remote metadata, got: ${JSON.stringify(remoteResPaths)}`,
    )

    // Verify getState reports multiDirCount === 1 and dshCompatVersion === '0.4'
    const stateB = await mgrB.getState()
    assert.equal(stateB.modulesInfo.workspaces.multiDirCount, 1)
    assert.equal(stateB.runtimeCompat.dshCompatVersion, '0.4')
  } finally {
    await davServer.stop()
    await fs.rm(tmp, { recursive: true, force: true })
  }
})

// ---- Test 2: Same-directory multi-workspace & create() conflict detection --

test('2. same-directory multi-workspace & same-title isolation + create() conflict detection', async () => {
  const tmp = await mkTempDir('ssync-dsh04-samedir-')
  try {
    const dev = await setupFakeDevice(tmp, 'samedir')
    const sharedDir = dev.wsDir
    const sharedPortable = toPortablePath(sharedDir, dev.env)

    // 2a) mergeWorkspacesPayloads keeps BOTH workspaces separate even with same portablePath AND same title
    const localPayload = {
      schemaVersion: 2,
      workspaces: [
        {
          syncId: 'sync-ws-alpha',
          id: 'ws-alpha',
          title: 'Shared Title',
          portablePath: sharedPortable,
          environment: { id: 'env-alpha', resources: [{ kind: 'dir', portablePath: sharedPortable }] },
          sessionIds: ['sess-alpha-1'],
        },
      ],
    }
    const remotePayload = {
      schemaVersion: 2,
      workspaces: [
        {
          syncId: 'sync-ws-alpha',
          id: 'ws-alpha',
          title: 'Shared Title',
          portablePath: sharedPortable,
          environment: { id: 'env-alpha', resources: [{ kind: 'dir', portablePath: sharedPortable }] },
          sessionIds: ['sess-alpha-1'],
        },
        {
          syncId: 'sync-ws-beta',
          id: 'ws-beta',
          title: 'Shared Title',
          portablePath: sharedPortable,
          environment: { id: 'env-beta', resources: [{ kind: 'dir', portablePath: sharedPortable }] },
          sessionIds: ['sess-beta-1'],
        },
      ],
    }

    const merged = mergeWorkspacesPayloads(localPayload, remotePayload, {
      reason: 'conflict',
      localMtimeMs: 1000,
      remoteMtimeMs: 2000,
      env: dev.env,
    })
    assert.equal(merged.workspaces.length, 2)
    const alpha = merged.workspaces.find((w) => w.syncId === 'sync-ws-alpha')
    const beta = merged.workspaces.find((w) => w.syncId === 'sync-ws-beta')
    assert.ok(alpha && beta)
    assert.deepEqual(alpha.sessionIds, ['sess-alpha-1'])
    assert.deepEqual(beta.sessionIds, ['sess-beta-1'])

    // 2b) applyWorkspacesModule with realistic DSH 0.4 wsReg.create() (reuses first existing workspace on same dir)
    const wsReg = createMockDsh04WorkspaceRegistry({ idPrefix: 'wsLocal', envPrefix: 'envLocal' })
    const ctx = makeMockCtx({ workspaceRegistry: wsReg })

    const remoteApplyPayload = {
      schemaVersion: 2,
      workspaces: [
        {
          syncId: 'sync-ws-alpha',
          id: 'ws-alpha',
          title: 'Alpha Title',
          portablePath: sharedPortable,
          environment: { id: 'env-alpha', resources: [{ kind: 'dir', portablePath: sharedPortable }] },
          sessionIds: ['sess-alpha-1'],
        },
        {
          syncId: 'sync-ws-beta',
          id: 'ws-beta',
          title: 'Beta Title',
          portablePath: sharedPortable,
          environment: { id: 'env-beta', resources: [{ kind: 'dir', portablePath: sharedPortable }] },
          sessionIds: ['sess-beta-1'],
        },
      ],
      archivedSessionIds: [],
      pinnedSessionIds: [],
    }

    const applyRes = await applyWorkspacesModule(
      dev.env,
      ctx,
      { autoCreateMissingWorkspaces: true, syncWorkspaceDeletions: true, syncMultiDirEnvironments: true },
      Buffer.from(JSON.stringify(remoteApplyPayload), 'utf8'),
      { deferSessionMembership: false },
    )

    assert.equal(applyRes.applied, true)
    assert.ok(
      applyRes.warnings.some((w) => w.includes('同目录多工作区冲突')),
      `Expected 同目录多工作区冲突 warning, got: ${JSON.stringify(applyRes.warnings)}`,
    )

    const liveList = await wsReg.list()
    assert.equal(liveList.length, 1)
    assert.equal(liveList[0].title, 'Alpha Title', 'First workspace title must NOT be overwritten by conflicting second workspace')
    assert.deepEqual(
      liveList[0].sessionIds,
      ['sess-alpha-1'],
      'Second workspace sessions must NOT be merged into first workspace',
    )
  } finally {
    await fs.rm(tmp, { recursive: true, force: true })
  }
})

// ---- Test 3: Workspace main directory changed does NOT trigger false delete -

test('3. workspace main directory rename/move does NOT trigger false delete tombstone', async () => {
  const tmp = await mkTempDir('ssync-dsh04-move-')
  try {
    const dev = await setupFakeDevice(tmp, 'move')
    const dir1 = path.join(tmp, 'move-drive', 'DirOne')
    const dir2 = path.join(tmp, 'move-drive', 'DirTwo')
    await fs.mkdir(dir1, { recursive: true })
    await fs.mkdir(dir2, { recursive: true })

    const wsReg = createMockDsh04WorkspaceRegistry({
      initialWorkspaces: [
        {
          id: 'ws-move-1',
          title: 'Movable Project',
          defaultEnvironmentId: 'env-move-1',
          sessionIds: ['sess-m1'],
        },
      ],
      initialEnvironments: {
        'env-move-1': { resources: [{ kind: 'dir', path: dir1 }] },
      },
    })
    const ctx = makeMockCtx({ workspaceRegistry: wsReg })
    const cfg = { deviceId: 'dev-move', deviceName: 'MoveHost', syncWorkspaceDeletions: true }

    const first = await collectWorkspacesPayload(dev.env, ctx, cfg)
    assert.equal(first.complete, true)
    assert.equal(Object.keys(first.deletedWorkspaces).length, 0)
    const originalSyncId = first.payload.workspaces[0].syncId

    // Change the workspace's main directory from dir1 -> dir2 while keeping the same workspace id/syncId
    await wsReg.environments.setResources('env-move-1', [{ kind: 'dir', path: dir2 }])

    const second = await collectWorkspacesPayload(dev.env, ctx, cfg, {
      knownWorkspaces: first.knownWorkspaces,
      deletedWorkspaces: first.deletedWorkspaces,
    })

    assert.equal(second.complete, true)
    assert.equal(second.payload.workspaces[0].syncId, originalSyncId)
    assert.equal(
      normCmpPath(second.payload.workspaces[0].portablePath),
      normCmpPath(toPortablePath(dir2, dev.env)),
    )
    assert.deepEqual(
      second.deletedWorkspaces,
      {},
      'Moving a workspace main directory must NOT emit any deletion tombstone',
    )
  } finally {
    await fs.rm(tmp, { recursive: true, force: true })
  }
})

// ---- Test 4: Four-layer workspace deletion protection ----------------------

test('4. four-layer workspace deletion protection (Layer 1, Layer 1b, Layer 4 circuit breaker)', async () => {
  const tmp = await mkTempDir('ssync-dsh04-delprot-')
  try {
    const dev = await setupFakeDevice(tmp, 'delprot')
    const cfg = { deviceId: 'dev-prot', deviceName: 'ProtHost', syncWorkspaceDeletions: true }

    // Layer 1: wsReg.list() throws & no disk workspace.json -> complete === false, zero tombstones
    const prevKnown4 = {
      'sync-ws-1': { syncId: 'sync-ws-1', id: 'ws-1', portablePath: 'C:/proj/p1', title: 'P1', createdAtMs: 1000 },
      'sync-ws-2': { syncId: 'sync-ws-2', id: 'ws-2', portablePath: 'C:/proj/p2', title: 'P2', createdAtMs: 1000 },
      'sync-ws-3': { syncId: 'sync-ws-3', id: 'ws-3', portablePath: 'C:/proj/p3', title: 'P3', createdAtMs: 1000 },
      'sync-ws-4': { syncId: 'sync-ws-4', id: 'ws-4', portablePath: 'C:/proj/p4', title: 'P4', createdAtMs: 1000 },
    }
    const brokenWsReg = {
      async list() {
        throw new Error('registry temporarily unavailable')
      },
    }
    const resL1 = await collectWorkspacesPayload(dev.env, makeMockCtx({ workspaceRegistry: brokenWsReg }), cfg, {
      knownWorkspaces: prevKnown4,
    })
    assert.equal(resL1.complete, false)
    assert.deepEqual(resL1.deletedWorkspaces, {})
    assert.ok(resL1.warnings.some((w) => w.includes('工作区读取不完整')))

    // Layer 1b: environments.get / mainDirectory throws EnvironmentUnknownError -> complete === false, zero tombstones + warning
    const missingEnvWsReg = {
      async list() {
        return [{ id: 'ws-1', title: 'Broken Env WS', defaultEnvironmentId: 'env-unknown', sessionIds: [] }]
      },
      environments: {
        get() {
          const err = new Error('EnvironmentUnknownError: missing env-unknown')
          err.name = 'EnvironmentUnknownError'
          throw err
        },
        mainDirectory() {
          const err = new Error('EnvironmentUnknownError: missing env-unknown')
          err.name = 'EnvironmentUnknownError'
          throw err
        },
      },
    }
    const resL1b = await collectWorkspacesPayload(dev.env, makeMockCtx({ workspaceRegistry: missingEnvWsReg }), cfg, {
      knownWorkspaces: prevKnown4,
    })
    assert.equal(resL1b.complete, false)
    assert.deepEqual(resL1b.deletedWorkspaces, {})
    assert.ok(resL1b.warnings.some((w) => /EnvironmentUnknownError/.test(w)))
    assert.ok(resL1b.warnings.some((w) => w.includes('工作区读取不完整')))

    // Layer 4: Workspace deletion circuit breaker: local deletes 3 out of 4 known workspaces
    const dir1 = path.join(tmp, 'delprot-drive', 'P1')
    const dir2 = path.join(tmp, 'delprot-drive', 'P2')
    const dir3 = path.join(tmp, 'delprot-drive', 'P3')
    const dir4 = path.join(tmp, 'delprot-drive', 'P4')
    for (const d of [dir1, dir2, dir3, dir4]) await fs.mkdir(d, { recursive: true })

    const wsReg4 = createMockDsh04WorkspaceRegistry({
      initialWorkspaces: [
        { id: 'ws-1', title: 'P1', defaultEnvironmentId: 'env-1' },
        { id: 'ws-2', title: 'P2', defaultEnvironmentId: 'env-2' },
        { id: 'ws-3', title: 'P3', defaultEnvironmentId: 'env-3' },
        { id: 'ws-4', title: 'P4', defaultEnvironmentId: 'env-4' },
      ],
      initialEnvironments: {
        'env-1': { resources: [{ kind: 'dir', path: dir1 }] },
        'env-2': { resources: [{ kind: 'dir', path: dir2 }] },
        'env-3': { resources: [{ kind: 'dir', path: dir3 }] },
        'env-4': { resources: [{ kind: 'dir', path: dir4 }] },
      },
    })
    const ctx4 = makeMockCtx({ workspaceRegistry: wsReg4 })
    const initial4 = await collectWorkspacesPayload(dev.env, ctx4, cfg)
    assert.equal(Object.keys(initial4.knownWorkspaces).length, 4)

    // Delete 3 of the 4 workspaces locally
    await wsReg4.delete('ws-2')
    await wsReg4.delete('ws-3')
    await wsReg4.delete('ws-4')

    // With bypassCircuitBreaker: false -> blocked with 工作区删除熔断 warning
    const blockedRes = await collectWorkspacesPayload(dev.env, ctx4, cfg, {
      knownWorkspaces: initial4.knownWorkspaces,
      bypassCircuitBreaker: false,
    })
    assert.equal(blockedRes.complete, true)
    assert.deepEqual(blockedRes.deletedWorkspaces, {})
    assert.ok(
      blockedRes.warnings.some((w) => w.includes('工作区删除熔断')),
      `Expected 工作区删除熔断 warning, got: ${JSON.stringify(blockedRes.warnings)}`,
    )

    // With bypassCircuitBreaker: true -> allowed, generates 3 tombstones
    const allowedRes = await collectWorkspacesPayload(dev.env, ctx4, cfg, {
      knownWorkspaces: initial4.knownWorkspaces,
      bypassCircuitBreaker: true,
    })
    assert.equal(allowedRes.complete, true)
    assert.equal(Object.keys(allowedRes.deletedWorkspaces).length, 3)
    assert.equal(
      allowedRes.warnings.some((w) => w.includes('工作区删除熔断')),
      false,
    )
  } finally {
    await fs.rm(tmp, { recursive: true, force: true })
  }
})

// ---- Test 5: Cross-device environment/change remapping + anti-ping-pong ----

test('5. cross-device environment/change remapping (.jsonl & .jsonl.zstd) + zero ping-pong E2E', async () => {
  assert.equal(typeof zlib.zstdCompressSync, 'function', 'Node runtime must support zlib.zstdCompressSync')
  assert.equal(typeof zlib.zstdDecompressSync, 'function', 'Node runtime must support zlib.zstdDecompressSync')

  const tmp = await mkTempDir('ssync-dsh04-envremap-')
  const davRoot = path.join(tmp, 'dav-root')
  await fs.mkdir(davRoot, { recursive: true })
  const davServer = createMockWebDavServer(davRoot)
  const davUrl = await davServer.start()

  try {
    const devA = await setupFakeDevice(tmp, 'remapA')
    const devB = await setupFakeDevice(tmp, 'remapB')

    const mainDirA = devA.wsDir
    const mainDirB = devB.wsDir

    const wsRegA = createMockDsh04WorkspaceRegistry({
      initialWorkspaces: [
        {
          id: 'ws-A',
          title: 'Remap Workspace',
          defaultEnvironmentId: 'env-A',
          sessionIds: ['sess-plain', 'sess-zstd'],
        },
      ],
      initialEnvironments: {
        'env-A': { resources: [{ kind: 'dir', path: mainDirA }] },
      },
    })

    // Device B's registry will create ws-B / env-B on first sync from WebDAV
    const wsRegB = createMockDsh04WorkspaceRegistry({
      idPrefix: 'ws-B',
      envPrefix: 'env-B',
    })

    const encA = encodeSessionCwd(mainDirA)
    const plainSessionDir = path.join(devA.dshHome, 'sessions', encA, 'sess-plain')
    const zstdSessionDir = path.join(devA.dshHome, 'sessions', encA, 'sess-zstd')
    await fs.mkdir(plainSessionDir, { recursive: true })
    await fs.mkdir(zstdSessionDir, { recursive: true })

    const makeSessionLines = (sid) =>
      [
        JSON.stringify({ type: 'header', version: 4, id: sid, createdAt: 1700000000000, cwd: mainDirA }),
        JSON.stringify({ type: 'message', role: 'user', text: 'Please keep env-A intact in ordinary prose!' }),
        JSON.stringify({ type: 'environment/change', data: { id: 'env-A' } }),
      ].join('\n') + '\n'

    await fs.writeFile(path.join(plainSessionDir, 'session.v4.jsonl'), makeSessionLines('sess-plain'), 'utf8')
    await fs.writeFile(
      path.join(zstdSessionDir, 'session.v4.jsonl.zstd'),
      zlib.zstdCompressSync(Buffer.from(makeSessionLines('sess-zstd'), 'utf8')),
    )

    const mgrA = createSyncManager({
      ctx: makeMockCtx({ workspaceRegistry: wsRegA }),
      envOverrides: devA.envOverrides,
    })
    await mgrA.saveCredentials({ webdavPassword: 'testpass' })
    await mgrA.saveConfig({
      activeBackend: 'webdav',
      deviceName: 'DevA',
      webdav: { url: davUrl, remotePath: 'dsh-sync', username: 'testuser', proxy: { mode: 'direct' } },
      modules: { plugins: false, sessions: true, workspaces: true, skills: false, config: false, pluginData: false },
    })

    const syncA = await mgrA.runSync({ mode: 'incremental' })
    assert.equal(syncA.ok, true)

    const mgrB = createSyncManager({
      ctx: makeMockCtx({ workspaceRegistry: wsRegB }),
      envOverrides: devB.envOverrides,
    })
    await mgrB.saveCredentials({ webdavPassword: 'testpass' })
    await mgrB.saveConfig({
      activeBackend: 'webdav',
      deviceName: 'DevB',
      webdav: { url: davUrl, remotePath: 'dsh-sync', username: 'testuser', proxy: { mode: 'direct' } },
      modules: { plugins: false, sessions: true, workspaces: true, skills: false, config: false, pluginData: false },
      pathMappings: { [mainDirA]: mainDirB },
    })

    const syncB1 = await mgrB.runSync({ mode: 'incremental' })
    assert.equal(syncB1.ok, true)

    const listB = await wsRegB.list()
    assert.equal(listB.length, 1)
    const targetEnvIdB = listB[0].defaultEnvironmentId
    assert.notEqual(targetEnvIdB, 'env-A')

    const encB = encodeSessionCwd(mainDirB)
    const plainDest = path.join(devB.dshHome, 'sessions', encB, 'sess-plain', 'session.v4.jsonl')
    const zstdDest = path.join(devB.dshHome, 'sessions', encB, 'sess-zstd', 'session.v4.jsonl.zstd')

    // Check plain .jsonl
    const plainLines = (await fs.readFile(plainDest, 'utf8')).trim().split('\n').map((l) => JSON.parse(l))
    assert.equal(plainLines[1].text, 'Please keep env-A intact in ordinary prose!')
    assert.equal(plainLines[2].type, 'environment/change')
    assert.equal(plainLines[2].data.id, targetEnvIdB)

    // Check compressed .jsonl.zstd
    const zstdBuf = await fs.readFile(zstdDest)
    const zstdLines = zlib
      .zstdDecompressSync(zstdBuf)
      .toString('utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l))
    assert.equal(zstdLines[1].text, 'Please keep env-A intact in ordinary prose!')
    assert.equal(zstdLines[2].type, 'environment/change')
    assert.equal(zstdLines[2].data.id, targetEnvIdB)

    // Run SECOND incremental sync on Device B -> MUST upload 0 and download 0 (zero ping-pong!)
    const syncB2 = await mgrB.runSync({ mode: 'incremental' })
    assert.equal(syncB2.ok, true)
    assert.equal(syncB2.stats.uploaded, 0, `Expected 0 uploads on 2nd sync, got ${syncB2.stats.uploaded}`)
    assert.equal(syncB2.stats.downloaded, 0, `Expected 0 downloads on 2nd sync, got ${syncB2.stats.downloaded}`)
  } finally {
    await davServer.stop()
    await fs.rm(tmp, { recursive: true, force: true })
  }
})

// ---- Test 6: Archived membership + standalone + right-to-left reorder ------

test('6. archived session attaches before archive, standalone stays unattached on shared dir, right-to-left reorder', async () => {
  const tmp = await mkTempDir('ssync-dsh04-order-')
  try {
    const dev = await setupFakeDevice(tmp, 'order')
    const sharedDir = dev.wsDir
    const callLog = []

    const wsReg = createMockDsh04WorkspaceRegistry({
      callLog,
      initialWorkspaces: [
        { id: 'ws-C', title: 'WS C', defaultEnvironmentId: 'env-C', sessionIds: [] },
        { id: 'ws-B', title: 'WS B', defaultEnvironmentId: 'env-B', sessionIds: [] },
        { id: 'ws-A', title: 'WS A', defaultEnvironmentId: 'env-A', sessionIds: [] },
      ],
      initialEnvironments: {
        'env-C': { resources: [{ kind: 'dir', path: sharedDir }] },
        'env-B': { resources: [{ kind: 'dir', path: sharedDir }] },
        'env-A': { resources: [{ kind: 'dir', path: path.join(tmp, 'order-drive', 'UniqueA') }] },
      },
    })
    const ctx = makeMockCtx({ workspaceRegistry: wsReg })

    // 6a) Archived non-background session must be attached to owning workspace BEFORE archiveSession is called
    // 6b) Standalone session in directory shared by ws-B & ws-C must NOT be guessed/attached to either workspace
    const warnings = []
    await applyWorkspaceSessionMembership(
      dev.env,
      ctx,
      { excludeBackgroundSessions: true },
      {
        mappedWorkspaceSessions: [
          { wsId: 'ws-A', sessionIds: ['sess-arch-1'] },
        ],
        remoteArchived: ['sess-arch-1'],
        remotePinned: [],
      },
      [
        {
          sessionId: 'sess-standalone-shared',
          localEncodedWs: encodeSessionCwd(sharedDir),
        },
      ],
      warnings,
    )

    const attachIdx = callLog.indexOf('attach:ws-A:sess-arch-1')
    const archiveIdx = callLog.indexOf('archive:sess-arch-1')
    assert.ok(attachIdx >= 0, 'Archived session must be attached to its owning workspace')
    assert.ok(archiveIdx >= 0, 'Archived session must be archived')
    assert.ok(attachIdx < archiveIdx, `attachSession (${attachIdx}) must happen BEFORE archiveSession (${archiveIdx})`)

    // Standalone session in directory shared by 2 workspaces MUST NOT be attached to either
    assert.equal(
      wsReg._debug.attachCalls.some((c) => c.sessionId === 'sess-standalone-shared'),
      false,
      'Standalone session in shared directory must NOT be guessed/attached to any workspace',
    )

    // 6c) reorderWorkspacesCorrectly reorders [ws-C, ws-B, ws-A] -> exact [ws-A, ws-B, ws-C]
    assert.deepEqual(
      (await wsReg.list()).map((w) => w.id),
      ['ws-C', 'ws-B', 'ws-A'],
    )
    const reorderRes = await reorderWorkspacesCorrectly(wsReg, ['ws-A', 'ws-B', 'ws-C'])
    assert.equal(reorderRes.reordered, true)
    assert.deepEqual(
      (await wsReg.list()).map((w) => w.id),
      ['ws-A', 'ws-B', 'ws-C'],
    )
  } finally {
    await fs.rm(tmp, { recursive: true, force: true })
  }
})

// ---- Test 7: SQLite persistence guard & safe deletion compatibility -------

test('7. SQLite persistence guard and deletion without a reservation is skipped', async () => {
  const tmp = await mkTempDir('ssync-dsh04-sess-')
  const davRoot = path.join(tmp, 'dav-root')
  await fs.mkdir(davRoot, { recursive: true })
  const davServer = createMockWebDavServer(davRoot)
  const davUrl = await davServer.start()

  try {
    const devA = await setupFakeDevice(tmp, 'sqliteA')
    const devB = await setupFakeDevice(tmp, 'sqliteB')

    // 7a) SQLite detection & collection skip
    const sqliteCtx = makeMockCtx({
      sessionPersistence: { persistenceId: '["sqlite","/tmp/sessions.sqlite"]' },
    })
    const detected = detectSessionPersistenceBackend(devB.env, sqliteCtx)
    assert.equal(detected.kind, 'sqlite')
    assert.equal(detected.supportsFileSync, false)
    assert.ok(detected.warning && /SQLite/.test(detected.warning))

    // Put a local session file on Device B and verify collectLocalItems skips it with warning
    const encB = encodeSessionCwd(devB.wsDir)
    const localSessFileB = path.join(devB.dshHome, 'sessions', encB, 'sess-local-b', 'session.v4.jsonl')
    await fs.mkdir(path.dirname(localSessFileB), { recursive: true })
    await fs.writeFile(localSessFileB, '{"type":"header","id":"sess-local-b"}\n', 'utf8')

    const collected = await collectLocalItems(devB.env, sqliteCtx, {
      modules: { plugins: false, workspaces: false, sessions: true, skills: false, config: false, pluginData: false },
    })
    assert.equal(
      Array.from(collected.items.keys()).some((k) => k.startsWith('sessions/')),
      false,
    )
    assert.ok(collected.warnings.some((w) => /SQLite/.test(w)))

    // E2E: Device A (jsonl) uploads a session to WebDAV; Device B (sqlite) runs runSync -> MUST NOT delete remote or local sessions
    const encA = encodeSessionCwd(devA.wsDir)
    const sessFileA = path.join(devA.dshHome, 'sessions', encA, 'sess-remote-a', 'session.v4.jsonl')
    await fs.mkdir(path.dirname(sessFileA), { recursive: true })
    await fs.writeFile(sessFileA, '{"type":"header","id":"sess-remote-a"}\n', 'utf8')

    const mgrA = createSyncManager({
      ctx: makeMockCtx({ sessionPersistence: { persistenceId: '["jsonl","/tmp/sessions"]' } }),
      envOverrides: devA.envOverrides,
    })
    await mgrA.saveCredentials({ webdavPassword: 'testpass' })
    await mgrA.saveConfig({
      activeBackend: 'webdav',
      deviceName: 'JsonlHost',
      webdav: { url: davUrl, remotePath: 'dsh-sync', username: 'testuser', proxy: { mode: 'direct' } },
      modules: { plugins: false, workspaces: false, sessions: true, skills: false, config: false, pluginData: false },
    })
    const resA = await mgrA.runSync({ mode: 'incremental' })
    assert.equal(resA.ok, true)
    assert.equal(resA.stats.uploaded, 1)

    const mgrB = createSyncManager({
      ctx: sqliteCtx,
      envOverrides: devB.envOverrides,
    })
    await mgrB.saveCredentials({ webdavPassword: 'testpass' })
    await mgrB.saveConfig({
      activeBackend: 'webdav',
      deviceName: 'SqliteHost',
      webdav: { url: davUrl, remotePath: 'dsh-sync', username: 'testuser', proxy: { mode: 'direct' } },
      modules: { plugins: false, workspaces: false, sessions: true, skills: false, config: false, pluginData: false },
    })
    const resB = await mgrB.runSync({ mode: 'incremental' })
    assert.equal(resB.ok, true)
    assert.equal(resB.stats.deletedRemote, 0)
    assert.equal(resB.stats.deletedLocal, 0)
    assert.equal(resB.stats.downloaded, 0)
    // Verify both remote session on WebDAV and local session on Device B are untouched
    assert.equal(fsSync.existsSync(localSessFileB), true)
    const remoteSessionsDir = path.join(davRoot, 'dsh-sync', 'files', 'sessions')
    assert.equal(fsSync.existsSync(remoteSessionsDir), true)

    // 7b) A legacy-looking mock with no reservation must not use the registry
    // method or bypass it with unlink. The reserved path is covered separately.
    const wsRegDel = createMockDsh04WorkspaceRegistry({
      initialWorkspaces: [{ id: 'ws-del', title: 'Del', defaultEnvironmentId: 'env-del', sessionIds: ['sess-to-del'] }],
      initialEnvironments: { 'env-del': { resources: [{ kind: 'dir', path: devA.wsDir }] } },
    })
    const delCtx = makeMockCtx({
      workspaceRegistry: wsRegDel,
      sessionPersistence: {
        persistenceId: '["jsonl","/tmp/sessions"]',
        capabilities: { delete: true },
      },
    })
    const delFile = path.join(devA.dshHome, 'sessions', encA, 'sess-to-del', 'session.v4.jsonl')
    await fs.mkdir(path.dirname(delFile), { recursive: true })
    await fs.writeFile(delFile, '{"type":"header","id":"sess-to-del"}\n', 'utf8')

    const trashRoot = path.join(tmp, 'trash-del')
    const relDelPath = `sessions/${encA}/sess-to-del/session.v4.jsonl`
    const delRes = await applyRemoteDelete(devA.env, delCtx, {}, relDelPath, { trashRoot })
    assert.equal(delRes.deleted, false)
    assert.equal(delRes.skipped, true)
    assert.deepEqual(wsRegDel._debug.deleteSessionCalls, [])
    assert.equal(fsSync.existsSync(delFile), true)
  } finally {
    await davServer.stop()
    await fs.rm(tmp, { recursive: true, force: true })
  }
})

test('disabling session sync preserves remote sessions and their baseline', async () => {
  const tmp = await mkTempDir('ssync-disabled-sessions-')
  const davRoot = path.join(tmp, 'dav-root')
  await fs.mkdir(davRoot, { recursive: true })
  const server = createMockWebDavServer(davRoot)
  const url = await server.start()
  try {
    const dev = await setupFakeDevice(tmp, 'disabled')
    const encoded = encodeSessionCwd(dev.wsDir)
    const file = path.join(dev.dshHome, 'sessions', encoded, 'session-keep', 'session.v4.jsonl')
    await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.writeFile(file, 'session log\n')
    const manager = createSyncManager({
      ctx: makeMockCtx({ sessionPersistence: { persistenceId: '["jsonl","/tmp/sessions"]' } }),
      envOverrides: dev.envOverrides,
    })
    await manager.saveCredentials({ webdavPassword: 'testpass' })
    await manager.saveConfig({
      activeBackend: 'webdav',
      webdav: { url, remotePath: 'dsh-sync', username: 'testuser', proxy: { mode: 'direct' } },
      modules: { plugins: false, workspaces: false, sessions: true, skills: false, config: false, pluginData: false },
    })
    const first = await manager.runSync({ mode: 'incremental' })
    assert.equal(first.ok, true)
    assert.equal(first.stats.uploaded, 1)
    await manager.saveConfig({ modules: { sessions: false } })
    const disabled = await manager.runSync({ mode: 'incremental' })
    assert.equal(disabled.ok, true)
    assert.equal(disabled.stats.deletedRemote, 0)
    const manifest = JSON.parse(await fs.readFile(path.join(davRoot, 'dsh-sync', 'manifest.json'), 'utf8'))
    const sessionEntries = Object.entries(manifest.files).filter(([key]) => key.includes('/session-keep/'))
    assert.equal(sessionEntries.length, 1)
    assert.equal(sessionEntries[0][1].deleted, false)
  } finally {
    await server.stop()
    await fs.rm(tmp, { recursive: true, force: true })
  }
})

// ---- Test 8: Timer compatibility (std:timer, fallback timer, missing) ------

test('8. timer compatibility: std:timer, legacy timer fallback, and missing timer warning', async () => {
  const makeFakeTimer = () => {
    let timeoutDisposed = false
    let intervalDisposed = false
    let timeoutCb = null
    let intervalCb = null
    return {
      service: {
        timeout(fn, ms) {
          timeoutCb = { fn, ms }
          return () => {
            timeoutDisposed = true
          }
        },
        interval(fn, ms) {
          intervalCb = { fn, ms }
          return () => {
            intervalDisposed = true
          }
        },
      },
      state: () => ({ timeoutDisposed, intervalDisposed, timeoutCb, intervalCb }),
    }
  }

  const cfg = { autoSync: { onStartup: true, startupDelaySec: 15, intervalMinutes: 10 } }

  // 8a) DSH 0.4 std:timer
  const t4 = makeFakeTimer()
  const ctx4 = makeMockCtx({ 'std:timer': t4.service })
  const res4 = await setupAutoSyncTimers(ctx4, cfg, () => {})
  assert.equal(res4.ok, true)
  assert.equal(res4.timerKey, 'std:timer')
  assert.equal(res4.warning, null)
  assert.equal(t4.state().timeoutCb.ms, 15000)
  assert.equal(t4.state().intervalCb.ms, 600000)
  res4.dispose()
  assert.equal(t4.state().timeoutDisposed, true)
  assert.equal(t4.state().intervalDisposed, true)

  // 8b) DSH 0.3 legacy timer fallback
  const t3 = makeFakeTimer()
  const ctx3 = makeMockCtx({ timer: t3.service })
  const res3 = await setupAutoSyncTimers(ctx3, cfg, () => {})
  assert.equal(res3.ok, true)
  assert.equal(res3.timerKey, 'timer')
  assert.equal(res3.warning, null)
  res3.dispose()
  assert.equal(t3.state().timeoutDisposed, true)
  assert.equal(t3.state().intervalDisposed, true)

  // 8c) Missing timer logs warning to ctx.logger.warn and returns ok: false
  const warnLogs = []
  const ctxMissing = makeMockCtx({}, { warn: (msg) => warnLogs.push(msg) })
  const resMissing = await setupAutoSyncTimers(ctxMissing, cfg, () => {})
  assert.equal(resMissing.ok, false)
  assert.equal(resMissing.timerKey, null)
  assert.ok(resMissing.warning && resMissing.warning.includes('std:timer'))
  assert.equal(warnLogs.length, 1)
  assert.ok(warnLogs[0].includes('std:timer'))
})

// ---- Test 9: Schedule v3 sync (meta/schedules.json) ------------------------

test('9. schedule v3 sync: excluded from discoveredStorages, workspaceId remap, unmapped pause, multi-device safety, 0.3 refusal', async () => {
  const tmp = await mkTempDir('ssync-dsh04-sched-')
  try {
    const devA = await setupFakeDevice(tmp, 'schedA')
    const devB = await setupFakeDevice(tmp, 'schedB')
    const devLegacy = await setupFakeDevice(tmp, 'schedLegacy')

    // Write storages/schedule.json (v3) on Device A
    const schedPathA = path.join(devA.dshHome, 'storages', 'schedule.json')
    const v3ScheduleDoc = {
      unit: { name: 'schedule', version: 3 },
      global: { initialized: true },
      tables: {
        tasks: {
          'task-mapped': {
            id: 'task-mapped',
            title: 'Mapped Workspace Task',
            active: true,
            createdAt: '2026-01-01T00:00:00.000Z',
            updatedAt: '2026-01-02T00:00:00.000Z',
            target: {
              kind: 'new',
              create: {
                destination: { kind: 'workspace', workspaceId: 'ws-A' },
              },
            },
          },
          'task-unmapped': {
            id: 'task-unmapped',
            title: 'Unmapped Workspace Task',
            active: true,
            createdAt: '2026-01-01T00:00:00.000Z',
            updatedAt: '2026-01-02T00:00:00.000Z',
            target: {
              kind: 'new',
              create: {
                destination: { kind: 'workspace', workspaceId: 'ws-NOWHERE' },
              },
            },
          },
        },
      },
    }
    await fs.writeFile(schedPathA, JSON.stringify(v3ScheduleDoc, null, 2), 'utf8')

    // 9a) storages/schedule.json MUST be excluded from discoveredStorages
    const discovered = await discoverPluginData(devA.env)
    assert.equal(
      discovered.some((d) => /schedule\.json/i.test(d.id) || /schedule\.json/i.test(d.path)),
      false,
      'storages/schedule.json must be excluded from discoveredStorages',
    )

    // Bind identity on Device A (sync-ws-shared <-> ws-A) and collect schedules
    const idMapA = createEmptyIdentityMap()
    bindWorkspaceIdentity(idMapA, {
      syncId: 'sync-ws-shared',
      localWorkspaceId: 'ws-A',
      localEnvironmentId: 'env-A',
      mainPath: devA.wsDir,
    })
    await saveIdentityMap(devA.env, idMapA)

    const wsRegA = createMockDsh04WorkspaceRegistry({
      initialWorkspaces: [{ id: 'ws-A', title: 'Project A', defaultEnvironmentId: 'env-A' }],
      initialEnvironments: { 'env-A': { resources: [{ kind: 'dir', path: devA.wsDir }] } },
    })
    const collected = await collectSchedulesPayload(
      devA.env,
      makeMockCtx({ workspaceRegistry: wsRegA }),
      { deviceId: 'dev-A' },
    )
    assert.ok(collected && collected.payload)
    assert.equal(collected.payload.storageVersion, 3)
    assert.equal(collected.payload.tasks['task-mapped'].syncMeta.workspaceSyncId, 'sync-ws-shared')

    // Prepare Device B with ws-B bound to sync-ws-shared (and remote ws-A) via identities.json
    const idMapB = createEmptyIdentityMap()
    bindWorkspaceIdentity(idMapB, {
      syncId: 'sync-ws-shared',
      localWorkspaceId: 'ws-B',
      localEnvironmentId: 'env-B',
      remoteDeviceId: 'dev-A',
      remoteWorkspaceId: 'ws-A',
      remoteEnvironmentId: 'env-A',
      mainPath: devB.wsDir,
    })
    await saveIdentityMap(devB.env, idMapB)

    const wsRegB = createMockDsh04WorkspaceRegistry({
      initialWorkspaces: [{ id: 'ws-B', title: 'Project B', defaultEnvironmentId: 'env-B' }],
      initialEnvironments: { 'env-B': { resources: [{ kind: 'dir', path: devB.wsDir }] } },
    })
    const ctxB = makeMockCtx({ workspaceRegistry: wsRegB })
    const remoteBuf = await collected.item.readBuffer()

    // 9b + 9c + 9d(false): Apply on Device B with allowMultiDeviceExecution: false
    const resPause = await applySchedulesModule(devB.env, ctxB, {
      deviceId: 'dev-B',
      schedules: { allowMultiDeviceExecution: false },
    }, remoteBuf)

    assert.equal(resPause.applied, true)
    assert.equal(resPause.taskCount, 2)
    assert.equal(resPause.pausedCount, 2)
    assert.ok(resPause.warnings.some((w) => w.includes('未映射')))
    assert.ok(resPause.warnings.some((w) => w.includes('多设备重复触发')))

    const writtenB1 = JSON.parse(await fs.readFile(path.join(devB.dshHome, 'storages', 'schedule.json'), 'utf8'))
    assert.equal(writtenB1.unit.version, 3)
    // ws-A remapped to ws-B via identities.json!
    assert.equal(writtenB1.tables.tasks['task-mapped'].target.create.destination.workspaceId, 'ws-B')
    // Paused due to allowMultiDeviceExecution: false
    assert.equal(writtenB1.tables.tasks['task-mapped'].active, false)
    // Unmapped workspace target paused
    assert.equal(writtenB1.tables.tasks['task-unmapped'].active, false)
    // syncMeta stripped before writing to disk
    assert.equal('syncMeta' in writtenB1.tables.tasks['task-mapped'], false)

    // 9d(true): Apply with allowMultiDeviceExecution: true -> mapped task stays active: true, unmapped still paused
    const resAllow = await applySchedulesModule(devB.env, ctxB, {
      deviceId: 'dev-B',
      schedules: { allowMultiDeviceExecution: true },
    }, remoteBuf)

    assert.equal(resAllow.applied, true)
    assert.equal(resAllow.pausedCount, 1)
    const writtenB2 = JSON.parse(await fs.readFile(path.join(devB.dshHome, 'storages', 'schedule.json'), 'utf8'))
    assert.equal(writtenB2.tables.tasks['task-mapped'].active, true)
    assert.equal(writtenB2.tables.tasks['task-unmapped'].active, false)

    // 9e) DSH 0.3 host refuses writing v3 schedule payload and keeps local v2 schedule.json intact
    const legacySchedPath = path.join(devLegacy.dshHome, 'storages', 'schedule.json')
    const legacyV2Doc = {
      unit: { name: 'schedule', version: 2 },
      global: { initialized: true },
      tables: {
        tasks: {
          'legacy-task': {
            id: 'legacy-task',
            title: 'Legacy v2 Task',
            active: true,
            target: { kind: 'new', create: { cwd: devLegacy.wsDir } },
          },
        },
      },
    }
    const legacyV2Raw = JSON.stringify(legacyV2Doc, null, 2)
    await fs.writeFile(legacySchedPath, legacyV2Raw, 'utf8')

    // DSH 0.3 workspaceRegistry has NO `.environments` and uses legacy `timer`
    const legacyWsReg = {
      async list() {
        return [{ id: 'ws-legacy', path: devLegacy.wsDir, title: 'Legacy', sessionIds: [] }]
      },
    }
    const legacyCtx = makeMockCtx({
      workspaceRegistry: legacyWsReg,
      timer: { timeout: () => () => {}, interval: () => () => {} },
    })
    assert.equal(detectDshRuntimeCapabilities(legacyCtx, null, devLegacy.env).capabilities.scheduleV3, false)

    const resLegacy = await applySchedulesModule(devLegacy.env, legacyCtx, { deviceId: 'dev-legacy' }, remoteBuf)
    assert.equal(resLegacy.applied, false)
    assert.equal(resLegacy.skipped, true)
    assert.ok(resLegacy.warnings.some((w) => w.includes('旧版 DSH')))
    // Local v2 schedule.json MUST remain byte-for-byte intact
    assert.equal(await fs.readFile(legacySchedPath, 'utf8'), legacyV2Raw)
  } finally {
    await fs.rm(tmp, { recursive: true, force: true })
  }
})

// ---- Test 10: Cross-version 0.3<->0.4, disk v3/unknown, ambiguity, diagnostics

test('10. cross-version 0.3<->0.4 merge, disk v3 write & unknown-version refusal, path ambiguity & 8 DSH 0.4 diagnostics', async () => {
  const tmp = await mkTempDir('ssync-dsh04-compat-')
  try {
    const dev = await setupFakeDevice(tmp, 'compat')

    // 10a) DSH 0.3 v1 payload merged with DSH 0.4 v2 payload preserves syncId and environment.resources
    const v1Payload = {
      schemaVersion: 1,
      workspaces: [
        {
          id: 'ws-1',
          title: 'Shared Project',
          portablePath: 'E:/Projects/App',
          sessionIds: ['sess-old'],
        },
      ],
    }
    const v2Payload = {
      schemaVersion: 2,
      workspaces: [
        {
          syncId: 'sync-ws-preserve-me',
          id: 'ws-1',
          title: 'Shared Project',
          portablePath: 'E:/Projects/App',
          environment: {
            id: 'env-v4-1',
            resources: [
              { kind: 'dir', portablePath: 'E:/Projects/App' },
              { kind: 'dir', portablePath: 'E:/Projects/SharedLib' },
            ],
          },
          sessionIds: ['sess-new'],
        },
      ],
    }

    // Both merge directions (v1 newer & v2 newer) MUST preserve syncId and both environment.resources
    for (const [localMtimeMs, remoteMtimeMs] of [
      [2000, 1000],
      [1000, 2000],
    ]) {
      const merged = mergeWorkspacesPayloads(v1Payload, v2Payload, {
        reason: 'conflict',
        localMtimeMs,
        remoteMtimeMs,
        env: dev.env,
      })
      assert.equal(merged.workspaces.length, 1)
      assert.equal(merged.workspaces[0].syncId, 'sync-ws-preserve-me')
      assert.equal(merged.workspaces[0].environment.id, 'env-v4-1')
      assert.deepEqual(
        merged.workspaces[0].environment.resources.map((r) => r.portablePath),
        ['E:/Projects/App', 'E:/Projects/SharedLib'],
      )
      assert.deepEqual(merged.workspaces[0].sessionIds.sort(), ['sess-new', 'sess-old'])
    }

    // 10b) writeWorkspacesDiskSafe refuses unknown version 99, and writes valid v3 when targeting v3
    const wsJsonPath = path.join(dev.dshHome, 'storages', 'workspace.json')
    const unknownV99 = {
      unit: { name: 'workspace', version: 99 },
      global: { initialized: true, workspaceIds: [] },
      tables: { workspaces: {} },
    }
    await fs.writeFile(wsJsonPath, JSON.stringify(unknownV99), 'utf8')

    const refuseRes = await writeWorkspacesDiskSafe(
      wsJsonPath,
      unknownV99,
      { workspaces: [{ id: 'ws-1', path: dev.wsDir, title: 'T' }] },
      { preferV3: true },
    )
    assert.equal(refuseRes.written, false)
    assert.equal(refuseRes.version, 99)
    assert.ok(refuseRes.warning && refuseRes.warning.includes('未知的 workspace.json 存储版本'))
    assert.equal(JSON.parse(await fs.readFile(wsJsonPath, 'utf8')).unit.version, 99)

    const extraDir = path.join(tmp, 'compat-drive', 'ExtraV3')
    await fs.mkdir(extraDir, { recursive: true })
    const v3WriteRes = await writeWorkspacesDiskSafe(
      wsJsonPath,
      null,
      {
        workspaces: [
          {
            id: 'ws-v3-1',
            path: dev.wsDir,
            title: 'Disk V3 WS',
            defaultEnvironmentId: 'env-v3-1',
            resources: [
              { kind: 'dir', path: dev.wsDir },
              { kind: 'dir', path: extraDir },
            ],
            sessionIds: ['sess-v3'],
          },
        ],
        defaultWorkspaceId: 'ws-v3-1',
        archivedSessionIds: [],
        pinnedSessionIds: [],
      },
      { preferV3: true },
    )
    assert.equal(v3WriteRes.written, true)
    assert.equal(v3WriteRes.version, 3)

    const diskV3 = JSON.parse(await fs.readFile(wsJsonPath, 'utf8'))
    assert.equal(diskV3.unit.version, 3)
    const wsRec = diskV3.tables.workspaces['ws-v3-1']
    assert.equal(wsRec.defaultEnvironmentId, 'env-v3-1')
    assert.equal('path' in wsRec, false, 'v3 workspace record must NOT contain legacy path field')
    assert.deepEqual(
      diskV3.tables.environments['env-v3-1'].resources.map((r) => r.path),
      [dev.wsDir, extraDir],
    )

    // Verify readWorkspacesCompat reads the v3 disk file back cleanly
    const readBack = await readWorkspacesCompat(dev.env, null)
    assert.equal(readBack.ok, true)
    assert.equal(readBack.storageVersion, 3)
    assert.equal(readBack.workspaces.length, 1)
    assert.equal(readBack.workspaces[0].resources.length, 2)

    // 10c) autoMapWorkspacePath returns status: 'ambiguous' when 2 distinct directories share the same basename
    const dupA = path.join(tmp, 'ambig-a', 'SameRepoName')
    const dupB = path.join(tmp, 'ambig-b', 'SameRepoName')
    await fs.mkdir(dupA, { recursive: true })
    await fs.mkdir(dupB, { recursive: true })

    const ambigRes = autoMapWorkspacePath(
      'Z:/MissingDrive/SameRepoName',
      'SameRepoName',
      dev.env,
      [
        { id: 'ws-dup-a', path: dupA, title: 'Repo A' },
        { id: 'ws-dup-b', path: dupB, title: 'Repo B' },
      ],
      {},
    )
    assert.equal(ambigRes.status, 'ambiguous')
    assert.equal(ambigRes.reason, 'multiple-basename-matches')
    assert.equal(ambigRes.candidates.length, 2)

    // 10d) diagnoseWarnings matches all 8 new DSH 0.4 diagnostic rule codes cleanly
    const sampleWarnings = [
      'autoSync 已启用，但未找到 std:timer 或 timer 服务，自动同步无法启动',
      '工作区 Demo 的环境 env-1 缺失或解析失败: EnvironmentUnknownError',
      '同目录多工作区冲突：工作区 "Beta" 与已有工作区共享主目录',
      '工作区删除熔断（workspace-deletion-breaker）：检测到本地一次性缺失 3/4 个已知工作区',
      '检测到当前 DSH 使用 SQLite 会话存储后端，基于文件的会话同步已自动暂停',
      '检测到压缩会话日志 (.jsonl.zstd)，当前 Node 运行时不支持 zstd 重写',
      '定时任务 "每日汇总" 引用的工作区在本机未映射，已暂停该任务',
      '远端定时任务为 DSH 0.4 (v3) 格式，当前主机为旧版 DSH，已跳过写入',
    ]
    const diagnosed = diagnoseWarnings(sampleWarnings)
    const codes = diagnosed.map((d) => d.code)
    assert.deepEqual(codes, [
      'timer-service-missing',
      'workspace-environment-missing',
      'workspace-same-dir-conflict',
      'workspace-deletion-breaker',
      'session-sqlite-unsupported',
      'session-env-remap-zstd',
      'schedule-workspace-unmapped',
      'cross-version-compat',
    ])
  } finally {
    await fs.rm(tmp, { recursive: true, force: true })
  }
})
