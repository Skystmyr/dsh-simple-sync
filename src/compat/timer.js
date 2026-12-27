function isValidTimerService(svc) {
  return Boolean(
    svc &&
    typeof svc === 'object' &&
    typeof svc.timeout === 'function' &&
    typeof svc.interval === 'function'
  )
}

export function getTimerService(ctx) {
  if (!ctx) return { service: null, key: null }

  const candidates = [
    {
      key: 'std:timer',
      read: () => (typeof ctx.get === 'function' ? ctx.get('std:timer') : null),
    },
    {
      key: 'std:timer',
      read: () => ctx.std?.timer || null,
    },
    {
      key: 'timer',
      read: () => (typeof ctx.get === 'function' ? ctx.get('timer') : null),
    },
    {
      key: 'timer',
      read: () => ctx.timer || null,
    },
  ]

  for (const candidate of candidates) {
    try {
      const svc = candidate.read()
      if (isValidTimerService(svc)) {
        return { service: svc, key: candidate.key }
      }
    } catch {
      // Ignore un-injected or unavailable service lookups
    }
  }

  return { service: null, key: null }
}

export function logCompatWarning(ctx, message) {
  const formatted = `[simple-sync] ${message}`
  try {
    if (typeof ctx?.logger?.warn === 'function') {
      ctx.logger.warn(formatted)
      return
    }
  } catch {
    // Never throw from warning logger
  }
  try {
    const logger = typeof ctx?.get === 'function' ? ctx.get('logger') : null
    if (typeof logger?.warn === 'function') {
      logger.warn(formatted)
    }
  } catch {
    // Never throw from warning logger
  }
}

export async function setupAutoSyncTimers(ctx, cfg, runSyncFn, { isRunning } = {}) {
  const onStartup = Boolean(cfg?.autoSync?.onStartup)
  const intervalMin = Number(cfg?.autoSync?.intervalMinutes) || 0
  const hasInterval = intervalMin >= 5
  const anyEnabled = onStartup || hasInterval

  const { service: timer, key } = getTimerService(ctx)

  if (anyEnabled && !timer) {
    const warning = 'autoSync 已启用，但未找到 std:timer 或 timer 服务，自动同步无法启动'
    logCompatWarning(ctx, warning)
    return {
      ok: false,
      timerKey: null,
      warning,
      dispose: () => {},
    }
  }

  let startupDisposer = null
  let intervalDisposer = null

  const invokeSync = () => {
    try {
      const result = runSyncFn?.()
      if (result && typeof result.then === 'function') {
        result.catch((err) => {
          logCompatWarning(ctx, `自动同步执行失败: ${err?.message || String(err)}`)
        })
      }
    } catch (err) {
      logCompatWarning(ctx, `自动同步执行失败: ${err?.message || String(err)}`)
    }
  }

  if (onStartup && timer) {
    const delayMs = Math.max(5, Number(cfg.autoSync.startupDelaySec) || 20) * 1000
    startupDisposer = timer.timeout(() => {
      invokeSync()
    }, delayMs)
  }

  if (hasInterval && timer) {
    intervalDisposer = timer.interval(() => {
      let running = false
      try {
        running = typeof isRunning === 'function' ? Boolean(isRunning()) : false
      } catch {
        running = false
      }
      if (!running) {
        invokeSync()
      }
    }, intervalMin * 60 * 1000)
  }

  const dispose = () => {
    if (typeof startupDisposer === 'function') {
      try {
        startupDisposer()
      } catch {}
    }
    startupDisposer = null
    if (typeof intervalDisposer === 'function') {
      try {
        intervalDisposer()
      } catch {}
    }
    intervalDisposer = null
  }

  return {
    ok: true,
    timerKey: key,
    warning: null,
    dispose,
  }
}
