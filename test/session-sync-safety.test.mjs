import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { buildSessionDeletionPolicy, reconcileDeletedSessionReferences } from '../src/compat/session-sync.js'
import { applyRemoteDelete } from '../src/modules/collector.js'
import { runSyncEngine } from '../src/engine.js'
import { createSyncManager } from '../src/manager.js'
import { saveBufferToTrash, sha256Buffer } from '../src/utils.js'

const now = Date.now()
const logPath = (id, project = 'project') => `sessions/${project}/${id}/session.v4.jsonl`
const tomb = { deleted: true, deletedAtMs: now }
const alive = { deleted: false }

function policy(remote, plan, paths = []) {
  return buildSessionDeletionPolicy(remote, plan, new Map(paths.map((p) => [p, {}])), now)
}

test('session tombstones cannot remove another live path, a pending write, or a local-only generation', () => {
  const old = logPath('session-a', 'old')
  const alternate = logPath('session-a', 'new')
  const del = { type: 'delete-local', relPath: old }
  assert.equal(policy({ [old]: tomb }, [del], [old]).deletedSessionIds.has('session-a'), true)
  assert.equal(policy({ [old]: tomb, [alternate]: alive }, [del], [old]).deletedSessionIds.has('session-a'), false)
  assert.equal(policy({ [old]: tomb }, [del, { type: 'download', relPath: alternate }], [old]).deletedSessionIds.has('session-a'), false)
  assert.equal(policy({ [old]: tomb }, [del], [old, alternate]).deletedSessionIds.has('session-a'), false)
  assert.equal(policy({ [old]: { deleted: true, deletedAtMs: now - 61 * 86400_000 } }, [del], [old]).deletedSessionIds.has('session-a'), false)
  assert.equal(policy({}, [del], [old]).deletedSessionIds.has('session-a'), false)
})

async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-session-sync-'))
  const env = { dshHome: root, trashDir: path.join(root, 'trash') }
  const id = 'session-test'
  const rel = logPath(id)
  const file = path.join(root, 'sessions', 'project', id, 'session.v4.jsonl')
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(file, 'original session log\n')
  const record = { sessionIds: [id, 'session-valid'] }
  const archived = new Set([id])
  const pinned = new Set([id])
  const events = []
  const active = new Set()
  let reserved = false
  let releaseCount = 0
  const ws = {
    id: 'workspace-1', title: 'test',
    get sessionIds() { return [...record.sessionIds] },
    async detachSession(sid) { record.sessionIds = record.sessionIds.filter((x) => x !== sid) },
  }
  const services = {
    sessions: { get: (sid) => active.has(sid) ? { id: sid } : undefined },
    workspaceRegistry: {
      list: () => [ws],
      deleteSession: async () => { throw new Error('overridden registry delete must not run') },
      async unarchiveSession(sid) { archived.delete(sid) },
      async unpinSession(sid) { pinned.delete(sid) },
    },
    sessionPersistence: {
      persistenceId: '["jsonl","test"]',
      capabilities: () => ({ delete: true }),
      async stat(sid) {
        if (sid !== id) return undefined
        try { await fs.stat(file); return { header: { id }, location: { kind: 'jsonl', path: file } } }
        catch (err) { if (err.code === 'ENOENT') return undefined; throw err }
      },
      async reserveDeletion(sid) {
        assert.equal(sid, id)
        if (reserved) throw new Error('already reserved')
        reserved = true
        return {
          async delete() { await fs.rm(path.dirname(file), { recursive: true }) },
          async release() { reserved = false; releaseCount++ },
        }
      },
    },
    storageDomain: { get: (name) => name === 'workspace' ? { table: () => ({ get: () => record }) } : null },
  }
  const ctx = { get: (name) => services[name], emit: (...args) => events.push(args) }
  return { root, env, id, rel, file, record, archived, pinned, events, active, services, ctx, get releaseCount() { return releaseCount } }
}

