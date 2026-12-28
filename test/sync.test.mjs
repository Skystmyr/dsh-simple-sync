import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import fsSync from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

import { encodeSessionCwd, toPortablePath, fromPortablePath, autoMapWorkspacePath, detectEnvironment } from '../src/paths.js'
import { encryptPayload, decryptPayload } from '../src/modules/crypto.js'
import {
  isBackgroundSessionId,
  isBackgroundSessionRelPath,
  collectWorkspacesPayload,
  mergeWorkspacesPayloads,
  applyRemoteWrite,
  applyRemoteDelete,
  backfillMissingProjCaches,
} from '../src/modules/collector.js'
import { createSyncManager } from '../src/manager.js'

const execFileAsync = promisify(execFile)

async function mkTempDir(prefix) {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix))
}

// ---- Mock Jianguoyun-like WebDAV Server ------------------------------------
// Simulates:
// 1. Rejects Depth: infinity (403)
// 2. Overwrites Last-Modified with upload time (true WebDAV behavior)
// 3. Injects transient HTTP 429 on first 2 PUT requests to test retry backoff
function createMockWebDavServer(rootDir) {
  let putCount = 0
  let inject429Remaining = 2

  function resolveSafe(urlPath) {
    const clean = decodeURIComponent(urlPath.split('?')[0]).replace(/^\/dav\/?/, '').replace(/^\/+/, '')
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
        entries.push({ href: st.isDirectory() && !baseHref.endsWith('/') ? `${baseHref}/` : baseHref, st })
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
        res.writeHead(207, { 'Content-Type': 'application/xml; charset=utf-8', Date: new Date().toUTCString() })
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
        putCount++
        if (inject429Remaining > 0 && putCount % 2 === 0) {
          inject429Remaining--
          res.writeHead(429, { 'Retry-After': '0' })
          res.end('Rate limited')
          return
        }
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
  const wsDir = path.join(baseDir, `${label}-drive`, 'AI构建')

  await fs.mkdir(path.join(profileDir), { recursive: true })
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
        dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', 'dsh-prompt'] } },
        dependencies: { 'dsh-prompt': '0.4.41' },
      },
      null,
      2,
    ),
  )

  return {
    userHome,
    dshHome,
    profileDir,
    mnemonDir,
    wsDir,
    envOverrides: {
      userHome,
      dshHome,
      profileName: 'desktop',
      profileDir,
      mnemonDir,
      agentsDir: path.join(userHome, '.agents'),
      appDir: path.join(baseDir, `${label}-app`),
    },
  }
}

// ---- Test 1: Path encoding & auto-mapping ----------------------------------
test('paths: encodeSessionCwd matches real DSH directory encodings', async () => {
  assert.equal(encodeSessionCwd('E:\\AI构建'), '--E-AI~6784~5EFA--')
  assert.equal(encodeSessionCwd('E:\\AI\\知识库'), '--E-AI-~77E5~8BC6~5E93--')
  assert.equal(encodeSessionCwd('E:\\聊天'), '--E-~804A~5929--')
  assert.equal(
    encodeSessionCwd('C:\\Users\\DemoUser\\Documents\\deepseek-harness\\default-workspace'),
    '--C-Users-DemoUser-Documents-deepseek-harness-default-workspace--',
  )

  const envA = detectEnvironment({
    userHome: 'C:\\Users\\HomeUser',
    dshHome: 'C:\\Users\\HomeUser\\.dsh',
    profileDir: 'C:\\Users\\HomeUser\\.dsh\\profiles\\desktop',
    mnemonDir: 'C:\\Users\\HomeUser\\.mnemon',
    appDir: 'D:\\Program Files\\DSH',
  })
  const envB = detectEnvironment({
    userHome: 'C:\\Users\\WorkUser',
    dshHome: 'C:\\Users\\WorkUser\\.dsh',
    profileDir: 'C:\\Users\\WorkUser\\.dsh\\profiles\\desktop',
    mnemonDir: 'C:\\Users\\WorkUser\\.mnemon',
    appDir: 'C:\\Apps\\DSH',
  })

  const portable = toPortablePath('C:\\Users\\HomeUser\\.dsh\\skills\\demo', envA)
  assert.equal(portable, '${DSH_HOME}/skills/demo')
  assert.equal(
    fromPortablePath(portable, envB).replace(/\\/g, '/'),
    'C:/Users/WorkUser/.dsh/skills/demo',
  )

  const tmp = await mkTempDir('ssync-map-')
  try {
    const existingWsDir = path.join(tmp, 'AI构建')
    await fs.mkdir(existingWsDir, { recursive: true })
    const mapped = await autoMapWorkspacePath('Z:\\NonExistentDrive\\AI构建', 'AI构建', envB, [{ path: existingWsDir, title: 'AI构建' }], {})
    assert.equal(mapped.localPath, existingWsDir)
    assert.equal(mapped.status, 'auto-mapped')
  } finally {
    await fs.rm(tmp, { recursive: true, force: true })
  }
})

// ---- Test 2: Optional AES-256-GCM encryption -------------------------------
test('crypto: AES-256-GCM roundtrip and wrong passphrase failure', async () => {
  const plain = Buffer.from('EXAMPLE_API_KEY: example-dummy-value-not-a-secret\n', 'utf8')
  const enc = await encryptPayload(plain, 'my-secret-pass')
  assert.equal(enc.format, 'dsh-simple-sync-enc-v1')
  const dec = await decryptPayload(enc, 'my-secret-pass')
  assert.deepEqual(dec, plain)
  await assert.rejects(() => decryptPayload(enc, 'wrong-pass'), /Decryption failed/)
})

