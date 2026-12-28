import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { deleteSessionCompat, detectSessionPersistenceBackend } from '../src/compat/session.js'

async function fixture(t, sessionId = 'session-root') {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-session-delete-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const env = { dshHome: path.join(root, 'dsh') }
  const sessionDir = path.join(env.dshHome, 'sessions', 'workspace', sessionId)
  const target = path.join(sessionDir, 'session.v4.jsonl')
  const trashRoot = path.join(root, 'trash')
  const relPath = `sessions/workspace/${sessionId}/session.v4.jsonl`
  await fs.mkdir(sessionDir, { recursive: true })
  await fs.writeFile(target, 'original session data\n')
  return { root, env, sessionId, sessionDir, target, trashRoot, relPath }
}

function context(services = {}) {
  return { get: (name) => services[name] || null }
}

function persistenceFor(f, options = {}) {
  const calls = { reserve: [], delete: 0, release: 0, held: false }
  const persistence = {
    persistenceId: JSON.stringify(['jsonl', f.env.dshHome]),
    capabilities() {
      assert.equal(this, persistence, 'capability method retains its receiver')
      return { delete: true }
    },
    async stat(id) {
      if (options.stat) return options.stat(id, calls)
      return { header: { id }, location: { kind: 'jsonl', path: f.target } }
    },
    async reserveDeletion(id) {
      calls.reserve.push(id)
      if (options.reserveError) throw options.reserveError
      calls.held = true
      return {
        async delete() {
          calls.delete++
          assert.equal(calls.held, true, 'reservation must cover deletion')
          if (options.deleteError) throw options.deleteError
          if (options.onDelete) await options.onDelete(calls)
          if (!options.keepFile) await fs.rm(f.sessionDir, { recursive: true })
        },
        async release() {
          calls.release++
          calls.held = false
        },
      }
    },
  }
  if (options.legacyCapabilities) persistence.capabilities = { delete: true }
  return { persistence, calls }
}

const guarded = async ({ performDelete }) => await performDelete()

test('reads capabilities from the current method and legacy object, and fails closed', () => {
  const current = { persistenceId: '["jsonl","test"]', capabilities() { return { delete: true } } }
  const legacy = { persistenceId: '["jsonl","test"]', capabilities: { delete: true } }
  const disabled = { persistenceId: '["jsonl","test"]', capabilities: () => ({ delete: false }) }
  const broken = { persistenceId: '["jsonl","test"]', capabilities() { throw new Error('unavailable') } }
  assert.equal(detectSessionPersistenceBackend({}, context({ sessionPersistence: current })).supportsDelete, true)
  assert.equal(detectSessionPersistenceBackend({}, context({ sessionPersistence: legacy })).supportsDelete, true)
  assert.equal(detectSessionPersistenceBackend({}, context({ sessionPersistence: disabled })).supportsDelete, false)
  assert.equal(detectSessionPersistenceBackend({}, context({ sessionPersistence: broken })).supportsDelete, false)
})

test('single-session reservation protects the backup and never calls an overridden registry', async (t) => {
  const f = await fixture(t)
  const child = path.join(f.env.dshHome, 'sessions', 'workspace', 'session-child', 'session.v4.jsonl')
  await fs.mkdir(path.dirname(child), { recursive: true })
  await fs.writeFile(child, 'remote-retained child')
  await fs.writeFile(path.join(f.sessionDir, 'session.lock'), '')
  let registryCalls = 0
  const registry = { async deleteSession() { registryCalls++; throw new Error('unsafe override') } }
  const { persistence, calls } = persistenceFor(f, {
    async onDelete(state) {
      assert.equal(state.held, true, 'reservation must cover backup')
      const index = JSON.parse(await fs.readFile(path.join(f.trashRoot, 'index.json'), 'utf8'))
      const saved = index.entries.find((entry) => entry.relPath === f.relPath)
      assert.ok(saved, 'backup must be indexed before deletion')
      assert.equal(await fs.readFile(saved.blobPath, 'utf8'), 'original session data\n')
    },
  })
  const cache = []
  const result = await deleteSessionCompat(f.env, context({
    workspaceRegistry: registry,
    sessionPersistence: persistence,
  }), f.sessionId, f.target, {
    trashRoot: f.trashRoot,
    relPath: f.relPath,
    deleteProjCache: async (id) => cache.push(id),
    async validateDelete(input) {
      assert.equal(input.workspaceRegistry, registry)
      assert.equal(input.persistence, persistence)
      assert.equal(input.sessionId, f.sessionId)
      assert.equal(input.targetAbsPath, f.target)
      return await input.performDelete()
    },
    async validateReserved(input) {
      assert.equal(calls.held, true)
      assert.equal(input.sessionId, f.sessionId)
      assert.equal(input.targetAbsPath, f.target)
      assert.equal(input.persistence, persistence)
      const index = JSON.parse(await fs.readFile(path.join(f.trashRoot, 'index.json'), 'utf8'))
      assert.equal(index.entries[0].relPath, f.relPath)
      return true
    },
  })
  assert.equal(result.deleted, true)
  assert.equal(result.method, 'sessionPersistence.reserveDeletion')
  assert.deepEqual(calls.reserve, [f.sessionId])
  assert.equal(calls.delete, 1)
  assert.equal(calls.release, 1)
  assert.equal(registryCalls, 0)
  assert.deepEqual(cache, [f.sessionId])
  await assert.rejects(fs.stat(f.target), { code: 'ENOENT' })
  assert.equal(await fs.readFile(child, 'utf8'), 'remote-retained child')
})

