import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

import { encodeSessionCwd, toPortablePath, fromPortablePath, autoMapWorkspacePath, detectEnvironment } from '../src/paths.js'
import { encryptPayload, decryptPayload } from '../src/modules/crypto.js'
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
