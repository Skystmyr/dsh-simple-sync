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
    test: (msg) => /ECONNRESET|ETIMEDOUT|ENOTFOUND|ECONNREFUSED|timeout|fetch failed/i.test(msg),
    severity: 'error',
    module: 'network',
    hint: '网络连接异常或超时。请检查代理设置（本地代理端口是否开启）以及网络连通性后重试。',
  },
  {
    code: 'archive-missing-session',
    test: (msg) => /live sessions and session persistence hold no such session/i.test(msg),
    severity: 'info',
    module: 'sessions',
    hint: '该后台子会话在本地已不存在（多为 mnemon 任务/审阅残留），跳过归档属于正常现象，可安全忽略。',
  },
  {
    code: 'circuit-breaker',
    test: (msg) => /熔断|circuit[- ]?breaker/i.test(msg),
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