test('legacy capability object uses the same reserved single-session operation', async (t) => {
  const f = await fixture(t)
  const { persistence, calls } = persistenceFor(f, { legacyCapabilities: true })
  const result = await deleteSessionCompat(f.env, context({ sessionPersistence: persistence }), f.sessionId, f.target, {
    trashRoot: f.trashRoot,
    relPath: f.relPath,
    validateDelete: guarded,
  })
  assert.equal(result.deleted, true)
  assert.equal(calls.delete, 1)
  assert.equal(calls.release, 1)
})

test('missing or refusing validator leaves session and backup untouched', async (t) => {
  const f = await fixture(t)
  const { persistence, calls } = persistenceFor(f)
  const ctx = context({ sessionPersistence: persistence })
  const missing = await deleteSessionCompat(f.env, ctx, f.sessionId, f.target, { trashRoot: f.trashRoot })
  const denied = await deleteSessionCompat(f.env, ctx, f.sessionId, f.target, {
    trashRoot: f.trashRoot,
    validateDelete: async () => false,
  })
  const broken = await deleteSessionCompat(f.env, ctx, f.sessionId, f.target, {
    trashRoot: f.trashRoot,
    validateDelete: async () => { throw new Error('unconfirmed remotely') },
  })
  for (const result of [missing, denied, broken]) {
    assert.equal(result.deleted, false)
    assert.equal(result.skipped, true)
  }
  assert.match(broken.warnings.join(), /unconfirmed remotely/)
  assert.deepEqual(calls.reserve, [])
  assert.equal(await fs.readFile(f.target, 'utf8'), 'original session data\n')
  await assert.rejects(fs.stat(f.trashRoot), { code: 'ENOENT' })
})

test('unsupported or unavailable reservation never falls back to unlink or registry', async (t) => {
  const f = await fixture(t)
  let registryCalls = 0
  const registry = { async deleteSession() { registryCalls++ } }
  for (const persistence of [
    { persistenceId: '["jsonl","test"]', capabilities: () => ({ delete: false }) },
    { persistenceId: '["jsonl","test"]', capabilities: { delete: true } },
    { persistenceId: '["sqlite","test"]', capabilities: () => ({ delete: true }), reserveDeletion() {} },
  ]) {
    const result = await deleteSessionCompat(f.env, context({ workspaceRegistry: registry, sessionPersistence: persistence }),
      f.sessionId, f.target, { trashRoot: f.trashRoot, validateDelete: guarded })
    assert.equal(result.deleted, false)
    assert.equal(result.skipped, true)
  }
  assert.equal(registryCalls, 0)
  assert.equal(await fs.readFile(f.target, 'utf8'), 'original session data\n')
})

test('lock refusal and backup failure preserve the session and release acquired locks', async (t) => {
  const f = await fixture(t)
  const locked = persistenceFor(f, { reserveError: new Error('owned by another process') })
  const lockResult = await deleteSessionCompat(f.env, context({ sessionPersistence: locked.persistence }), f.sessionId, f.target, {
    trashRoot: f.trashRoot,
    validateDelete: guarded,
  })
  assert.equal(lockResult.skipped, true)
  assert.match(lockResult.warnings.join(), /owned by another process/)
  assert.equal(locked.calls.delete, 0)

  const unusableTrash = path.join(f.root, 'not-a-directory')
  await fs.writeFile(unusableTrash, 'file')
  const backend = persistenceFor(f)
  const backupResult = await deleteSessionCompat(f.env, context({ sessionPersistence: backend.persistence }), f.sessionId, f.target, {
    trashRoot: unusableTrash,
    validateDelete: guarded,
  })
  assert.equal(backupResult.skipped, true)
  assert.equal(backend.calls.delete, 0)
  assert.equal(backend.calls.release, 1)
  assert.equal(await fs.readFile(f.target, 'utf8'), 'original session data\n')
})

