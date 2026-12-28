import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import vm from 'node:vm'

const clientSource = await fs.readFile(new URL('../client.js', import.meta.url), 'utf8')
const settle = () => new Promise((resolve) => setImmediate(resolve))

function deferred() {
  let resolve
  let reject
  const promise = new Promise((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

function createClient({ state = { instanceId: 'host-a', revision: 0, running: false }, sessions } = {}) {
  let currentState = state
  let sessionsService = sessions
  let fetchError = null
  let fetchGate = null
  let factory
  let nextTimerId = 0
  const timers = new Map()
  const effects = []
  const handlers = new Map()
  const requests = []
  const fakeWindow = {
    __ModuleLoader__: { load: ({ factory: loaded }) => { factory = loaded } },
  }
  const sandbox = {
    window: fakeWindow,
    AbortController,
    console,
    setTimeout: (fn, delay) => {
      const id = ++nextTimerId
      timers.set(id, { fn, delay })
      return id
    },
    clearTimeout: (id) => timers.delete(id),
    setInterval: () => { throw new Error('unexpected interval in refresh observer') },
    clearInterval: () => {},
    fetch: async (url, options) => {
      requests.push({ url, options })
      if (fetchGate) {
        await new Promise((resolve, reject) => {
          const onAbort = () => reject(new Error('aborted'))
          options.signal.addEventListener('abort', onAbort, { once: true })
          fetchGate.promise.then(
            () => { options.signal.removeEventListener('abort', onAbort); resolve() },
            (error) => { options.signal.removeEventListener('abort', onAbort); reject(error) },
          )
          if (options.signal.aborted) onAbort()
        })
      }
      if (fetchError) throw fetchError
      return { ok: true, text: async () => JSON.stringify(currentState) }
    },
  }
  vm.runInNewContext(clientSource, sandbox, { filename: 'client.js' })
  const react = { createElement() {} }
  const plugin = factory((name) => {
    if (name === 'react') return react
    if (name === 'react-dom') return {}
    throw new Error(`unexpected module: ${name}`)
  })
  const ctx = {
    locale: { register: () => () => {} },
    slots: { inject() {}, register() {} },
    effect: (setup) => {
      const dispose = setup()
      if (typeof dispose === 'function') effects.push(dispose)
    },
    get: (name) => name === 'sessions' ? sessionsService : undefined,
    on: (name, handler) => {
      handlers.set(name, handler)
      return () => handlers.delete(name)
    },
  }
  plugin.apply(ctx)
  return {
    requests,
    timers,
    setState: (value) => { currentState = value },
    setSessions: (value) => { sessionsService = value },
    setFetchError: (value) => { fetchError = value },
    setFetchGate: (value) => { fetchGate = value },
    reset: () => handlers.get('connection/reset')?.(),
    async tick() {
      const next = [...timers.entries()].find(([, item]) => item.delay === 5000)
      assert.ok(next, 'expected a scheduled refresh-state poll')
      timers.delete(next[0])
      next[1].fn()
      await settle()
    },
    dispose() {
      for (const dispose of effects.reverse()) dispose()
    },
  }
}

test('each connected client refreshes after a completed sync revision', async () => {
  const calls = [0, 0]
  const clients = calls.map((_, index) => createClient({
    sessions: { async refresh() { calls[index] += 1 } },
  }))
  try {
    await settle()
    assert.deepEqual(calls, [0, 0])
    for (const client of clients) {
      client.setState({ instanceId: 'host-a', revision: 1, running: true })
      await client.tick()
    }
    assert.deepEqual(calls, [0, 0])
    for (const client of clients) {
      client.setState({ instanceId: 'host-a', revision: 1, running: false })
      await client.tick()
    }
    assert.deepEqual(calls, [2, 2])
    for (const client of clients) await client.tick()
    assert.deepEqual(calls, [2, 2], 'unchanged revision and dry runs do not refresh again')
    for (const client of clients) {
      assert.equal(client.requests.every(({ url }) => url === 'api/simple-sync/refresh-state'), true)
    }
  } finally {
    for (const client of clients) client.dispose()
  }
})

test('a newly connected client catches up and detects a Host restart', async () => {
  let calls = 0
  const client = createClient({
    state: { instanceId: 'host-a', revision: 4, running: false },
    sessions: { async refresh() { calls += 1 } },
  })
  try {
    await settle()
    assert.equal(calls, 2)
    client.setState({ instanceId: 'host-b', revision: 0, running: false })
    await client.tick()
    assert.equal(calls, 4)
    client.reset()
    await settle()
    assert.equal(calls, 6, 'a reconnected client repairs its own list')
  } finally {
    client.dispose()
  }
})

test('missing services, failed refreshes, and failed polls are retried', async () => {
  let calls = 0
  let rejectRefresh = true
  const client = createClient({
    state: { instanceId: 'host-a', revision: 1, running: false },
  })
  try {
    await settle()
    client.setSessions({
      async refresh() {
        calls += 1
        if (rejectRefresh) throw new Error('disconnected')
      },
    })
    await client.tick()
    assert.equal(calls, 1)
    client.setFetchError(new Error('offline'))
    rejectRefresh = false
    await client.tick()
    assert.equal(calls, 1, 'failed polls do not acknowledge or invent a revision')
    client.setFetchError(null)
    await client.tick()
    assert.equal(calls, 3, 'the pending refresh survives service and transport failures')
    client.setState({ instanceId: 'host-a', revision: 2, running: false })
    client.setFetchError(new Error('offline'))
    await client.tick()
    assert.equal(calls, 3)
    client.setFetchError(null)
    await client.tick()
    assert.equal(calls, 5)
  } finally {
    client.dispose()
  }
})

test('a later completion is refreshed after an in-flight list pull', async () => {
  const firstPull = deferred()
  let calls = 0
  const client = createClient({
    sessions: {
      refresh() {
        calls += 1
        return calls === 1 ? firstPull.promise : Promise.resolve()
      },
    },
  })
  try {
    await settle()
    client.setState({ instanceId: 'host-a', revision: 1, running: false })
    await client.tick()
    assert.equal(calls, 1)
    client.setState({ instanceId: 'host-a', revision: 2, running: false })
    await client.tick()
    assert.equal(calls, 1, 'only one refresh chain runs at a time')
    firstPull.resolve()
    await settle()
    assert.equal(calls, 4, 'the later revision gets its own post-completion pull')
  } finally {
    firstPull.resolve()
    client.dispose()
  }
})

test('a hung poll times out and later polls can observe sync completion', async () => {
  let calls = 0
  const gate = deferred()
  const client = createClient({ sessions: { async refresh() { calls += 1 } } })
  try {
    await settle()
    client.setFetchGate(gate)
    client.setState({ instanceId: 'host-a', revision: 1, running: false })
    await client.tick()
    const signal = client.requests.at(-1).options.signal
    const timeout = [...client.timers.entries()].find(([, item]) => item.delay === 10000)
    assert.ok(timeout, 'an in-flight poll has a timeout')
    client.timers.delete(timeout[0])
    timeout[1].fn()
    await settle()
    assert.equal(signal.aborted, true)
    client.setFetchGate(null)
    await client.tick()
    assert.equal(calls, 2)
  } finally {
    gate.resolve()
    client.dispose()
  }
})

test('reconnection cancels a stalled poll and immediately checks the new generation', async () => {
  let calls = 0
  const gate = deferred()
  const client = createClient({ sessions: { async refresh() { calls += 1 } } })
  try {
    await settle()
    client.setFetchGate(gate)
    await client.tick()
    const signal = client.requests.at(-1).options.signal
    client.setFetchGate(null)
    client.setState({ instanceId: 'host-a', revision: 1, running: false })
    client.reset()
    await settle()
    assert.equal(signal.aborted, true)
    assert.equal(calls, 4, 'connection reset and the new revision both request a fresh list')
  } finally {
    gate.resolve()
    client.dispose()
  }
})

test('malformed refresh state does not replace the last valid revision', async () => {
  let calls = 0
  const client = createClient({ sessions: { async refresh() { calls += 1 } } })
  try {
    await settle()
    client.setState({ instanceId: 'host-a', revision: 1, running: 'false' })
    await client.tick()
    assert.equal(calls, 0)
    client.setState({ instanceId: 'host-a', revision: 1, running: false })
    await client.tick()
    assert.equal(calls, 2)
  } finally {
    client.dispose()
  }
})

test('unloading aborts a pending poll and prevents late refreshes', async () => {
  let calls = 0
  const gate = deferred()
  const client = createClient({ sessions: { async refresh() { calls += 1 } } })
  await settle()
  client.setFetchGate(gate)
  client.setState({ instanceId: 'host-a', revision: 1, running: false })
  const tick = client.tick()
  await settle()
  const signal = client.requests.at(-1).options.signal
  client.dispose()
  assert.equal(signal.aborted, true)
  gate.resolve()
  await tick
  await settle()
  assert.equal(calls, 0)
  assert.equal(client.timers.size, 0)
  client.reset()
  assert.equal(calls, 0)
})