// ---- Test 3: Two-device E2E sync over Mock Jianguoyun WebDAV ---------------
test('e2e webdav: full sessions, incremental add/edit/delete, LWW, trash restore, circuit breaker, manual full', async () => {
  const tmp = await mkTempDir('ssync-webdav-e2e-')
  const davRoot = path.join(tmp, 'dav-root')
  await fs.mkdir(davRoot, { recursive: true })
  const davServer = createMockWebDavServer(davRoot)
  const davUrl = await davServer.start()

  try {
    const devA = await setupFakeDevice(tmp, 'deviceA')
    const devB = await setupFakeDevice(tmp, 'deviceB')

    // Populate Device A with:
    // - 3 historical sessions (no limit!)
    // - 2 skills
    // - Mnemon memory + dsh_prompt.json
    // - 1 attachment (should NOT sync while attachments=false)
    // - workspace.json
    const encWsA = encodeSessionCwd(devA.wsDir)
    for (const sid of ['sess-001', 'sess-002', 'sess-003']) {
      const sdir = path.join(devA.dshHome, 'sessions', encWsA, sid)
      await fs.mkdir(sdir, { recursive: true })
      await fs.writeFile(path.join(sdir, 'session.v4.jsonl.zstd'), Buffer.from(`fake-zstd-${sid}-v1`))
    }
    await fs.mkdir(path.join(devA.dshHome, 'skills', 'skill-one'), { recursive: true })
    await fs.writeFile(path.join(devA.dshHome, 'skills', 'skill-one', 'SKILL.md'), '# Skill One v1')
    await fs.mkdir(path.join(devA.dshHome, 'skills', 'skill-two'), { recursive: true })
    await fs.writeFile(path.join(devA.dshHome, 'skills', 'skill-two', 'SKILL.md'), '# Skill Two v1')
    await fs.writeFile(path.join(devA.mnemonDir, 'runtime', 'USER.md'), 'Prefer principles first.')
    await fs.writeFile(path.join(devA.dshHome, 'storages', 'dsh_prompt.json'), JSON.stringify({ prompts: ['p1'] }))
    await fs.writeFile(path.join(devA.dshHome, 'attachments', 'v1', 'objects', 'att1.bin'), Buffer.from('BIG-BINARY'))
    await fs.writeFile(
      path.join(devA.dshHome, 'storages', 'workspace.json'),
      JSON.stringify({
        unit: { name: 'workspace', version: 2 },
        global: { initialized: true, workspaceIds: ['ws-1'], archivedSessionIds: [] },
        tables: {
          workspaces: {
            'ws-1': { path: devA.wsDir, title: 'AI构建', sessionIds: ['sess-001', 'sess-002', 'sess-003'] },
          },
        },
      }),
    )

    const mgrA = createSyncManager({ envOverrides: devA.envOverrides })
    const mgrB = createSyncManager({ envOverrides: devB.envOverrides })

    const sharedWebDav = {
      preset: 'jianguoyun',
      url: davUrl,
      remotePath: 'dsh-sync',
      username: 'testuser',
      concurrency: 2,
      proxy: { mode: 'direct', url: '' },
    }
    await mgrA.saveConfig({ activeBackend: 'webdav', deviceName: 'HomePC', webdav: sharedWebDav })
    await mgrA.saveCredentials({ webdavPassword: 'testpass' })
    await mgrB.saveConfig({
      activeBackend: 'webdav',
      deviceName: 'WorkLaptop',
      webdav: sharedWebDav,
      pathMappings: { [devA.wsDir]: devB.wsDir },
    })
    await mgrB.saveCredentials({ webdavPassword: 'testpass' })

    // 1. Test connection
    const connTest = await mgrA.testConnection({ backend: 'webdav' })
    assert.equal(connTest.ok, true, `Connection test failed: ${connTest.message}`)

    // 2. Device A initial push (includes 429 retry!)
    const resA1 = await mgrA.runSync({ backend: 'webdav', mode: 'incremental' })
    assert.equal(resA1.ok, true, `A1 failed: ${resA1.error} | ${JSON.stringify(resA1.warnings)}`)
    assert.ok(resA1.stats.uploaded >= 7, `Expected >=7 uploads, got ${resA1.stats.uploaded}`)

    // 3. Device B initial pull
    const resB1 = await mgrB.runSync({ backend: 'webdav', mode: 'incremental' })
    assert.equal(resB1.ok, true, `B1 failed: ${resB1.error}`)
    assert.ok(resB1.stats.downloaded >= 7)

    // Verify ALL 3 sessions arrived on Device B (under mapped dir), plus skills & mnemon, NO attachment
    const encWsB = encodeSessionCwd(devB.wsDir)
    for (const sid of ['sess-001', 'sess-002', 'sess-003']) {
      const content = await fs.readFile(path.join(devB.dshHome, 'sessions', encWsB, sid, 'session.v4.jsonl.zstd'), 'utf8')
      assert.equal(content, `fake-zstd-${sid}-v1`)
    }
    assert.equal(await fs.readFile(path.join(devB.mnemonDir, 'runtime', 'USER.md'), 'utf8'), 'Prefer principles first.')
    await assert.rejects(() => fs.stat(path.join(devB.dshHome, 'attachments', 'v1', 'objects', 'att1.bin')))

    // 4. Incremental edit + delete on Device B -> sync to A (verify deletion does NOT resurrect!)
    await fs.rm(path.join(devB.dshHome, 'skills', 'skill-two'), { recursive: true, force: true })
    await fs.mkdir(path.join(devB.dshHome, 'skills', 'skill-three'), { recursive: true })
    await fs.writeFile(path.join(devB.dshHome, 'skills', 'skill-three', 'SKILL.md'), '# Skill Three')
    await fs.writeFile(path.join(devB.dshHome, 'sessions', encWsB, 'sess-002', 'session.v4.jsonl.zstd'), 'fake-zstd-sess-002-v2')

    const resB2 = await mgrB.runSync({ backend: 'webdav', mode: 'incremental' })
    assert.equal(resB2.ok, true)
    assert.equal(resB2.stats.deletedRemote, 1)
    assert.equal(resB2.stats.uploaded, 2, `Unexpected uploads: ${JSON.stringify(resB2.actions.filter(a => a.type === 'upload'))}`)

    const resA2 = await mgrA.runSync({ backend: 'webdav', mode: 'incremental' })
    assert.equal(resA2.ok, true)
    assert.equal(resA2.stats.deletedLocal, 1)
    assert.equal(resA2.stats.downloaded, 2)
    await assert.rejects(() => fs.stat(path.join(devA.dshHome, 'skills', 'skill-two', 'SKILL.md')))
    assert.equal(await fs.readFile(path.join(devA.dshHome, 'skills', 'skill-three', 'SKILL.md'), 'utf8'), '# Skill Three')
    assert.equal(await fs.readFile(path.join(devA.dshHome, 'sessions', encWsA, 'sess-002', 'session.v4.jsonl.zstd'), 'utf8'), 'fake-zstd-sess-002-v2')

    // Verify deleted skill-two was safely archived in Device A's 7-day trash & can be restored!
    const trashA = await mgrA.getTrash()
    const trashedSkillTwo = trashA.entries.find((e) => e.relPath.includes('skill-two'))
    assert.ok(trashedSkillTwo, 'Expected skill-two in Device A trash')
    const restored = await mgrA.restoreTrash(trashedSkillTwo.id)
    assert.equal(restored.restored, true)
    assert.equal(await fs.readFile(path.join(devA.dshHome, 'skills', 'skill-two', 'SKILL.md'), 'utf8'), '# Skill Two v1')
    // Remove it again so rest of test reflects deleted state
    await fs.rm(path.join(devA.dshHome, 'skills', 'skill-two'), { recursive: true, force: true })

    // 5. Conflict LWW (newer wins, loser goes to trash)
    const skillOneA = path.join(devA.dshHome, 'skills', 'skill-one', 'SKILL.md')
    const skillOneB = path.join(devB.dshHome, 'skills', 'skill-one', 'SKILL.md')
    const now = Date.now()
    await fs.writeFile(skillOneA, '# Skill One from A (older)')
    await fs.utimes(skillOneA, (now + 5000) / 1000, (now + 5000) / 1000)
    await mgrA.runSync({ backend: 'webdav', mode: 'incremental' })

    await fs.writeFile(skillOneB, '# Skill One from B (newer wins!)')
    await fs.utimes(skillOneB, (now + 20000) / 1000, (now + 20000) / 1000)
    const resB3 = await mgrB.runSync({ backend: 'webdav', mode: 'incremental' })
    assert.equal(resB3.ok, true)
    assert.equal(resB3.stats.conflictsResolved, 1)

    await mgrA.runSync({ backend: 'webdav', mode: 'incremental' })
    assert.equal(await fs.readFile(skillOneA, 'utf8'), '# Skill One from B (newer wins!)')

    // 6. Opt-in attachments
    await mgrA.saveConfig({ modules: { attachments: true } })
    await mgrB.saveConfig({ modules: { attachments: true } })
    await mgrA.runSync({ backend: 'webdav', mode: 'incremental' })
    await mgrB.runSync({ backend: 'webdav', mode: 'incremental' })
    assert.equal(await fs.readFile(path.join(devB.dshHome, 'attachments', 'v1', 'objects', 'att1.bin'), 'utf8'), 'BIG-BINARY')

    // 7. Manual Full Verify mode
    const resVerify = await mgrA.runSync({ backend: 'webdav', mode: 'full-verify' })
    assert.equal(resVerify.ok, true)
    assert.equal(resVerify.stats.uploaded, 0)
    assert.equal(resVerify.stats.downloaded, 0)
  } finally {
    await davServer.stop()
    await fs.rm(tmp, { recursive: true, force: true })
  }
})