test('a mismatched backup is rejected while the reservation is released', async (t) => {
  const f = await fixture(t)
  const backend = persistenceFor(f)
  const readFile = fs.readFile.bind(fs)
  t.mock.method(fs, 'readFile', async (name, ...args) => {
    if (String(name).endsWith('.bin')) return Buffer.from('corrupted backup')
    return await readFile(name, ...args)
  })
  const result = await deleteSessionCompat(f.env, context({ sessionPersistence: backend.persistence }), f.sessionId, f.target, {
    trashRoot: f.trashRoot,
    validateDelete: guarded,
  })
  assert.equal(result.skipped, true)
  assert.match(result.warnings.join(), /备份校验失败/)
  assert.equal(backend.calls.delete, 0)
  assert.equal(backend.calls.release, 1)
  assert.equal(await fs.readFile(f.target, 'utf8'), 'original session data\n')
})

test('lock-held validation can veto deletion and must return true', async (t) => {
  const f = await fixture(t)
  const backend = persistenceFor(f)
  const result = await deleteSessionCompat(f.env, context({ sessionPersistence: backend.persistence }), f.sessionId, f.target, {
    trashRoot: f.trashRoot,
    validateDelete: guarded,
    async validateReserved() {
      assert.equal(backend.calls.held, true)
      assert.ok((await fs.stat(path.join(f.trashRoot, 'index.json'))).isFile())
      return false
    },
  })
  assert.equal(result.skipped, true)
  assert.equal(backend.calls.delete, 0)
  assert.equal(backend.calls.release, 1)
  assert.equal(await fs.readFile(f.target, 'utf8'), 'original session data\n')
})

test('log changes after backup are detected before deletion', async (t) => {
  const f = await fixture(t)
  const backend = persistenceFor(f)
  const result = await deleteSessionCompat(f.env, context({ sessionPersistence: backend.persistence }), f.sessionId, f.target, {
    trashRoot: f.trashRoot,
    validateDelete: guarded,
    async validateReserved() {
      await fs.writeFile(f.target, 'changed during validation')
      return true
    },
  })
  assert.equal(result.skipped, true)
  assert.equal(backend.calls.delete, 0)
  assert.equal(backend.calls.release, 1)
  assert.equal(await fs.readFile(f.target, 'utf8'), 'changed during validation')
})

test('live sessions are checked again after acquiring the reservation', async (t) => {
  const f = await fixture(t)
  const backend = persistenceFor(f)
  const sessions = { get: (id) => id === f.sessionId ? { id } : undefined }
  const result = await deleteSessionCompat(f.env, context({ sessionPersistence: backend.persistence, sessions }), f.sessionId, f.target, {
    trashRoot: f.trashRoot,
    validateDelete: guarded,
  })
  assert.equal(result.skipped, true)
  assert.equal(backend.calls.delete, 0)
  assert.equal(backend.calls.release, 1)
  assert.equal(await fs.readFile(f.target, 'utf8'), 'original session data\n')
})

test('an approved subagent deletion removes only that child, retaining its parent', async (t) => {
  const f = await fixture(t, 'session-child')
  const parent = path.join(f.env.dshHome, 'sessions', 'workspace', 'session-parent', 'session.v4.jsonl')
  await fs.mkdir(path.dirname(parent), { recursive: true })
  await fs.writeFile(parent, 'retained parent')
  const backend = persistenceFor(f, {
    stat: async (id) => ({
      header: { id, origin: 'subagent', parentSession: 'session-parent' },
      location: { kind: 'jsonl', path: f.target },
    }),
  })
  const result = await deleteSessionCompat(f.env, context({ sessionPersistence: backend.persistence }), f.sessionId, f.target, {
    trashRoot: f.trashRoot,
    validateDelete: guarded,
    validateReserved: async () => true,
  })
  assert.equal(result.deleted, true)
  assert.equal(await fs.readFile(parent, 'utf8'), 'retained parent')
  assert.equal(backend.calls.delete, 1)
})