test('confirmed remote deletion locks and backs up exactly one session, then removes its references', async () => {
  const f = await fixture()
  try {
    const p = policy({ [f.rel]: tomb }, [{ type: 'delete-local', relPath: f.rel }], [f.rel])
    const res = await applyRemoteDelete(f.env, f.ctx, {}, f.rel, { sessionDeletionPolicy: p })
    assert.equal(res.deleted, true)
    assert.equal(f.releaseCount, 1)
    await assert.rejects(fs.stat(f.file), { code: 'ENOENT' })
    const trash = JSON.parse(await fs.readFile(path.join(f.env.trashDir, 'index.json'), 'utf8'))
    assert.equal(await fs.readFile(trash.entries[0].blobPath, 'utf8'), 'original session log\n')
    const cleaned = await reconcileDeletedSessionReferences(f.env, f.ctx, p)
    assert.deepEqual(cleaned.warnings, [])
    assert.deepEqual(f.record.sessionIds, ['session-valid'])
    assert.equal(f.archived.has(f.id), false)
    assert.equal(f.pinned.has(f.id), false)
    assert.ok(f.events.some(([event, id]) => event === 'api-session/removed' && id === f.id))
  } finally { await fs.rm(f.root, { recursive: true, force: true }) }
})

test('incremental sync propagates a tombstone and retains the baseline when a lock refuses deletion', async () => {
  const f = await fixture()
  try {
    const bytes = await fs.readFile(f.file)
    const hash = sha256Buffer(bytes)
    const localItems = new Map([[f.rel, { size: bytes.length, mtimeMs: now, sha256: hash, readBuffer: async () => bytes }]])
    const baseline = { entries: { [f.rel]: { localHash: hash, remoteHash: hash } } }
    const adapter = {
      async prepareSession() {}, async readMarker() { return { schemaVersion: 1 } },
      async readManifest() { return { files: { [f.rel]: { ...tomb, mtimeMs: now } } } },
      async writeManifest() {}, async flushCommit() {},
    }
    let captured
    const execute = () => runSyncEngine({
      adapter, localItems, baseline,
      applyLocalDelete: (rel, { sessionDeletionPolicy }) => applyRemoteDelete(f.env, f.ctx, {}, rel, { sessionDeletionPolicy }),
      postSync: ({ sessionDeletionPolicy }) => { captured = sessionDeletionPolicy },
    })
    const original = f.services.sessionPersistence.reserveDeletion
    f.services.sessionPersistence.reserveDeletion = async () => { throw new Error('locked by another process') }
    const locked = await execute()
    assert.equal(locked.stats.skipped, 1)
    assert.ok(locked.baseline.entries[f.rel], 'a skipped deletion must remain retryable')
    assert.equal(await fs.readFile(f.file, 'utf8'), 'original session log\n')
    f.services.sessionPersistence.reserveDeletion = original
    const done = await execute()
    assert.equal(done.ok, true)
    assert.equal(done.stats.deletedLocal, 1)
    assert.equal(done.baseline.entries[f.rel], undefined)
    await reconcileDeletedSessionReferences(f.env, f.ctx, captured)
    assert.deepEqual(f.record.sessionIds, ['session-valid'])
  } finally { await fs.rm(f.root, { recursive: true, force: true }) }
})

test('active sessions, retained remote copies and unknown files remain untouched', async () => {
  const f = await fixture()
  try {
    const p = policy({ [f.rel]: tomb }, [{ type: 'delete-local', relPath: f.rel }], [f.rel])
    f.active.add(f.id)
    assert.equal((await applyRemoteDelete(f.env, f.ctx, {}, f.rel, { sessionDeletionPolicy: p })).skipped, true)
    f.active.clear()
    const other = logPath(f.id, 'elsewhere')
    const livePolicy = policy({ [f.rel]: tomb, [other]: alive }, [{ type: 'delete-local', relPath: f.rel }], [f.rel])
    assert.equal((await applyRemoteDelete(f.env, f.ctx, {}, f.rel, { sessionDeletionPolicy: livePolicy })).skipped, true)
    await fs.writeFile(path.join(path.dirname(f.file), 'other-data'), 'retain')
    assert.equal((await applyRemoteDelete(f.env, f.ctx, {}, f.rel, { sessionDeletionPolicy: p })).skipped, true)
    assert.equal(await fs.readFile(f.file, 'utf8'), 'original session log\n')
    assert.equal(await fs.readFile(path.join(path.dirname(f.file), 'other-data'), 'utf8'), 'retain')
  } finally { await fs.rm(f.root, { recursive: true, force: true }) }
})