// ---- Test 4: Two-device E2E sync over Real Local Bare Git Repo -------------
test('e2e git: bare repo init, incremental sync, zero conflict markers on concurrent JSON edit, force-push/pull', async () => {
  const tmp = await mkTempDir('ssync-git-e2e-')
  const bareRepo = path.join(tmp, 'remote.git')
  await fs.mkdir(bareRepo, { recursive: true })
  await execFileAsync('git', ['init', '--bare', bareRepo])

  try {
    const devA = await setupFakeDevice(tmp, 'gitA')
    const devB = await setupFakeDevice(tmp, 'gitB')

    await fs.mkdir(path.join(devA.dshHome, 'skills', 'git-skill'), { recursive: true })
    await fs.writeFile(path.join(devA.dshHome, 'skills', 'git-skill', 'SKILL.md'), '# Git Skill v1')
    await fs.writeFile(path.join(devA.dshHome, 'storages', 'dsh_prompt.json'), JSON.stringify({ v: 1 }))

    const mgrA = createSyncManager({ envOverrides: devA.envOverrides })
    const mgrB = createSyncManager({ envOverrides: devB.envOverrides })

    const sharedGit = {
      repoUrl: bareRepo,
      branch: 'main',
      remoteSubdir: '',
      authType: 'ssh',
      username: '',
      maxFileSizeMB: 50,
      proxy: { mode: 'direct', url: '' },
    }
    await mgrA.saveConfig({ activeBackend: 'git', deviceName: 'GitHome', git: sharedGit })
    await mgrB.saveConfig({ activeBackend: 'git', deviceName: 'GitWork', git: sharedGit })

    const tConn = await mgrA.testConnection({ backend: 'git' })
    assert.equal(tConn.ok, true, `Git testConnection failed: ${tConn.message}`)

    // Push from A to empty bare repo
    const resA1 = await mgrA.runSync({ backend: 'git', mode: 'incremental' })
    assert.equal(resA1.ok, true, `Git A1 failed: ${resA1.error}`)

    // Pull on B
    const resB1 = await mgrB.runSync({ backend: 'git', mode: 'incremental' })
    assert.equal(resB1.ok, true, `Git B1 failed: ${resB1.error}`)
    assert.equal(await fs.readFile(path.join(devB.dshHome, 'skills', 'git-skill', 'SKILL.md'), 'utf8'), '# Git Skill v1')

    // Concurrent edit of SAME JSON file on A and B -> must produce valid JSON with ZERO `<<<<<<<` markers!
    const pA = path.join(devA.dshHome, 'storages', 'dsh_prompt.json')
    const pB = path.join(devB.dshHome, 'storages', 'dsh_prompt.json')
    const now = Date.now()
    await fs.writeFile(pA, JSON.stringify({ v: 'from-A-older' }))
    await fs.utimes(pA, (now + 5000) / 1000, (now + 5000) / 1000)
    await mgrA.runSync({ backend: 'git', mode: 'incremental' })

    await fs.writeFile(pB, JSON.stringify({ v: 'from-B-newer' }))
    await fs.utimes(pB, (now + 20000) / 1000, (now + 20000) / 1000)
    const resB2 = await mgrB.runSync({ backend: 'git', mode: 'incremental' })
    assert.equal(resB2.ok, true)

    await mgrA.runSync({ backend: 'git', mode: 'incremental' })
    const finalJsonA = JSON.parse(await fs.readFile(pA, 'utf8'))
    assert.equal(finalJsonA.v, 'from-B-newer')

    // Force-push overwrite from A
    await fs.writeFile(pA, JSON.stringify({ v: 'forced-by-A' }))
    const resForcePush = await mgrA.runSync({ backend: 'git', mode: 'force-push' })
    assert.equal(resForcePush.ok, true)

    // Force-pull restore on B
    const resForcePull = await mgrB.runSync({ backend: 'git', mode: 'force-pull' })
    assert.equal(resForcePull.ok, true)
    assert.equal(JSON.parse(await fs.readFile(pB, 'utf8')).v, 'forced-by-A')
  } finally {
    await fs.rm(tmp, { recursive: true, force: true })
  }
})

// ---- Test 5: Background session filter & plugin built-in/error handling ----
test('collector: background session filter covers mnemon-run/task/review and plugins skip built-in host bundle', async () => {
  assert.equal(isBackgroundSessionId('mnemon-run-v1-abc'), true)
  assert.equal(isBackgroundSessionId('mnemon-task-v1-abc'), true)
  assert.equal(isBackgroundSessionId('mnemon-review-v1-abc'), true)
  assert.equal(isBackgroundSessionId('mnemon-review-owner-v1-abc'), true)
  assert.equal(isBackgroundSessionId('session-mnemon-run-v1-abc'), true)
  assert.equal(isBackgroundSessionId('session-12345678-abcd'), false)
  assert.equal(isBackgroundSessionRelPath('sessions/ws~E~003A+AI/mnemon-run-v1-abc/session.v4.jsonl.zstd'), true)
  assert.equal(isBackgroundSessionRelPath('sessions/ws~E~003A+AI/session-abc/session.v4.jsonl.zstd'), false)

  const tmp = await mkTempDir('ssync-plugins-')
  try {
    const dev = await setupFakeDevice(tmp, 'plug')
    const installCalls = []
    const fakeCtx = {
      get: (name) => {
        if (name !== 'pluginManager') return null
        return {
          listBundles: async () => [{ name: '@deepseek-ai/dsh-base', installed: true, enabled: true }],
          listPlugins: async () => [],
          installBundle: async (spec) => {
            installCalls.push(spec)
            return { ok: false, error: { code: 'E404', message: 'package not found' } }
          },
          setBundleEnabled: async () => {},
          setPluginEnabled: async () => {},
        }
      },
    }
    const payload = Buffer.from(
      JSON.stringify({
        schemaVersion: 1,
        bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-desktop-host', 'missing-community-pkg'],
        dependencies: { 'missing-community-pkg': { spec: '1.0.0', isLocalLink: false } },
        bundlesState: {},
        pluginsState: {},
      }),
      'utf8',
    )
    const res = await applyRemoteWrite(
      detectEnvironment(dev.envOverrides),
      fakeCtx,
      {},
      'meta/plugins.json',
      payload,
      { trashRoot: null },
    )
    // Must NOT attempt to install @deepseek-ai/dsh-desktop-host
    assert.deepEqual(installCalls, ['missing-community-pkg@1.0.0'])
    assert.equal(res.warnings.length, 1)
    assert.ok(res.warnings[0].includes('[E404] package not found'), `Expected formatted error, got: ${res.warnings[0]}`)
    assert.ok(!res.warnings[0].includes('[object Object]'))
  } finally {
    await fs.rm(tmp, { recursive: true, force: true })
  }
})

