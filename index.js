import { createSyncManager } from './src/manager.js'
import { setupAutoSyncTimers, logCompatWarning } from './src/compat/timer.js'

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  })
}

async function readJsonBody(request) {
  const text = await request.text()
  if (!text || !text.trim()) return {}
  return JSON.parse(text)
}

export function apply(ctx) {
  const manager = createSyncManager({ ctx })
  const disposers = []

  function track(dispose) {
    if (typeof dispose === 'function') disposers.push(dispose)
  }

  // ---- Auto-sync scheduler -------------------------------------------------
  let schedulerHandle = null
  let schedulerStatus = { ok: true, timerKey: null, warning: null }

  async function setupScheduler() {
    if (schedulerHandle && typeof schedulerHandle.dispose === 'function') {
      try {
        schedulerHandle.dispose()
      } catch {
        // Ignore cleanup errors
      }
      schedulerHandle = null
    }
    try {
      const cfg = await manager.loadConfig()
      schedulerHandle = await setupAutoSyncTimers(
        ctx,
        cfg,
        (opts) => manager.runSync(opts),
        { isRunning: () => manager.isRunning() },
      )
      schedulerStatus = {
        ok: Boolean(schedulerHandle?.ok),
        timerKey: schedulerHandle?.timerKey || null,
        warning: schedulerHandle?.warning || null,
      }
    } catch (err) {
      const msg = `初始化自动同步调度器失败: ${err?.message || String(err)}`
      logCompatWarning(ctx, msg)
      schedulerStatus = { ok: false, timerKey: null, warning: msg }
    }
  }

  // ---- HTTP Fetch routes via ctx.connection.fetch (Web + Electron Desktop) -
  ctx.inject(['connection'], (innerCtx) => {
    const connFetch = innerCtx.connection?.fetch
    if (!connFetch || typeof connFetch.register !== 'function') return

    const routes = [
      {
        path: '/api/simple-sync/refresh-state',
        methods: ['GET'],
        handler: async () => jsonResponse(manager.getRefreshState()),
      },
      {
        path: '/api/simple-sync/state',
        methods: ['GET'],
        handler: async () => {
          const state = await manager.getState()
          return jsonResponse({ ...state, schedulerStatus })
        },
      },
      {
        path: '/api/simple-sync/config',
        methods: ['POST'],
        handler: async (req) => {
          const body = await readJsonBody(req)
          const config = await manager.saveConfig(body)
          await setupScheduler().catch((err) => {
            logCompatWarning(ctx, `保存配置后重建自动同步调度器失败: ${err?.message || String(err)}`)
          })
          return jsonResponse({ ok: true, config, schedulerStatus })
        },
      },
      {
        path: '/api/simple-sync/credentials',
        methods: ['POST'],
        handler: async (req) => {
          const body = await readJsonBody(req)
          const credentialsStatus = await manager.saveCredentials({
            webdavPassword: body.webdavPassword,
            gitToken: body.gitToken,
          })
          return jsonResponse({ ok: true, credentialsStatus })
        },
      },
      {
        path: '/api/simple-sync/test',
        methods: ['POST'],
        handler: async (req) => {
          const body = await readJsonBody(req)
          const result = await manager.testConnection({
            backend: body.backend,
            configOverride: body.configOverride,
          })
          return jsonResponse(result)
        },
      },
      {
        path: '/api/simple-sync/sync',
        methods: ['POST'],
        handler: async (req) => {
          const body = await readJsonBody(req)
          const result = await manager.runSync({
            backend: body.backend,
            mode: body.mode || 'incremental',
            dryRun: Boolean(body.dryRun),
            bypassCircuitBreaker: Boolean(body.bypassCircuitBreaker),
            secretsPassphrase: body.secretsPassphrase || '',
          })
          return jsonResponse(result)
        },
      },
      {
        path: '/api/simple-sync/stop',
        methods: ['POST'],
        handler: async () => jsonResponse(manager.stopSync()),
      },
      {
        path: '/api/simple-sync/trash',
        methods: ['GET'],
        handler: async () => jsonResponse(await manager.getTrash()),
      },
      {
        path: '/api/simple-sync/restore',
        methods: ['POST'],
        handler: async (req) => {
          const body = await readJsonBody(req)
          const res = await manager.restoreTrash(body.id, body.targetPath || '')
          return jsonResponse(res)
        },
      },
      {
        path: '/api/simple-sync/trash-clear',
        methods: ['POST'],
        handler: async () => jsonResponse(await manager.clearAllTrash()),
      },
      {
        path: '/api/simple-sync/analyze',
        methods: ['POST'],
        handler: async (req) => {
          const body = await readJsonBody(req)
          const res = await manager.analyzeResult({
            id: body.id || null,
            useModel: body.useModel !== false,
          })
          return jsonResponse(res)
        },
      },
    ]

    innerCtx.effect(() => {
      const routeDisposers = routes.map((r) =>
        connFetch.register({
          path: r.path,
          methods: r.methods,
          requestBody: 'buffered',
          fetch: async (request) => {
            try {
              return await r.handler(request)
            } catch (err) {
              return jsonResponse(
                { ok: false, error: err?.message || String(err) },
                400,
              )
            }
          },
        }),
      )
      return async () => {
        await Promise.allSettled(routeDisposers.map((d) => d?.()))
      }
    })
  })

  // ---- Agent Tools (shared single implementation with UI) ------------------
  ctx.inject(['tools'], (innerCtx) => {
    const tools = innerCtx.tools
    if (!tools || typeof tools.register !== 'function') return

    innerCtx.effect(() => {
      const d1 = tools.register({
        name: 'simple_sync_status',
        description:
          'Inspect Simple Sync status: active backend (Jianguoyun WebDAV or GitHub Git), detected DSH directories, module sizes, credential presence (no secrets), and recent sync history.',
        parameters: {
          type: 'object',
          properties: {},
          additionalProperties: false,
        },
        output: {
          schema: {
            type: 'object',
            additionalProperties: true,
          },
          render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
        },
        isConcurrencySafe: () => true,
        async execute() {
          const state = await manager.getState()
          return {
            activeBackend: state.config.activeBackend,
            deviceName: state.config.deviceName,
            env: state.env,
            runtimeCompat: state.runtimeCompat,
            schedulerStatus,
            credentialsStatus: state.credentialsStatus,
            systemProxy: state.systemProxy,
            modules: state.config.modules,
            modulesInfo: state.modulesInfo,
            progress: state.progress,
            refreshState: manager.getRefreshState(),
            lastResult: state.lastResult,
            recentHistoryCount: state.history.length,
          }
        },
      })

      const d2 = tools.register({
        name: 'simple_sync_run',
        description:
          'Run Simple Sync (incremental, full-verify, force-push, or force-pull) or dry-run preview via the configured WebDAV or GitHub backend.',
        parameters: {
          type: 'object',
          properties: {
            backend: {
              type: 'string',
              enum: ['webdav', 'git'],
              description: 'Optional backend override; defaults to activeBackend.',
            },
            mode: {
              type: 'string',
              enum: ['incremental', 'full-verify', 'force-push', 'force-pull'],
              description: 'Sync mode; defaults to incremental.',
            },
            dryRun: {
              type: 'boolean',
              description: 'When true, previews differences without modifying files.',
            },
            confirmOverwrite: {
              type: 'boolean',
              description: 'Required true when mode is force-push or force-pull.',
            },
          },
          additionalProperties: false,
        },
        output: {
          schema: {
            type: 'object',
            additionalProperties: true,
          },
          render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
        },
        isConcurrencySafe: () => false,
        async execute(args = {}) {
          const mode = args.mode || 'incremental'
          if ((mode === 'force-push' || mode === 'force-pull') && !args.dryRun && !args.confirmOverwrite) {
            return {
              ok: false,
              error: `Mode "${mode}" overwrites the target side. Pass confirmOverwrite: true after user confirmation.`,
            }
          }
          const result = await manager.runSync({
            backend: args.backend,
            mode,
            dryRun: Boolean(args.dryRun),
          })
          return {
            ok: Boolean(result.ok),
            backend: result.backend || null,
            mode: result.mode || mode,
            dryRun: Boolean(result.dryRun),
            durationMs: result.durationMs || 0,
            stats: result.stats || null,
            summaryText: result.summaryText || '',
            warnings: Array.isArray(result.warnings) ? result.warnings : [],
            circuitBreakerTriggered: result.circuitBreakerTriggered || null,
            error: result.error || null,
          }
        },
      })

      const d3 = tools.register({
        name: 'simple_sync_stop',
        description: 'Request stopping the currently running Simple Sync task. Completed progress is preserved as a baseline checkpoint.',
        parameters: {
          type: 'object',
          properties: {},
          additionalProperties: false,
        },
        output: {
          schema: {
            type: 'object',
            additionalProperties: true,
          },
          render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
        },
        isConcurrencySafe: () => true,
        async execute() {
          return manager.stopSync()
        },
      })

      return () => {
        d1?.()
        d2?.()
        d3?.()
      }
    })
  })

  // Start scheduler on load and clean up on unload
  ctx.effect(() => {
    setupScheduler().catch((err) => {
      logCompatWarning(ctx, `启动自动同步调度器失败: ${err?.message || String(err)}`)
    })
    return () => {
      if (schedulerHandle && typeof schedulerHandle.dispose === 'function') {
        try {
          schedulerHandle.dispose()
        } catch {}
        schedulerHandle = null
      }
      for (const d of disposers) {
        try {
          d()
        } catch {}
      }
    }
  })
}