test('a remotely deleted subagent waits until its creator is also absent', async () => {
  const f = await fixture()
  try {
    const parent = 'session-parent'
    const parentFile = path.join(f.root, 'sessions', 'project', parent, 'session.v4.jsonl')
    await fs.mkdir(path.dirname(parentFile), { recursive: true })
    await fs.writeFile(parentFile, 'creator')
    const originalStat = f.services.sessionPersistence.stat
    f.services.sessionPersistence.stat = async (sid) => {
      if (sid === parent) {
        try { await fs.stat(parentFile); return { header: { id: parent } } }
        catch (error) { if (error.code === 'ENOENT') return undefined; throw error }
      }
      const snapshot = await originalStat(sid)
      if (snapshot && sid === f.id) snapshot.header = { id: f.id, origin: 'subagent', parentSession: parent }
      return snapshot
    }
    const p = policy({ [f.rel]: tomb }, [{ type: 'delete-local', relPath: f.rel }], [f.rel])
    const blocked = await applyRemoteDelete(f.env, f.ctx, {}, f.rel, { sessionDeletionPolicy: p })
    assert.equal(blocked.skipped, true)
    assert.equal(await fs.readFile(parentFile, 'utf8'), 'creator')
    assert.equal(await fs.readFile(f.file, 'utf8'), 'original session log\n')
    await fs.rm(path.dirname(parentFile), { recursive: true })
    const done = await applyRemoteDelete(f.env, f.ctx, {}, f.rel, { sessionDeletionPolicy: p })
    assert.equal(done.deleted, true)
  } finally { await fs.rm(f.root, { recursive: true, force: true }) }
})

test('historical references are retained when a log exists, a session is active, or another hidden member is uncertain', async () => {
  const f = await fixture()
  try {
    const p = policy({ [f.rel]: tomb }, [], [])
    await reconcileDeletedSessionReferences(f.env, f.ctx, p)
    assert.ok(f.record.sessionIds.includes(f.id))
    await fs.rm(path.dirname(f.file), { recursive: true })
    f.active.add(f.id)
    await reconcileDeletedSessionReferences(f.env, f.ctx, p)
    assert.ok(f.record.sessionIds.includes(f.id))
    f.active.clear()
    f.record.sessionIds.push('session-unknown')
    Object.defineProperty(f.services.workspaceRegistry.list()[0], 'sessionIds', {
      configurable: true, get: () => f.record.sessionIds.filter((id) => id !== 'session-unknown'),
    })
    const result = await reconcileDeletedSessionReferences(f.env, f.ctx, p)
    assert.ok(f.record.sessionIds.includes(f.id))
    assert.ok(f.record.sessionIds.includes('session-unknown'))
    assert.ok(result.warnings.some((w) => w.includes('未能确认')))
  } finally { await fs.rm(f.root, { recursive: true, force: true }) }
})

test('concurrent backups preserve every index record', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-trash-race-'))
  try {
    await Promise.all(Array.from({ length: 24 }, (_, i) => saveBufferToTrash(root, `sessions/p/s${i}/log`, Buffer.from(String(i)), 'deleted')))
    const data = JSON.parse(await fs.readFile(path.join(root, 'index.json'), 'utf8'))
    assert.equal(data.entries.length, 24)
    assert.equal(new Set(data.entries.map((e) => e.relPath)).size, 24)
  } finally { await fs.rm(root, { recursive: true, force: true }) }
})

test('host refresh revision advances after a real attempt and rejects concurrent attempts', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-refresh-host-'))
  try {
    const manager = createSyncManager({ envOverrides: {
      userHome: root, dshHome: path.join(root, '.dsh'), profileDir: path.join(root, 'profile'),
    } })
    await manager.saveConfig({ activeBackend: 'git', git: { repoUrl: '' } })
    const initial = manager.getRefreshState()
    const [first, second] = await Promise.all([manager.runSync(), manager.runSync()])
    assert.equal(first.ok, false) // No repository configured: no network is accessed.
    assert.equal(second.busy, true)
    assert.deepEqual(manager.getRefreshState(), { instanceId: initial.instanceId, revision: 1, running: false })
    await manager.runSync({ dryRun: true })
    assert.equal(manager.getRefreshState().revision, 1)
  } finally { await fs.rm(root, { recursive: true, force: true }) }
})