// ---- Test 6: Workspace structural merge, unmapped preservation, two-phase membership & bg exclusion ----
test('e2e webdav: workspace structural merge preserves sessions/archives/unmapped ws & two-phase attach/archive runs after session download', async () => {
  const tmp = await mkTempDir('ssync-ws-merge-')
  const davRoot = path.join(tmp, 'dav-root')
  await fs.mkdir(davRoot, { recursive: true })
  const davServer = createMockWebDavServer(davRoot)
  const davUrl = await davServer.start()

  try {
    const devA = await setupFakeDevice(tmp, 'wsA')
    const devB = await setupFakeDevice(tmp, 'wsB')
    // Extra workspace that ONLY exists on Device A (unmapped on Device B)
    const extraWsA = 'Z:\\OnlyOnDeviceA\\扩大会'

    const encWsA = encodeSessionCwd(devA.wsDir)
    const encWsB = encodeSessionCwd(devB.wsDir)
    const encExtraA = encodeSessionCwd(extraWsA)

    // Seed A with initial session + extra workspace + mnemon background session (which must be excluded by default)
    for (const [enc, sid] of [
      [encWsA, 'session-init-1'],
      [encWsA, 'mnemon-run-v1-should-skip'],
      [encExtraA, 'session-extra-1'],
    ]) {
      const sdir = path.join(devA.dshHome, 'sessions', enc, sid)
      await fs.mkdir(sdir, { recursive: true })
      await fs.writeFile(path.join(sdir, 'session.v4.jsonl.zstd'), Buffer.from(`data-${sid}`))
    }

    await fs.writeFile(
      path.join(devA.dshHome, 'storages', 'workspace.json'),
      JSON.stringify({
        unit: { name: 'workspace', version: 2 },
        global: {
          initialized: true,
          workspaceIds: ['ws-1', 'ws-extra'],
          archivedSessionIds: ['mnemon-task-v1-arch-a1'],
          pinnedSessionIds: [],
        },
        tables: {
          workspaces: {
            'ws-1': { path: devA.wsDir, title: 'AI构建', sessionIds: ['session-init-1'] },
            'ws-extra': { path: extraWsA, title: '扩大会', sessionIds: ['session-extra-1'] },
          },
        },
      }),
    )

    // Mock live workspaceRegistry on Device B to verify:
    // 1) create(path, title) receives strings, NOT an object
    // 2) attachSession & archiveSession run AFTER sessions/* files exist on disk
    // 3) unarchiveSession is NEVER called for mnemon-* background sessions
    const liveWorkspacesB = []
    const liveArchivedB = new Set(['mnemon-task-v1-local-bg-never-unarchive'])
    const unarchiveCallsB = []
    const createArgsB = []
    const wsJsonPathB = path.join(devB.dshHome, 'storages', 'workspace.json')

    const persistLiveWsB = async () => {
      const tables = {}
      const ids = []
      for (const lw of liveWorkspacesB) {
        ids.push(lw.id)
        tables[lw.id] = { path: lw.path, title: lw.title, sessionIds: [...lw.sessionIds] }
      }
      await fs.writeFile(
        wsJsonPathB,
        JSON.stringify({
          unit: { name: 'workspace', version: 2 },
          global: {
            initialized: true,
            defaultWorkspaceId: null,
            workspaceIds: ids,
            archivedSessionIds: [...liveArchivedB],
            pinnedSessionIds: [],
          },
          tables: { workspaces: tables },
        }),
      )
    }

    const sessionExistsOnB = (sid) => {
      try {
        const root = path.join(devB.dshHome, 'sessions')
        for (const d of fsSync.readdirSync(root)) {
          if (fsSync.existsSync(path.join(root, d, sid, 'session.v4.jsonl.zstd'))) return true
        }
      } catch {}
      return false
    }

    const fakeWsRegB = {
      list: () => liveWorkspacesB,
      create: async (dirPath, title) => {
        assert.equal(typeof dirPath, 'string', 'workspaceRegistry.create must receive path string as 1st arg')
        createArgsB.push([dirPath, title])
        const lw = {
          id: `ws-live-${liveWorkspacesB.length + 1}`,
          path: dirPath,
          title: title || path.basename(dirPath),
          sessionIds: [],
          setTitle: async (t) => {
            lw.title = t
            await persistLiveWsB()
          },
          attachSession: async (sid) => {
            assert.equal(sessionExistsOnB(sid), true, `attachSession(${sid}) must run AFTER session file is downloaded to disk!`)
            if (!lw.sessionIds.includes(sid)) lw.sessionIds.push(sid)
            await persistLiveWsB()
          },
        }
        liveWorkspacesB.push(lw)
        await persistLiveWsB()
        return lw
      },
      archiveSession: async (sid) => {
        if (!sessionExistsOnB(sid)) {
          throw new Error(`cannot archive session '${sid}': live sessions and session persistence hold no such session`)
        }
        liveArchivedB.add(sid)
        await persistLiveWsB()
      },
      unarchiveSession: async (sid) => {
        unarchiveCallsB.push(sid)
        liveArchivedB.delete(sid)
        await persistLiveWsB()
      },
      pinSession: async () => {},
      unpinSession: async () => {},
    }

    const ctxB = { get: (name) => (name === 'workspaceRegistry' ? fakeWsRegB : null) }
    const mgrA = createSyncManager({ envOverrides: devA.envOverrides })
    const mgrB = createSyncManager({ ctx: ctxB, envOverrides: devB.envOverrides })

    const sharedWebDav = {
      preset: 'jianguoyun',
      url: davUrl,
      remotePath: 'dsh-ws-test',
      username: 'testuser',
      concurrency: 2,
      proxy: { mode: 'direct', url: '' },
    }
    await mgrA.saveConfig({ activeBackend: 'webdav', deviceName: 'PC-A', webdav: sharedWebDav })
    await mgrA.saveCredentials({ webdavPassword: 'testpass' })
    await mgrB.saveConfig({
      activeBackend: 'webdav',
      deviceName: 'PC-B',
      webdav: sharedWebDav,
      pathMappings: { [devA.wsDir]: devB.wsDir },
    })
    await mgrB.saveCredentials({ webdavPassword: 'testpass' })

    // 1. A pushes initial state
    const rA1 = await mgrA.runSync({ backend: 'webdav', mode: 'incremental' })
    assert.equal(rA1.ok, true)

    // 2. B pulls initial state:
    // - mnemon-run-v1-should-skip must NOT be downloaded
    // - wsReg.create(devB.wsDir, 'AI构建') called with string args
    // - session-init-1 downloaded BEFORE attachSession ran
    // - mnemon-task-v1-local-bg-never-unarchive must NOT be unarchived
    const rB1 = await mgrB.runSync({ backend: 'webdav', mode: 'incremental' })
    assert.equal(rB1.ok, true)
    assert.equal(createArgsB.length, 1)
    assert.equal(createArgsB[0][0], devB.wsDir)
    assert.equal(createArgsB[0][1], 'AI构建')
    assert.deepEqual(liveWorkspacesB[0].sessionIds, ['session-init-1'])
    assert.equal(unarchiveCallsB.length, 0, 'Must never unarchive background mnemon-* sessions')
    assert.equal(
      fsSync.existsSync(path.join(devB.dshHome, 'sessions', encWsB, 'mnemon-run-v1-should-skip')),
      false,
      'mnemon-run-v1-* must be excluded by default',
    )

    // 3. Immediate second sync on B must be a pure no-op even though 扩大会 was unmapped!
    const rB2 = await mgrB.runSync({ backend: 'webdav', mode: 'incremental' })
    assert.equal(rB2.ok, true)
    assert.equal(rB2.stats.uploaded, 0, 'Unmapped workspace on remote must not trigger spurious re-upload')
    assert.equal(rB2.stats.downloaded, 0)

    // 4. Concurrent edits on BOTH A and B (B has NEWER workspace.json mtime, previously LWW wiped A!)
    const sA2Dir = path.join(devA.dshHome, 'sessions', encWsA, 'session-from-A2')
    await fs.mkdir(sA2Dir, { recursive: true })
    await fs.writeFile(path.join(sA2Dir, 'session.v4.jsonl.zstd'), Buffer.from('data-from-A2'))
    await fs.writeFile(
      path.join(devA.dshHome, 'storages', 'workspace.json'),
      JSON.stringify({
        unit: { name: 'workspace', version: 2 },
        global: {
          initialized: true,
          workspaceIds: ['ws-1', 'ws-extra'],
          archivedSessionIds: ['mnemon-task-v1-arch-a1', 'session-arch-from-A'],
          pinnedSessionIds: [],
        },
        tables: {
          workspaces: {
            'ws-1': { path: devA.wsDir, title: 'AI构建', sessionIds: ['session-init-1', 'session-from-A2'] },
            'ws-extra': { path: extraWsA, title: '扩大会', sessionIds: ['session-extra-1'] },
          },
        },
      }),
    )
    // Also add session-arch-from-A on A so it downloads to B and gets archived in phase 3
    const sArchA = path.join(devA.dshHome, 'sessions', encWsA, 'session-arch-from-A')
    await fs.mkdir(sArchA, { recursive: true })
    await fs.writeFile(path.join(sArchA, 'session.v4.jsonl.zstd'), Buffer.from('data-arch-A'))
    const rA2 = await mgrA.runSync({ backend: 'webdav', mode: 'incremental' })
    assert.equal(rA2.ok, true)

    // Now B ALSO adds session-from-B2 with a NEWER mtime on workspace.json!
    const sB2Dir = path.join(devB.dshHome, 'sessions', encWsB, 'session-from-B2')
    await fs.mkdir(sB2Dir, { recursive: true })
    await fs.writeFile(path.join(sB2Dir, 'session.v4.jsonl.zstd'), Buffer.from('data-from-B2'))
    liveWorkspacesB[0].sessionIds.push('session-from-B2')
    await persistLiveWsB()
    const futureSec = (Date.now() + 60000) / 1000
    await fs.utimes(wsJsonPathB, futureSec, futureSec)

    const rB3 = await mgrB.runSync({ backend: 'webdav', mode: 'incremental' })
    assert.equal(rB3.ok, true)
    assert.ok(liveWorkspacesB[0].sessionIds.includes('session-from-A2'), 'B must attach session-from-A2 into AI构建')
    assert.ok(liveWorkspacesB[0].sessionIds.includes('session-from-B2'), 'B must keep session-from-B2 in AI构建')
    assert.ok(liveArchivedB.has('session-arch-from-A'), 'B must archive session-arch-from-A after downloading it')

    // Verify remote meta/workspaces.json STILL retains 扩大会 (never deleted by B!)
    const remoteWsAfterB3 = JSON.parse(await fs.readFile(path.join(davRoot, 'dsh-ws-test', 'files', 'meta', 'workspaces.json'), 'utf8'))
    const extraOnRemote = remoteWsAfterB3.workspaces.find((w) => w.title === '扩大会')
    assert.ok(extraOnRemote, 'Unmapped workspace 扩大会 on remote must NEVER be deleted by B!')
    assert.deepEqual(extraOnRemote.sessionIds, ['session-extra-1'])

    // Now A syncs and must receive session-from-B2 grouped in AI构建!
    const rA3 = await mgrA.runSync({ backend: 'webdav', mode: 'incremental' })
    assert.equal(rA3.ok, true)
    const wsFinalA = JSON.parse(await fs.readFile(path.join(devA.dshHome, 'storages', 'workspace.json'), 'utf8'))
    const aiWsA = Object.values(wsFinalA.tables.workspaces).find((w) => w.title === 'AI构建')
    assert.ok(aiWsA.sessionIds.includes('session-from-A2'))
    assert.ok(aiWsA.sessionIds.includes('session-from-B2'))
  } finally {
    await davServer.stop()
    await fs.rm(tmp, { recursive: true, force: true })
  }
})

