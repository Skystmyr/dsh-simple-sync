import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'

import { createGitAdapter } from '../src/adapters/git.js'

import {
  compressZstdFrameSync,
  isValidZstdHeaderFrame,
  remapSessionEnvironmentInFile,
  scanZstdFrames,
} from '../src/compat/session.js'
import {
  bindWorkspaceIdentity,
  buildEnvironmentIdRemapTable,
  createEmptyIdentityMap,
  loadIdentityMap,
  saveIdentityMap,
} from '../src/modules/identities.js'
import {
  applyWorkspacesModule,
  applyWorkspaceSessionMembership,
  areSplitTwinWorkspaces,
  mergeWorkspacesPayloads,
} from '../src/modules/workspaces.js'
import { detectEnvironment, encodeSessionCwd, toPortablePath } from '../src/paths.js'
import { diagnoseWarnings } from '../src/diagnostics.js'

async function mkTempDir(prefix) {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix))
}

test('multi-frame .v4.jsonl.zstd remap preserves independent header frame, checksums, and untouched frames', async () => {
  const tmp = await mkTempDir('ssync-zstd-frames-')
  try {
    const filePath = path.join(tmp, 'session.v4.jsonl.zstd')
    const headerLine =
      JSON.stringify({
        type: 'session',
        version: 4,
        id: 'session-115f4ee0-6b03-4695-b947-591a94e0dfe3',
        createdAt: 1798425140729,
        cwd: 'E:\\AI\\公文输出\\扩大会',
        isSeeded: false,
      }) + '\n'
    const frame1Text =
      JSON.stringify({
        type: 'user/message',
        seq: 0,
        time: 1798425141000,
        data: { role: 'user', text: 'Keep remote-env-1 untouched in prose' },
      }) + '\n'
    const frame2Text =
      [
        JSON.stringify({
          type: 'environment/change',
          seq: 1,
          time: 1798425142000,
          data: { id: 'remote-env-1' },
        }),
        JSON.stringify({
          type: 'assistant/message',
          seq: 2,
          time: 1798425143000,
          data: { role: 'assistant', text: 'Done' },
        }),
      ].join('\n') + '\n'
    const frame3Text =
      JSON.stringify({
        type: 'session/end-seed',
        seq: 3,
        time: 1798425144000,
        data: {},
      }) + '\n'

    const origFrames = [
      compressZstdFrameSync(Buffer.from(headerLine, 'utf8')),
      compressZstdFrameSync(Buffer.from(frame1Text, 'utf8')),
      compressZstdFrameSync(Buffer.from(frame2Text, 'utf8')),
      compressZstdFrameSync(Buffer.from(frame3Text, 'utf8')),
    ]
    await fs.writeFile(filePath, Buffer.concat(origFrames))

    const res = await remapSessionEnvironmentInFile(
      filePath,
      new Map([['remote-env-1', 'local-env-2']]),
    )
    assert.equal(res.remapped, true)
    assert.equal(res.count, 1)
    assert.deepEqual(res.warnings, [])

    const outBuf = await fs.readFile(filePath)
    const { frames, tornStart } = scanZstdFrames(outBuf)
    assert.equal(tornStart, undefined)
    assert.equal(frames.length, 4, 'must preserve exact multi-frame container structure')

    // Frame 0 (header) must be untouched byte-for-byte and pass DSH single-line header check
    const outFrame0 = outBuf.subarray(frames[0].start, frames[0].end)
    assert.ok(outFrame0.equals(origFrames[0]), 'frame 0 header must remain byte-for-byte intact')
    const decodedHeader = zlib.zstdDecompressSync(outFrame0)
    assert.equal(isValidZstdHeaderFrame(decodedHeader), true)
    assert.equal(decodedHeader.toString('utf8'), headerLine)

    // Untouched frames 1 and 3 must stay byte-for-byte intact
    assert.ok(outBuf.subarray(frames[1].start, frames[1].end).equals(origFrames[1]))
    assert.ok(outBuf.subarray(frames[3].start, frames[3].end).equals(origFrames[3]))

    // Rewritten frame 2 must carry checksum flag and updated environment/change
    const outFrame2 = outBuf.subarray(frames[2].start, frames[2].end)
    const frame2Descriptor = outFrame2.readUInt8(4)
    assert.notEqual(frame2Descriptor & 4, 0, 'rewritten frame must include zstd content checksum')
    const decodedFrame2 = zlib
      .zstdDecompressSync(outFrame2)
      .toString('utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l))
    assert.equal(decodedFrame2.length, 2)
    assert.equal(decodedFrame2[0].type, 'environment/change')
    assert.equal(decodedFrame2[0].data.id, 'local-env-2')
    assert.equal(decodedFrame2[1].data.text, 'Done')
  } finally {
    await fs.rm(tmp, { recursive: true, force: true })
  }
})

test('torn trailing zstd frame is left untouched without corrupting the file', async () => {
  const tmp = await mkTempDir('ssync-zstd-torn-')
  try {
    const filePath = path.join(tmp, 'session.v4.jsonl.zstd')
    const headerFrame = compressZstdFrameSync(
      Buffer.from(JSON.stringify({ type: 'session', version: 4, id: 's-torn' }) + '\n', 'utf8'),
    )
    const eventFrame = compressZstdFrameSync(
      Buffer.from(JSON.stringify({ type: 'environment/change', data: { id: 'env-old' } }) + '\n', 'utf8'),
    )
    const tornBuf = Buffer.concat([headerFrame, eventFrame.subarray(0, Math.floor(eventFrame.length / 2))])
    await fs.writeFile(filePath, tornBuf)

    const res = await remapSessionEnvironmentInFile(filePath, new Map([['env-old', 'env-new']]))
    assert.equal(res.remapped, false)
    assert.equal(res.skippedCompressed, true)
    assert.ok(res.warnings.length > 0)
    assert.ok((await fs.readFile(filePath)).equals(tornBuf))
  } finally {
    await fs.rm(tmp, { recursive: true, force: true })
  }
})

test('split-twin workspaces converge deterministically from 8->4 while keeping true multi-workspaces isolated', async () => {
  const tmp = await mkTempDir('ssync-split-twins-')
  try {
    const dirKB = path.join(tmp, 'KB')
    const dirMeet = path.join(tmp, 'Meet')
    const dirShared = path.join(tmp, 'Shared')
    await fs.mkdir(dirKB, { recursive: true })
    await fs.mkdir(dirMeet, { recursive: true })
    await fs.mkdir(dirShared, { recursive: true })

    const env = detectEnvironment({
      userHome: path.join(tmp, 'user'),
      dshHome: path.join(tmp, 'user', '.dsh'),
      profileDir: path.join(tmp, 'user', '.dsh', 'profiles', 'desktop'),
    })
    await fs.mkdir(path.join(env.dshHome, 'storages'), { recursive: true })

    const pKB = toPortablePath(dirKB, env)
    const pMeet = toPortablePath(dirMeet, env)
    const pShared = toPortablePath(dirShared, env)

    // True distinct same-directory workspaces must NOT be treated as split twins
    assert.equal(
      areSplitTwinWorkspaces(
        { syncId: 'sync-ws-alpha', id: 'ws-a', title: 'Shared', portablePath: pShared, sessionIds: ['s-a1'] },
        { syncId: 'sync-ws-beta', id: 'ws-b', title: 'Shared', portablePath: pShared, sessionIds: ['s-b1'] },
      ),
      false,
    )

    // Remote has split twins (same id for KB; different id + shared sessions & createdAtMs for Meet)
    const remotePayload = {
      schemaVersion: 2,
      workspaces: [
        {
          syncId: 'sync-ws-bc11f10c',
          id: 'ws-kb',
          title: '知识库',
          portablePath: pKB,
          environment: { id: 'env-kb-home', resources: [{ kind: 'dir', portablePath: pKB }] },
          sessionIds: ['s-kb-1', 's-kb-home-only'],
          createdAtMs: 1793761535878,
        },
        {
          syncId: 'sync-ws-f3f3bd62',
          id: 'ws-meet-home',
          title: '扩大会',
          portablePath: pMeet,
          environment: { id: 'env-meet-home', resources: [{ kind: 'dir', portablePath: pMeet }] },
          sessionIds: ['s-meet-shared-1'],
          createdAtMs: 1797959666200,
        },
        {
          syncId: 'sync-ws-5718d318',
          id: 'ws-kb',
          title: '知识库',
          portablePath: pKB,
          environment: { id: 'env-kb-work', resources: [{ kind: 'dir', portablePath: pKB }] },
          sessionIds: ['s-kb-1', 's-kb-work-only'],
          createdAtMs: 1793761535878,
        },
        {
          syncId: 'sync-ws-224ad7a4',
          id: 'ws-meet-work',
          title: '扩大会',
          portablePath: pMeet,
          environment: { id: 'env-meet-work', resources: [{ kind: 'dir', portablePath: pMeet }] },
          sessionIds: ['session-115f4ee0-6b03-4695-b947-591a94e0dfe3', 's-meet-shared-1', 's-deleted-zombie'],
          createdAtMs: 1797959666200,
        },
      ],
      archivedSessionIds: ['s-deleted-zombie', 's-valid-arch'],
      pinnedSessionIds: ['s-deleted-zombie', 's-kb-1'],
    }

    const localPayload = {
      schemaVersion: 2,
      workspaces: [
        {
          syncId: 'sync-ws-5718d318',
          id: 'ws-kb',
          title: '知识库',
          portablePath: pKB,
          environment: { id: 'env-kb-work', resources: [{ kind: 'dir', portablePath: pKB }] },
          sessionIds: ['s-kb-1', 's-kb-work-only'],
          createdAtMs: 1793761535878,
        },
        {
          syncId: 'sync-ws-224ad7a4',
          id: 'ws-meet-work',
          title: '扩大会',
          portablePath: pMeet,
          environment: { id: 'env-meet-work', resources: [{ kind: 'dir', portablePath: pMeet }] },
          sessionIds: ['session-115f4ee0-6b03-4695-b947-591a94e0dfe3', 's-meet-shared-1'],
          createdAtMs: 1797959666200,
        },
      ],
      archivedSessionIds: ['s-valid-arch'],
      pinnedSessionIds: [],
    }

    const deletedSet = new Set(['s-deleted-zombie'])
    const mergedConflict = mergeWorkspacesPayloads(localPayload, remotePayload, {
      reason: 'conflict-merge',
      localMtimeMs: 1000,
      remoteMtimeMs: 2000,
      env,
      deletedSessionIds: deletedSet,
    })
    assert.equal(mergedConflict.workspaces.length, 2, '4 split entries must converge to 2 logical workspaces')

    const kbMerged = mergedConflict.workspaces.find((w) => w.title === '知识库')
    const meetMerged = mergedConflict.workspaces.find((w) => w.title === '扩大会')
    assert.equal(kbMerged.syncId, 'sync-ws-5718d318')
    assert.deepEqual(kbMerged.syncIdAliases, ['sync-ws-bc11f10c'])
    assert.ok(kbMerged.sessionIds.includes('s-kb-home-only'))
    assert.ok(kbMerged.sessionIds.includes('s-kb-work-only'))

    assert.equal(meetMerged.syncId, 'sync-ws-224ad7a4')
    assert.deepEqual(meetMerged.syncIdAliases, ['sync-ws-f3f3bd62'])
    assert.ok(meetMerged.sessionIds.includes('session-115f4ee0-6b03-4695-b947-591a94e0dfe3'))
    assert.equal(meetMerged.sessionIds.includes('s-deleted-zombie'), false, 'confirmed deleted session must be pruned')
    assert.equal(mergedConflict.archivedSessionIds.includes('s-deleted-zombie'), false)
    assert.equal(mergedConflict.pinnedSessionIds.includes('s-deleted-zombie'), false)

    // local-modified direction must converge identically
    const mergedLocalEdit = mergeWorkspacesPayloads(localPayload, remotePayload, {
      reason: 'local-modified',
      localMtimeMs: 2000,
      remoteMtimeMs: 1000,
      env,
      deletedSessionIds: deletedSet,
    })
    assert.equal(mergedLocalEdit.workspaces.length, 2)
    assert.equal(mergedLocalEdit.workspaces.find((w) => w.title === '扩大会').syncId, 'sync-ws-224ad7a4')

    // Apply unmerged 4-entry remote payload directly onto Home PC (which currently holds alias syncIds)
    const homeIdentityMap = createEmptyIdentityMap()
    bindWorkspaceIdentity(homeIdentityMap, {
      syncId: 'sync-ws-bc11f10c',
      localWorkspaceId: 'ws-kb',
      localEnvironmentId: 'env-kb-home',
      mainPath: dirKB,
    })
    bindWorkspaceIdentity(homeIdentityMap, {
      syncId: 'sync-ws-f3f3bd62',
      localWorkspaceId: 'ws-meet-home',
      localEnvironmentId: 'env-meet-home',
      mainPath: dirMeet,
    })
    await saveIdentityMap(env, homeIdentityMap)

    const wsRecords = new Map([
      ['ws-kb', { id: 'ws-kb', title: '知识库', defaultEnvironmentId: 'env-kb-home', sessionIds: ['s-kb-1', 's-kb-home-only'], createdAt: new Date(1793761535878).toISOString() }],
      ['ws-meet-home', { id: 'ws-meet-home', title: '扩大会', defaultEnvironmentId: 'env-meet-home', sessionIds: ['s-meet-shared-1'], createdAt: new Date(1797959666200).toISOString() }],
    ])
    const envRecords = new Map([
      ['env-kb-home', { id: 'env-kb-home', resources: [{ kind: 'dir', path: dirKB }] }],
      ['env-meet-home', { id: 'env-meet-home', resources: [{ kind: 'dir', path: dirMeet }] }],
    ])
    const makeEntity = (r) => ({
      id: r.id,
      get title() { return r.title },
      get defaultEnvironmentId() { return r.defaultEnvironmentId },
      get sessionIds() { return [...r.sessionIds] },
      get createdAt() { return r.createdAt },
      async attachSession(sid) {
        if (!r.sessionIds.includes(sid)) r.sessionIds.unshift(sid)
      },
    })
    const wsReg = {
      environments: {
        get: (id) => envRecords.get(id),
        mainDirectory: (id) => envRecords.get(id)?.resources?.[0]?.path || '',
        setResources: async () => {},
      },
      list: () => [...wsRecords.values()].map(makeEntity),
      create: async (p) => {
        for (const r of wsRecords.values()) {
          if (envRecords.get(r.defaultEnvironmentId)?.resources?.[0]?.path.toLowerCase() === p.toLowerCase()) {
            return makeEntity(r)
          }
        }
        throw new Error('unexpected create')
      },
      archiveSession: async () => {},
      pinSession: async () => {},
      unarchiveSession: async () => {},
      unpinSession: async () => {},
    }
    const ctx = { get: (k) => (k === 'workspaceRegistry' ? wsReg : null) }

    const applyRes = await applyWorkspacesModule(
      env,
      ctx,
      { autoCreateMissingWorkspaces: true, syncWorkspaceDeletions: true },
      Buffer.from(JSON.stringify(remotePayload), 'utf8'),
      { deferSessionMembership: false, deletedSessionIds: deletedSet },
    )
    assert.equal(applyRes.applied, true)
    assert.equal(
      applyRes.warnings.some((w) => w.includes('同目录多工作区冲突')),
      false,
      `split twins must converge without same-dir conflict warning, got: ${JSON.stringify(applyRes.warnings)}`,
    )
    assert.ok(
      wsRecords.get('ws-meet-home').sessionIds.includes('session-115f4ee0-6b03-4695-b947-591a94e0dfe3'),
      'target session from twin must be attached to home workspace',
    )
    assert.equal(
      wsRecords.get('ws-meet-home').sessionIds.includes('s-deleted-zombie'),
      false,
      'confirmed deleted session must not be attached',
    )

    const savedIdMap = await loadIdentityMap(env)
    assert.deepEqual(Object.keys(savedIdMap.workspaces).sort(), ['sync-ws-224ad7a4', 'sync-ws-5718d318'])
    const envRemap = buildEnvironmentIdRemapTable(savedIdMap)
    assert.equal(envRemap.get('env-kb-work'), 'env-kb-home', 'absorbed twin envId must map to local envId')
    assert.equal(envRemap.get('env-meet-work'), 'env-meet-home', 'absorbed twin envId must map to local envId')
  } finally {
    await fs.rm(tmp, { recursive: true, force: true })
  }
})

test('holds no such session regex filters missing deleted sessions while exposing on-disk corruption', async () => {
  const tmp = await mkTempDir('ssync-holds-regex-')
  try {
    const wsDir = path.join(tmp, 'Proj')
    await fs.mkdir(wsDir, { recursive: true })
    const env = detectEnvironment({
      userHome: path.join(tmp, 'user'),
      dshHome: path.join(tmp, 'user', '.dsh'),
      profileDir: path.join(tmp, 'user', '.dsh', 'profiles', 'desktop'),
    })
    const enc = encodeSessionCwd(wsDir)
    const corruptDir = path.join(env.dshHome, 'sessions', enc, 'session-corrupt-on-disk')
    await fs.mkdir(corruptDir, { recursive: true })
    await fs.writeFile(path.join(corruptDir, 'session.v4.jsonl.zstd'), Buffer.from('corrupt'))

    const fallbackCorruptDir = path.join(env.dshHome, 'sessions', enc, 'session-fallback-corrupt')
    await fs.mkdir(fallbackCorruptDir, { recursive: true })
    await fs.writeFile(path.join(fallbackCorruptDir, 'session.v4.jsonl.zstd'), Buffer.from('corrupt'))

    const liveWs = {
      id: 'ws-1',
      title: 'Proj',
      path: wsDir,
      defaultEnvironmentId: 'env-1',
      sessionIds: [],
      async attachSession(sid) {
        throw new Error(`cannot validate session '${sid}': session persistence holds no such session`)
      },
    }
    const wsReg = {
      environments: {
        get: () => ({ id: 'env-1', resources: [{ kind: 'dir', path: wsDir }] }),
        mainDirectory: () => wsDir,
      },
      list: () => [liveWs],
      archiveSession: async (sid) => {
        throw new Error(`cannot archive session '${sid}': session persistence holds no such session`)
      },
      pinSession: async (sid) => {
        throw new Error(`cannot pin session '${sid}': session persistence holds no such session`)
      },
    }
    const ctx = { get: (k) => (k === 'workspaceRegistry' ? wsReg : null) }

    const warnings = []
    await applyWorkspaceSessionMembership(
      env,
      ctx,
      { excludeBackgroundSessions: true },
      {
        mappedWorkspaceSessions: [
          {
            wsId: 'ws-1',
            sessionIds: ['session-gone-absent', 'session-corrupt-on-disk', 'session-tombstoned'],
          },
        ],
        remoteArchived: ['session-gone-absent'],
        remotePinned: ['session-gone-absent'],
      },
      [
        { sessionId: 'session-fallback-corrupt', localEncodedWs: enc },
      ],
      warnings,
      { deletedSessionIds: new Set(['session-tombstoned']) },
    )

    assert.equal(
      warnings.some((w) => w.includes('session-gone-absent')),
      false,
      `plural "holds no such session" for absent session must be silenced, got: ${JSON.stringify(warnings)}`,
    )
    assert.equal(
      warnings.some((w) => w.includes('session-tombstoned')),
      false,
      'confirmed deleted session must be skipped silently',
    )
    assert.ok(
      warnings.some((w) => w.includes('session-corrupt-on-disk') && w.includes('绑定会话')),
      `on-disk unreadable session must still warn, got: ${JSON.stringify(warnings)}`,
    )
    assert.ok(
      warnings.some((w) => w.includes('session-fallback-corrupt') && w.includes('自动归组会话')),
      `fallback auto-grouping failure for on-disk session must warn instead of failing silently, got: ${JSON.stringify(warnings)}`,
    )

    const diag = diagnoseWarnings([
      "绑定会话 session-x 到工作区失败: cannot validate session 'session-x': session persistence holds no such session",
    ])
    assert.ok(diag.some((i) => i.code === 'archive-missing-session'))
  } finally {
    await fs.rm(tmp, { recursive: true, force: true })
  }
})

test('git adapter cleans stale tmp_pack files and reports explicit GIT_TIMEOUT when fetch exceeds transferTimeoutMs', async () => {
  const tmp = await mkTempDir('ssync-git-timeout-')
  const bareDir = path.join(tmp, 'remote.git')
  const mirrorDir = path.join(tmp, 'mirror')
  const seedDir = path.join(tmp, 'seed')
  let server = null
  const openSockets = new Set()

  try {
    // 1) Normal local bare repo push + stale tmp_pack cleanup on fetch
    await fs.mkdir(bareDir, { recursive: true })
    execFileSync('git', ['init', '--bare', bareDir], { stdio: 'ignore' })

    await fs.mkdir(seedDir, { recursive: true })
    execFileSync('git', ['init', '-b', 'main'], { cwd: seedDir, stdio: 'ignore' })
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: seedDir, stdio: 'ignore' })
    execFileSync('git', ['config', 'user.email', 'test@local'], { cwd: seedDir, stdio: 'ignore' })
    await fs.writeFile(path.join(seedDir, 'hello.txt'), 'world\n', 'utf8')
    execFileSync('git', ['add', '-A'], { cwd: seedDir, stdio: 'ignore' })
    execFileSync('git', ['commit', '-m', 'init'], { cwd: seedDir, stdio: 'ignore' })
    execFileSync('git', ['remote', 'add', 'origin', bareDir], { cwd: seedDir, stdio: 'ignore' })
    execFileSync('git', ['push', '-u', 'origin', 'main'], { cwd: seedDir, stdio: 'ignore' })

    const localAdapter = createGitAdapter(
      { repoUrl: bareDir, branch: 'main', proxy: { mode: 'direct' } },
      {},
      { mirrorDir, deviceName: 'Skysyr' },
    )
    await localAdapter.prepareSession()

    // Plant a leftover tmp_pack_* file to verify prepareSession cleans it before fetch
    const packDir = path.join(mirrorDir, '.git', 'objects', 'pack')
    await fs.mkdir(packDir, { recursive: true })
    const stalePack = path.join(packDir, 'tmp_pack_stale123')
    await fs.writeFile(stalePack, Buffer.from('stale-pack-bytes'))
    await localAdapter.prepareSession()
    await assert.rejects(() => fs.stat(stalePack), { code: 'ENOENT' })

    // 2) Simulated stalled HTTP fetch must trigger explicit GIT_TIMEOUT and match diagnostics
    const pktLine = (s) => `${(s.length + 4).toString(16).padStart(4, '0')}${s}`
    let reqCount = 0
    server = http.createServer((req, res) => {
      reqCount++
      if (reqCount === 1) {
        // Respond cleanly to ls-remote so prepareSession enters git fetch
        const body =
          pktLine('# service=git-upload-pack\n') +
          '0000' +
          pktLine('1111111111111111111111111111111111111111 refs/heads/main\0multi_ack\n') +
          '0000'
        res.writeHead(200, { 'Content-Type': 'application/x-git-upload-pack-advertisement' })
        res.end(body)
        return
      }
      // Stall on the subsequent fetch request until killed by transferTimeoutMs
      res.writeHead(200, { 'Content-Type': 'application/x-git-upload-pack-advertisement' })
    })
    server.on('connection', (sock) => {
      openSockets.add(sock)
      sock.on('close', () => openSockets.delete(sock))
    })
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address()

    const slowMirror = path.join(tmp, 'slow-mirror')
    const timeoutAdapter = createGitAdapter(
      {
        repoUrl: `http://127.0.0.1:${port}/repo.git`,
        branch: 'main',
        proxy: { mode: 'direct' },
        transferTimeoutMs: 400,
      },
      {},
      { mirrorDir: slowMirror, deviceName: 'Skysyr' },
    )

    await assert.rejects(
      () => timeoutAdapter.prepareSession(),
      (err) => {
        assert.equal(err.code, 'GIT_TIMEOUT')
        assert.equal(err.timedOut, true)
        assert.match(err.message, /git fetch failed: timed out after/i)
        const diag = diagnoseWarnings([], { error: err.message })
        assert.ok(diag.some((d) => d.code === 'network-timeout'))
        return true
      },
    )
  } finally {
    for (const sock of openSockets) sock.destroy()
    if (server) await new Promise((resolve) => server.close(resolve))
    await fs.rm(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})