test('other files in the session directory and mismatched storage locations block deletion', async (t) => {
  const f = await fixture(t)
  const extra = path.join(f.sessionDir, 'session.v3.jsonl')
  await fs.writeFile(extra, 'unconfirmed generation')
  const first = persistenceFor(f)
  const extraResult = await deleteSessionCompat(f.env, context({ sessionPersistence: first.persistence }), f.sessionId, f.target, {
    trashRoot: f.trashRoot,
    validateDelete: guarded,
  })
  assert.equal(extraResult.skipped, true)
  assert.equal(first.calls.delete, 0)
  assert.equal(first.calls.release, 1)
  assert.equal(await fs.readFile(extra, 'utf8'), 'unconfirmed generation')

  await fs.unlink(extra)
  const second = persistenceFor(f, {
    stat: async (id) => ({ header: { id }, location: { kind: 'jsonl', path: path.join(f.root, 'elsewhere.jsonl') } }),
  })
  const mismatch = await deleteSessionCompat(f.env, context({ sessionPersistence: second.persistence }), f.sessionId, f.target, {
    trashRoot: f.trashRoot,
    validateDelete: guarded,
  })
  assert.equal(mismatch.skipped, true)
  assert.equal(second.calls.delete, 0)
  assert.equal(second.calls.release, 1)
  assert.equal(await fs.readFile(f.target, 'utf8'), 'original session data\n')
})

test('migration-required sessions are preserved until their storage is understood', async (t) => {
  const f = await fixture(t)
  const backend = persistenceFor(f, {
    stat: async (id) => ({
      header: { id }, formatStatus: 'migration-required', location: { kind: 'jsonl', path: f.target },
    }),
  })
  const result = await deleteSessionCompat(f.env, context({ sessionPersistence: backend.persistence }), f.sessionId, f.target, {
    trashRoot: f.trashRoot,
    validateDelete: guarded,
  })
  assert.equal(result.skipped, true)
  assert.equal(backend.calls.delete, 0)
  assert.equal(backend.calls.release, 1)
  assert.equal(await fs.readFile(f.target, 'utf8'), 'original session data\n')
})

test('backend physical deletion failures propagate and do not trigger a file fallback', async (t) => {
  const f = await fixture(t)
  const backend = persistenceFor(f, { deleteError: new Error('physical delete failed') })
  await assert.rejects(deleteSessionCompat(f.env, context({ sessionPersistence: backend.persistence }), f.sessionId, f.target, {
    trashRoot: f.trashRoot,
    validateDelete: async ({ performDelete }) => { try { await performDelete() } catch {} },
  }), /physical delete failed/)
  assert.equal(backend.calls.delete, 1)
  assert.equal(backend.calls.release, 1)
  assert.equal(await fs.readFile(f.target, 'utf8'), 'original session data\n')
})

test('a backend claiming success while leaving the target reports skipped', async (t) => {
  const f = await fixture(t)
  const backend = persistenceFor(f, { keepFile: true })
  let cacheCalls = 0
  const result = await deleteSessionCompat(f.env, context({ sessionPersistence: backend.persistence }), f.sessionId, f.target, {
    trashRoot: f.trashRoot,
    validateDelete: guarded,
    deleteProjCache: async () => { cacheCalls++ },
  })
  assert.equal(result.deleted, false)
  assert.equal(result.skipped, true)
  assert.equal(cacheCalls, 0)
  assert.equal(backend.calls.release, 1)
})

test('offline file-only deletion requires an explicit guard and a verified backup', async (t) => {
  const f = await fixture(t)
  const denied = await deleteSessionCompat(f.env, null, f.sessionId, f.target, { trashRoot: f.trashRoot })
  assert.equal(denied.skipped, true)
  const result = await deleteSessionCompat(f.env, null, f.sessionId, f.target, {
    trashRoot: f.trashRoot,
    relPath: f.relPath,
    validateDelete: guarded,
  })
  assert.equal(result.deleted, true)
  assert.equal(result.method, 'fs-unlink')
  const index = JSON.parse(await fs.readFile(path.join(f.trashRoot, 'index.json'), 'utf8'))
  assert.equal(await fs.readFile(index.entries[0].blobPath, 'utf8'), 'original session data\n')
})

test('an unawaited or late performDelete cannot start a deletion', async (t) => {
  const f = await fixture(t)
  const backend = persistenceFor(f)
  let late
  const result = await deleteSessionCompat(f.env, context({ sessionPersistence: backend.persistence }), f.sessionId, f.target, {
    trashRoot: f.trashRoot,
    validateDelete: ({ performDelete }) => { late = performDelete; performDelete() },
  })
  assert.equal(result.skipped, true)
  assert.equal(backend.calls.delete, 0)
  assert.throws(() => late(), /只能在安全校验回调内执行一次/)
  assert.equal(await fs.readFile(f.target, 'utf8'), 'original session data\n')
})

test('a target outside the expected session directory cannot be deleted', async (t) => {
  const f = await fixture(t)
  const other = path.join(f.root, 'outside.jsonl')
  await fs.writeFile(other, 'unrelated')
  const result = await deleteSessionCompat(f.env, null, f.sessionId, other, {
    trashRoot: f.trashRoot,
    validateDelete: guarded,
  })
  assert.equal(result.skipped, true)
  assert.equal(await fs.readFile(other, 'utf8'), 'unrelated')
})