// ---- Test 7: Session projection cache rebuild, live sidebar events, and backfill ----
test('collector: rebuilds projection caches and preserves them when session deletion cannot be authorized', async () => {
  const tmp = await mkTempDir('ssync-projcache-')
  try {
    const dev = await setupFakeDevice(tmp, 'projA')
    const env = detectEnvironment(dev.envOverrides)
    const encWs = encodeSessionCwd(dev.wsDir)

    const memCache = new Map()
    const deletedKeys = []
    const emittedEvents = []
    let disposedCount = 0

    const createdAt = 1766400000000
    const updatedLastPromptAt = 1766450000000

    // Seed an existing stale cache entry in memory AND on disk
    const staleSid = 'session-continued-on-home'
    memCache.set(staleSid, {
      identity: { formatVersion: 4, createdAt, cwd: dev.wsDir, isSeeded: false, inheritedEventCount: 0 },
      rows: {
        sessionListMetadata: { ver: 1, seq: 2, val: { lastPromptAt: createdAt + 1000, blank: false } },
      },
    })
    const staleDiskCache = path.join(dev.dshHome, 'storages', 'session_projcache', 'sessions', `${staleSid}.json`)
    await fs.mkdir(path.dirname(staleDiskCache), { recursive: true })
    await fs.writeFile(staleDiskCache, JSON.stringify({ version: 7, record: memCache.get(staleSid) }))

    // Also create the old session file on disk so applySessionWrite sees existedBefore = true
    const staleSessDir = path.join(dev.dshHome, 'sessions', encWs, staleSid)
    await fs.mkdir(staleSessDir, { recursive: true })
    await fs.writeFile(path.join(staleSessDir, 'session.v4.jsonl.zstd'), Buffer.from('old-version'))

    // Create a second session on disk with NO projection cache (to test backfillMissingProjCaches)
    const missingSid = 'session-missing-cache'
    const missingSessDir = path.join(dev.dshHome, 'sessions', encWs, missingSid)
    await fs.mkdir(missingSessDir, { recursive: true })
    await fs.writeFile(path.join(missingSessDir, 'session.v4.jsonl.zstd'), Buffer.from('missing-cache-log'))

    const fakeTable = {
      get: (k) => memCache.get(k),
      put: async (k, v) => { memCache.set(k, v) },
      delete: async (k) => {
        deletedKeys.push(k)
        return memCache.delete(k)
      },
    }

    const obsBySid = {
      [staleSid]: {
        header: { id: staleSid, version: 4, createdAt, cwd: dev.wsDir, isSeeded: false },
        inheritedEventCount: 0,
        projections: {
          asOfSeq: 42,
          values: {
            sessionListMetadata: { lastPromptAt: updatedLastPromptAt, blank: false },
            title: { title: '家里续聊的最新会话' },
            internalOnly: { secret: 1 },
          },
        },
        data: {
          getStates: () => ({
            meta: {
              sessionListMetadata: { stateVersion: 1, seq: 42 },
              title: { stateVersion: 1, seq: 10 },
              ephemeralState: { seq: 42 }, // no stateVersion -> must be excluded from checkpoint rows
            },
            states: {
              sessionListMetadata: { lastPromptAt: updatedLastPromptAt, blank: false },
              title: { title: '家里续聊的最新会话' },
              ephemeralState: { foo: 'bar' },
            },
          }),
        },
      },
      [missingSid]: {
        header: { id: missingSid, version: 4, createdAt: createdAt + 5000, cwd: dev.wsDir, isSeeded: false },
        inheritedEventCount: 0,
        projections: {
          asOfSeq: 7,
          values: {
            sessionListMetadata: { lastPromptAt: updatedLastPromptAt + 9000, blank: false },
          },
        },
        data: {
          getStates: () => ({
            meta: { sessionListMetadata: { stateVersion: 1, seq: 7 } },
            states: { sessionListMetadata: { lastPromptAt: updatedLastPromptAt + 9000, blank: false } },
          }),
        },
      },
    }

    const fakeCtx = {
      get: (name) => {
        if (name === 'storageDomain') {
          return { get: (dom) => (dom === 'session_projcache' ? { table: (t) => (t === 'sessions' ? fakeTable : null) } : null) }
        }
        if (name === 'sessionQuery') {
          return {
            observeSession: async (sid, opts) => {
              assert.equal(opts?.projectionMode, 'all')
              const entry = obsBySid[sid]
              if (!entry) throw new Error('not found')
              return {
                ...entry,
                [Symbol.dispose]: () => { disposedCount++ },
              }
            },
          }
        }
        if (name === 'sessionProjections') {
          return { summaryKeys: () => new Set(['sessionListMetadata', 'title']) }
        }
        return null
      },
      emit: (event, ...args) => { emittedEvents.push({ event, args }) },
    }

    // 1) Overwrite existing session -> must invalidate old cache first, rebuild new cache, and emit live events
    const relPath = `sessions/${encWs}/${staleSid}/session.v4.jsonl.zstd`
    const writeRes = await applyRemoteWrite(env, fakeCtx, {}, relPath, Buffer.from('updated-from-home'), { trashRoot: null })
    assert.equal(writeRes.applied, true)
    assert.ok(deletedKeys.includes(staleSid), 'Must delete stale in-memory projcache before rebuilding')
    assert.equal(disposedCount, 1, 'Must dispose SessionObservation after reading states')

    const rebuilt = memCache.get(staleSid)
    assert.ok(rebuilt, 'New checkpoint record must be written into storageDomain sessions table')
    assert.equal(rebuilt.identity.formatVersion, 4)
    assert.equal(rebuilt.identity.createdAt, createdAt)
    assert.equal(rebuilt.rows.sessionListMetadata.val.lastPromptAt, updatedLastPromptAt)
    assert.equal(rebuilt.rows.title.val.title, '家里续聊的最新会话')
    assert.equal(rebuilt.rows.ephemeralState, undefined, 'States without stateVersion must not be persisted')

    const addedEvt = emittedEvents.find((e) => e.event === 'api-session/added' && e.args[0]?.sessionId === staleSid)
    const activityEvt = emittedEvents.find((e) => e.event === 'api-session/activity' && e.args[0] === staleSid)
    assert.ok(addedEvt, 'Must emit api-session/added with refreshed summary')
    assert.equal(addedEvt.args[0].updatedAt, updatedLastPromptAt)
    assert.equal(addedEvt.args[0].projections?.values?.internalOnly, undefined, 'Must filter summary projections by summaryKeys()')
    assert.ok(activityEvt, 'Must emit api-session/activity so sidebar re-sorts immediately')
    assert.equal(activityEvt.args[1], updatedLastPromptAt)

    // 2) Backfill missing projection caches on disk
    const rebuiltCount = await backfillMissingProjCaches(env, fakeCtx, { excludeBackgroundSessions: true })
    assert.equal(rebuiltCount, 1)
    assert.equal(memCache.get(missingSid)?.rows?.sessionListMetadata?.val?.lastPromptAt, updatedLastPromptAt + 9000)

    // 3) A test context with no deletion lock or remote tombstone must not
    // delete the session, invalidate its cache, or claim it was removed.
    const delRes = await applyRemoteDelete(env, fakeCtx, {}, relPath, { trashRoot: null })
    assert.equal(delRes.deleted, false)
    assert.equal(delRes.skipped, true)
    assert.equal(memCache.has(staleSid), true)
    assert.equal(emittedEvents.some((e) => e.event === 'api-session/removed' && e.args[0] === staleSid), false)
  } finally {
    await fs.rm(tmp, { recursive: true, force: true })
  }
})

