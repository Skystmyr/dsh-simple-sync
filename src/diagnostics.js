import fsSync from 'node:fs'
import path from 'node:path'

const REDACT_PATTERNS = [
  { re: /(ghp_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{16,})/g, rep: '[REDACTED_TOKEN]' },
  { re: /(Bearer\s+)[A-Za-z0-9._\-]{12,}/gi, rep: '$1[REDACTED_TOKEN]' },
  { re: /((?:password|passwd|token|secret|api[_-]?key)\s*[:=]\s*["']?)[^\s"',;}]+/gi, rep: '$1[REDACTED]' },
  { re: /(https?:\/\/[^:\s/]+:)[^@\s/]+@/gi, rep: '$1[REDACTED]@' },
]

export function redactSensitiveText(input) {
  let s = typeof input === 'string' ? input : String(input ?? '')
  for (const { re, rep } of REDACT_PATTERNS) {
    s = s.replace(re, rep)
  }
  return s
}

const KNOWN_RULES = [
  {
    code: 'config-api-mismatch',
    test: (msg) => /editor\.configuration\([^)]*\)\.catch is not a function/i.test(msg),
    severity: 'error',
    module: 'config',
    hint: '插件调用 DSH 配置编辑器 API 时遇到同步/异步返回不兼容。这不是你的配置文件损坏，升级或修复插件（用 Promise.resolve 包装）即可解决。',
  },
  {
    code: 'webdav-rate-limit',
    test: (msg) => /\b503\b|BlockedTemporarily|Too many requests/i.test(msg),
    severity: 'error',
    module: 'webdav',
    hint: '网盘触发了请求频率限流。建议稍等几分钟后重试增量同步，或在设置中降低并发/切换 Git 后端。',
  },
  {
    code: 'auth-failed',
    test: (msg) => /\b(401|403)\b|Authentication failed|Invalid username or password|Unauthorized|Forbidden/i.test(msg),
    severity: 'error',
    module: 'auth',
    hint: '认证失败，请检查账号、密码或 Git Token 是否过期、权限是否足够。',
  },
  {
    code: 'network-timeout',
    test: (msg) => /ECONNRESET|ETIMEDOUT|ENOTFOUND|ECONNREFUSED|timeout|timed out|fetch failed|low speed/i.test(msg),
    severity: 'error',
    module: 'network',
    hint: '网络连接异常或传输超时。请检查代理设置（本地代理端口是否开启）及网络速度后重试；首次同步大量附件时耗时较长属正常现象。',
  },
  {
    code: 'archive-missing-session',
    test: (msg) => /session persistence holds?\s+no such session/i.test(msg),
    severity: 'info',
    module: 'sessions',
    hint: '该会话在本地已不存在（多为已删除会话或后台任务残留），跳过归档/绑定属于正常现象，可安全忽略。',
  },
  {
    code: 'circuit-breaker',
    test: (msg) => /熔断|circuit[- ]?breaker/i.test(msg) && !/工作区删除熔断|workspace-deletion-breaker/i.test(msg),
    severity: 'warning',
    module: 'engine',
    hint: '检测到批量删除触发了防误删熔断。请先确认是否真的删除了大量文件，再决定是否解除熔断执行。',
  },
  {
    code: 'pnpm-unexpected-store',
    test: (msg) => /ERR_PNPM_UNEXPECTED_STORE|Unexpected store location|pnpm store/i.test(msg),
    severity: 'error',
    module: 'plugins',
    hint: 'profile 的 node_modules/.modules.yaml 记录的 pnpm store 与当前环境不一致。若旧 store 路径在本机存在，可在 pnpm-workspace.yaml 写入 storeDir: \'<旧路径>\'；若旧路径在本机不存在（如跨机拷贝了 .dsh），请备份并移除 node_modules 后用本机 pnpm store 重建。',
  },
  {
    code: 'timer-service-missing',
    test: (msg) => /std:timer|未找到.*timer|自动同步无法启动/i.test(msg),
    severity: 'warning',
    module: 'scheduler',
    hint: 'DSH 0.4 已将定时器服务迁移为 std:timer（旧版为 timer）。当前宿主环境未暴露可用定时器服务，自动同步暂无法启动，请手动触发同步或升级插件/检查宿主配置。',
  },
  {
    code: 'workspace-environment-missing',
    test: (msg) => /EnvironmentUnknownError|环境记录缺失|missingEnvironment/i.test(msg),
    severity: 'error',
    module: 'workspaces',
    hint: 'DSH 0.4 工作区的 defaultEnvironmentId 指向的环境记录未能解析。为防止误删，已自动暂停工作区删除同步，请检查本地 storages/workspace.json 与环境映射。',
  },
  {
    code: 'workspace-same-dir-conflict',
    test: (msg) => /同目录多工作区冲突|same-dir-conflict/i.test(msg),
    severity: 'warning',
    module: 'workspaces',
    hint: 'DSH 0.4 允许多个工作区共享同一主目录，而 workspaceRegistry.create() 会复用首个同目录工作区。为保护工作区边界，本次已跳过存在冲突的合并写入。',
  },
  {
    code: 'workspace-deletion-breaker',
    test: (msg) => /工作区删除熔断|workspace-deletion-breaker/i.test(msg),
    severity: 'warning',
    module: 'workspaces',
    hint: '检测到批量删除工作区，已触发工作区专用删除熔断保护。请先确认远端删除是否符合预期，再决定是否解除熔断执行。',
  },
  {
    code: 'session-sqlite-unsupported',
    test: (msg) => /SQLite.*会话|sqlite.*session|暂不支持 SQLite/i.test(msg),
    severity: 'warning',
    module: 'sessions',
    hint: '检测到当前 DSH 使用 SQLite 会话存储后端，基于文件的会话同步已安全跳过，其他模块不受影响。',
  },
  {
    code: 'session-env-remap-zstd',
    test: (msg) => /\.jsonl\.zstd|zstd.*环境/i.test(msg),
    severity: 'info',
    module: 'sessions',
    hint: '当前 Node 运行时无法直接改写 .jsonl.zstd 压缩会话日志中的 environment/change 路径记录。若该会话使用了附加目录，请在切换设备后核对目录映射。',
  },
  {
    code: 'schedule-workspace-unmapped',
    test: (msg) => /定时任务.*未映射|schedule.*unmapped|多设备重复触发/i.test(msg),
    severity: 'warning',
    module: 'schedules',
    hint: '引用未映射工作区或从其他设备导入的定时任务已默认暂停，以防止投递失败或多设备重复执行。确认本机目录映射无误后可在定时任务中手动启用，或在同步设置中开启多设备执行。',
  },
  {
    code: 'cross-version-compat',
    test: (msg) => /旧版 DSH|跨版本|未知的 workspace\.json 存储版本/i.test(msg),
    severity: 'warning',
    module: 'compat',
    hint: '检测到 DSH 0.3 / 0.4 跨版本格式差异或未知存储版本，兼容保护已拦截可能导致降级或损坏本地数据的写入操作。',
  },
]

function extractYamlStringField(text, key) {
  if (!text) return ''
  // Match JSON-style ("storeDir": "...") or YAML-style (storeDir: '...' / "...")
  const re = new RegExp(`["']?${key}["']?\\s*:\\s*(?:'([^']*)'|"([^"]*)"|([^\\r\\n]+))`)
  const m = text.match(re)
  if (!m) return ''
  let val = (m[1] ?? m[2] ?? m[3] ?? '').trim()
  if (m[2] !== undefined) val = val.replace(/\\\\/g, '\\')
  return val
}

export function checkProfilePnpmHealth(profileDir) {
  const issues = []
  if (!profileDir) return { ok: true, issues }

  const modulesYamlPath = path.join(profileDir, 'node_modules', '.modules.yaml')
  const workspaceYamlPath = path.join(profileDir, 'pnpm-workspace.yaml')

  let recordedStoreDir = ''
  let workspaceStoreDir = ''

  if (fsSync.existsSync(modulesYamlPath)) {
    try {
      const raw = fsSync.readFileSync(modulesYamlPath, 'utf8')
      try {
        const parsed = JSON.parse(raw)
        if (typeof parsed?.storeDir === 'string') recordedStoreDir = parsed.storeDir
      } catch {
        recordedStoreDir = extractYamlStringField(raw, 'storeDir')
      }
    } catch {
      // Ignore unreadable file
    }
  }

  if (fsSync.existsSync(workspaceYamlPath)) {
    try {
      const raw = fsSync.readFileSync(workspaceYamlPath, 'utf8')
      workspaceStoreDir = extractYamlStringField(raw, 'storeDir')
    } catch {
      // Ignore unreadable file
    }
  }

  if (recordedStoreDir && !fsSync.existsSync(recordedStoreDir)) {
    issues.push({
      code: 'pnpm-unexpected-store',
      severity: 'error',
      module: 'plugins',
      message: `node_modules/.modules.yaml 记录的 pnpm store 不存在: ${recordedStoreDir}`,
      hint: '这通常是因为跨设备直接拷贝了 .dsh 目录。请不要把不存在的路径写入 pnpm-workspace.yaml；应先备份并移除 node_modules，再用本机默认 pnpm store 重建。',
    })
  } else if (recordedStoreDir && workspaceStoreDir) {
    const normA = path.resolve(recordedStoreDir).toLowerCase()
    const normB = path.resolve(workspaceStoreDir).toLowerCase()
    if (normA !== normB) {
      issues.push({
        code: 'pnpm-unexpected-store',
        severity: 'warning',
        module: 'plugins',
        message: `pnpm-workspace.yaml 的 storeDir (${workspaceStoreDir}) 与 node_modules/.modules.yaml (${recordedStoreDir}) 不一致`,
        hint: '请确认要保留哪个 store；若保留现有 node_modules，可将 pnpm-workspace.yaml 的 storeDir 改为 .modules.yaml 中存在的旧路径。',
      })
    }
  }

  return { ok: issues.length === 0, issues }
}

function parseWarningParts(raw) {
  const text = redactSensitiveText(typeof raw === 'string' ? raw : JSON.stringify(raw))
  const m = text.match(/^(download|upload|delete|archive)\s+([^\s]+)\s+失败[:：]\s*(.+)$/i)
  if (m) {
    const action = m[1].toLowerCase()
    const target = m[2]
    const message = m[3]
    const mod = target.includes('/') ? target.split('/')[0] : 'sync'
    return { action, target, module: mod, message, raw: text }
  }
  const m2 = text.match(/^归档会话\s+([^\s]+)\s+失败[:：]\s*(.+)$/)
  if (m2) {
    return { action: 'archive', target: m2[1], module: 'sessions', message: m2[2], raw: text }
  }
  return { action: 'unknown', target: '', module: 'sync', message: text, raw: text }
}

export function diagnoseWarnings(warnings = [], { error = null } = {}) {
  const items = []
  const list = Array.isArray(warnings) ? warnings : []
  if (error) {
    const errText = redactSensitiveText(error)
    const rule = KNOWN_RULES.find((r) => r.test(errText))
    items.push({
      level: 'error',
      code: rule?.code || 'sync-fatal',
      severity: 'error',
      module: rule?.module || 'sync',
      action: 'sync',
      target: '',
      message: errText,
      hint: rule?.hint || '同步过程发生整体异常，请查看报错详情或点击「AI 分析」。',
    })
  }
  for (const w of list) {
    const parsed = parseWarningParts(w)
    const rule = KNOWN_RULES.find((r) => r.test(parsed.raw) || r.test(parsed.message))
    items.push({
      level: rule?.severity === 'info' ? 'info' : rule?.severity === 'warning' ? 'warning' : 'error',
      code: rule?.code || 'unknown',
      severity: rule?.severity || 'warning',
      module: rule?.module || parsed.module,
      action: parsed.action,
      target: parsed.target,
      message: parsed.message,
      hint: rule?.hint || '暂未匹配到已知规则，可点击「AI 分析」获取针对性处理建议。',
    })
  }
  return items
}

export function buildAnalysisPrompt(result, diagnostics) {
  const backend = result?.backend || 'unknown'
  const mode = result?.mode || 'incremental'
  const stats = result?.stats || {}
  const sample = diagnostics.slice(0, 20).map((d, i) => `${i + 1}. [${d.module}/${d.action}] ${d.target ? d.target + ': ' : ''}${d.message}`).join('\n')
  return [
    '你是 dsh-simple-sync 同步插件的故障诊断助手。请用简洁中文分析下面的同步异常，并严格按以下三段输出：',
    '1. 原因说明：一句话说明发生了什么',
    '2. 影响评估：是否会丢数据、是否影响下次同步',
    '3. 建议操作：用户现在需要做什么（如可忽略/稍后重试/检查代理/修复插件）',
    '',
    `后端: ${backend} | 模式: ${mode} | 统计: ${JSON.stringify(stats)}`,
    '脱敏后的异常明细：',
    sample || '(无)',
  ].join('\n')
}

export async function analyzeSyncResult(ctx, result, { useModel = true } = {}) {
  const warnings = Array.isArray(result?.warnings) ? result.warnings : []
  const diagnostics = diagnoseWarnings(warnings, { error: result?.error || null })
  const errorCount = diagnostics.filter((d) => d.severity === 'error').length
  const infoCount = diagnostics.filter((d) => d.severity === 'info').length

  const fallbackSummary = errorCount > 0
    ? `检测到 ${errorCount} 条需要关注的异常（另有 ${infoCount} 条可忽略提示）。`
    : diagnostics.length > 0
      ? `未发现阻断性错误，有 ${diagnostics.length} 条提示/警告。`
      : '本次同步无异常。'

  const uniqueHints = [...new Set(diagnostics.map((d) => d.hint).filter(Boolean))]
  const baseResponse = {
    ok: true,
    mode: 'rules',
    analyzedAt: Date.now(),
    diagnostics,
    summary: fallbackSummary,
    impact: errorCount > 0 ? '部分项目未能完成同步，其余成功项目不受影响。' : '不影响现有数据和后续同步。',
    actions: uniqueHints.slice(0, 5),
  }

  if (!useModel || diagnostics.length === 0 || !ctx) {
    return baseResponse
  }

  // Try calling an available DSH LLM/model service if exposed in this host context.
  try {
    const llm = typeof ctx.get === 'function' ? (ctx.get('llm') || ctx.get('ai') || null) : null
    if (llm && typeof llm.generateText === 'function') {
      const prompt = buildAnalysisPrompt(result, diagnostics)
      const res = await llm.generateText({ prompt })
      const text = typeof res === 'string' ? res : (res?.text || '')
      if (text.trim()) {
        return {
          ...baseResponse,
          mode: 'model',
          rawText: redactSensitiveText(text.trim()),
        }
      }
    }
  } catch {
    // Gracefully fall back to rule-based diagnostics
  }

  return baseResponse
}