// ---- Test 8: Workspace auto-create, missing-drive guard, reverse attach, bidirectional delete & recreate ----
test('e2e webdav: auto-create missing workspaces, preserve attach order, sync workspace deletions (keeping disk files) & recreate', async () => {
  const tmp = await mkTempDir('ssync-ws-lifecycle-')
  const davRoot = path.join(tmp, 'dav-root')
  await fs.mkdir(davRoot, { recursive: true })
  const davServer = createMockWebDavServer(davRoot)
  const davUrl = await davServer.start()

  try {
    const devA = await setupFakeDevice(tmp, 'lifeA')
    const devB = await setupFakeDevice(tmp, 'lifeB')

    // New workspace folder that initially exists ONLY on Device A (same existing drive under tmp, NOT yet created on B)
    const sharedNewWsDir = path.join(tmp, 'auto-created-workspace-proj')
    await fs.mkdir(sharedNewWsDir, { recursive: true })
    await fs.writeFile(path.join(sharedNewWsDir, 'keep-me.txt'), 'user-file-must-survive-delete')

    // Workspace on a non-existent drive (must NOT be auto-created; must emit warning)
    const missingDriveWs = 'Z:\\NoSuchDrive\\跳过测试'

    const encWsA = encodeSessionCwd(devA.wsDir)
    const encNewWs = encodeSessionCwd(sharedNewWsDir)

    for (const [enc, sid] of [
      [encWsA, 'session-newest'],
      [encWsA, 'session-older'],
      [encNewWs, 'session-in-new-ws'],
    ]) {
      const sdir = path.join(devA.dshHome, 'sessions', enc, sid)
      await fs.mkdir(sdir, { recursive: true })
      await fs.writeFile(path.join(sdir, 'session.v4.jsonl.zstd'), Buffer.from(`log-${sid}`))
    }

    const tCreated = '2026-12-22T10:00:00.000Z'
    await fs.writeFile(
      path.join(devA.dshHome, 'storages', 'workspace.json'),
      JSON.stringify({
        unit: { name: 'workspace', version: 2 },
        global: {
          initialized: true,
          workspaceIds: ['ws-main', 'ws-new', 'ws-z'],
          archivedSessionIds: [],
          pinnedSessionIds: [],
        },
        tables: {
          workspaces: {
            'ws-main': {
              path: devA.wsDir,
              title: 'AI构建',
              sessionIds: ['session-newest', 'session-older'],
              createdAt: tCreated,
            },
            'ws-new': {
              path: sharedNewWsDir,
              title: '新项目',
              sessionIds: ['session-in-new-ws'],
              createdAt: tCreated,
            },
            'ws-z': {
              path: missingDriveWs,
              title: '缺失盘符工作区',
              sessionIds: [],
              createdAt: tCreated,
            },
          },
        },
      }),
    )

    // Helper to create a realistic live workspaceRegistry mock whose attachSession prepends (like real DSH)
    // and whose create() requires the directory to already exist on disk!
    const createLiveWsCtx = (dshHome) => {
      const liveWorkspaces = []
      const deletedCalls = []
      const wsJsonPath = path.join(dshHome, 'storages', 'workspace.json')

      const persist = async () => {
        const tables = {}
        const ids = []
        for (const lw of liveWorkspaces) {
          ids.push(lw.id)
          tables[lw.id] = {
            path: lw.path,
            title: lw.title,
            sessionIds: [...lw.sessionIds],
            createdAt: lw.createdAt,
            updatedAt: lw.updatedAt,
          }
        }
        await fs.writeFile(
          wsJsonPath,
          JSON.stringify({
            unit: { name: 'workspace', version: 2 },
            global: {
              initialized: true,
              defaultWorkspaceId: null,
              workspaceIds: ids,
              archivedSessionIds: [],
              pinnedSessionIds: [],
            },
            tables: { workspaces: tables },
          }),
        )
      }

      const wsReg = {
        list: () => liveWorkspaces,
        create: async (dirPath, title) => {
          assert.equal(fsSync.existsSync(dirPath), true, `Directory must exist before wsReg.create(${dirPath})`)
          const nowIso = new Date().toISOString()
          const lw = {
            id: `ws-live-${liveWorkspaces.length + 1}`,
            path: dirPath,
            title: title || path.basename(dirPath),
            sessionIds: [],
            createdAt: nowIso,
            updatedAt: nowIso,
            setTitle: async (t) => {
              lw.title = t
              await persist()
            },
            attachSession: async (sid) => {
              // Real DSH prepends to the front!
              lw.sessionIds = [sid, ...lw.sessionIds.filter((x) => x !== sid)]
              await persist()
            },
          }
          liveWorkspaces.push(lw)
          await persist()
          return lw
        },
        delete: async (id) => {
          const idx = liveWorkspaces.findIndex((w) => w.id === id)
          if (idx < 0) return false
          deletedCalls.push(liveWorkspaces[idx].path)
          liveWorkspaces.splice(idx, 1)
          await persist()
          return true
        },
      }
      return {
        liveWorkspaces,
        deletedCalls,
        persist,
        ctx: { get: (name) => (name === 'workspaceRegistry' ? wsReg : null) },
      }
    }

    // Remove sharedNewWsDir temporarily? No — simulate B not having its own directory by mapping portable path to a brand new B-only path!
    // Actually, put sharedNewWsDir inside devA's userHome so toPortablePath turns it into ${USER_HOME}/auto-created-workspace-proj,
    // which expands on Device B to devB.userHome/auto-created-workspace-proj (which does NOT exist on B yet!)
    const portableNewWsA = path.join(devA.userHome, 'auto-created-proj')
    const portableNewWsB = path.join(devB.userHome, 'auto-created-proj')
    await fs.mkdir(portableNewWsA, { recursive: true })
    await fs.writeFile(path.join(portableNewWsA, 'a-file.txt'), 'hello')
    const encPortableNewA = encodeSessionCwd(portableNewWsA)
    const sNewDirA = path.join(devA.dshHome, 'sessions', encPortableNewA, 'session-in-portable-new')
    await fs.mkdir(sNewDirA, { recursive: true })
    await fs.writeFile(path.join(sNewDirA, 'session.v4.jsonl.zstd'), Buffer.from('log-portable-new'))

    // Rewrite A's workspace.json to use portableNewWsA
    await fs.writeFile(
      path.join(devA.dshHome, 'storages', 'workspace.json'),
      JSON.stringify({
        unit: { name: 'workspace', version: 2 },
        global: {
          initialized: true,
          workspaceIds: ['ws-main', 'ws-new', 'ws-z'],
          archivedSessionIds: [],
          pinnedSessionIds: [],
        },
        tables: {
          workspaces: {
            'ws-main': {
              path: devA.wsDir,
              title: 'AI构建',
              sessionIds: ['session-newest', 'session-older'],
              createdAt: tCreated,
            },
            'ws-new': {
              path: portableNewWsA,
              title: '自动建目录项目',
              sessionIds: ['session-in-portable-new'],
              createdAt: tCreated,
            },
            'ws-z': {
              path: missingDriveWs,
              title: '缺失盘符工作区',
              sessionIds: [],
              createdAt: tCreated,
            },
          },
        },
      }),
    )

    const liveB = createLiveWsCtx(devB.dshHome)
    const mgrA = createSyncManager({ envOverrides: devA.envOverrides, fallbackSecrets: new Map() })
    const mgrB = createSyncManager({ ctx: liveB.ctx, envOverrides: devB.envOverrides, fallbackSecrets: new Map() })

    const baseCfg = {
      activeBackend: 'webdav',
      webdav: { url: davUrl, remotePath: 'dsh-ws-life', username: 'testuser', concurrency: 2 },
      modules: {
        plugins: false,
        sessions: true,
        workspaces: true,
        skills: false,
        config: false,
        pluginData: false,
        attachments: false,
        secrets: false,
      },
      autoCreateMissingWorkspaces: true,
      syncWorkspaceDeletions: true,
    }
    await mgrA.saveConfig({ ...baseCfg, deviceName: 'HomePC' })
    await mgrA.saveCredentials({ webdavPassword: 'testpass' })
    await mgrB.saveConfig({ ...baseCfg, deviceName: 'WorkPC' })
    await mgrB.saveCredentials({ webdavPassword: 'testpass' })

    // Step 1: Device A pushes initial workspaces
    const rA1 = await mgrA.runSync({ backend: 'webdav', mode: 'incremental' })
    assert.equal(rA1.ok, true)

    // Verify portableNewWsB does NOT exist before B syncs
    assert.equal(fsSync.existsSync(portableNewWsB), false)

    // Step 2: Device B syncs -> must auto-create portableNewWsB directory, register workspace, attach session, preserve order, and skip Z:
    const rB1 = await mgrB.runSync({ backend: 'webdav', mode: 'incremental' })
    assert.equal(rB1.ok, true)
    assert.equal(fsSync.existsSync(portableNewWsB), true, 'Device B must auto-create missing workspace directory')
    assert.ok(liveB.liveWorkspaces.some((w) => w.title === '自动建目录项目'), 'Device B must register auto-created workspace')
    const newWsOnB = liveB.liveWorkspaces.find((w) => w.title === '自动建目录项目')
    assert.ok(newWsOnB.sessionIds.includes('session-in-portable-new'), 'Auto-created workspace must attach its session')

    const mainWsOnB = liveB.liveWorkspaces.find((w) => w.title === 'AI构建')
    assert.deepEqual(
      mainWsOnB.sessionIds,
      ['session-newest', 'session-older'],
      'Reverse attachSession loop must preserve original sessionIds order (not reverse it)',
    )
    assert.ok(
      rB1.warnings.some((w) => w.includes('目标盘符 Z:\\')),
      `Expected missing-drive warning for Z:, got: ${JSON.stringify(rB1.warnings)}`,
    )

    // Put a user file inside portableNewWsB to verify deletion keeps disk files intact!
    const userFileOnB = path.join(portableNewWsB, 'local-doc.txt')
    await fs.writeFile(userFileOnB, 'important-local-work')

    // Step 3: Device A deletes ws-new from workspace.json and syncs -> tombstone must propagate to remote
    await fs.writeFile(
      path.join(devA.dshHome, 'storages', 'workspace.json'),
      JSON.stringify({
        unit: { name: 'workspace', version: 2 },
        global: {
          initialized: true,
          workspaceIds: ['ws-main', 'ws-z'],
          archivedSessionIds: [],
          pinnedSessionIds: [],
        },
        tables: {
          workspaces: {
            'ws-main': {
              path: devA.wsDir,
              title: 'AI构建',
              sessionIds: ['session-newest', 'session-older'],
              createdAt: tCreated,
            },
            'ws-z': {
              path: missingDriveWs,
              title: '缺失盘符工作区',
              sessionIds: [],
              createdAt: tCreated,
            },
          },
        },
      }),
    )
    const rA2 = await mgrA.runSync({ backend: 'webdav', mode: 'incremental' })
    assert.equal(rA2.ok, true)

    const remoteWsAfterDel = JSON.parse(
      await fs.readFile(path.join(davRoot, 'dsh-ws-life', 'files', 'meta', 'workspaces.json'), 'utf8'),
    )
    assert.equal(
      remoteWsAfterDel.workspaces.some((w) => w.title === '自动建目录项目'),
      false,
      'Deleted workspace must be removed from remote workspaces list',
    )
    assert.ok(
      Object.keys(remoteWsAfterDel.deletedWorkspaces || {}).some((k) => k.includes('auto-created-proj')),
      'Remote workspaces.json must carry deletion tombstone',
    )

    // Step 4: Device B syncs -> must remove workspace registration via wsReg.delete() while keeping disk files intact!
    const rB2 = await mgrB.runSync({ backend: 'webdav', mode: 'incremental' })
    assert.equal(rB2.ok, true)
    assert.equal(
      liveB.liveWorkspaces.some((w) => w.title === '自动建目录项目'),
      false,
      'Device B must delete workspace registration when remote tombstone arrives',
    )
    assert.equal(liveB.deletedCalls.length, 1)
    assert.equal(fsSync.existsSync(userFileOnB), true, 'Deleting workspace must preserve local directory and files on disk!')

    // Step 5: Device A re-creates ws-new with a newer createdAt -> tombstone clears and B restores it!
    const recreatedAt = new Date(Date.now() + 5000).toISOString()
    await fs.writeFile(
      path.join(devA.dshHome, 'storages', 'workspace.json'),
      JSON.stringify({
        unit: { name: 'workspace', version: 2 },
        global: {
          initialized: true,
          workspaceIds: ['ws-main', 'ws-new-2', 'ws-z'],
          archivedSessionIds: [],
          pinnedSessionIds: [],
        },
        tables: {
          workspaces: {
            'ws-main': {
              path: devA.wsDir,
              title: 'AI构建',
              sessionIds: ['session-newest', 'session-older'],
              createdAt: tCreated,
            },
            'ws-new-2': {
              path: portableNewWsA,
              title: '自动建目录项目',
              sessionIds: ['session-in-portable-new'],
              createdAt: recreatedAt,
            },
            'ws-z': {
              path: missingDriveWs,
              title: '缺失盘符工作区',
              sessionIds: [],
              createdAt: tCreated,
            },
          },
        },
      }),
    )
    const rA3 = await mgrA.runSync({ backend: 'webdav', mode: 'incremental' })
    assert.equal(rA3.ok, true)
    const rB3 = await mgrB.runSync({ backend: 'webdav', mode: 'incremental' })
    assert.equal(rB3.ok, true)
    assert.ok(
      liveB.liveWorkspaces.some((w) => w.title === '自动建目录项目'),
      'Re-creating a previously deleted workspace must clear tombstone and restore it on Device B',
    )
  } finally {
    await davServer.stop()
    await fs.rm(tmp, { recursive: true, force: true })
  }
})

// ---- Test 9: First-run upgrade safety & tombstone merge edge cases ----
test('collector: upgrade baseline without knownWorkspaces never emits false workspace deletions', async () => {
  const tmp = await mkTempDir('ssync-ws-upgrade-')
  try {
    const dev = await setupFakeDevice(tmp, 'upg')
    const env = detectEnvironment(dev.envOverrides)
    await fs.writeFile(
      path.join(dev.dshHome, 'storages', 'workspace.json'),
      JSON.stringify({
        unit: { name: 'workspace', version: 2 },
        global: { initialized: true, workspaceIds: ['ws-1'], archivedSessionIds: [], pinnedSessionIds: [] },
        tables: {
          workspaces: {
            'ws-1': { path: dev.wsDir, title: 'AI构建', sessionIds: [], createdAt: '2026-12-20T00:00:00.000Z' },
          },
        },
      }),
    )

    // Legacy baseline has meta/workspaces.json entry WITHOUT knownWorkspaces
    const legacyBaseline = {
      schemaVersion: 1,
      entries: {
        'meta/workspaces.json': { localHash: 'old', remoteHash: 'old', syncedAt: Date.now() - 10000 },
      },
    }
    const collected = await collectWorkspacesPayload(env, null, { syncWorkspaceDeletions: true }, { baseline: legacyBaseline })
    assert.equal(Object.keys(collected.deletedWorkspaces || {}).length, 0, 'Legacy baseline must not emit any tombstones')

    // Merging with remote containing an extra workspace must keep the remote workspace alive
    const remotePayload = {
      schemaVersion: 1,
      workspaceIds: ['ws-1', 'ws-extra'],
      archivedSessionIds: [],
      pinnedSessionIds: [],
      workspaces: [
        ...collected.payload.workspaces,
        { id: 'ws-extra', title: '扩大会', portablePath: 'E:/AI/公文输出/扩大会', sessionIds: ['s-1'], createdAtMs: 1766300000000 },
      ],
    }
    const merged = mergeWorkspacesPayloads(collected.payload, remotePayload, {
      reason: 'conflict',
      env,
      syncWorkspaceDeletions: true,
    })
    assert.ok(merged.workspaces.some((w) => w.title === '扩大会'), 'Remote workspace must survive upgrade merge')
    assert.equal(merged.deletedWorkspaces, undefined)

    // And when syncWorkspaceDeletions is disabled, tombstones are ignored during merge
    const mergedNoDel = mergeWorkspacesPayloads(
      collected.payload,
      {
        ...remotePayload,
        deletedWorkspaces: {
          'e:/ai/公文输出/扩大会': {
            id: 'ws-extra',
            portablePath: 'E:/AI/公文输出/扩大会',
            title: '扩大会',
            deletedAtMs: 1766500000000,
            deletedBy: 'HomePC',
          },
        },
      },
      { reason: 'conflict', env, syncWorkspaceDeletions: false },
    )
    assert.ok(mergedNoDel.workspaces.some((w) => w.title === '扩大会'), 'syncWorkspaceDeletions=false must ignore tombstones')
  } finally {
    await fs.rm(tmp, { recursive: true, force: true })
  }
})
