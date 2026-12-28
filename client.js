// dsh-simple-sync — Browser client UI for Simple Sync (Jianguoyun WebDAV & GitHub Git)
// Strictly follows DSH 0.3.0-rc.4 & 0.4.0-rc.1 Client plugin specification:
// - Uses window.__ModuleLoader__.load({ id: 'dsh-simple-sync', factory(require) { ... } })
// - Reuses host React / ReactDOM only; never requires any @deepseek-ai/* internal UI package
// - Styles use unique .ssync-* prefix and --dsw-alias-* theme tokens for seamless light/dark support
// - Registers dual slot entries: settings.section (+ settings.section.icon) and sidebar.footer.action

window.__ModuleLoader__.load({
  id: 'dsh-simple-sync',
  factory(require) {
    const module = { exports: {} }
    const exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

    const React = require('react')
    const ReactDOM = require('react-dom')
    const h = React.createElement
    const {
      useState,
      useEffect,
      useLayoutEffect,
      useCallback,
      useRef,
      useMemo,
      useSyncExternalStore,
    } = React

    const PLUGIN_ID = 'dsh-simple-sync'
    const NS = 'dsh-simple-sync'
    const CSS_ID = 'dsh-simple-sync/ui.css'

    // ---- Localization Dictionaries -----------------------------------------
    const zh = {
      'nav.title': '极简同步备份',
      'page.title': '极简同步备份',
      'page.subtitle': '面向单人多设备串行使用的轻量增量同步与备份，支持坚果云 WebDAV 与 GitHub Git 双后端。',
      'page.refresh': '刷新状态',
      'page.loading': '正在加载同步状态…',
      'page.loadError': '读取同步状态失败：{message}',
      'page.retry': '重试',
      'page.unsaved': '有未保存的更改',

      'sidebar.label': '同步',
      'sidebar.syncing': '同步中…',
      'sidebar.tooltipEmpty': '极简同步备份（点击立即增量同步，右键打开快捷面板）',
      'sidebar.tooltip': '极简同步备份 · {backend}\n上次同步：{time}\n{summary}\n（左键立即同步 · 右键快捷菜单）',
      'sidebar.menuTitle': '极简同步快捷面板',
      'sidebar.backendSwitch': '当前默认通道',
      'sidebar.lastSync': '上次同步',
      'sidebar.neverSynced': '尚未同步',
      'sidebar.quickSync': '立即增量同步',
      'sidebar.quickDryRun': '预览差异',
      'sidebar.quickVerify': '全量校验',
      'sidebar.quickMenuAria': '打开同步快捷菜单',
      'sidebar.okToast': '✓ ↑{up} ↓{down}',
      'sidebar.okToastDel': '✓ ↑{up} ↓{down} ✕{del}',
      'sidebar.failToast': '同步失败',
      'sidebar.cbToast': '触发删除保护',

      'backend.webdav': '坚果云 / WebDAV',
      'backend.webdavShort': '坚果云 WebDAV',
      'backend.git': 'GitHub / Git',
      'backend.gitShort': 'GitHub Git',
      'backend.defaultBadge': '当前默认',
      'backend.setDefault': '设为默认同步通道',
      'backend.isDefault': '已是默认同步通道',
      'backend.testConn': '测试连接',
      'backend.testing': '测试中…',
      'backend.syncNowWith': '立即用此通道同步',
      'backend.credMissing': '未配置凭据',
      'backend.credSaved': '凭据已存',

      'hero.syncNow': '立即同步',
      'hero.syncing': '同步中…',
      'hero.stopSync': '停止同步',
      'hero.stopping': '停止中…',
      'hero.fullMenu': '手动全量',
      'hero.modeDryRun': '预览差异（Dry Run）',
      'hero.modeDryRunDesc': '仅扫描对比不写入任何文件，展示待上传、下载与删除清单',
      'hero.modeFullVerify': '双向全量校验同步',
      'hero.modeFullVerifyDesc': '重新计算全部本地与远端哈希并彻底比对',
      'hero.modeForcePush': '以本机为准全量覆盖远端',
      'hero.modeForcePushDesc': '用本机当前文件覆盖远端，并清理远端多余文件',
      'hero.modeForcePull': '以远端为准全量恢复本机',
      'hero.modeForcePullDesc': '用远端文件恢复本机，旧文件自动进入 7 天安全回收站',
      'hero.lastSyncAt': '上次同步：{time}',
      'hero.noHistory': '尚未执行过同步，点击右侧「立即同步」开始首次同步。',
      'hero.summaryStats': '↑ 上传 {up} · ↓ 下载 {down} · 删除 {del} · {err}',
      'hero.noErrors': '无错误',
      'hero.hasErrors': '{count} 项异常',
      'hero.device': '本机：{name}',
      'runtime.compatBadge': 'DSH {ver} 兼容 · 会话后端: {backend} · 计时器: {timer}',

      'progress.preparing': '准备中',
      'progress.scanning': '扫描本地',
      'progress.reading-remote': '读取远端清单',
      'progress.planning': '比对差异',
      'progress.syncing': '同步文件中',
      'progress.stopping': '正在停止',
      'progress.listing': '拉取远端清单',
      'progress.comparing': '三方比对',
      'progress.uploading': '上传中',
      'progress.downloading': '下载中',
      'progress.deleting': '同步删除',
      'progress.committing': '提交变更',
      'progress.finalizing': '保存基线',
      'progress.running': '同步进行中…',
      'sidebar.stopSync': '停止同步',
      'sidebar.stoppedToast': '同步已停止',

      'cb.title': '已触发 50% 大规模删除保护熔断',
      'cb.desc': '本次操作计划删除 {count} 个本地文件（共 {total} 个，占比 {pct}%，超过安全阈值），已自动暂停以防误删数据。请确认这是你的预期操作后再继续。',
      'cb.descFallback': '本次同步触发了大规模删除安全熔断，已自动暂停执行。请确认后再决定是否继续删除。',
      'cb.confirm': '确认继续删除',
      'cb.cancel': '取消',

      'dryRun.title': '差异预览（Dry Run · 未修改任何文件）',
      'dryRun.up': '待上传 {n}',
      'dryRun.down': '待下载 {n}',
      'dryRun.delRemote': '待删远端 {n}',
      'dryRun.delLocal': '待删本机 {n}',
      'dryRun.empty': '本机与远端完全一致，无需传输任何文件。',
      'dryRun.execute': '按此通道立即同步',
      'dryRun.close': '关闭预览',
      'dryRun.act.upload': '上传',
      'dryRun.act.download': '下载',
      'dryRun.act.delete-remote': '删远端',
      'dryRun.act.delete-local': '删本机',
      'dryRun.act.conflict': '冲突',

      'confirm.forcePushTitle': '确认以本机为准全量覆盖远端？',
      'confirm.forcePushBody': '此操作将以本机当前已勾选模块的文件为准，覆盖远端同名文件，并删除远端存在但本机不存在的文件。请确认本机数据是最新的。',
      'confirm.forcePushOk': '确认覆盖远端',
      'confirm.forcePullTitle': '确认以远端为准全量恢复本机？',
      'confirm.forcePullBody': '此操作将以远端仓库/网盘中的数据为准覆盖本机对应文件，并移除本机多余文件。为保障安全，所有被覆盖或删除的本机旧文件都会自动移入「7 天安全回收站」，可随时一键还原。',
      'confirm.forcePullOk': '确认恢复本机',
      'confirm.cancel': '取消',

      'source.title': '同步源配置',
      'source.subtitle': '支持同时配置坚果云 WebDAV 与 GitHub Git，随时一键切换默认通道或指定通道同步。',
      'source.fillJianguoyun': '填入坚果云地址',
      'source.jianguoyunTip': '坚果云获取应用密码：登录坚果云网页版 → 右上角账户信息 → 安全选项 → 第三方应用管理 → 添加应用，生成专属应用密码（请勿直接填写登录密码）。',
      'source.webdavUrl': 'WebDAV 服务器地址',
      'source.webdavRemotePath': '远端同步文件夹',
      'source.webdavUser': '账号 / 邮箱',
      'source.webdavPass': '应用密码',
      'source.credPlaceholderSaved': '已安全存入本机凭据库，留空则不修改',
      'source.credPlaceholderEmpty': '请输入密码 / Token（将安全存入本机凭据库，绝不上传）',
      'source.gitRepoUrl': '仓库地址（HTTPS / SSH）',
      'source.gitBranch': '分支名',
      'source.gitSubdir': '远端目录前缀（可选）',
      'source.gitSubdirPh': '留空则同步到仓库根目录',
      'source.gitAuthType': '认证方式',
      'source.gitAuthToken': 'Personal Access Token (HTTPS)',
      'source.gitAuthSsh': '本机 SSH 密钥',
      'source.gitUser': '用户名（可选）',
      'source.gitUserPh': '使用 PAT 时可留空',
      'source.gitToken': 'GitHub PAT Token',
      'source.proxyTitle': '网络代理策略（该通道独立）',
      'source.proxyAuto': '自动跟随系统 / Clash Verge',
      'source.proxyAutoRecGit': '自动跟随系统 / Clash Verge（推荐 GitHub）',
      'source.proxyDirect': '直连',
      'source.proxyDirectRecWebdav': '直连（推荐坚果云）',
      'source.proxyCustom': '自定义代理地址',
      'source.proxyDetected': '检测到系统代理：{server}',
      'source.proxyDetectedInactive': '检测到系统代理配置（当前未启用）：{server}',
      'source.proxyNone': '未检测到系统代理，可手动填写自定义地址（如 http://127.0.0.1:7897）',
      'source.testOk': '连接成功 · {ms} ms · {proxy}',
      'source.testFail': '连接失败：{message}',
      'source.proxyDirectLabel': '直连',
      'source.proxyViaLabel': '经代理 {proxy}',
      'source.deviceTitle': '设备与自动同步',
      'source.deviceName': '本机设备名',
      'source.deviceNamePh': '用于区分多台电脑的同步记录',
      'source.autoOnStartup': '启动后延迟自动增量同步',
      'source.autoOnStartupDesc': '打开 DSH 后等待数秒自动同步一次最新变更',
      'source.startupDelay': '延迟秒数',
      'source.autoInterval': '定时自动同步间隔',
      'source.intervalOff': '关闭',
      'source.interval15': '每 15 分钟',
      'source.interval30': '每 30 分钟',
      'source.interval60': '每 60 分钟',
      'source.save': '保存配置',
      'source.saving': '保存中…',
      'source.saved': '配置已保存',
      'source.saveError': '保存失败：{message}',

      'content.title': '同步内容与目录映射',
      'content.subtitle': '按模块勾选需要同步的数据；默认全量保留全部历史会话并仅增量传输变化部分。',
      'content.filesStat': '{files} 个文件 · {size}',
      'content.pluginsStat': '{count} 个插件',
      'content.sessionsStat': '{count} 个会话 · {size}',
      'content.workspacesStat': '{count} 个工作区',
      'content.schedulesStat': '{count} 个任务',
      'content.configStat': '{count} 项配置',
      'content.secretsExists': '已存在 · {size}',
      'content.secretsMissing': '本地未找到',
      'content.emptyStat': '0 个文件',
      'content.mod.plugins': '插件清单与开关配置',
      'content.mod.pluginsDesc': '同步已安装插件清单、启用状态与插件配置补丁',
      'content.mod.sessions': '全部历史会话',
      'content.mod.sessionsDesc': '全量同步全部历史对话记录（JSONL），后续仅增量同步变动会话',
      'content.excludeBgSessions': '过滤后台自动任务子会话（默认开启，排除 Mnemon 自动任务/评估会话）',
      'content.mod.workspaces': '工作区列表',
      'content.mod.workspacesDesc': '同步工作区记录并在跨机恢复时结合路径映射自动还原',
      'content.autoCreateWorkspaces': '自动在本地创建缺失的工作区目录并注册（目标盘符不存在时跳过并提示）',
      'content.syncWorkspaceDeletions': '同步工作区删除状态（仅移除 DSH 侧边栏记录，保留本地文件夹与文件）',
      'content.syncMultiDirEnvironments': '同步多目录工作区环境（DSH 0.4，附加目录采用严格路径映射以保障安全）',
      'content.mod.schedules': '定时任务（Schedule）',
      'content.mod.schedulesDesc': '同步定时任务并自动重映射跨设备工作区 ID（支持 DSH 0.4 v3 格式）',
      'content.allowMultiDeviceSchedules': '允许多设备同时执行同步过来的定时任务（默认关闭，跨机导入时自动暂停防重复触发）',
      'content.mod.skills': '技能（Skills）',
      'content.mod.skillsDesc': '同步个人与全局自定义技能目录',
      'content.mod.config': '核心配置',
      'content.mod.configDesc': '按分组勾选需要同步的 DSH 核心配置文件',
      'content.cfg.settings': '基础设置',
      'content.cfg.models': '模型渠道',
      'content.cfg.mcp': 'MCP 配置',
      'content.cfg.prompts': '提示词',
      'content.mod.pluginData': '插件数据',
      'content.mod.pluginDataDesc': '同步 Mnemon 记忆、提示词、皮肤、统计、规则及自动发现的插件存储',
      'content.pluginDataExpand': '配置自动发现插件数据与自定义路径',
      'content.pd.mnemon': 'Mnemon 记忆库',
      'content.pd.prompts': '提示词数据',
      'content.pd.dreamSkin': '外观皮肤（Dream Skin）',
      'content.pd.costMeter': '费用统计（Cost Meter）',
      'content.pd.dshContext': '上下文数据（DSH Context）',
      'content.pd.cuwinRules': 'CUWin 规则与配方',
      'content.pd.pluginDataDir': '插件数据目录（plugin-data）',
      'content.pd.discoveredStorages': '自动扫描的 storages/ 存储目录',
      'content.discoveredListTitle': '本机自动探测到的插件存储项',
      'content.customPathsTitle': '自定义附加同步路径',
      'content.customPathsPh': '输入要额外同步的文件或目录路径（支持绝对路径或 ${USER_HOME}/...）',
      'content.customPathsAdd': '添加路径',
      'content.customPathsEmpty': '暂无自定义附加路径',
      'content.mod.attachments': '会话附件',
      'content.mod.attachmentsDesc': '默认关闭；开启后将同步会话图片与文件附件（建议设置单文件上限）',
      'content.attachmentMaxMB': '单文件体积上限 (MB)',
      'content.mod.secrets': '敏感凭据加密同步',
      'content.mod.secretsDesc': '默认关闭；使用 AES-256-GCM 端到端加密后同步模型 Key 与凭据',
      'content.secretsPassLabel': '本次同步加密口令（至少 4 位）',
      'content.secretsPassPh': '输入临时加密/解密口令',
      'content.secretsPassWarn': '安全提示：口令仅本次内存使用、绝不保存到磁盘或上传。在另一台电脑同步时需输入相同口令才能解密。',
      'content.saveInline': '保存内容与映射设置',

      'paths.collapseTitle': '自动探测目录与跨机路径映射',
      'paths.detectedTitle': '本机自动探测目录（只读）',
      'paths.mappingsTitle': '跨机路径映射表',
      'paths.mappingsDesc': '不同电脑的盘符或用户名不同时，可配置「远端路径 ↔ 本机路径」自动转换工作区与会话目录。',
      'paths.remotePh': '远端路径（如 D:\\Projects 或 /Users/alice/work）',
      'paths.localPh': '本机路径（如 E:\\Projects）',
      'paths.addMapping': '添加映射',
      'paths.emptyMappings': '暂未配置手动路径映射（常用目录已通过 ${DSH_HOME} / ${USER_HOME} 自动归一化）。',
      'paths.unmappedTitle': '待映射的远端工作区',
      'paths.unmappedApply': '填入映射',
      'paths.delete': '删除',

      'records.title': '同步记录与 7 天安全回收站',
      'records.tabHistory': '最近同步记录',
      'records.tabTrash': '7 天安全回收站',
      'records.historyEmpty': '暂无同步记录。',
      'records.statusOk': '成功',
      'records.statusFail': '失败',
      'records.statusCb': '已熔断',
      'records.statusDry': '预演',
      'records.mode.incremental': '增量',
      'records.mode.full-verify': '全量校验',
      'records.mode.force-push': '覆盖远端',
      'records.mode.force-pull': '恢复本机',
      'records.warningsToggle': '{count} 条提醒 / 详情',
      'records.trashDesc': '被同步覆盖或被远端删除的本机旧文件都会自动备份在此并保留 7 天，随时可单条一键还原。',
      'records.trashEmpty': '安全回收站为空，近 7 天内没有被覆盖或删除的本机旧文件。',
      'records.trashRefresh': '刷新列表',
      'records.trashClear': '清空回收站',
      'records.trashClearConfirm': '确认清空全部 {count} 条？',
      'records.trashRestore': '还原',
      'records.trashRestoring': '还原中…',
      'records.trashRestored': '已还原到：{path}',
      'records.trashReason.overwritten': '覆盖前备份',
      'records.trashReason.remote-deleted': '远端删除备份',
      'records.trashReason.deleted': '删除前备份',
      'records.trashReason.force-pull': '全量恢复前备份',
      'records.trashReason.other': '安全备份',

      'time.justNow': '刚刚',
      'time.minutesAgo': '{n} 分钟前',
      'time.hoursAgo': '{n} 小时前',
      'time.daysAgo': '{n} 天前',
    }

    const en = {
      'nav.title': 'Simple Sync',
      'page.title': 'Simple Sync & Backup',
      'page.subtitle': 'Lightweight incremental sync for single-user serial multi-device workflows via Jianguoyun WebDAV and GitHub Git.',
      'page.refresh': 'Refresh',
      'page.loading': 'Loading sync state…',
      'page.loadError': 'Failed to load sync state: {message}',
      'page.retry': 'Retry',
      'page.unsaved': 'Unsaved changes',

      'sidebar.label': 'Sync',
      'sidebar.syncing': 'Syncing…',
      'sidebar.tooltipEmpty': 'Simple Sync (Click to sync now, right-click for quick menu)',
      'sidebar.tooltip': 'Simple Sync · {backend}\nLast sync: {time}\n{summary}\n(Click to sync · Right-click for menu)',
      'sidebar.menuTitle': 'Simple Sync Quick Menu',
      'sidebar.backendSwitch': 'Default channel',
      'sidebar.lastSync': 'Last sync',
      'sidebar.neverSynced': 'Never synced',
      'sidebar.quickSync': 'Incremental sync now',
      'sidebar.quickDryRun': 'Preview diff',
      'sidebar.quickVerify': 'Full verify',
      'sidebar.quickMenuAria': 'Open sync quick menu',
      'sidebar.okToast': '✓ ↑{up} ↓{down}',
      'sidebar.okToastDel': '✓ ↑{up} ↓{down} ✕{del}',
      'sidebar.failToast': 'Sync failed',
      'sidebar.cbToast': 'Delete guard triggered',

      'backend.webdav': 'Jianguoyun / WebDAV',
      'backend.webdavShort': 'Jianguoyun WebDAV',
      'backend.git': 'GitHub / Git',
      'backend.gitShort': 'GitHub Git',
      'backend.defaultBadge': 'Default',
      'backend.setDefault': 'Set as default channel',
      'backend.isDefault': 'Default sync channel',
      'backend.testConn': 'Test connection',
      'backend.testing': 'Testing…',
      'backend.syncNowWith': 'Sync with this channel',
      'backend.credMissing': 'No credentials',
      'backend.credSaved': 'Credentials saved',

      'hero.syncNow': 'Sync Now',
      'hero.syncing': 'Syncing…',
      'hero.stopSync': 'Stop Sync',
      'hero.stopping': 'Stopping…',
      'hero.fullMenu': 'Manual Full',
      'hero.modeDryRun': 'Preview Diff (Dry Run)',
      'hero.modeDryRunDesc': 'Scan and compare without writing anything; list pending uploads, downloads, and deletes',
      'hero.modeFullVerify': 'Full Hash Verify Sync',
      'hero.modeFullVerifyDesc': 'Recompute full file hashes on both sides and reconcile completely',
      'hero.modeForcePush': 'Force Push (Local → Remote)',
      'hero.modeForcePushDesc': 'Overwrite remote with local files and remove extra remote files',
      'hero.modeForcePull': 'Force Pull (Remote → Local)',
      'hero.modeForcePullDesc': 'Restore local from remote; replaced local files move to the 7-day recycle bin',
      'hero.lastSyncAt': 'Last sync: {time}',
      'hero.noHistory': 'No sync run yet. Click "Sync Now" to run your first sync.',
      'hero.summaryStats': '↑ Up {up} · ↓ Down {down} · Del {del} · {err}',
      'hero.noErrors': 'No errors',
      'hero.hasErrors': '{count} issue(s)',
      'hero.device': 'Device: {name}',
      'runtime.compatBadge': 'DSH {ver} compat · Sessions: {backend} · Timer: {timer}',

      'progress.preparing': 'Preparing',
      'progress.scanning': 'Scanning local',
      'progress.reading-remote': 'Reading remote manifest',
      'progress.planning': 'Planning changes',
      'progress.syncing': 'Syncing files',
      'progress.stopping': 'Stopping',
      'progress.listing': 'Fetching remote index',
      'progress.comparing': 'Comparing',
      'progress.uploading': 'Uploading',
      'progress.downloading': 'Downloading',
      'progress.deleting': 'Syncing deletions',
      'progress.committing': 'Committing',
      'progress.finalizing': 'Saving baseline',
      'progress.running': 'Sync in progress…',
      'sidebar.stopSync': 'Stop Sync',
      'sidebar.stoppedToast': 'Sync stopped',

      'cb.title': '50% Mass-Delete Circuit Breaker Triggered',
      'cb.desc': 'This sync plans to delete {count} of {total} local files ({pct}%, exceeding the safety threshold) and was paused automatically. Confirm only if you intended this deletion.',
      'cb.descFallback': 'This sync triggered the mass-delete safety circuit breaker and was paused. Confirm to proceed or cancel.',
      'cb.confirm': 'Confirm & Continue Delete',
      'cb.cancel': 'Cancel',

      'dryRun.title': 'Diff Preview (Dry Run · No files modified)',
      'dryRun.up': 'Upload {n}',
      'dryRun.down': 'Download {n}',
      'dryRun.delRemote': 'Delete remote {n}',
      'dryRun.delLocal': 'Delete local {n}',
      'dryRun.empty': 'Local and remote are completely in sync. No transfers needed.',
      'dryRun.execute': 'Run Sync Now',
      'dryRun.close': 'Dismiss',
      'dryRun.act.upload': 'Upload',
      'dryRun.act.download': 'Download',
      'dryRun.act.delete-remote': 'Del Remote',
      'dryRun.act.delete-local': 'Del Local',
      'dryRun.act.conflict': 'Conflict',

      'confirm.forcePushTitle': 'Overwrite remote with local files?',
      'confirm.forcePushBody': 'All enabled local modules will overwrite remote files, and remote files not present locally will be deleted. Make sure this device has the latest data.',
      'confirm.forcePushOk': 'Overwrite Remote',
      'confirm.forcePullTitle': 'Restore local from remote?',
      'confirm.forcePullBody': 'Remote files will overwrite local files and extra local files will be removed. All overwritten or removed local files are automatically backed up in the 7-day recycle bin for one-click restore.',
      'confirm.forcePullOk': 'Restore Local',
      'confirm.cancel': 'Cancel',

      'source.title': 'Sync Sources',
      'source.subtitle': 'Configure both Jianguoyun WebDAV and GitHub Git, switch default channel anytime, or test each connection independently.',
      'source.fillJianguoyun': 'Fill Jianguoyun URL',
      'source.jianguoyunTip': 'Jianguoyun app password: Sign in to Jianguoyun Web → Account Info → Security → Third-party App Management → Add App to generate an app-specific password.',
      'source.webdavUrl': 'WebDAV Server URL',
      'source.webdavRemotePath': 'Remote Folder Path',
      'source.webdavUser': 'Account / Email',
      'source.webdavPass': 'App Password',
      'source.credPlaceholderSaved': 'Stored securely in local credential vault; leave blank to keep',
      'source.credPlaceholderEmpty': 'Enter password / token (stored locally only, never uploaded)',
      'source.gitRepoUrl': 'Repository URL (HTTPS / SSH)',
      'source.gitBranch': 'Branch',
      'source.gitSubdir': 'Remote Subdirectory (optional)',
      'source.gitSubdirPh': 'Leave blank to sync at repository root',
      'source.gitAuthType': 'Authentication',
      'source.gitAuthToken': 'Personal Access Token (HTTPS)',
      'source.gitAuthSsh': 'Local SSH Key',
      'source.gitUser': 'Username (optional)',
      'source.gitUserPh': 'Optional when using a GitHub PAT',
      'source.gitToken': 'GitHub PAT Token',
      'source.proxyTitle': 'Network Proxy (per channel)',
      'source.proxyAuto': 'Auto follow system / Clash Verge',
      'source.proxyAutoRecGit': 'Auto follow system / Clash Verge (Recommended for GitHub)',
      'source.proxyDirect': 'Direct',
      'source.proxyDirectRecWebdav': 'Direct (Recommended for Jianguoyun)',
      'source.proxyCustom': 'Custom proxy URL',
      'source.proxyDetected': 'Detected system proxy: {server}',
      'source.proxyDetectedInactive': 'Detected proxy config (inactive): {server}',
      'source.proxyNone': 'No system proxy detected; enter custom URL (e.g. http://127.0.0.1:7897)',
      'source.testOk': 'Connected · {ms} ms · {proxy}',
      'source.testFail': 'Connection failed: {message}',
      'source.proxyDirectLabel': 'Direct',
      'source.proxyViaLabel': 'Proxy {proxy}',
      'source.deviceTitle': 'Device & Auto Sync',
      'source.deviceName': 'Device Name',
      'source.deviceNamePh': 'Identifies this machine in sync logs',
      'source.autoOnStartup': 'Delayed auto-sync on startup',
      'source.autoOnStartupDesc': 'Run one incremental sync automatically after DSH launches',
      'source.startupDelay': 'Delay (sec)',
      'source.autoInterval': 'Periodic auto-sync interval',
      'source.intervalOff': 'Off',
      'source.interval15': 'Every 15 min',
      'source.interval30': 'Every 30 min',
      'source.interval60': 'Every 60 min',
      'source.save': 'Save Configuration',
      'source.saving': 'Saving…',
      'source.saved': 'Saved',
      'source.saveError': 'Save failed: {message}',

      'content.title': 'Sync Content & Directory Mapping',
      'content.subtitle': 'Choose which modules to sync. Full session history is preserved by default with incremental updates.',
      'content.filesStat': '{files} files · {size}',
      'content.pluginsStat': '{count} plugin(s)',
      'content.sessionsStat': '{count} session(s) · {size}',
      'content.workspacesStat': '{count} workspace(s)',
      'content.schedulesStat': '{count} task(s)',
      'content.configStat': '{count} item(s)',
      'content.secretsExists': 'Present · {size}',
      'content.secretsMissing': 'Not found locally',
      'content.emptyStat': '0 files',
      'content.mod.plugins': 'Plugins & Enablement Config',
      'content.mod.pluginsDesc': 'Sync installed plugin list, toggle state, and plugin patch configuration',
      'content.mod.sessions': 'Full Session History',
      'content.mod.sessionsDesc': 'Sync all conversation logs (JSONL) incrementally without trimming history',
      'content.excludeBgSessions': 'Exclude background auto-task sub-sessions (on by default, skips Mnemon task/review/run)',
      'content.mod.workspaces': 'Workspaces',
      'content.mod.workspacesDesc': 'Sync workspace list and resolve cross-machine folders via path mappings',
      'content.autoCreateWorkspaces': 'Auto-create missing local workspace directories and register them (skips if drive is missing)',
      'content.syncWorkspaceDeletions': 'Sync workspace deletions across devices (removes DSH registration only, keeps local files)',
      'content.syncMultiDirEnvironments': 'Sync multi-directory workspace environments (DSH 0.4; extra folders use strict path mapping)',
      'content.mod.schedules': 'Scheduled Tasks',
      'content.mod.schedulesDesc': 'Sync scheduled tasks with cross-device workspace ID remapping (supports DSH 0.4 v3)',
      'content.allowMultiDeviceSchedules': 'Allow synced schedules to run on multiple devices simultaneously (off by default; imported tasks are paused)',
      'content.mod.skills': 'Skills',
      'content.mod.skillsDesc': 'Sync custom local and global skill directories',
      'content.mod.config': 'Core Configuration',
      'content.mod.configDesc': 'Select which DSH core configuration groups to include',
      'content.cfg.settings': 'General Settings',
      'content.cfg.models': 'Model Providers',
      'content.cfg.mcp': 'MCP Servers',
      'content.cfg.prompts': 'Prompts',
      'content.mod.pluginData': 'Plugin Data',
      'content.mod.pluginDataDesc': 'Sync Mnemon memory, prompts, themes, cost-meter, rules, and discovered storages',
      'content.pluginDataExpand': 'Configure discovered plugin data & custom paths',
      'content.pd.mnemon': 'Mnemon Memory',
      'content.pd.prompts': 'Prompts Data',
      'content.pd.dreamSkin': 'Dream Skin / Theme',
      'content.pd.costMeter': 'Cost Meter',
      'content.pd.dshContext': 'DSH Context',
      'content.pd.cuwinRules': 'CUWin Rules & Recipes',
      'content.pd.pluginDataDir': 'Plugin Data Dir (plugin-data)',
      'content.pd.discoveredStorages': 'Auto-discovered storages/ folders',
      'content.discoveredListTitle': 'Auto-discovered local plugin data items',
      'content.customPathsTitle': 'Custom Extra Sync Paths',
      'content.customPathsPh': 'Add extra file or directory path (absolute or ${USER_HOME}/...)',
      'content.customPathsAdd': 'Add Path',
      'content.customPathsEmpty': 'No custom extra paths added',
      'content.mod.attachments': 'Session Attachments',
      'content.mod.attachmentsDesc': 'Off by default; syncs uploaded images and file attachments up to size limit',
      'content.attachmentMaxMB': 'Max file size (MB)',
      'content.mod.secrets': 'Encrypted Secrets Sync',
      'content.mod.secretsDesc': 'Off by default; encrypts credentials with AES-256-GCM before syncing',
      'content.secretsPassLabel': 'Session encryption passphrase (min 4 chars)',
      'content.secretsPassPh': 'Enter temporary encrypt/decrypt passphrase',
      'content.secretsPassWarn': 'Security notice: Passphrase is kept in memory for this sync only and is never saved or uploaded. Enter the same passphrase on other devices to decrypt.',
      'content.saveInline': 'Save Content & Mapping Changes',

      'paths.collapseTitle': 'Auto-Detected Directories & Cross-Device Path Mappings',
      'paths.detectedTitle': 'Detected Local Directories (Read-Only)',
      'paths.mappingsTitle': 'Cross-Device Path Mappings',
      'paths.mappingsDesc': 'Map remote paths to local paths when drive letters or usernames differ across devices.',
      'paths.remotePh': 'Remote path (e.g. D:\\Projects or /Users/alice/work)',
      'paths.localPh': 'Local path (e.g. E:\\Projects)',
      'paths.addMapping': 'Add Mapping',
      'paths.emptyMappings': 'No manual path mappings configured (standard dirs are normalized via ${DSH_HOME} / ${USER_HOME}).',
      'paths.unmappedTitle': 'Unmapped Remote Workspaces',
      'paths.unmappedApply': 'Map',
      'paths.delete': 'Remove',

      'records.title': 'Sync History & 7-Day Safety Recycle Bin',
      'records.tabHistory': 'Recent Sync History',
      'records.tabTrash': '7-Day Recycle Bin',
      'records.historyEmpty': 'No sync records yet.',
      'records.statusOk': 'Success',
      'records.statusFail': 'Failed',
      'records.statusCb': 'Paused',
      'records.statusDry': 'Dry Run',
      'records.mode.incremental': 'Incremental',
      'records.mode.full-verify': 'Full Verify',
      'records.mode.force-push': 'Force Push',
      'records.mode.force-pull': 'Force Pull',
      'records.warningsToggle': '{count} warning(s) / details',
      'records.trashDesc': 'Local files overwritten or deleted by sync are automatically backed up here for 7 days for one-click restore.',
      'records.trashEmpty': 'Recycle bin is empty. No local files have been overwritten or removed in the past 7 days.',
      'records.trashRefresh': 'Refresh',
      'records.trashClear': 'Clear Recycle Bin',
      'records.trashClearConfirm': 'Confirm clear all {count}?',
      'records.trashRestore': 'Restore',
      'records.trashRestoring': 'Restoring…',
      'records.trashRestored': 'Restored to: {path}',
      'records.trashReason.overwritten': 'Before overwrite',
      'records.trashReason.remote-deleted': 'Deleted remotely',
      'records.trashReason.deleted': 'Before delete',
      'records.trashReason.force-pull': 'Before force pull',
      'records.trashReason.other': 'Safety backup',

      'time.justNow': 'just now',
      'time.minutesAgo': '{n}m ago',
      'time.hoursAgo': '{n}h ago',
      'time.daysAgo': '{n}d ago',
    }

    // ---- Helpers -----------------------------------------------------------
    let pluginCtxRef = null

    function formatTemplate(str, params) {
      if (!params || typeof str !== 'string') return str
      return str.replace(/\{(\w+)\}/g, (_, k) => (params[k] !== undefined && params[k] !== null ? String(params[k]) : `{${k}}`))
    }

    function fallbackTranslate(key, params) {
      const isEn = typeof navigator !== 'undefined' && navigator.language && !navigator.language.toLowerCase().startsWith('zh')
      const dict = isEn ? en : zh
      const raw = dict[key] !== undefined ? dict[key] : (zh[key] !== undefined ? zh[key] : key)
      return formatTemplate(raw, params)
    }

    function createTranslator(slotT) {
      return (key, params) => {
        if (typeof slotT === 'function') {
          try {
            const out = slotT(key, params)
            if (typeof out === 'string' && out !== key && out !== `${NS}.${key}`) {
              return formatTemplate(out, params)
            }
          } catch {}
        }
        if (pluginCtxRef && pluginCtxRef.locale) {
          try {
            const bound = typeof pluginCtxRef.locale.bind === 'function' ? pluginCtxRef.locale.bind(NS) : null
            if (bound) {
              const out = bound(key, params)
              if (typeof out === 'string' && out !== key && out !== `${NS}.${key}`) {
                return formatTemplate(out, params)
              }
            }
          } catch {}
        }
        return fallbackTranslate(key, params)
      }
    }

    function formatBytes(bytes) {
      const n = Number(bytes) || 0
      if (n < 1024) return `${n} B`
      if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
      if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(2)} MB`
      return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`
    }

    function formatDuration(ms) {
      const n = Number(ms) || 0
      if (n < 1000) return `${Math.round(n)} ms`
      if (n < 60000) return `${(n / 1000).toFixed(1)} s`
      const m = Math.floor(n / 60000)
      const s = Math.round((n % 60000) / 1000)
      return `${m}m ${s}s`
    }

    function formatTimestamp(ts) {
      if (!ts) return '—'
      const d = new Date(ts)
      if (Number.isNaN(d.getTime())) return '—'
      const pad = (v) => String(v).padStart(2, '0')
      return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
    }

    function formatRelativeTime(ts, t) {
      if (!ts) return t('sidebar.neverSynced')
      const diff = Math.max(0, Date.now() - Number(ts))
      const sec = Math.floor(diff / 1000)
      if (sec < 45) return t('time.justNow')
      const min = Math.floor(sec / 60)
      if (min < 60) return t('time.minutesAgo', { n: min })
      const hr = Math.floor(min / 60)
      if (hr < 24) return t('time.hoursAgo', { n: hr })
      const days = Math.floor(hr / 24)
      return t('time.daysAgo', { n: days })
    }

    function summarizeStats(result, t) {
      if (!result) return t('hero.noHistory')
      if (result.error && (!result.stats || (result.stats.uploaded === 0 && result.stats.downloaded === 0))) {
        return result.summaryText || result.error
      }
      const st = result.stats || {}
      const up = Number(st.uploaded || 0)
      const down = Number(st.downloaded || 0)
      const del = Number(st.deletedRemote || 0) + Number(st.deletedLocal || 0)
      const failed = Number(st.failed || 0) + (result.ok === false ? 1 : 0)
      const errText = failed > 0 ? t('hero.hasErrors', { count: Math.max(1, Number(st.failed || 0)) }) : t('hero.noErrors')
      return t('hero.summaryStats', { up, down, del, err: errText })
    }

    function cloneJson(v) {
      try {
        return JSON.parse(JSON.stringify(v))
      } catch {
        return v
      }
    }

    function readModuleStat(modulesInfo, key) {
      if (!modulesInfo) return null
      let item = null
      if (Array.isArray(modulesInfo)) {
        item = modulesInfo.find((m) => m && (m.id === key || m.key === key || m.name === key)) || null
      } else if (typeof modulesInfo === 'object') {
        item = modulesInfo[key] || null
      }
      if (!item || typeof item !== 'object') return null
      const files = Number(item.files ?? item.fileCount ?? item.count ?? 0)
      const bytes = Number(item.bytes ?? item.totalBytes ?? item.size ?? 0)
      return { files, bytes, raw: item }
    }

    function normalizeDiscoveredPluginData(raw) {
      if (!raw) return []
      if (Array.isArray(raw)) return raw
      if (typeof raw === 'object') {
        const list = []
        if (Array.isArray(raw.items)) list.push(...raw.items)
        if (Array.isArray(raw.storages)) list.push(...raw.storages)
        if (list.length > 0) return list
        for (const [k, v] of Object.entries(raw)) {
          if (v && typeof v === 'object') {
            list.push({ id: k, name: v.label || v.name || k, ...v })
          }
        }
        return list
      }
      return []
    }

    function normalizeDryRunActions(result) {
      if (!result) return []
      const raw = result.actions || result.plan || result.operations
      if (Array.isArray(raw)) {
        return raw.map((item, idx) => ({
          key: `${idx}-${item.relPath || item.path || ''}`,
          action: item.action || item.type || item.op || 'unknown',
          relPath: item.relPath || item.path || String(item),
          size: item.size ?? item.bytes ?? null,
          reason: item.reason || '',
        }))
      }
      if (raw && typeof raw === 'object') {
        const out = []
        const buckets = [
          ['upload', raw.upload || raw.uploads],
          ['download', raw.download || raw.downloads],
          ['delete-remote', raw.deleteRemote || raw.deletesRemote],
          ['delete-local', raw.deleteLocal || raw.deletesLocal],
        ]
        for (const [act, arr] of buckets) {
          if (Array.isArray(arr)) {
            arr.forEach((item, idx) => {
              const rp = typeof item === 'string' ? item : (item?.relPath || item?.path || '')
              out.push({
                key: `${act}-${idx}-${rp}`,
                action: act,
                relPath: rp,
                size: typeof item === 'object' ? (item.size ?? item.bytes ?? null) : null,
                reason: typeof item === 'object' ? (item.reason || '') : '',
              })
            })
          }
        }
        return out
      }
      return []
    }

    function extractUnmappedWorkspaces(state) {
      const found = []
      const seen = new Set()
      const push = (p) => {
        const s = String(p || '').trim()
        if (!s || seen.has(s)) return
        seen.add(s)
        found.push(s)
      }
      const candidates = [
        state?.env?.unmappedWorkspaces,
        state?.modulesInfo?.unmappedWorkspaces,
        state?.modulesInfo?.workspaces?.unmapped,
        state?.lastResult?.unmappedWorkspaces,
      ]
      for (const arr of candidates) {
        if (Array.isArray(arr)) {
          for (const item of arr) {
            push(typeof item === 'string' ? item : (item?.remotePath || item?.path || ''))
          }
        }
      }
      const existing = state?.config?.pathMappings || {}
      return found.filter((p) => !existing[p])
    }

    async function apiFetch(path, options = {}) {
      const init = {
        method: options.method || 'GET',
        headers: {
          Accept: 'application/json',
          ...(options.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
        ...(options.signal !== undefined ? { signal: options.signal } : {}),
      }
      const resp = await fetch(path, init)
      let data = null
      const text = await resp.text()
      if (text) {
        try {
          data = JSON.parse(text)
        } catch {
          data = { ok: false, error: text }
        }
      }
      if (!resp.ok) {
        const msg = data?.error || data?.message || `HTTP ${resp.status}`
        const err = new Error(msg)
        err.data = data
        err.status = resp.status
        throw err
      }
      return data
    }

    // A lightweight Host revision covers UI, scheduled, and tool-triggered syncs.
    function observeSessionRefresh(ctx) {
      let disposed = false
      let timer = null
      let polling = false
      let observed = null
      let requested = 0
      let completed = 0
      let refreshing = false
      let pollController = null
      let pollTimeout = null
      let repoll = false

      async function refreshSessions() {
        if (disposed || refreshing || requested === completed) return
        let sessions
        try {
          sessions = typeof ctx.get === 'function' ? ctx.get('sessions') : ctx.sessions
        } catch {
          return
        }
        if (typeof sessions?.refresh !== 'function') return

        const target = requested
        refreshing = true
        let succeeded = false
        try {
          // The first call can join a list pull started before sync finished.
          // A second pull starts after that one settles and includes the sync.
          await sessions.refresh()
          if (disposed) return
          await sessions.refresh()
          if (!disposed) {
            completed = target
            succeeded = true
          }
        } catch {
          // Keep the request pending for a later poll or connection reset.
        } finally {
          refreshing = false
          if (succeeded && !disposed && requested !== completed) void refreshSessions()
        }
      }

      function requestRefresh() {
        if (disposed) return
        requested += 1
        void refreshSessions()
      }

      function schedulePoll() {
        if (disposed) return
        if (timer !== null) clearTimeout(timer)
        timer = setTimeout(() => {
          timer = null
          void poll()
        }, 5000)
      }

      async function poll() {
        if (disposed || polling) return
        polling = true
        const controller = new AbortController()
        pollController = controller
        pollTimeout = setTimeout(() => controller.abort(), 10000)
        try {
          const state = await apiFetch('api/simple-sync/refresh-state', { signal: controller.signal })
          if (disposed || controller.signal.aborted || typeof state?.instanceId !== 'string' || !state.instanceId ||
            !Number.isSafeInteger(state.revision) || state.revision < 0 ||
            typeof state.running !== 'boolean') return
          if (!state.running) {
            const changed = observed !== null &&
              (observed.instanceId !== state.instanceId || observed.revision !== state.revision)
            if (changed || (observed === null && state.revision > 0)) requestRefresh()
            observed = { instanceId: state.instanceId, revision: state.revision }
            void refreshSessions()
          }
        } catch {
          // Do not advance the observed revision on network or response errors.
        } finally {
          clearTimeout(pollTimeout)
          pollTimeout = null
          pollController = null
          polling = false
          if (repoll && !disposed) {
            repoll = false
            void poll()
          } else {
            schedulePoll()
          }
        }
      }

      function pollSoon() {
        if (disposed) return
        if (timer !== null) {
          clearTimeout(timer)
          timer = null
        }
        if (polling) {
          repoll = true
          pollController?.abort()
        } else {
          void poll()
        }
      }

      const stopReset = typeof ctx.on === 'function'
        ? ctx.on('connection/reset', () => {
          requestRefresh()
          pollSoon()
        })
        : null
      const onVisibility = () => {
        if (document.visibilityState === 'visible') pollSoon()
      }
      if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibility)
      void poll()

      return () => {
        disposed = true
        pollController?.abort()
        if (timer !== null) clearTimeout(timer)
        if (pollTimeout !== null) clearTimeout(pollTimeout)
        if (typeof stopReset === 'function') stopReset()
        if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility)
      }
    }

    // ---- Shared Client Store (syncs Sidebar + Settings Page) ---------------
    function createSyncStore() {
      let snapshot = {
        loading: false,
        loaded: false,
        error: null,
        state: null,
        trash: [],
        trashLoading: false,
        syncing: false,
        lastSyncError: null,
        lastDryRun: null,
        circuitBreaker: null, // { info, params }
        sidebarFeedback: null, // { kind: 'ok'|'err'|'warn', text, ts }
      }
      const listeners = new Set()
      let pollTimer = null
      let feedbackTimer = null
      let activeStateReq = null

      function emit() {
        for (const fn of [...listeners]) {
          try { fn() } catch {}
        }
      }

      function update(patch) {
        snapshot = { ...snapshot, ...patch }
        emit()
      }

      function setSidebarFeedback(kind, text) {
        if (feedbackTimer) {
          clearTimeout(feedbackTimer)
          feedbackTimer = null
        }
        update({ sidebarFeedback: { kind, text, ts: Date.now() } })
        feedbackTimer = setTimeout(() => {
          feedbackTimer = null
          update({ sidebarFeedback: null })
        }, 4000)
      }

      function stopPolling() {
        if (pollTimer) {
          clearInterval(pollTimer)
          pollTimer = null
        }
      }

      function startPolling() {
        if (pollTimer) return
        pollTimer = setInterval(() => {
          void fetchState({ silent: true })
        }, 650)
      }

      async function fetchState({ silent = false } = {}) {
        if (activeStateReq && silent) return activeStateReq
        if (!silent) update({ loading: true, error: null })
        const req = (async () => {
          try {
            const data = await apiFetch('api/simple-sync/state')
            const isRunning = Boolean(data?.progress?.running)
            update({
              loading: false,
              loaded: true,
              error: null,
              state: data,
              syncing: snapshot.syncing || isRunning,
            })
            if (isRunning) {
              startPolling()
            } else if (!snapshot.syncing) {
              stopPolling()
            }
            return data
          } catch (err) {
            if (!silent) {
              update({ loading: false, error: err?.message || String(err) })
            }
            return null
          } finally {
            activeStateReq = null
          }
        })()
        activeStateReq = req
        return req
      }

      async function fetchTrash() {
        update({ trashLoading: true })
        try {
          const data = await apiFetch('api/simple-sync/trash')
          update({
            trashLoading: false,
            trash: Array.isArray(data?.entries) ? data.entries : [],
          })
          return data
        } catch (err) {
          update({ trashLoading: false })
          throw err
        }
      }

      async function saveConfig(nextConfig) {
        const res = await apiFetch('api/simple-sync/config', {
          method: 'POST',
          body: nextConfig,
        })
        await fetchState({ silent: true })
        return res
      }

      async function saveCredentials(creds) {
        const res = await apiFetch('api/simple-sync/credentials', {
          method: 'POST',
          body: creds,
        })
        await fetchState({ silent: true })
        return res
      }

      async function testConnection(payload) {
        return apiFetch('api/simple-sync/test', {
          method: 'POST',
          body: payload,
        })
      }

      async function runSync(params = {}, t = fallbackTranslate) {
        if (snapshot.syncing) {
          return { ok: false, busy: true }
        }
        update({
          syncing: true,
          stopping: false,
          lastSyncError: null,
          circuitBreaker: null,
          ...(params.dryRun ? { lastDryRun: null } : {}),
        })
        startPolling()
        try {
          const result = await apiFetch('api/simple-sync/sync', {
            method: 'POST',
            body: {
              ...(params.backend ? { backend: params.backend } : {}),
              mode: params.mode || 'incremental',
              dryRun: Boolean(params.dryRun),
              bypassCircuitBreaker: Boolean(params.bypassCircuitBreaker),
              ...(params.secretsPassphrase ? { secretsPassphrase: params.secretsPassphrase } : {}),
            },
          })

          if (result?.circuitBreakerTriggered) {
            update({
              circuitBreaker: {
                info: result.circuitBreakerTriggered,
                params: { ...params },
              },
            })
            setSidebarFeedback('warn', t('sidebar.cbToast'))
          } else if (result?.aborted) {
            const msg = result?.summaryText || result?.error || t('sidebar.stoppedToast')
            update({ lastSyncError: msg })
            setSidebarFeedback('warn', t('sidebar.stoppedToast'))
          } else if (params.dryRun) {
            update({ lastDryRun: result })
          } else if (result?.ok) {
            const st = result.stats || {}
            const up = Number(st.uploaded || 0)
            const down = Number(st.downloaded || 0)
            const del = Number(st.deletedRemote || 0) + Number(st.deletedLocal || 0)
            setSidebarFeedback(
              'ok',
              del > 0
                ? t('sidebar.okToastDel', { up, down, del })
                : t('sidebar.okToast', { up, down }),
            )
          } else {
            const msg = result?.error || result?.summaryText || t('sidebar.failToast')
            update({ lastSyncError: msg })
            setSidebarFeedback('err', t('sidebar.failToast'))
          }
          return result
        } catch (err) {
          const msg = err?.message || String(err)
          update({ lastSyncError: msg })
          setSidebarFeedback('err', t('sidebar.failToast'))
          return { ok: false, error: msg }
        } finally {
          stopPolling()
          update({ syncing: false, stopping: false })
          void fetchState({ silent: true })
          void fetchTrash().catch(() => {})
        }
      }

      async function stopSync(t = fallbackTranslate) {
        if (snapshot.stopping) return { ok: true, stopping: true }
        update({ stopping: true })
        try {
          const res = await apiFetch('api/simple-sync/stop', {
            method: 'POST',
            body: {},
          })
          if (!res?.ok) {
            update({ stopping: false })
          } else {
            setSidebarFeedback('warn', t('sidebar.stoppedToast'))
          }
          return res
        } catch (err) {
          update({ stopping: false })
          return { ok: false, error: err?.message || String(err) }
        }
      }

      async function restoreTrash(id) {
        const res = await apiFetch('api/simple-sync/restore', {
          method: 'POST',
          body: { id },
        })
        await fetchTrash().catch(() => {})
        return res
      }

      async function clearTrash() {
        const res = await apiFetch('api/simple-sync/trash-clear', {
          method: 'POST',
          body: {},
        })
        await fetchTrash().catch(() => {})
        return res
      }

      function dismissDryRun() {
        update({ lastDryRun: null })
      }

      function dismissCircuitBreaker() {
        update({ circuitBreaker: null })
      }

      function dismissSyncError() {
        update({ lastSyncError: null })
      }

      function dispose() {
        stopPolling()
        if (feedbackTimer) {
          clearTimeout(feedbackTimer)
          feedbackTimer = null
        }
      }

      return {
        getSnapshot: () => snapshot,
        subscribe: (fn) => {
          listeners.add(fn)
          return () => listeners.delete(fn)
        },
        fetchState,
        fetchTrash,
        saveConfig,
        saveCredentials,
        testConnection,
        runSync,
        stopSync,
        restoreTrash,
        clearTrash,
        dismissDryRun,
        dismissCircuitBreaker,
        dismissSyncError,
        dispose,
      }
    }

    const store = createSyncStore()

    function useSyncStore() {
      return useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
    }

    // ---- SVG Icons ---------------------------------------------------------
    function SyncArrowsIcon({ size = 16, active = false, spinning = false, className = '' }) {
      const cls = ['ssync-icon', spinning ? 'ssync-spin' : '', className].filter(Boolean).join(' ')
      return h('svg', {
        className: cls,
        width: size,
        height: size,
        viewBox: '0 0 20 20',
        fill: 'none',
        'aria-hidden': 'true',
        style: active ? { color: 'var(--dsw-alias-brand-primary)' } : undefined,
      },
        h('path', {
          d: 'M4.5 9.2A5.6 5.6 0 0 1 14.7 6.3',
          stroke: 'currentColor',
          strokeWidth: '1.7',
          strokeLinecap: 'round',
        }),
        h('path', {
          d: 'M12.6 3.9L15.1 6.6L11.8 7.5',
          stroke: 'currentColor',
          strokeWidth: '1.6',
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
        }),
        h('path', {
          d: 'M15.5 10.8A5.6 5.6 0 0 1 5.3 13.7',
          stroke: 'currentColor',
          strokeWidth: '1.7',
          strokeLinecap: 'round',
        }),
        h('path', {
          d: 'M7.4 16.1L4.9 13.4L8.2 12.5',
          stroke: 'currentColor',
          strokeWidth: '1.6',
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
        }),
      )
    }

    function ChevronIcon({ size = 13, open = false }) {
      return h('svg', {
        className: 'ssync-chevron',
        'data-open': open ? 'true' : 'false',
        width: size,
        height: size,
        viewBox: '0 0 16 16',
        fill: 'none',
        'aria-hidden': 'true',
      },
        h('path', {
          d: 'M4 6l4 4 4-4',
          stroke: 'currentColor',
          strokeWidth: '1.5',
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
        }),
      )
    }

    function MoreDotsIcon({ size = 14 }) {
      return h('svg', {
        width: size,
        height: size,
        viewBox: '0 0 16 16',
        fill: 'currentColor',
        'aria-hidden': 'true',
      },
        h('circle', { cx: 3.5, cy: 8, r: 1.2 }),
        h('circle', { cx: 8, cy: 8, r: 1.2 }),
        h('circle', { cx: 12.5, cy: 8, r: 1.2 }),
      )
    }

    function CloudIcon({ size = 15 }) {
      return h('svg', {
        width: size,
        height: size,
        viewBox: '0 0 20 20',
        fill: 'none',
        'aria-hidden': 'true',
      },
        h('path', {
          d: 'M6.2 15.2h8.2a3.3 3.3 0 0 0 .4-6.58A4.8 4.8 0 0 0 5.5 7.4a3.4 3.4 0 0 0 .7 7.8Z',
          stroke: 'currentColor',
          strokeWidth: '1.5',
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
        }),
      )
    }

    function GitIcon({ size = 15 }) {
      return h('svg', {
        width: size,
        height: size,
        viewBox: '0 0 20 20',
        fill: 'none',
        'aria-hidden': 'true',
      },
        h('circle', { cx: 6, cy: 5.5, r: 2, stroke: 'currentColor', strokeWidth: '1.5' }),
        h('circle', { cx: 6, cy: 14.5, r: 2, stroke: 'currentColor', strokeWidth: '1.5' }),
        h('circle', { cx: 14, cy: 8.5, r: 2, stroke: 'currentColor', strokeWidth: '1.5' }),
        h('path', {
          d: 'M6 7.5v5M6 12.5c0-2.5 8-1 8-2',
          stroke: 'currentColor',
          strokeWidth: '1.5',
          strokeLinecap: 'round',
        }),
      )
    }

    function AlertIcon({ size = 15 }) {
      return h('svg', {
        width: size,
        height: size,
        viewBox: '0 0 20 20',
        fill: 'none',
        'aria-hidden': 'true',
      },
        h('path', {
          d: 'M10 3.2L17.4 16H2.6L10 3.2Z',
          stroke: 'currentColor',
          strokeWidth: '1.5',
          strokeLinejoin: 'round',
        }),
        h('path', { d: 'M10 8v3.6', stroke: 'currentColor', strokeWidth: '1.6', strokeLinecap: 'round' }),
        h('circle', { cx: 10, cy: 13.9, r: 0.9, fill: 'currentColor' }),
      )
    }

    function ShieldIcon({ size = 14 }) {
      return h('svg', {
        width: size,
        height: size,
        viewBox: '0 0 20 20',
        fill: 'none',
        'aria-hidden': 'true',
      },
        h('path', {
          d: 'M10 2.8L16.2 5.4v4.4c0 3.7-2.6 6.4-6.2 7.5-3.6-1.1-6.2-3.8-6.2-7.5V5.4L10 2.8Z',
          stroke: 'currentColor',
          strokeWidth: '1.5',
          strokeLinejoin: 'round',
        }),
      )
    }

    // ---- Shared Small Controls ---------------------------------------------
    function SwitchControl({ checked, disabled, onChange, label }) {
      return h('button', {
        type: 'button',
        role: 'switch',
        'aria-checked': checked ? 'true' : 'false',
        'aria-label': label,
        disabled: Boolean(disabled),
        className: 'ssync-switch',
        'data-checked': checked ? 'true' : 'false',
        onClick: () => {
          if (!disabled && onChange) onChange(!checked)
        },
      }, h('span', { className: 'ssync-switchKnob' }))
    }

    function ProgressBar({ progress, syncing, t }) {
      if (!syncing && !progress?.running) return null
      const current = Number(progress?.current || 0)
      const total = Number(progress?.total || 0)
      const determinate = total > 0
      const pct = determinate ? Math.max(2, Math.min(100, Math.round((current / total) * 100))) : 0
      const phaseKey = progress?.phase ? `progress.${progress.phase}` : 'progress.running'
      const phaseLabel = t(phaseKey)
      const msg = progress?.message || phaseLabel
      return h('div', { className: 'ssync-progressWrap', role: 'progressbar', 'aria-valuemin': 0, 'aria-valuemax': determinate ? total : undefined, 'aria-valuenow': determinate ? current : undefined },
        h('div', { className: 'ssync-progressMeta' },
          h('span', { className: 'ssync-progressPhase' }, phaseLabel),
          h('span', { className: 'ssync-progressMsg' }, msg),
          determinate ? h('span', { className: 'ssync-progressCount' }, `${current} / ${total} (${pct}%)`) : null,
        ),
        h('div', { className: 'ssync-progressTrack' },
          determinate
            ? h('div', { className: 'ssync-progressFill', style: { width: `${pct}%` } })
            : h('div', { className: 'ssync-progressIndet' }),
        ),
      )
    }

    function ConfirmModal({ open, title, body, confirmText, cancelText, danger = true, onConfirm, onCancel }) {
      const cancelBtnRef = useRef(null)

      useEffect(() => {
        if (!open) return undefined
        const prevFocused = document.activeElement
        if (cancelBtnRef.current) {
          try { cancelBtnRef.current.focus() } catch {}
        }
        const onKeyDown = (e) => {
          if (e.key === 'Escape') {
            e.preventDefault()
            onCancel()
          }
        }
        window.addEventListener('keydown', onKeyDown)
        return () => {
          window.removeEventListener('keydown', onKeyDown)
          if (prevFocused && typeof prevFocused.focus === 'function') {
            try { prevFocused.focus() } catch {}
          }
        }
      }, [open, onCancel])

      if (!open || typeof document === 'undefined') return null
      return ReactDOM.createPortal(
        h('div', {
          className: 'ssync-modalBackdrop',
          onMouseDown: (e) => {
            if (e.target === e.currentTarget) onCancel()
          },
        },
          h('div', {
            className: 'ssync-modal',
            role: 'dialog',
            'aria-modal': 'true',
            'aria-labelledby': 'ssync-modal-title',
          },
            h('div', { className: 'ssync-modalHeader' },
              h('span', { className: danger ? 'ssync-modalIcon ssync-modalIconWarn' : 'ssync-modalIcon' }, h(AlertIcon, { size: 18 })),
              h('h3', { id: 'ssync-modal-title', className: 'ssync-modalTitle' }, title),
            ),
            h('p', { className: 'ssync-modalBody' }, body),
            h('div', { className: 'ssync-modalActions' },
              h('button', {
                ref: cancelBtnRef,
                type: 'button',
                className: 'ssync-btn ssync-btnGhost',
                onClick: onCancel,
              }, cancelText),
              h('button', {
                type: 'button',
                className: danger ? 'ssync-btn ssync-btnDanger' : 'ssync-btn ssync-btnPrimary',
                onClick: onConfirm,
              }, confirmText),
            ),
          ),
        ),
        document.body,
      )
    }

    // ---- Slot 1b: Settings Navigation Icon ---------------------------------
    function SimpleSyncNavIcon(props) {
      const size = props?.size || 16
      const active = Boolean(props?.active)
      return h(SyncArrowsIcon, { size, active })
    }

    // ---- Slot 2: Sidebar Footer Quick Action -------------------------------
    function SidebarSyncAction(props) {
      const wide = Boolean(props?.wide)
      const t = useMemo(() => createTranslator(props?.t), [props?.t])
      const snap = useSyncStore()
      const [menuOpen, setMenuOpen] = useState(false)
      const [menuPos, setMenuPos] = useState({ left: 12, bottom: 56 })
      const [switchingBackend, setSwitchingBackend] = useState(false)
      const triggerWrapRef = useRef(null)
      const popoverRef = useRef(null)

      useEffect(() => {
        if (!snap.loaded && !snap.loading) {
          void store.fetchState({ silent: true })
        }
      }, [snap.loaded, snap.loading])

      const computeMenuPos = useCallback(() => {
        const el = triggerWrapRef.current
        if (!el || typeof window === 'undefined') return
        const rect = el.getBoundingClientRect()
        const popW = 276
        const left = Math.max(8, Math.min(window.innerWidth - popW - 8, rect.left))
        const bottom = Math.max(12, window.innerHeight - rect.top + 8)
        setMenuPos({ left, bottom })
      }, [])

      useLayoutEffect(() => {
        if (!menuOpen) return
        computeMenuPos()
        const onResize = () => computeMenuPos()
        window.addEventListener('resize', onResize)
        return () => window.removeEventListener('resize', onResize)
      }, [menuOpen, computeMenuPos])

      useEffect(() => {
        if (!menuOpen) return undefined
        const onDocClick = (e) => {
          if (popoverRef.current && popoverRef.current.contains(e.target)) return
          if (triggerWrapRef.current && triggerWrapRef.current.contains(e.target)) return
          setMenuOpen(false)
        }
        const onKeyDown = (e) => {
          if (e.key === 'Escape') setMenuOpen(false)
        }
        document.addEventListener('mousedown', onDocClick)
        window.addEventListener('keydown', onKeyDown)
        return () => {
          document.removeEventListener('mousedown', onDocClick)
          window.removeEventListener('keydown', onKeyDown)
        }
      }, [menuOpen])

      const cfg = snap.state?.config
      const activeBackend = cfg?.activeBackend || 'webdav'
      const lastResult = snap.state?.lastResult || null
      const isRunning = snap.syncing || Boolean(snap.state?.progress?.running)
      const backendLabel = activeBackend === 'git' ? t('backend.gitShort') : t('backend.webdavShort')
      const lastTime = lastResult?.finishedAt ? formatRelativeTime(lastResult.finishedAt, t) : t('sidebar.neverSynced')
      const lastSummary = lastResult ? summarizeStats(lastResult, t) : t('hero.noHistory')

      const dotState = isRunning
        ? 'running'
        : snap.circuitBreaker
          ? 'warn'
          : lastResult
            ? (lastResult.ok ? 'ok' : 'error')
            : 'idle'

      const tooltipText = lastResult
        ? t('sidebar.tooltip', { backend: backendLabel, time: lastTime, summary: lastSummary })
        : t('sidebar.tooltipEmpty')

      const handleQuickSync = useCallback(() => {
        if (isRunning) return
        void store.runSync({ mode: 'incremental' }, t)
      }, [isRunning, t])

      const handleSwitchBackend = useCallback(async (nextBackend) => {
        if (!cfg || cfg.activeBackend === nextBackend || switchingBackend) return
        setSwitchingBackend(true)
        try {
          await store.saveConfig({ activeBackend: nextBackend })
        } finally {
          setSwitchingBackend(false)
        }
      }, [cfg, switchingBackend])

      const popoverNode = menuOpen && typeof document !== 'undefined'
        ? ReactDOM.createPortal(
          h('div', {
            ref: popoverRef,
            className: 'ssync-popover ssync-sbPopover',
            role: 'dialog',
            'aria-label': t('sidebar.menuTitle'),
            style: { left: `${menuPos.left}px`, bottom: `${menuPos.bottom}px` },
          },
            h('div', { className: 'ssync-popHead' },
              h('span', { className: 'ssync-popTitle' }, t('sidebar.menuTitle')),
              h('span', { className: 'ssync-dot', 'data-state': dotState }),
            ),
            h('div', { className: 'ssync-popSection' },
              h('div', { className: 'ssync-popLabel' }, t('sidebar.backendSwitch')),
              h('div', { className: 'ssync-segRow' },
                h('button', {
                  type: 'button',
                  className: 'ssync-segBtn',
                  'data-active': activeBackend === 'webdav' ? 'true' : 'false',
                  disabled: switchingBackend || isRunning,
                  onClick: () => { void handleSwitchBackend('webdav') },
                }, h(CloudIcon, { size: 13 }), h('span', null, t('backend.webdavShort'))),
                h('button', {
                  type: 'button',
                  className: 'ssync-segBtn',
                  'data-active': activeBackend === 'git' ? 'true' : 'false',
                  disabled: switchingBackend || isRunning,
                  onClick: () => { void handleSwitchBackend('git') },
                }, h(GitIcon, { size: 13 }), h('span', null, t('backend.gitShort'))),
              ),
            ),
            h('div', { className: 'ssync-popSummaryBox' },
              h('div', { className: 'ssync-popSummaryMeta' },
                h('span', null, t('sidebar.lastSync')),
                h('span', null, lastTime),
              ),
              h('div', { className: 'ssync-popSummaryText' }, lastSummary),
            ),
            isRunning ? h(ProgressBar, { progress: snap.state?.progress, syncing: isRunning, t }) : null,
            h('div', { className: 'ssync-popActions' },
              isRunning
                ? h('button', {
                    type: 'button',
                    className: 'ssync-btn ssync-btnDanger ssync-btnSm ssync-btnFull',
                    disabled: Boolean(snap.stopping),
                    onClick: () => {
                      void store.stopSync(t)
                    },
                  }, h('span', null, snap.stopping ? t('hero.stopping') : t('sidebar.stopSync')))
                : h('button', {
                    type: 'button',
                    className: 'ssync-btn ssync-btnPrimary ssync-btnSm ssync-btnFull',
                    disabled: isRunning,
                    onClick: () => {
                      setMenuOpen(false)
                      void store.runSync({ mode: 'incremental' }, t)
                    },
                  }, h(SyncArrowsIcon, { size: 13, spinning: isRunning }), h('span', null, t('sidebar.quickSync'))),
              h('div', { className: 'ssync-popActionPair' },
                h('button', {
                  type: 'button',
                  className: 'ssync-btn ssync-btnSecondary ssync-btnSm',
                  disabled: isRunning,
                  onClick: () => {
                    setMenuOpen(false)
                    void store.runSync({ mode: 'incremental', dryRun: true }, t)
                  },
                }, t('sidebar.quickDryRun')),
                h('button', {
                  type: 'button',
                  className: 'ssync-btn ssync-btnSecondary ssync-btnSm',
                  disabled: isRunning,
                  onClick: () => {
                    setMenuOpen(false)
                    void store.runSync({ mode: 'full-verify' }, t)
                  },
                }, t('sidebar.quickVerify')),
              ),
            ),
          ),
          document.body,
        )
        : null

      const feedback = snap.sidebarFeedback

      return h('div', {
        ref: triggerWrapRef,
        className: wide ? 'ssync-sbWrap ssync-sbWrapWide' : 'ssync-sbWrap ssync-sbWrapRail',
      },
        h('button', {
          type: 'button',
          className: wide ? 'ssync-sbMain ssync-sbMainWide' : 'ssync-sbMain ssync-sbMainRail',
          title: tooltipText,
          'aria-label': tooltipText,
          disabled: isRunning,
          onClick: handleQuickSync,
          onContextMenu: (e) => {
            e.preventDefault()
            setMenuOpen((v) => !v)
          },
        },
          h('span', { className: 'ssync-sbIconBox' },
            h(SyncArrowsIcon, { size: 15, spinning: isRunning }),
            h('span', { className: 'ssync-sbDot', 'data-state': dotState }),
          ),
          wide
            ? h('span', { className: 'ssync-sbLabel' },
                feedback
                  ? h('span', { className: 'ssync-sbFeedback', 'data-kind': feedback.kind }, feedback.text)
                  : (isRunning ? t('sidebar.syncing') : t('sidebar.label')),
              )
            : null,
        ),
        wide
          ? h('button', {
              type: 'button',
              className: 'ssync-sbMoreBtn',
              title: t('sidebar.quickMenuAria'),
              'aria-label': t('sidebar.quickMenuAria'),
              'aria-expanded': menuOpen ? 'true' : 'false',
              onClick: () => setMenuOpen((v) => !v),
            }, h(MoreDotsIcon, { size: 13 }))
          : null,
        !wide && feedback && typeof document !== 'undefined'
          ? ReactDOM.createPortal(
              h('div', {
                className: 'ssync-railToast',
                'data-kind': feedback.kind,
                role: 'status',
                style: { left: `${menuPos.left + 44}px`, bottom: `${Math.max(16, menuPos.bottom - 34)}px` },
              }, feedback.text),
              document.body,
            )
          : null,
        popoverNode,
      )
    }

    // ---- Slot 1a: Full Settings Page ---------------------------------------
    function SimpleSyncSettingsPage(props) {
      const t = useMemo(() => createTranslator(props?.t), [props?.t])
      const snap = useSyncStore()

      const [draft, setDraft] = useState(null)
      const [dirty, setDirty] = useState(false)
      const [saving, setSaving] = useState(false)
      const [saveMsg, setSaveMsg] = useState(null) // { kind: 'ok'|'err', text }

      const [sourceTab, setSourceTab] = useState('webdav')
      const [showJianguoyunTip, setShowJianguoyunTip] = useState(false)
      const [webdavPassword, setWebdavPassword] = useState('')
      const [gitToken, setGitToken] = useState('')
      const [showWebdavPass, setShowWebdavPass] = useState(false)
      const [showGitToken, setShowGitToken] = useState(false)
      const [secretsPassphrase, setSecretsPassphrase] = useState('')
      const [showSecretsPass, setShowSecretsPass] = useState(false)

      const [testState, setTestState] = useState({ webdav: null, git: null })
      const [testingBackend, setTestingBackend] = useState(null)

      const [fullMenuOpen, setFullMenuOpen] = useState(false)
      const [fullMenuPos, setFullMenuPos] = useState({ top: 0, right: 16 })
      const fullMenuBtnRef = useRef(null)
      const fullMenuRef = useRef(null)

      const [confirmMode, setConfirmMode] = useState(null) // 'force-push' | 'force-pull' | null

      const [pluginDataExpanded, setPluginDataExpanded] = useState(false)
      const [pathsExpanded, setPathsExpanded] = useState(false)
      const [newCustomPath, setNewCustomPath] = useState('')
      const [newMapRemote, setNewMapRemote] = useState('')
      const [newMapLocal, setNewMapLocal] = useState('')
      const [unmappedInputs, setUnmappedInputs] = useState({})

      const [recordsTab, setRecordsTab] = useState('history') // 'history' | 'trash'
      const [expandedHistoryIds, setExpandedHistoryIds] = useState({})
      const [restoringId, setRestoringId] = useState(null)
      const [trashNotice, setTrashNotice] = useState(null)
      const [confirmClearTrash, setConfirmClearTrash] = useState(false)

      // Initial data load
      useEffect(() => {
        void store.fetchState()
        void store.fetchTrash().catch(() => {})
      }, [])

      // Sync draft from server state when not dirty
      useEffect(() => {
        if (!snap.state?.config) return
        if (!dirty || draft === null) {
          const cloned = cloneJson(snap.state.config)
          setDraft(cloned)
          if (draft === null && cloned.activeBackend) {
            setSourceTab(cloned.activeBackend === 'git' ? 'git' : 'webdav')
          }
        }
      }, [snap.state, dirty])

      // Full-mode dropdown positioning & outside click
      useLayoutEffect(() => {
        if (!fullMenuOpen || !fullMenuBtnRef.current || typeof window === 'undefined') return
        const rect = fullMenuBtnRef.current.getBoundingClientRect()
        setFullMenuPos({
          top: Math.min(window.innerHeight - 240, rect.bottom + 6),
          right: Math.max(12, window.innerWidth - rect.right),
        })
      }, [fullMenuOpen])

      useEffect(() => {
        if (!fullMenuOpen) return undefined
        const onDown = (e) => {
          if (fullMenuRef.current && fullMenuRef.current.contains(e.target)) return
          if (fullMenuBtnRef.current && fullMenuBtnRef.current.contains(e.target)) return
          setFullMenuOpen(false)
        }
        const onKey = (e) => {
          if (e.key === 'Escape') setFullMenuOpen(false)
        }
        document.addEventListener('mousedown', onDown)
        window.addEventListener('keydown', onKey)
        return () => {
          document.removeEventListener('mousedown', onDown)
          window.removeEventListener('keydown', onKey)
        }
      }, [fullMenuOpen])

      const updateDraft = useCallback((mutator) => {
        setDraft((prev) => {
          if (!prev) return prev
          const next = cloneJson(prev)
          mutator(next)
          return next
        })
        setDirty(true)
        setSaveMsg(null)
      }, [])

      const handleSaveAll = useCallback(async () => {
        if (!draft || saving) return false
        setSaving(true)
        setSaveMsg(null)
        try {
          await store.saveConfig(draft)
          const credsPayload = {}
          if (webdavPassword.trim()) credsPayload.webdavPassword = webdavPassword.trim()
          if (gitToken.trim()) credsPayload.gitToken = gitToken.trim()
          if (Object.keys(credsPayload).length > 0) {
            await store.saveCredentials(credsPayload)
            setWebdavPassword('')
            setGitToken('')
          }
          setDirty(false)
          setSaveMsg({ kind: 'ok', text: t('source.saved') })
          return true
        } catch (err) {
          setSaveMsg({ kind: 'err', text: t('source.saveError', { message: err?.message || String(err) }) })
          return false
        } finally {
          setSaving(false)
        }
      }, [draft, saving, webdavPassword, gitToken, t])

      const handleTestConnection = useCallback(async (backend) => {
        if (!draft || testingBackend) return
        setTestingBackend(backend)
        try {
          // If user typed a new credential, save credentials first or pass configOverride
          if ((backend === 'webdav' && webdavPassword.trim()) || (backend === 'git' && gitToken.trim())) {
            const creds = {}
            if (backend === 'webdav' && webdavPassword.trim()) creds.webdavPassword = webdavPassword.trim()
            if (backend === 'git' && gitToken.trim()) creds.gitToken = gitToken.trim()
            await store.saveCredentials(creds)
            if (backend === 'webdav') setWebdavPassword('')
            if (backend === 'git') setGitToken('')
          }
          const res = await store.testConnection({
            backend,
            configOverride: { [backend]: draft[backend] },
          })
          setTestState((prev) => ({ ...prev, [backend]: res }))
        } catch (err) {
          setTestState((prev) => ({
            ...prev,
            [backend]: { ok: false, latencyMs: 0, proxyUsed: null, message: err?.message || String(err) },
          }))
        } finally {
          setTestingBackend(null)
        }
      }, [draft, testingBackend, webdavPassword, gitToken])

      const triggerSync = useCallback(async ({ backend, mode = 'incremental', dryRun = false, bypassCircuitBreaker = false } = {}) => {
        if (dirty || webdavPassword.trim() || gitToken.trim()) {
          const ok = await handleSaveAll()
          if (!ok) return
        }
        await store.runSync({
          backend,
          mode,
          dryRun,
          bypassCircuitBreaker,
          secretsPassphrase: draft?.modules?.secrets ? secretsPassphrase : '',
        }, t)
      }, [dirty, webdavPassword, gitToken, handleSaveAll, draft, secretsPassphrase, t])

      const handleRestoreTrash = useCallback(async (id) => {
        if (restoringId) return
        setRestoringId(id)
        setTrashNotice(null)
        try {
          const res = await store.restoreTrash(id)
          setTrashNotice({
            kind: 'ok',
            text: t('records.trashRestored', { path: res?.targetPath || res?.relPath || id }),
          })
        } catch (err) {
          setTrashNotice({ kind: 'err', text: err?.message || String(err) })
        } finally {
          setRestoringId(null)
        }
      }, [restoringId, t])

      const handleClearTrash = useCallback(async () => {
        if (!confirmClearTrash) {
          setConfirmClearTrash(true)
          return
        }
        setConfirmClearTrash(false)
        setTrashNotice(null)
        try {
          await store.clearTrash()
        } catch (err) {
          setTrashNotice({ kind: 'err', text: err?.message || String(err) })
        }
      }, [confirmClearTrash])

      // Loading / Error States
      if (!snap.state && snap.loading) {
        return h('div', { className: 'ssync-page' },
          h('div', { className: 'ssync-emptyState' },
            h(SyncArrowsIcon, { size: 22, spinning: true }),
            h('span', null, t('page.loading')),
          ),
        )
      }

      if (!snap.state && snap.error) {
        return h('div', { className: 'ssync-page' },
          h('div', { className: 'ssync-alert ssync-alertError' },
            h('span', null, t('page.loadError', { message: snap.error })),
            h('button', { type: 'button', className: 'ssync-btn ssync-btnSecondary ssync-btnSm', onClick: () => { void store.fetchState() } }, t('page.retry')),
          ),
        )
      }

      const state = snap.state
      const cfg = draft || state?.config
      if (!cfg) return null

      const env = state?.env || {}
      const creds = state?.credentialsStatus || {}
      const sysProxy = state?.systemProxy || {}
      const modulesInfo = state?.modulesInfo || {}
      const runtimeCompat = state?.runtimeCompat || null
      const discoveredItems = normalizeDiscoveredPluginData(state?.discoveredPluginData)
      const history = Array.isArray(state?.history) ? state.history.slice(0, 20) : []
      const lastResult = state?.lastResult || history[0] || null
      const isRunning = snap.syncing || Boolean(state?.progress?.running)
      const activeBackend = cfg.activeBackend || 'webdav'
      const activeCredReady = activeBackend === 'git'
        ? (cfg.git?.authType === 'ssh' || Boolean(creds.gitConfigured))
        : Boolean(creds.webdavConfigured)
      const detectedProxyPlaceholder = sysProxy.detectedServer || sysProxy.url || 'http://127.0.0.1:7897'
      const unmappedWorkspaces = extractUnmappedWorkspaces(state)
      const mappingEntries = Object.entries(cfg.pathMappings || {})
      const customPaths = Array.isArray(cfg.customPaths) ? cfg.customPaths : []

      const dryRunActions = snap.lastDryRun ? normalizeDryRunActions(snap.lastDryRun) : []
      const dryRunStats = snap.lastDryRun?.stats || {}

      // ---- Render Card 1: Hero Action Card ---------------------------------
      const heroCard = h('section', { className: 'ssync-card ssync-heroCard' },
        h('div', { className: 'ssync-heroTop' },
          h('div', { className: 'ssync-heroInfo' },
            h('div', { className: 'ssync-heroBadges' },
              h('span', { className: 'ssync-badge ssync-badgeBrand' },
                activeBackend === 'git' ? h(GitIcon, { size: 13 }) : h(CloudIcon, { size: 13 }),
                h('span', null, activeBackend === 'git' ? t('backend.gitShort') : t('backend.webdavShort')),
              ),
              h('span', { className: 'ssync-badge ssync-badgeNeutral' }, t('hero.device', { name: cfg.deviceName || '—' })),
              !activeCredReady
                ? h('span', { className: 'ssync-badge ssync-badgeWarn' }, t('backend.credMissing'))
                : null,
              runtimeCompat && runtimeCompat.dshCompatVersion
                ? h('span', {
                    className: `ssync-badge ${runtimeCompat.sessionBackend === 'sqlite' ? 'ssync-badgeWarn' : 'ssync-badgeNeutral'}`,
                  }, t('runtime.compatBadge', {
                    ver: runtimeCompat.dshCompatVersion,
                    backend: runtimeCompat.sessionBackend || 'unknown',
                    timer: runtimeCompat.timerKey || 'none',
                  }))
                : null,
            ),
            h('div', { className: 'ssync-heroMeta' },
              lastResult?.finishedAt
                ? t('hero.lastSyncAt', { time: `${formatRelativeTime(lastResult.finishedAt, t)} (${formatTimestamp(lastResult.finishedAt)})` })
                : t('sidebar.neverSynced'),
            ),
            h('div', { className: 'ssync-heroSummary', 'data-error': lastResult && lastResult.ok === false ? 'true' : 'false' },
              summarizeStats(lastResult, t),
            ),
          ),
          h('div', { className: 'ssync-heroActions' },
            isRunning
              ? h('button', {
                  type: 'button',
                  className: 'ssync-btn ssync-btnDanger',
                  disabled: Boolean(snap.stopping),
                  onClick: () => { void store.stopSync(t) },
                },
                  h('span', null, snap.stopping ? t('hero.stopping') : t('hero.stopSync')),
                )
              : null,
            h('button', {
              type: 'button',
              className: 'ssync-btn ssync-btnPrimary',
              disabled: isRunning,
              onClick: () => { void triggerSync({ mode: 'incremental' }) },
            },
              h(SyncArrowsIcon, { size: 15, spinning: isRunning }),
              h('span', null, isRunning ? t('hero.syncing') : t('hero.syncNow')),
            ),
            h('button', {
              ref: fullMenuBtnRef,
              type: 'button',
              className: 'ssync-btn ssync-btnSecondary',
              disabled: isRunning,
              'aria-haspopup': 'menu',
              'aria-expanded': fullMenuOpen ? 'true' : 'false',
              onClick: () => setFullMenuOpen((v) => !v),
            },
              h('span', null, t('hero.fullMenu')),
              h(ChevronIcon, { size: 13, open: fullMenuOpen }),
            ),
          ),
        ),

        // Live progress bar
        h(ProgressBar, { progress: state?.progress, syncing: isRunning, t }),

        // Sync error alert
        snap.lastSyncError
          ? h('div', { className: 'ssync-alert ssync-alertError ssync-mt12', role: 'alert' },
              h('div', { className: 'ssync-alertBody' },
                h(AlertIcon, { size: 15 }),
                h('span', null, snap.lastSyncError),
              ),
              h('button', {
                type: 'button',
                className: 'ssync-btn ssync-btnGhost ssync-btnSm',
                onClick: () => store.dismissSyncError(),
              }, '×'),
            )
          : null,

        // 50% Delete Circuit Breaker Banner
        snap.circuitBreaker
          ? h('div', { className: 'ssync-cbBanner ssync-mt12', role: 'alert' },
              h('div', { className: 'ssync-cbHead' },
                h(AlertIcon, { size: 16 }),
                h('strong', null, t('cb.title')),
              ),
              h('p', { className: 'ssync-cbDesc' },
                typeof snap.circuitBreaker.info === 'object' && (snap.circuitBreaker.info.deleteCount || snap.circuitBreaker.info.count)
                  ? t('cb.desc', {
                      count: snap.circuitBreaker.info.deleteCount ?? snap.circuitBreaker.info.count,
                      total: snap.circuitBreaker.info.totalLocal ?? snap.circuitBreaker.info.totalCount ?? '?',
                      pct: Math.round((Number(snap.circuitBreaker.info.ratio) || 0) * 100),
                    })
                  : (typeof snap.circuitBreaker.info === 'object' && snap.circuitBreaker.info.message)
                    ? snap.circuitBreaker.info.message
                    : t('cb.descFallback'),
              ),
              h('div', { className: 'ssync-cbActions' },
                h('button', {
                  type: 'button',
                  className: 'ssync-btn ssync-btnDanger ssync-btnSm',
                  disabled: isRunning,
                  onClick: () => {
                    const orig = snap.circuitBreaker.params || {}
                    store.dismissCircuitBreaker()
                    void triggerSync({ ...orig, bypassCircuitBreaker: true })
                  },
                }, t('cb.confirm')),
                h('button', {
                  type: 'button',
                  className: 'ssync-btn ssync-btnGhost ssync-btnSm',
                  onClick: () => store.dismissCircuitBreaker(),
                }, t('cb.cancel')),
              ),
            )
          : null,

        // Dry Run Preview Drawer
        snap.lastDryRun
          ? h('div', { className: 'ssync-dryRunBox ssync-mt12' },
              h('div', { className: 'ssync-dryRunHead' },
                h('strong', null, t('dryRun.title')),
                h('div', { className: 'ssync-dryRunHeadBtns' },
                  h('button', {
                    type: 'button',
                    className: 'ssync-btn ssync-btnPrimary ssync-btnSm',
                    disabled: isRunning,
                    onClick: () => {
                      const b = snap.lastDryRun?.backend
                      store.dismissDryRun()
                      void triggerSync({ backend: b, mode: 'incremental', dryRun: false })
                    },
                  }, t('dryRun.execute')),
                  h('button', {
                    type: 'button',
                    className: 'ssync-btn ssync-btnGhost ssync-btnSm',
                    onClick: () => store.dismissDryRun(),
                  }, t('dryRun.close')),
                ),
              ),
              h('div', { className: 'ssync-dryRunPills' },
                h('span', { className: 'ssync-pill ssync-pillInfo' }, t('dryRun.up', { n: Number(dryRunStats.uploaded || 0) })),
                h('span', { className: 'ssync-pill ssync-pillSuccess' }, t('dryRun.down', { n: Number(dryRunStats.downloaded || 0) })),
                h('span', { className: 'ssync-pill ssync-pillWarn' }, t('dryRun.delRemote', { n: Number(dryRunStats.deletedRemote || 0) })),
                h('span', { className: 'ssync-pill ssync-pillWarn' }, t('dryRun.delLocal', { n: Number(dryRunStats.deletedLocal || 0) })),
              ),
              dryRunActions.length === 0
                ? h('div', { className: 'ssync-muted ssync-mt8' }, t('dryRun.empty'))
                : h('div', { className: 'ssync-dryRunList' },
                    dryRunActions.slice(0, 120).map((act) => h('div', { key: act.key, className: 'ssync-dryRunRow' },
                      h('span', { className: 'ssync-actTag', 'data-act': act.action },
                        t(`dryRun.act.${act.action}`) !== `dryRun.act.${act.action}` ? t(`dryRun.act.${act.action}`) : act.action,
                      ),
                      h('span', { className: 'ssync-mono ssync-ellipsis', title: act.relPath }, act.relPath),
                      act.size !== null ? h('span', { className: 'ssync-muted ssync-nowrap' }, formatBytes(act.size)) : null,
                    )),
                  ),
            )
          : null,
      )

      // Portaled Full-Mode Dropdown Menu
      const fullMenuPortal = fullMenuOpen && typeof document !== 'undefined'
        ? ReactDOM.createPortal(
          h('div', {
            ref: fullMenuRef,
            className: 'ssync-popover ssync-dropdownMenu',
            role: 'menu',
            style: { top: `${fullMenuPos.top}px`, right: `${fullMenuPos.right}px` },
          },
            h('button', {
              type: 'button',
              role: 'menuitem',
              className: 'ssync-menuItem',
              onClick: () => {
                setFullMenuOpen(false)
                void triggerSync({ mode: 'incremental', dryRun: true })
              },
            },
              h('div', { className: 'ssync-menuItemTitle' }, t('hero.modeDryRun')),
              h('div', { className: 'ssync-menuItemDesc' }, t('hero.modeDryRunDesc')),
            ),
            h('button', {
              type: 'button',
              role: 'menuitem',
              className: 'ssync-menuItem',
              onClick: () => {
                setFullMenuOpen(false)
                void triggerSync({ mode: 'full-verify' })
              },
            },
              h('div', { className: 'ssync-menuItemTitle' }, t('hero.modeFullVerify')),
              h('div', { className: 'ssync-menuItemDesc' }, t('hero.modeFullVerifyDesc')),
            ),
            h('div', { className: 'ssync-menuDivider' }),
            h('button', {
              type: 'button',
              role: 'menuitem',
              className: 'ssync-menuItem ssync-menuItemWarn',
              onClick: () => {
                setFullMenuOpen(false)
                setConfirmMode('force-push')
              },
            },
              h('div', { className: 'ssync-menuItemTitle' }, t('hero.modeForcePush')),
              h('div', { className: 'ssync-menuItemDesc' }, t('hero.modeForcePushDesc')),
            ),
            h('button', {
              type: 'button',
              role: 'menuitem',
              className: 'ssync-menuItem ssync-menuItemWarn',
              onClick: () => {
                setFullMenuOpen(false)
                setConfirmMode('force-pull')
              },
            },
              h('div', { className: 'ssync-menuItemTitle' }, t('hero.modeForcePull')),
              h('div', { className: 'ssync-menuItemDesc' }, t('hero.modeForcePullDesc')),
            ),
          ),
          document.body,
        )
        : null

      // ---- Render Card 2: Sync Source Configuration Card -------------------
      const currentTest = testState[sourceTab]
      const currentProxy = (sourceTab === 'git' ? cfg.git?.proxy : cfg.webdav?.proxy) || { mode: sourceTab === 'git' ? 'auto' : 'direct', url: '' }

      const renderProxySelector = (backendKey) => {
        const proxyObj = cfg[backendKey]?.proxy || { mode: backendKey === 'git' ? 'auto' : 'direct', url: '' }
        const opts = [
          { value: 'auto', label: backendKey === 'git' ? t('source.proxyAutoRecGit') : t('source.proxyAuto') },
          { value: 'direct', label: backendKey === 'webdav' ? t('source.proxyDirectRecWebdav') : t('source.proxyDirect') },
          { value: 'custom', label: t('source.proxyCustom') },
        ]
        return h('div', { className: 'ssync-subBlock' },
          h('label', { className: 'ssync-fieldLabel' }, t('source.proxyTitle')),
          h('div', { className: 'ssync-segRow ssync-segRowWrap' },
            opts.map((opt) => h('button', {
              key: opt.value,
              type: 'button',
              className: 'ssync-segBtn',
              'data-active': proxyObj.mode === opt.value ? 'true' : 'false',
              onClick: () => updateDraft((d) => {
                if (!d[backendKey].proxy) d[backendKey].proxy = { mode: opt.value, url: '' }
                d[backendKey].proxy.mode = opt.value
              }),
            }, opt.label)),
          ),
          proxyObj.mode === 'custom'
            ? h('input', {
                type: 'text',
                className: 'ssync-input ssync-mt8',
                value: proxyObj.url || '',
                placeholder: detectedProxyPlaceholder,
                onChange: (e) => updateDraft((d) => {
                  if (!d[backendKey].proxy) d[backendKey].proxy = { mode: 'custom', url: '' }
                  d[backendKey].proxy.url = e.target.value
                }),
              })
            : null,
          h('div', { className: 'ssync-hint ssync-mt6' },
            sysProxy.enabled && (sysProxy.url || sysProxy.detectedServer)
              ? t('source.proxyDetected', { server: sysProxy.url || sysProxy.detectedServer })
              : sysProxy.detectedServer
                ? t('source.proxyDetectedInactive', { server: sysProxy.detectedServer })
                : t('source.proxyNone'),
          ),
        )
      }

      const sourceCard = h('section', { className: 'ssync-card' },
        h('div', { className: 'ssync-cardHead' },
          h('div', null,
            h('h3', { className: 'ssync-cardTitle' }, t('source.title')),
            h('p', { className: 'ssync-cardSub' }, t('source.subtitle')),
          ),
        ),

        // Source Tabs
        h('div', { className: 'ssync-tabs', role: 'tablist' },
          h('button', {
            type: 'button',
            role: 'tab',
            'aria-selected': sourceTab === 'webdav' ? 'true' : 'false',
            className: 'ssync-tab',
            'data-active': sourceTab === 'webdav' ? 'true' : 'false',
            onClick: () => setSourceTab('webdav'),
          },
            h(CloudIcon, { size: 15 }),
            h('span', null, t('backend.webdav')),
            activeBackend === 'webdav' ? h('span', { className: 'ssync-miniTag ssync-miniTagBrand' }, t('backend.defaultBadge')) : null,
          ),
          h('button', {
            type: 'button',
            role: 'tab',
            'aria-selected': sourceTab === 'git' ? 'true' : 'false',
            className: 'ssync-tab',
            'data-active': sourceTab === 'git' ? 'true' : 'false',
            onClick: () => setSourceTab('git'),
          },
            h(GitIcon, { size: 15 }),
            h('span', null, t('backend.git')),
            activeBackend === 'git' ? h('span', { className: 'ssync-miniTag ssync-miniTagBrand' }, t('backend.defaultBadge')) : null,
          ),
        ),

        // Channel Toolbar
        h('div', { className: 'ssync-channelBar' },
          h('label', { className: 'ssync-radioLabel' },
            h('input', {
              type: 'radio',
              name: 'ssync-default-backend',
              checked: activeBackend === sourceTab,
              onChange: () => updateDraft((d) => { d.activeBackend = sourceTab }),
            }),
            h('span', null, activeBackend === sourceTab ? t('backend.isDefault') : t('backend.setDefault')),
          ),
          h('div', { className: 'ssync-channelBtns' },
            h('button', {
              type: 'button',
              className: 'ssync-btn ssync-btnSecondary ssync-btnSm',
              disabled: testingBackend !== null,
              onClick: () => { void handleTestConnection(sourceTab) },
            }, testingBackend === sourceTab ? t('backend.testing') : t('backend.testConn')),
            h('button', {
              type: 'button',
              className: 'ssync-btn ssync-btnSecondary ssync-btnSm',
              disabled: isRunning,
              onClick: () => { void triggerSync({ backend: sourceTab, mode: 'incremental' }) },
            }, t('backend.syncNowWith')),
          ),
        ),

        // Test connection feedback
        currentTest
          ? h('div', { className: currentTest.ok ? 'ssync-alert ssync-alertSuccess ssync-mb12' : 'ssync-alert ssync-alertError ssync-mb12' },
              h('span', null,
                currentTest.ok
                  ? t('source.testOk', {
                      ms: Math.round(Number(currentTest.latencyMs || 0)),
                      proxy: (!currentTest.proxyUsed || currentTest.proxyUsed === 'direct')
                        ? t('source.proxyDirectLabel')
                        : t('source.proxyViaLabel', { proxy: currentTest.proxyUsed }),
                    })
                  : t('source.testFail', { message: currentTest.message || 'Unknown error' }),
              ),
            )
          : null,

        // WebDAV Form
        sourceTab === 'webdav'
          ? h('div', { className: 'ssync-formBody' },
              h('div', { className: 'ssync-presetRow' },
                h('button', {
                  type: 'button',
                  className: 'ssync-btn ssync-btnSecondary ssync-btnSm',
                  onClick: () => {
                    updateDraft((d) => {
                      d.webdav.preset = 'jianguoyun'
                      d.webdav.url = 'https://dav.jianguoyun.com/dav/'
                      if (!d.webdav.remotePath) d.webdav.remotePath = 'dsh-simple-sync'
                      if (!d.webdav.proxy) d.webdav.proxy = { mode: 'direct', url: '' }
                      d.webdav.proxy.mode = 'direct'
                    })
                    setShowJianguoyunTip(true)
                  },
                }, t('source.fillJianguoyun')),
                creds.webdavConfigured
                  ? h('span', { className: 'ssync-miniTag ssync-miniTagSuccess' }, t('backend.credSaved'))
                  : h('span', { className: 'ssync-miniTag ssync-miniTagWarn' }, t('backend.credMissing')),
              ),
              showJianguoyunTip || (cfg.webdav?.url || '').includes('jianguoyun.com')
                ? h('div', { className: 'ssync-tipBox' }, t('source.jianguoyunTip'))
                : null,
              h('div', { className: 'ssync-grid2' },
                h('div', { className: 'ssync-field' },
                  h('label', { className: 'ssync-fieldLabel' }, t('source.webdavUrl')),
                  h('input', {
                    type: 'url',
                    className: 'ssync-input',
                    value: cfg.webdav?.url || '',
                    placeholder: 'https://dav.jianguoyun.com/dav/',
                    onChange: (e) => updateDraft((d) => { d.webdav.url = e.target.value }),
                  }),
                ),
                h('div', { className: 'ssync-field' },
                  h('label', { className: 'ssync-fieldLabel' }, t('source.webdavRemotePath')),
                  h('input', {
                    type: 'text',
                    className: 'ssync-input',
                    value: cfg.webdav?.remotePath || '',
                    placeholder: 'dsh-simple-sync',
                    onChange: (e) => updateDraft((d) => { d.webdav.remotePath = e.target.value }),
                  }),
                ),
                h('div', { className: 'ssync-field' },
                  h('label', { className: 'ssync-fieldLabel' }, t('source.webdavUser')),
                  h('input', {
                    type: 'text',
                    className: 'ssync-input',
                    value: cfg.webdav?.username || '',
                    placeholder: 'name@example.com',
                    autoComplete: 'username',
                    onChange: (e) => updateDraft((d) => { d.webdav.username = e.target.value }),
                  }),
                ),
                h('div', { className: 'ssync-field' },
                  h('label', { className: 'ssync-fieldLabel' }, t('source.webdavPass')),
                  h('div', { className: 'ssync-passWrap' },
                    h('input', {
                      type: showWebdavPass ? 'text' : 'password',
                      className: 'ssync-input',
                      value: webdavPassword,
                      autoComplete: 'new-password',
                      placeholder: creds.webdavConfigured ? t('source.credPlaceholderSaved') : t('source.credPlaceholderEmpty'),
                      onChange: (e) => {
                        setWebdavPassword(e.target.value)
                        setSaveMsg(null)
                      },
                    }),
                    h('button', {
                      type: 'button',
                      className: 'ssync-passToggle',
                      onClick: () => setShowWebdavPass((v) => !v),
                    }, showWebdavPass ? '●' : '○'),
                  ),
                ),
              ),
              renderProxySelector('webdav'),
            )
          : // GitHub / Git Form
            h('div', { className: 'ssync-formBody' },
              h('div', { className: 'ssync-grid2' },
                h('div', { className: 'ssync-field ssync-span2' },
                  h('label', { className: 'ssync-fieldLabel' }, t('source.gitRepoUrl')),
                  h('input', {
                    type: 'text',
                    className: 'ssync-input',
                    value: cfg.git?.repoUrl || '',
                    placeholder: 'https://github.com/username/dsh-backup.git',
                    onChange: (e) => updateDraft((d) => { d.git.repoUrl = e.target.value }),
                  }),
                ),
                h('div', { className: 'ssync-field' },
                  h('label', { className: 'ssync-fieldLabel' }, t('source.gitBranch')),
                  h('input', {
                    type: 'text',
                    className: 'ssync-input',
                    value: cfg.git?.branch || 'main',
                    placeholder: 'main',
                    onChange: (e) => updateDraft((d) => { d.git.branch = e.target.value }),
                  }),
                ),
                h('div', { className: 'ssync-field' },
                  h('label', { className: 'ssync-fieldLabel' }, t('source.gitSubdir')),
                  h('input', {
                    type: 'text',
                    className: 'ssync-input',
                    value: cfg.git?.remoteSubdir || '',
                    placeholder: t('source.gitSubdirPh'),
                    onChange: (e) => updateDraft((d) => { d.git.remoteSubdir = e.target.value }),
                  }),
                ),
                h('div', { className: 'ssync-field' },
                  h('label', { className: 'ssync-fieldLabel' }, t('source.gitAuthType')),
                  h('div', { className: 'ssync-segRow' },
                    h('button', {
                      type: 'button',
                      className: 'ssync-segBtn',
                      'data-active': (cfg.git?.authType || 'token') === 'token' ? 'true' : 'false',
                      onClick: () => updateDraft((d) => { d.git.authType = 'token' }),
                    }, t('source.gitAuthToken')),
                    h('button', {
                      type: 'button',
                      className: 'ssync-segBtn',
                      'data-active': cfg.git?.authType === 'ssh' ? 'true' : 'false',
                      onClick: () => updateDraft((d) => { d.git.authType = 'ssh' }),
                    }, t('source.gitAuthSsh')),
                  ),
                ),
                h('div', { className: 'ssync-field' },
                  h('label', { className: 'ssync-fieldLabel' }, t('source.gitUser')),
                  h('input', {
                    type: 'text',
                    className: 'ssync-input',
                    value: cfg.git?.username || '',
                    placeholder: t('source.gitUserPh'),
                    onChange: (e) => updateDraft((d) => { d.git.username = e.target.value }),
                  }),
                ),
                (cfg.git?.authType || 'token') === 'token'
                  ? h('div', { className: 'ssync-field ssync-span2' },
                      h('div', { className: 'ssync-fieldLabelRow' },
                        h('label', { className: 'ssync-fieldLabel' }, t('source.gitToken')),
                        creds.gitConfigured
                          ? h('span', { className: 'ssync-miniTag ssync-miniTagSuccess' }, t('backend.credSaved'))
                          : h('span', { className: 'ssync-miniTag ssync-miniTagWarn' }, t('backend.credMissing')),
                      ),
                      h('div', { className: 'ssync-passWrap' },
                        h('input', {
                          type: showGitToken ? 'text' : 'password',
                          className: 'ssync-input',
                          value: gitToken,
                          autoComplete: 'new-password',
                          placeholder: creds.gitConfigured ? t('source.credPlaceholderSaved') : t('source.credPlaceholderEmpty'),
                          onChange: (e) => {
                            setGitToken(e.target.value)
                            setSaveMsg(null)
                          },
                        }),
                        h('button', {
                          type: 'button',
                          className: 'ssync-passToggle',
                          onClick: () => setShowGitToken((v) => !v),
                        }, showGitToken ? '●' : '○'),
                      ),
                    )
                  : null,
              ),
              renderProxySelector('git'),
            ),

        // Device & Auto-Sync Sub-section
        h('div', { className: 'ssync-divider' }),
        h('div', { className: 'ssync-subHead' }, t('source.deviceTitle')),
        h('div', { className: 'ssync-grid2' },
          h('div', { className: 'ssync-field' },
            h('label', { className: 'ssync-fieldLabel' }, t('source.deviceName')),
            h('input', {
              type: 'text',
              className: 'ssync-input',
              value: cfg.deviceName || '',
              placeholder: t('source.deviceNamePh'),
              onChange: (e) => updateDraft((d) => { d.deviceName = e.target.value }),
            }),
          ),
          h('div', { className: 'ssync-field' },
            h('label', { className: 'ssync-fieldLabel' }, t('source.autoInterval')),
            h('select', {
              className: 'ssync-select',
              value: String(cfg.autoSync?.intervalMinutes || 0),
              onChange: (e) => updateDraft((d) => {
                if (!d.autoSync) d.autoSync = { onStartup: false, startupDelaySec: 20, intervalMinutes: 0 }
                d.autoSync.intervalMinutes = Number(e.target.value) || 0
              }),
            },
              h('option', { value: '0' }, t('source.intervalOff')),
              h('option', { value: '15' }, t('source.interval15')),
              h('option', { value: '30' }, t('source.interval30')),
              h('option', { value: '60' }, t('source.interval60')),
            ),
          ),
        ),
        h('div', { className: 'ssync-toggleRow ssync-mt12' },
          h('div', { className: 'ssync-toggleText' },
            h('div', { className: 'ssync-rowTitle' }, t('source.autoOnStartup')),
            h('div', { className: 'ssync-rowDesc' }, t('source.autoOnStartupDesc')),
          ),
          h('div', { className: 'ssync-toggleRight' },
            cfg.autoSync?.onStartup
              ? h('label', { className: 'ssync-inlineNum' },
                  h('span', null, t('source.startupDelay')),
                  h('input', {
                    type: 'number',
                    min: 5,
                    max: 300,
                    className: 'ssync-input ssync-inputNum',
                    value: Number(cfg.autoSync?.startupDelaySec || 20),
                    onChange: (e) => updateDraft((d) => {
                      if (!d.autoSync) d.autoSync = { onStartup: true, startupDelaySec: 20, intervalMinutes: 0 }
                      d.autoSync.startupDelaySec = Math.max(5, Number(e.target.value) || 20)
                    }),
                  }),
                )
              : null,
            h(SwitchControl, {
              checked: Boolean(cfg.autoSync?.onStartup),
              label: t('source.autoOnStartup'),
              onChange: (val) => updateDraft((d) => {
                if (!d.autoSync) d.autoSync = { onStartup: false, startupDelaySec: 20, intervalMinutes: 0 }
                d.autoSync.onStartup = val
              }),
            }),
          ),
        ),

        // Save bar
        h('div', { className: 'ssync-saveBar' },
          saveMsg
            ? h('span', { className: saveMsg.kind === 'ok' ? 'ssync-saveOk' : 'ssync-saveErr' }, saveMsg.text)
            : (dirty || webdavPassword.trim() || gitToken.trim())
              ? h('span', { className: 'ssync-saveDirty' }, t('page.unsaved'))
              : h('span', null),
          h('button', {
            type: 'button',
            className: 'ssync-btn ssync-btnPrimary',
            disabled: saving || (!dirty && !webdavPassword.trim() && !gitToken.trim()),
            onClick: () => { void handleSaveAll() },
          }, saving ? t('source.saving') : t('source.save')),
        ),
      )

      // ---- Render Card 3: Sync Content & Directory Mapping Card ------------
      const renderStatBadge = (modKey) => {
        const st = readModuleStat(modulesInfo, modKey)
        if (!st) return null
        const raw = st.raw || {}
        let text = ''
        if (modKey === 'plugins' && raw.count !== undefined) {
          text = t('content.pluginsStat', { count: Number(raw.count) || 0 })
        } else if (modKey === 'sessions' && raw.count !== undefined) {
          text = t('content.sessionsStat', { count: Number(raw.count) || 0, size: formatBytes(st.bytes) })
        } else if (modKey === 'workspaces' && raw.count !== undefined) {
          text = t('content.workspacesStat', { count: Number(raw.count) || 0 })
        } else if (modKey === 'schedules' && raw.count !== undefined) {
          text = t('content.schedulesStat', { count: Number(raw.count) || 0 })
        } else if (modKey === 'config' && raw.rowCount !== undefined) {
          text = t('content.configStat', { count: Number(raw.rowCount) || 0 })
        } else if (modKey === 'secrets' && raw.exists !== undefined) {
          text = raw.exists ? t('content.secretsExists', { size: formatBytes(st.bytes) }) : t('content.secretsMissing')
        } else {
          text = st.files > 0
            ? t('content.filesStat', { files: st.files, size: formatBytes(st.bytes) })
            : t('content.emptyStat')
        }
        return h('span', { className: 'ssync-statPill' }, text)
      }

      const modRows = [
        { key: 'plugins', title: t('content.mod.plugins'), desc: t('content.mod.pluginsDesc') },
        { key: 'sessions', title: t('content.mod.sessions'), desc: t('content.mod.sessionsDesc') },
        { key: 'workspaces', title: t('content.mod.workspaces'), desc: t('content.mod.workspacesDesc') },
        { key: 'skills', title: t('content.mod.skills'), desc: t('content.mod.skillsDesc') },
        { key: 'config', title: t('content.mod.config'), desc: t('content.mod.configDesc') },
        { key: 'pluginData', title: t('content.mod.pluginData'), desc: t('content.mod.pluginDataDesc') },
        { key: 'schedules', title: t('content.mod.schedules'), desc: t('content.mod.schedulesDesc') },
        { key: 'attachments', title: t('content.mod.attachments'), desc: t('content.mod.attachmentsDesc') },
        { key: 'secrets', title: t('content.mod.secrets'), desc: t('content.mod.secretsDesc') },
      ]

      const configGroupKeys = ['settings', 'models', 'mcp', 'prompts']
      const pluginDataKeys = [
        'mnemon',
        'prompts',
        'dreamSkin',
        'costMeter',
        'dshContext',
        'cuwinRules',
        'pluginDataDir',
        'discoveredStorages',
      ]

      const contentCard = h('section', { className: 'ssync-card' },
        h('div', { className: 'ssync-cardHead' },
          h('div', null,
            h('h3', { className: 'ssync-cardTitle' }, t('content.title')),
            h('p', { className: 'ssync-cardSub' }, t('content.subtitle')),
          ),
        ),

        h('div', { className: 'ssync-modList' },
          modRows.map((row) => {
            const enabled = row.key === 'schedules'
              ? cfg.modules?.schedules === true
              : Boolean(cfg.modules?.[row.key])
            return h('div', { key: row.key, className: 'ssync-modItem' },
              h('div', { className: 'ssync-modMain' },
                h('div', { className: 'ssync-modText' },
                  h('div', { className: 'ssync-modTitleRow' },
                    h('span', { className: 'ssync-rowTitle' }, row.title),
                    renderStatBadge(row.key),
                  ),
                  h('div', { className: 'ssync-rowDesc' }, row.desc),
                ),
                h(SwitchControl, {
                  checked: enabled,
                  label: row.title,
                  onChange: (val) => updateDraft((d) => {
                    if (!d.modules) d.modules = {}
                    d.modules[row.key] = val
                  }),
                }),
              ),

              // Sub-option: sessions -> excludeBackgroundSessions
              row.key === 'sessions' && enabled
                ? h('div', { className: 'ssync-modSub' },
                    h('label', { className: 'ssync-checkLabel' },
                      h('input', {
                        type: 'checkbox',
                        checked: Boolean(cfg.excludeBackgroundSessions),
                        onChange: (e) => updateDraft((d) => { d.excludeBackgroundSessions = e.target.checked }),
                      }),
                      h('span', null, t('content.excludeBgSessions')),
                    ),
                  )
                : null,

              // Sub-option: workspaces -> autoCreateMissingWorkspaces, syncWorkspaceDeletions & syncMultiDirEnvironments
              row.key === 'workspaces' && enabled
                ? h('div', { className: 'ssync-modSub', style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
                    h('label', { className: 'ssync-checkLabel' },
                      h('input', {
                        type: 'checkbox',
                        checked: cfg.autoCreateMissingWorkspaces !== false,
                        onChange: (e) => updateDraft((d) => { d.autoCreateMissingWorkspaces = e.target.checked }),
                      }),
                      h('span', null, t('content.autoCreateWorkspaces')),
                    ),
                    h('label', { className: 'ssync-checkLabel' },
                      h('input', {
                        type: 'checkbox',
                        checked: cfg.syncWorkspaceDeletions !== false,
                        onChange: (e) => updateDraft((d) => { d.syncWorkspaceDeletions = e.target.checked }),
                      }),
                      h('span', null, t('content.syncWorkspaceDeletions')),
                    ),
                    h('label', { className: 'ssync-checkLabel' },
                      h('input', {
                        type: 'checkbox',
                        checked: cfg.syncMultiDirEnvironments !== false,
                        onChange: (e) => updateDraft((d) => { d.syncMultiDirEnvironments = e.target.checked }),
                      }),
                      h('span', null, t('content.syncMultiDirEnvironments')),
                    ),
                  )
                : null,

              // Sub-option: schedules -> allowMultiDeviceExecution
              row.key === 'schedules' && enabled
                ? h('div', { className: 'ssync-modSub' },
                    h('label', { className: 'ssync-checkLabel' },
                      h('input', {
                        type: 'checkbox',
                        checked: cfg.schedules?.allowMultiDeviceExecution === true,
                        onChange: (e) => updateDraft((d) => {
                          d.schedules = { ...(d.schedules || {}), allowMultiDeviceExecution: e.target.checked }
                        }),
                      }),
                      h('span', null, t('content.allowMultiDeviceSchedules')),
                    ),
                  )
                : null,

              // Sub-option: config -> 4 configGroup pills
              row.key === 'config' && enabled
                ? h('div', { className: 'ssync-modSub ssync-pillRow' },
                    configGroupKeys.map((gk) => {
                      const active = cfg.modules?.configGroups?.[gk] !== false
                      return h('button', {
                        key: gk,
                        type: 'button',
                        className: 'ssync-chipToggle',
                        'aria-pressed': active ? 'true' : 'false',
                        'data-active': active ? 'true' : 'false',
                        onClick: () => updateDraft((d) => {
                          if (!d.modules.configGroups) d.modules.configGroups = { settings: true, models: true, mcp: true, prompts: true }
                          d.modules.configGroups[gk] = !active
                        }),
                      }, active ? `✓ ${t(`content.cfg.${gk}`)}` : t(`content.cfg.${gk}`))
                    }),
                  )
                : null,

              // Sub-option: pluginData -> expandable discovered items + custom paths
              row.key === 'pluginData' && enabled
                ? h('div', { className: 'ssync-modSub' },
                    h('button', {
                      type: 'button',
                      className: 'ssync-collapseBtn',
                      'aria-expanded': pluginDataExpanded ? 'true' : 'false',
                      onClick: () => setPluginDataExpanded((v) => !v),
                    },
                      h(ChevronIcon, { size: 12, open: pluginDataExpanded }),
                      h('span', null, t('content.pluginDataExpand')),
                    ),
                    pluginDataExpanded
                      ? h('div', { className: 'ssync-pdPanel' },
                          h('div', { className: 'ssync-pdGrid' },
                            pluginDataKeys.map((pk) => {
                              const checked = cfg.pluginDataSelections?.[pk] !== false
                              return h('label', { key: pk, className: 'ssync-checkLabel' },
                                h('input', {
                                  type: 'checkbox',
                                  checked,
                                  onChange: (e) => updateDraft((d) => {
                                    if (!d.pluginDataSelections) d.pluginDataSelections = {}
                                    d.pluginDataSelections[pk] = e.target.checked
                                  }),
                                }),
                                h('span', null, t(`content.pd.${pk}`)),
                              )
                            }),
                          ),

                          discoveredItems.length > 0
                            ? h('div', { className: 'ssync-mt10' },
                                h('div', { className: 'ssync-miniLabel' }, t('content.discoveredListTitle')),
                                h('div', { className: 'ssync-discoveredList' },
                                  discoveredItems.map((item, idx) => {
                                    const itemKey = item.id || item.key || item.name || `disc-${idx}`
                                    const label = item.label || item.name || item.relPath || item.path || itemKey
                                    const sel = cfg.pluginDataSelections || {}
                                    const canToggle = Boolean(item.id)
                                    const isChecked = item.id && (item.id in sel)
                                      ? sel[item.id] !== false
                                      : item.group && (item.group in sel)
                                        ? sel[item.group] !== false
                                        : item.defaultSelected !== false
                                    const files = item.files ?? item.fileCount ?? item.count
                                    const bytes = item.bytes ?? item.totalBytes ?? item.size
                                    return h('div', { key: itemKey, className: 'ssync-discoveredRow' },
                                      h('label', { className: 'ssync-discoveredMain ssync-checkLabel' },
                                        canToggle
                                          ? h('input', {
                                              type: 'checkbox',
                                              checked: isChecked,
                                              onChange: (e) => updateDraft((d) => {
                                                if (!d.pluginDataSelections) d.pluginDataSelections = {}
                                                d.pluginDataSelections[item.id] = e.target.checked
                                              }),
                                            })
                                          : h('span', { className: 'ssync-dot', 'data-state': item.exists === false ? 'idle' : 'ok' }),
                                        h('span', { className: 'ssync-ellipsis', title: item.absPath || item.path || label }, label),
                                      ),
                                      files !== undefined
                                        ? h('span', { className: 'ssync-muted ssync-nowrap' }, `${files} · ${formatBytes(bytes || 0)}`)
                                        : null,
                                    )
                                  }),
                                ),
                              )
                            : null,

                          // Custom extra paths
                          h('div', { className: 'ssync-mt12' },
                            h('div', { className: 'ssync-miniLabel' }, t('content.customPathsTitle')),
                            customPaths.length === 0
                              ? h('div', { className: 'ssync-hint' }, t('content.customPathsEmpty'))
                              : h('div', { className: 'ssync-tagList' },
                                  customPaths.map((entry, idx) => {
                                    const pStr = typeof entry === 'string' ? entry : (entry?.path || entry?.absPath || '')
                                    return h('div', { key: `${idx}-${pStr}`, className: 'ssync-pathRow' },
                                      h('span', { className: 'ssync-mono ssync-ellipsis', title: pStr }, pStr),
                                      h('button', {
                                        type: 'button',
                                        className: 'ssync-btn ssync-btnGhost ssync-btnXs',
                                        onClick: () => updateDraft((d) => {
                                          if (!Array.isArray(d.customPaths)) d.customPaths = []
                                          d.customPaths.splice(idx, 1)
                                        }),
                                      }, t('paths.delete')),
                                    )
                                  }),
                                ),
                            h('div', { className: 'ssync-inlineAdd ssync-mt8' },
                              h('input', {
                                type: 'text',
                                className: 'ssync-input',
                                value: newCustomPath,
                                placeholder: t('content.customPathsPh'),
                                onChange: (e) => setNewCustomPath(e.target.value),
                                onKeyDown: (e) => {
                                  if (e.key === 'Enter' && newCustomPath.trim()) {
                                    const val = newCustomPath.trim()
                                    updateDraft((d) => {
                                      if (!Array.isArray(d.customPaths)) d.customPaths = []
                                      if (!d.customPaths.includes(val)) d.customPaths.push(val)
                                    })
                                    setNewCustomPath('')
                                  }
                                },
                              }),
                              h('button', {
                                type: 'button',
                                className: 'ssync-btn ssync-btnSecondary ssync-btnSm',
                                disabled: !newCustomPath.trim(),
                                onClick: () => {
                                  const val = newCustomPath.trim()
                                  if (!val) return
                                  updateDraft((d) => {
                                    if (!Array.isArray(d.customPaths)) d.customPaths = []
                                    if (!d.customPaths.includes(val)) d.customPaths.push(val)
                                  })
                                  setNewCustomPath('')
                                },
                              }, t('content.customPathsAdd')),
                            ),
                          ),
                        )
                      : null,
                  )
                : null,

              // Sub-option: attachments -> max size MB
              row.key === 'attachments' && enabled
                ? h('div', { className: 'ssync-modSub' },
                    h('label', { className: 'ssync-inlineNum' },
                      h('span', null, t('content.attachmentMaxMB')),
                      h('input', {
                        type: 'number',
                        min: 1,
                        max: 500,
                        className: 'ssync-input ssync-inputNum',
                        value: Number(cfg.attachmentMaxSizeMB || 25),
                        onChange: (e) => updateDraft((d) => {
                          d.attachmentMaxSizeMB = Math.max(1, Number(e.target.value) || 25)
                        }),
                      }),
                    ),
                  )
                : null,

              // Sub-option: secrets -> temporary memory-only encryption passphrase
              row.key === 'secrets' && enabled
                ? h('div', { className: 'ssync-modSub ssync-secretsBox' },
                    h('div', { className: 'ssync-fieldLabelRow' },
                      h('label', { className: 'ssync-fieldLabel' }, t('content.secretsPassLabel')),
                      h(ShieldIcon, { size: 14 }),
                    ),
                    h('div', { className: 'ssync-passWrap' },
                      h('input', {
                        type: showSecretsPass ? 'text' : 'password',
                        className: 'ssync-input',
                        value: secretsPassphrase,
                        autoComplete: 'off',
                        placeholder: t('content.secretsPassPh'),
                        onChange: (e) => setSecretsPassphrase(e.target.value),
                      }),
                      h('button', {
                        type: 'button',
                        className: 'ssync-passToggle',
                        onClick: () => setShowSecretsPass((v) => !v),
                      }, showSecretsPass ? '●' : '○'),
                    ),
                    h('div', { className: 'ssync-warnText ssync-mt6' }, t('content.secretsPassWarn')),
                  )
                : null,
            )
          }),
        ),

        // Collapsible Auto-Detected Directories & Path Mappings
        h('div', { className: 'ssync-divider' }),
        h('button', {
          type: 'button',
          className: 'ssync-collapseHeader',
          'aria-expanded': pathsExpanded ? 'true' : 'false',
          onClick: () => setPathsExpanded((v) => !v),
        },
          h(ChevronIcon, { size: 14, open: pathsExpanded }),
          h('span', { className: 'ssync-collapseTitle' }, t('paths.collapseTitle')),
          mappingEntries.length > 0
            ? h('span', { className: 'ssync-statPill' }, String(mappingEntries.length))
            : null,
        ),

        pathsExpanded
          ? h('div', { className: 'ssync-pathsBody' },
              h('div', { className: 'ssync-miniLabel' }, t('paths.detectedTitle')),
              h('div', { className: 'ssync-envGrid' },
                [
                  ['${DSH_HOME}', env.dshHome],
                  ['${DSH_PROFILE_DIR}', env.profileDir || env.dshProfileDir],
                  ['${USER_HOME}', env.userHome || env.homeDir],
                  ['${DSH_APP_DIR}', env.appDir || env.dshAppDir],
                ].map(([token, val]) => h('div', { key: token, className: 'ssync-envRow' },
                  h('span', { className: 'ssync-envToken' }, token),
                  h('span', { className: 'ssync-mono ssync-ellipsis', title: val || '—' }, val || '—'),
                )),
              ),

              h('div', { className: 'ssync-miniLabel ssync-mt12' }, t('paths.mappingsTitle')),
              h('div', { className: 'ssync-hint ssync-mb8' }, t('paths.mappingsDesc')),

              mappingEntries.length === 0
                ? h('div', { className: 'ssync-hint' }, t('paths.emptyMappings'))
                : h('div', { className: 'ssync-mapList' },
                    mappingEntries.map(([remoteP, localP]) => h('div', { key: remoteP, className: 'ssync-mapRow' },
                      h('span', { className: 'ssync-mono ssync-ellipsis', title: remoteP }, remoteP),
                      h('span', { className: 'ssync-mapArrow' }, '↔'),
                      h('input', {
                        type: 'text',
                        className: 'ssync-input ssync-inputSm',
                        value: localP || '',
                        onChange: (e) => updateDraft((d) => {
                          if (!d.pathMappings) d.pathMappings = {}
                          d.pathMappings[remoteP] = e.target.value
                        }),
                      }),
                      h('button', {
                        type: 'button',
                        className: 'ssync-btn ssync-btnGhost ssync-btnXs',
                        onClick: () => updateDraft((d) => {
                          if (d.pathMappings) delete d.pathMappings[remoteP]
                        }),
                      }, t('paths.delete')),
                    )),
                  ),

              // Add mapping row
              h('div', { className: 'ssync-mapAddRow ssync-mt8' },
                h('input', {
                  type: 'text',
                  className: 'ssync-input ssync-inputSm',
                  value: newMapRemote,
                  placeholder: t('paths.remotePh'),
                  onChange: (e) => setNewMapRemote(e.target.value),
                }),
                h('span', { className: 'ssync-mapArrow' }, '↔'),
                h('input', {
                  type: 'text',
                  className: 'ssync-input ssync-inputSm',
                  value: newMapLocal,
                  placeholder: t('paths.localPh'),
                  onChange: (e) => setNewMapLocal(e.target.value),
                }),
                h('button', {
                  type: 'button',
                  className: 'ssync-btn ssync-btnSecondary ssync-btnSm',
                  disabled: !newMapRemote.trim() || !newMapLocal.trim(),
                  onClick: () => {
                    const r = newMapRemote.trim()
                    const l = newMapLocal.trim()
                    if (!r || !l) return
                    updateDraft((d) => {
                      if (!d.pathMappings) d.pathMappings = {}
                      d.pathMappings[r] = l
                    })
                    setNewMapRemote('')
                    setNewMapLocal('')
                  },
                }, t('paths.addMapping')),
              ),

              // Unmapped workspaces one-click fill
              unmappedWorkspaces.length > 0
                ? h('div', { className: 'ssync-unmappedBox ssync-mt12' },
                    h('div', { className: 'ssync-miniLabel' }, t('paths.unmappedTitle')),
                    unmappedWorkspaces.map((rp) => h('div', { key: rp, className: 'ssync-mapRow ssync-mt6' },
                      h('span', { className: 'ssync-mono ssync-ellipsis', title: rp }, rp),
                      h('span', { className: 'ssync-mapArrow' }, '→'),
                      h('input', {
                        type: 'text',
                        className: 'ssync-input ssync-inputSm',
                        value: unmappedInputs[rp] || '',
                        placeholder: t('paths.localPh'),
                        onChange: (e) => setUnmappedInputs((prev) => ({ ...prev, [rp]: e.target.value })),
                      }),
                      h('button', {
                        type: 'button',
                        className: 'ssync-btn ssync-btnSecondary ssync-btnXs',
                        disabled: !(unmappedInputs[rp] || '').trim(),
                        onClick: () => {
                          const localVal = (unmappedInputs[rp] || '').trim()
                          if (!localVal) return
                          updateDraft((d) => {
                            if (!d.pathMappings) d.pathMappings = {}
                            d.pathMappings[rp] = localVal
                          })
                          setUnmappedInputs((prev) => {
                            const next = { ...prev }
                            delete next[rp]
                            return next
                          })
                        },
                      }, t('paths.unmappedApply')),
                    )),
                  )
                : null,
            )
          : null,

        dirty
          ? h('div', { className: 'ssync-saveBar' },
              h('span', { className: 'ssync-saveDirty' }, t('page.unsaved')),
              h('button', {
                type: 'button',
                className: 'ssync-btn ssync-btnPrimary ssync-btnSm',
                disabled: saving,
                onClick: () => { void handleSaveAll() },
              }, saving ? t('source.saving') : t('content.saveInline')),
            )
          : null,
      )

      // ---- Render Card 4: History & 7-Day Safety Recycle Bin Card ----------
      const trashEntries = Array.isArray(snap.trash) ? snap.trash : []

      const recordsCard = h('section', { className: 'ssync-card' },
        h('div', { className: 'ssync-cardHead' },
          h('h3', { className: 'ssync-cardTitle' }, t('records.title')),
        ),
        h('div', { className: 'ssync-tabs', role: 'tablist' },
          h('button', {
            type: 'button',
            role: 'tab',
            'aria-selected': recordsTab === 'history' ? 'true' : 'false',
            className: 'ssync-tab',
            'data-active': recordsTab === 'history' ? 'true' : 'false',
            onClick: () => setRecordsTab('history'),
          },
            h('span', null, t('records.tabHistory')),
            h('span', { className: 'ssync-statPill' }, String(history.length)),
          ),
          h('button', {
            type: 'button',
            role: 'tab',
            'aria-selected': recordsTab === 'trash' ? 'true' : 'false',
            className: 'ssync-tab',
            'data-active': recordsTab === 'trash' ? 'true' : 'false',
            onClick: () => {
              setRecordsTab('trash')
              setConfirmClearTrash(false)
              void store.fetchTrash().catch(() => {})
            },
          },
            h('span', null, t('records.tabTrash')),
            h('span', { className: 'ssync-statPill' }, String(trashEntries.length)),
          ),
        ),

        recordsTab === 'history'
          ? (history.length === 0
              ? h('div', { className: 'ssync-emptyInline' }, t('records.historyEmpty'))
              : h('div', { className: 'ssync-historyList' },
                  history.map((rec, idx) => {
                    const id = rec.id || `hist-${idx}`
                    const warnings = Array.isArray(rec.warnings) ? rec.warnings : []
                    const expanded = Boolean(expandedHistoryIds[id])
                    const st = rec.stats || {}
                    const up = Number(st.uploaded || 0)
                    const down = Number(st.downloaded || 0)
                    const del = Number(st.deletedRemote || 0) + Number(st.deletedLocal || 0)
                    const statusBadge = rec.circuitBreakerTriggered
                      ? { cls: 'ssync-miniTagWarn', label: t('records.statusCb') }
                      : rec.dryRun
                        ? { cls: 'ssync-miniTagBrand', label: t('records.statusDry') }
                        : rec.ok
                          ? { cls: 'ssync-miniTagSuccess', label: t('records.statusOk') }
                          : { cls: 'ssync-miniTagError', label: t('records.statusFail') }
                    const modeKey = `records.mode.${rec.mode || 'incremental'}`
                    const modeLabel = t(modeKey) !== modeKey ? t(modeKey) : (rec.mode || 'incremental')
                    return h('div', { key: id, className: 'ssync-historyRow' },
                      h('div', { className: 'ssync-historyTop' },
                        h('div', { className: 'ssync-historyLeft' },
                          h('span', { className: `ssync-miniTag ${statusBadge.cls}` }, statusBadge.label),
                          h('span', { className: 'ssync-miniTag ssync-miniTagNeutral' }, modeLabel),
                          h('span', { className: 'ssync-miniTag ssync-miniTagNeutral' }, rec.backend === 'git' ? 'Git' : 'WebDAV'),
                          h('span', { className: 'ssync-historyTime' }, formatTimestamp(rec.finishedAt || rec.startedAt)),
                        ),
                        h('div', { className: 'ssync-historyRight' },
                          h('span', { className: 'ssync-historyCounts' }, `↑${up}  ↓${down}  ✕${del}`),
                          h('span', { className: 'ssync-muted' }, formatDuration(rec.durationMs || 0)),
                        ),
                      ),
                      rec.error
                        ? h('div', { className: 'ssync-historyErr' }, rec.error)
                        : null,
                      warnings.length > 0
                        ? h('div', { className: 'ssync-historyWarnWrap' },
                            h('button', {
                              type: 'button',
                              className: 'ssync-warnToggle',
                              onClick: () => setExpandedHistoryIds((prev) => ({ ...prev, [id]: !prev[id] })),
                            },
                              h(ChevronIcon, { size: 11, open: expanded }),
                              h('span', null, t('records.warningsToggle', { count: warnings.length })),
                            ),
                            expanded
                              ? h('div', { className: 'ssync-warnDetailBox' },
                                  Array.isArray(rec.diagnostics) && rec.diagnostics.length > 0
                                    ? h('ul', { className: 'ssync-warnList' },
                                        rec.diagnostics.map((d, di) =>
                                          h('li', { key: di },
                                            h('div', null,
                                              `[${d.module || 'sync'}/${d.action || 'info'}] ${d.target ? d.target + ' — ' : ''}${d.message || ''}`,
                                            ),
                                            d.hint
                                              ? h('div', { className: 'ssync-muted', style: { fontSize: '11px', marginTop: '2px' } }, `建议：${d.hint}`)
                                              : null,
                                          ),
                                        ),
                                      )
                                    : h('ul', { className: 'ssync-warnList' },
                                        warnings.map((w, wi) => h('li', { key: wi }, typeof w === 'string' ? w : JSON.stringify(w))),
                                      ),
                                  rec.analysis
                                    ? h('div', { className: 'ssync-muted', style: { fontSize: '11px', marginTop: '6px', whiteSpace: 'pre-wrap' } },
                                        rec.analysis.rawText || `${rec.analysis.summary || ''}\n${rec.analysis.impact || ''}\n${(rec.analysis.actions || []).map((a) => `• ${a}`).join('\n')}`,
                                      )
                                    : null,
                                )
                              : null,
                          )
                        : null,
                    )
                  }),
                ))
          : // Tab 2: 7-Day Recycle Bin
            h('div', { className: 'ssync-trashPanel' },
              h('div', { className: 'ssync-trashTopBar' },
                h('span', { className: 'ssync-hint' }, t('records.trashDesc')),
                h('div', { className: 'ssync-trashTopBtns' },
                  h('button', {
                    type: 'button',
                    className: 'ssync-btn ssync-btnSecondary ssync-btnSm',
                    disabled: snap.trashLoading,
                    onClick: () => {
                      setConfirmClearTrash(false)
                      void store.fetchTrash().catch(() => {})
                    },
                  }, t('records.trashRefresh')),
                  trashEntries.length > 0
                    ? h('button', {
                        type: 'button',
                        className: confirmClearTrash ? 'ssync-btn ssync-btnDanger ssync-btnSm' : 'ssync-btn ssync-btnGhost ssync-btnSm',
                        onClick: () => { void handleClearTrash() },
                        onBlur: () => setConfirmClearTrash(false),
                      }, confirmClearTrash
                        ? t('records.trashClearConfirm', { count: trashEntries.length })
                        : t('records.trashClear'))
                    : null,
                ),
              ),
              trashNotice
                ? h('div', { className: trashNotice.kind === 'ok' ? 'ssync-alert ssync-alertSuccess ssync-mb10' : 'ssync-alert ssync-alertError ssync-mb10' },
                    h('span', null, trashNotice.text),
                    h('button', { type: 'button', className: 'ssync-btn ssync-btnGhost ssync-btnXs', onClick: () => setTrashNotice(null) }, '×'),
                  )
                : null,
              trashEntries.length === 0
                ? h('div', { className: 'ssync-emptyInline' }, t('records.trashEmpty'))
                : h('div', { className: 'ssync-trashList' },
                    trashEntries.map((entry) => {
                      const reasonKey = `records.trashReason.${entry.reason || 'other'}`
                      const reasonLabel = t(reasonKey) !== reasonKey ? t(reasonKey) : t('records.trashReason.other')
                      const busyHere = restoringId === entry.id
                      return h('div', { key: entry.id, className: 'ssync-trashRow' },
                        h('div', { className: 'ssync-trashInfo' },
                          h('div', { className: 'ssync-mono ssync-ellipsis', title: entry.originalAbsPath || entry.relPath }, entry.relPath),
                          h('div', { className: 'ssync-trashMeta' },
                            h('span', { className: 'ssync-miniTag ssync-miniTagNeutral' }, reasonLabel),
                            h('span', null, formatTimestamp(entry.trashedAt)),
                            h('span', null, formatBytes(entry.size || 0)),
                          ),
                        ),
                        h('button', {
                          type: 'button',
                          className: 'ssync-btn ssync-btnSecondary ssync-btnSm',
                          disabled: busyHere,
                          onClick: () => { void handleRestoreTrash(entry.id) },
                        }, busyHere ? t('records.trashRestoring') : t('records.trashRestore')),
                      )
                    }),
                  ),
            ),
      )

      return h('div', { className: 'ssync-page' },
        h('header', { className: 'ssync-header' },
          h('div', null,
            h('h2', { className: 'ssync-pageTitle' }, t('page.title')),
            h('p', { className: 'ssync-pageSub' }, t('page.subtitle')),
          ),
          h('button', {
            type: 'button',
            className: 'ssync-btn ssync-btnGhost ssync-btnSm',
            disabled: snap.loading,
            onClick: () => {
              void store.fetchState()
              void store.fetchTrash().catch(() => {})
            },
          }, t('page.refresh')),
        ),

        heroCard,
        sourceCard,
        contentCard,
        recordsCard,

        fullMenuPortal,

        h(ConfirmModal, {
          open: confirmMode === 'force-push',
          title: t('confirm.forcePushTitle'),
          body: t('confirm.forcePushBody'),
          confirmText: t('confirm.forcePushOk'),
          cancelText: t('confirm.cancel'),
          danger: true,
          onCancel: () => setConfirmMode(null),
          onConfirm: () => {
            setConfirmMode(null)
            void triggerSync({ mode: 'force-push' })
          },
        }),
        h(ConfirmModal, {
          open: confirmMode === 'force-pull',
          title: t('confirm.forcePullTitle'),
          body: t('confirm.forcePullBody'),
          confirmText: t('confirm.forcePullOk'),
          cancelText: t('confirm.cancel'),
          danger: true,
          onCancel: () => setConfirmMode(null),
          onConfirm: () => {
            setConfirmMode(null)
            void triggerSync({ mode: 'force-pull' })
          },
        }),
      )
    }

    // ---- Scoped Stylesheet (100% --dsw-alias-* tokens) ---------------------
    const CSS = `
@keyframes ssync-spin {
  from { transform: rotate(0deg); }
  to { transform: rotate(360deg); }
}
@keyframes ssync-indeterminate {
  0% { transform: translateX(-100%); }
  100% { transform: translateX(260%); }
}

.ssync-icon { display: inline-block; flex: none; vertical-align: middle; }
.ssync-spin { animation: ssync-spin 0.9s linear infinite; }
.ssync-chevron { display: inline-block; flex: none; transition: transform 140ms ease; }
.ssync-chevron[data-open="true"] { transform: rotate(180deg); }
.ssync-ellipsis { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
.ssync-nowrap { white-space: nowrap; flex: none; }
.ssync-mono { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12px; }
.ssync-muted { color: var(--dsw-alias-label-secondary); font-size: 12px; }
.ssync-mt6 { margin-top: 6px; }
.ssync-mt8 { margin-top: 8px; }
.ssync-mt10 { margin-top: 10px; }
.ssync-mt12 { margin-top: 12px; }
.ssync-mb8 { margin-bottom: 8px; }
.ssync-mb10 { margin-bottom: 10px; }
.ssync-mb12 { margin-bottom: 12px; }

/* ---- Page & Card Layout ---- */
.ssync-page {
  max-width: 860px;
  margin: 0 auto;
  padding: 4px 2px 36px;
  display: flex;
  flex-direction: column;
  gap: 16px;
  color: var(--dsw-alias-label-primary);
  font-size: 13px;
  line-height: 1.5;
}
.ssync-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
}
.ssync-pageTitle {
  margin: 0;
  font-size: 18px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary);
  line-height: 1.3;
}
.ssync-pageSub {
  margin: 4px 0 0;
  font-size: 12.5px;
  color: var(--dsw-alias-label-secondary);
}
.ssync-card {
  background: var(--dsw-alias-bg-layer-1);
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 12px;
  padding: 16px 18px;
}
.ssync-heroCard {
  background: linear-gradient(
    180deg,
    color-mix(in srgb, var(--dsw-alias-brand-primary) 5%, var(--dsw-alias-bg-layer-1)),
    var(--dsw-alias-bg-layer-1) 65%
  );
  border-color: var(--dsw-alias-border-l2);
}
.ssync-cardHead {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 12px;
}
.ssync-cardTitle {
  margin: 0;
  font-size: 14.5px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary);
}
.ssync-cardSub {
  margin: 3px 0 0;
  font-size: 12px;
  color: var(--dsw-alias-label-secondary);
}

/* ---- Hero ---- */
.ssync-heroTop {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  flex-wrap: wrap;
}
.ssync-heroInfo {
  display: flex;
  flex-direction: column;
  gap: 5px;
  min-width: 0;
  flex: 1 1 280px;
}
.ssync-heroBadges {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.ssync-heroMeta {
  font-size: 12px;
  color: var(--dsw-alias-label-secondary);
}
.ssync-heroSummary {
  font-size: 13px;
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
}
.ssync-heroSummary[data-error="true"] {
  color: var(--dsw-alias-state-error-primary);
}
.ssync-heroActions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: none;
}

/* ---- Badges & Pills ---- */
.ssync-badge {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 2px 9px;
  border-radius: 999px;
  font-size: 11.5px;
  font-weight: 500;
  border: 1px solid transparent;
}
.ssync-badgeBrand {
  color: var(--dsw-alias-brand-primary);
  background: color-mix(in srgb, var(--dsw-alias-brand-primary) 12%, transparent);
  border-color: color-mix(in srgb, var(--dsw-alias-brand-primary) 26%, transparent);
}
.ssync-badgeNeutral {
  color: var(--dsw-alias-label-secondary);
  background: var(--dsw-alias-bg-layer-2);
  border-color: var(--dsw-alias-border-l1);
}
.ssync-badgeWarn {
  color: var(--dsw-alias-state-warn-primary);
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 12%, transparent);
  border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 28%, transparent);
}
.ssync-miniTag {
  display: inline-flex;
  align-items: center;
  padding: 1px 7px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 500;
  line-height: 1.5;
}
.ssync-miniTagBrand {
  color: var(--dsw-alias-brand-primary);
  background: color-mix(in srgb, var(--dsw-alias-brand-primary) 12%, transparent);
}
.ssync-miniTagSuccess {
  color: var(--dsw-alias-state-success-primary);
  background: color-mix(in srgb, var(--dsw-alias-state-success-primary) 14%, transparent);
}
.ssync-miniTagWarn {
  color: var(--dsw-alias-state-warn-primary);
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 14%, transparent);
}
.ssync-miniTagError {
  color: var(--dsw-alias-state-error-primary);
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 14%, transparent);
}
.ssync-miniTagNeutral {
  color: var(--dsw-alias-label-secondary);
  background: var(--dsw-alias-bg-layer-2);
}
.ssync-statPill {
  display: inline-flex;
  align-items: center;
  padding: 1px 7px;
  border-radius: 999px;
  font-size: 11px;
  color: var(--dsw-alias-label-secondary);
  background: var(--dsw-alias-bg-layer-2);
  border: 1px solid var(--dsw-alias-border-l1);
}

/* ---- Buttons ---- */
.ssync-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  height: 34px;
  padding: 0 13px;
  border-radius: 8px;
  font-size: 12.5px;
  font-weight: 500;
  font-family: inherit;
  cursor: pointer;
  border: 1px solid transparent;
  transition: background-color 120ms ease, border-color 120ms ease, opacity 120ms ease;
  white-space: nowrap;
}
.ssync-btn:disabled { opacity: 0.52; cursor: not-allowed; }
.ssync-btnSm { height: 29px; padding: 0 10px; font-size: 12px; border-radius: 7px; }
.ssync-btnXs { height: 24px; padding: 0 8px; font-size: 11.5px; border-radius: 6px; }
.ssync-btnFull { width: 100%; }

.ssync-btnPrimary {
  background: var(--dsw-alias-brand-primary);
  color: var(--dsw-alias-bg-base);
}
.ssync-btnPrimary:hover:not(:disabled) {
  filter: brightness(1.07);
}
.ssync-btnSecondary {
  background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-primary);
  border-color: var(--dsw-alias-border-l1);
}
.ssync-btnSecondary:hover:not(:disabled) {
  border-color: var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-overlay);
}
.ssync-btnGhost {
  background: transparent;
  color: var(--dsw-alias-label-secondary);
}
.ssync-btnGhost:hover:not(:disabled) {
  color: var(--dsw-alias-label-primary);
  background: var(--dsw-alias-bg-layer-2);
}
.ssync-btnDanger {
  background: var(--dsw-alias-state-error-primary);
  color: var(--dsw-alias-bg-base);
}
.ssync-btnDanger:hover:not(:disabled) { filter: brightness(1.07); }

/* ---- Progress Bar ---- */
.ssync-progressWrap {
  margin-top: 12px;
  display: flex;
  flex-direction: column;
  gap: 5px;
}
.ssync-progressMeta {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 12px;
}
.ssync-progressPhase {
  font-weight: 600;
  color: var(--dsw-alias-brand-primary);
  flex: none;
}
.ssync-progressMsg {
  color: var(--dsw-alias-label-secondary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  flex: 1;
}
.ssync-progressCount {
  color: var(--dsw-alias-label-secondary);
  font-variant-numeric: tabular-nums;
  flex: none;
}
.ssync-progressTrack {
  position: relative;
  height: 6px;
  border-radius: 999px;
  background: var(--dsw-alias-bg-layer-2);
  overflow: hidden;
}
.ssync-progressFill {
  height: 100%;
  border-radius: 999px;
  background: var(--dsw-alias-brand-primary);
  transition: width 180ms ease;
}
.ssync-progressIndet {
  position: absolute;
  top: 0;
  left: 0;
  width: 38%;
  height: 100%;
  border-radius: 999px;
  background: var(--dsw-alias-brand-primary);
  animation: ssync-indeterminate 1.2s ease-in-out infinite;
}

/* ---- Alerts, Circuit Breaker, Dry Run ---- */
.ssync-alert {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 9px 12px;
  border-radius: 8px;
  font-size: 12.5px;
  border: 1px solid var(--dsw-alias-border-l1);
}
.ssync-alertBody {
  display: flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
}
.ssync-alertError {
  color: var(--dsw-alias-state-error-primary);
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 10%, var(--dsw-alias-bg-layer-1));
  border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 30%, transparent);
}
.ssync-alertSuccess {
  color: var(--dsw-alias-state-success-primary);
  background: color-mix(in srgb, var(--dsw-alias-state-success-primary) 10%, var(--dsw-alias-bg-layer-1));
  border-color: color-mix(in srgb, var(--dsw-alias-state-success-primary) 30%, transparent);
}
.ssync-cbBanner {
  padding: 12px 14px;
  border-radius: 10px;
  border: 1px solid color-mix(in srgb, var(--dsw-alias-state-warn-primary) 42%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 10%, var(--dsw-alias-bg-layer-1));
}
.ssync-cbHead {
  display: flex;
  align-items: center;
  gap: 7px;
  color: var(--dsw-alias-state-warn-primary);
  font-size: 13px;
}
.ssync-cbDesc {
  margin: 6px 0 10px;
  font-size: 12.5px;
  color: var(--dsw-alias-label-primary);
}
.ssync-cbActions {
  display: flex;
  align-items: center;
  gap: 8px;
}

.ssync-dryRunBox {
  padding: 12px 14px;
  border-radius: 10px;
  background: var(--dsw-alias-bg-layer-2);
  border: 1px solid var(--dsw-alias-border-l1);
}
.ssync-dryRunHead {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}
.ssync-dryRunHeadBtns {
  display: flex;
  align-items: center;
  gap: 6px;
}
.ssync-dryRunPills {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  margin-top: 8px;
}
.ssync-pill {
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 11.5px;
  font-weight: 500;
}
.ssync-pillInfo {
  color: var(--dsw-alias-brand-primary);
  background: color-mix(in srgb, var(--dsw-alias-brand-primary) 12%, transparent);
}
.ssync-pillSuccess {
  color: var(--dsw-alias-state-success-primary);
  background: color-mix(in srgb, var(--dsw-alias-state-success-primary) 12%, transparent);
}
.ssync-pillWarn {
  color: var(--dsw-alias-state-warn-primary);
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 12%, transparent);
}
.ssync-dryRunList {
  margin-top: 8px;
  max-height: 210px;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding-right: 4px;
}
.ssync-dryRunRow {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 4px 8px;
  border-radius: 6px;
  background: var(--dsw-alias-bg-layer-1);
  font-size: 12px;
}
.ssync-actTag {
  flex: none;
  padding: 1px 6px;
  border-radius: 4px;
  font-size: 11px;
  font-weight: 500;
  background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-secondary);
}
.ssync-actTag[data-act="upload"] { color: var(--dsw-alias-brand-primary); }
.ssync-actTag[data-act="download"] { color: var(--dsw-alias-state-success-primary); }
.ssync-actTag[data-act="delete-remote"],
.ssync-actTag[data-act="delete-local"] { color: var(--dsw-alias-state-warn-primary); }

/* ---- Tabs & Forms ---- */
.ssync-tabs {
  display: flex;
  align-items: center;
  gap: 6px;
  border-bottom: 1px solid var(--dsw-alias-border-l1);
  margin-bottom: 12px;
}
.ssync-tab {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 8px 12px;
  background: transparent;
  border: none;
  border-bottom: 2px solid transparent;
  margin-bottom: -1px;
  color: var(--dsw-alias-label-secondary);
  font-size: 13px;
  font-weight: 500;
  font-family: inherit;
  cursor: pointer;
}
.ssync-tab:hover { color: var(--dsw-alias-label-primary); }
.ssync-tab[data-active="true"] {
  color: var(--dsw-alias-brand-primary);
  border-bottom-color: var(--dsw-alias-brand-primary);
}
.ssync-channelBar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  padding: 8px 10px;
  border-radius: 8px;
  background: var(--dsw-alias-bg-layer-2);
  margin-bottom: 12px;
}
.ssync-radioLabel {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  font-size: 12.5px;
  font-weight: 500;
  cursor: pointer;
  color: var(--dsw-alias-label-primary);
}
.ssync-channelBtns {
  display: flex;
  align-items: center;
  gap: 6px;
}
.ssync-presetRow {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 10px;
}
.ssync-tipBox {
  padding: 9px 11px;
  border-radius: 8px;
  font-size: 12px;
  color: var(--dsw-alias-label-secondary);
  background: color-mix(in srgb, var(--dsw-alias-brand-primary) 7%, var(--dsw-alias-bg-layer-2));
  border: 1px solid color-mix(in srgb, var(--dsw-alias-brand-primary) 22%, transparent);
  margin-bottom: 12px;
}
.ssync-formBody {
  display: flex;
  flex-direction: column;
}
.ssync-grid2 {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px;
}
@media (max-width: 640px) {
  .ssync-grid2 { grid-template-columns: 1fr; }
}
.ssync-span2 { grid-column: 1 / -1; }
.ssync-field {
  display: flex;
  flex-direction: column;
  gap: 5px;
  min-width: 0;
}
.ssync-fieldLabelRow {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.ssync-fieldLabel {
  font-size: 12px;
  font-weight: 500;
  color: var(--dsw-alias-label-secondary);
}
.ssync-input, .ssync-select {
  width: 100%;
  box-sizing: border-box;
  height: 34px;
  padding: 0 10px;
  border-radius: 8px;
  border: 1px solid var(--dsw-alias-border-l1);
  background: var(--dsw-alias-bg-base);
  color: var(--dsw-alias-label-primary);
  font-size: 12.5px;
  font-family: inherit;
  outline: none;
  transition: border-color 120ms ease;
}
.ssync-input:focus, .ssync-select:focus {
  border-color: var(--dsw-alias-brand-primary);
}
.ssync-inputSm { height: 29px; font-size: 12px; padding: 0 8px; }
.ssync-inputNum { width: 72px; text-align: center; height: 28px; padding: 0 6px; }
.ssync-passWrap {
  position: relative;
  display: flex;
  align-items: center;
}
.ssync-passWrap .ssync-input { padding-right: 32px; }
.ssync-passToggle {
  position: absolute;
  right: 6px;
  width: 24px;
  height: 24px;
  border: none;
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  cursor: pointer;
  border-radius: 5px;
  font-size: 12px;
}
.ssync-passToggle:hover {
  color: var(--dsw-alias-label-primary);
  background: var(--dsw-alias-bg-layer-2);
}

.ssync-subBlock {
  margin-top: 12px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.ssync-segRow {
  display: flex;
  align-items: center;
  gap: 6px;
}
.ssync-segRowWrap { flex-wrap: wrap; }
.ssync-segBtn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 5px 10px;
  border-radius: 7px;
  border: 1px solid var(--dsw-alias-border-l1);
  background: var(--dsw-alias-bg-base);
  color: var(--dsw-alias-label-secondary);
  font-size: 12px;
  font-family: inherit;
  cursor: pointer;
}
.ssync-segBtn:hover:not(:disabled) {
  color: var(--dsw-alias-label-primary);
  border-color: var(--dsw-alias-border-l2);
}
.ssync-segBtn[data-active="true"] {
  color: var(--dsw-alias-brand-primary);
  background: color-mix(in srgb, var(--dsw-alias-brand-primary) 11%, var(--dsw-alias-bg-base));
  border-color: color-mix(in srgb, var(--dsw-alias-brand-primary) 45%, transparent);
  font-weight: 500;
}
.ssync-hint {
  font-size: 11.5px;
  color: var(--dsw-alias-label-secondary);
}
.ssync-warnText {
  font-size: 11.5px;
  color: var(--dsw-alias-state-warn-primary);
}
.ssync-divider {
  height: 1px;
  background: var(--dsw-alias-border-l1);
  margin: 14px 0;
}
.ssync-subHead {
  font-size: 13px;
  font-weight: 600;
  margin-bottom: 10px;
  color: var(--dsw-alias-label-primary);
}
.ssync-toggleRow {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}
.ssync-toggleRight {
  display: flex;
  align-items: center;
  gap: 10px;
  flex: none;
}
.ssync-inlineNum {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  font-size: 12px;
  color: var(--dsw-alias-label-secondary);
}
.ssync-saveBar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-top: 14px;
  padding-top: 12px;
  border-top: 1px solid var(--dsw-alias-border-l1);
}
.ssync-saveOk { color: var(--dsw-alias-state-success-primary); font-size: 12.5px; font-weight: 500; }
.ssync-saveErr { color: var(--dsw-alias-state-error-primary); font-size: 12.5px; }
.ssync-saveDirty { color: var(--dsw-alias-state-warn-primary); font-size: 12px; }

/* ---- Switch ---- */
.ssync-switch {
  position: relative;
  width: 36px;
  height: 20px;
  padding: 2px;
  border-radius: 999px;
  border: 1px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-layer-2);
  cursor: pointer;
  flex: none;
  transition: background-color 140ms ease, border-color 140ms ease;
}
.ssync-switch[data-checked="true"] {
  background: var(--dsw-alias-brand-primary);
  border-color: var(--dsw-alias-brand-primary);
}
.ssync-switchKnob {
  display: block;
  width: 14px;
  height: 14px;
  border-radius: 50%;
  background: var(--dsw-alias-bg-base);
  transition: transform 140ms ease;
}
.ssync-switch[data-checked="true"] .ssync-switchKnob {
  transform: translateX(16px);
}

/* ---- Modules & Path Mappings ---- */
.ssync-modList {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.ssync-modItem {
  padding: 10px 12px;
  border-radius: 9px;
  border: 1px solid var(--dsw-alias-border-l1);
  background: var(--dsw-alias-bg-base);
}
.ssync-modMain {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}
.ssync-modText {
  min-width: 0;
  flex: 1;
}
.ssync-modTitleRow {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.ssync-rowTitle {
  font-size: 13px;
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
}
.ssync-rowDesc {
  font-size: 11.5px;
  color: var(--dsw-alias-label-secondary);
  margin-top: 2px;
}
.ssync-modSub {
  margin-top: 9px;
  padding-top: 9px;
  border-top: 1px dashed var(--dsw-alias-border-l1);
}
.ssync-pillRow {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.ssync-chipToggle {
  padding: 3px 10px;
  border-radius: 999px;
  border: 1px solid var(--dsw-alias-border-l1);
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-secondary);
  font-size: 11.5px;
  font-family: inherit;
  cursor: pointer;
}
.ssync-chipToggle[data-active="true"] {
  color: var(--dsw-alias-brand-primary);
  border-color: color-mix(in srgb, var(--dsw-alias-brand-primary) 42%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-brand-primary) 10%, var(--dsw-alias-bg-layer-1));
  font-weight: 500;
}
.ssync-checkLabel {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  font-size: 12px;
  color: var(--dsw-alias-label-primary);
  cursor: pointer;
}
.ssync-collapseBtn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  border: none;
  background: transparent;
  padding: 2px 0;
  color: var(--dsw-alias-brand-primary);
  font-size: 12px;
  font-weight: 500;
  font-family: inherit;
  cursor: pointer;
}
.ssync-pdPanel {
  margin-top: 10px;
  padding: 10px 12px;
  border-radius: 8px;
  background: var(--dsw-alias-bg-layer-1);
  border: 1px solid var(--dsw-alias-border-l1);
}
.ssync-pdGrid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px;
}
@media (max-width: 560px) {
  .ssync-pdGrid { grid-template-columns: 1fr; }
}
.ssync-miniLabel {
  font-size: 11.5px;
  font-weight: 600;
  color: var(--dsw-alias-label-secondary);
  margin-bottom: 6px;
}
.ssync-discoveredList, .ssync-tagList {
  display: flex;
  flex-direction: column;
  gap: 5px;
}
.ssync-discoveredRow, .ssync-pathRow {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 5px 8px;
  border-radius: 6px;
  background: var(--dsw-alias-bg-base);
  border: 1px solid var(--dsw-alias-border-l1);
  font-size: 12px;
}
.ssync-discoveredMain {
  display: flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
}
.ssync-inlineAdd {
  display: flex;
  align-items: center;
  gap: 6px;
}
.ssync-secretsBox {
  display: flex;
  flex-direction: column;
  gap: 5px;
}

.ssync-collapseHeader {
  width: 100%;
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 4px 0;
  border: none;
  background: transparent;
  color: var(--dsw-alias-label-primary);
  font-size: 13px;
  font-weight: 600;
  font-family: inherit;
  cursor: pointer;
  text-align: left;
}
.ssync-pathsBody {
  margin-top: 10px;
}
.ssync-envGrid {
  display: flex;
  flex-direction: column;
  gap: 5px;
}
.ssync-envRow {
  display: grid;
  grid-template-columns: 145px minmax(0, 1fr);
  gap: 10px;
  align-items: center;
  padding: 6px 9px;
  border-radius: 7px;
  background: var(--dsw-alias-bg-base);
  border: 1px solid var(--dsw-alias-border-l1);
}
.ssync-envToken {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 11.5px;
  font-weight: 600;
  color: var(--dsw-alias-brand-primary);
}
.ssync-mapList {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.ssync-mapRow, .ssync-mapAddRow {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto minmax(0, 1fr) auto;
  gap: 6px;
  align-items: center;
}
.ssync-mapArrow {
  color: var(--dsw-alias-label-secondary);
  font-size: 12px;
}
.ssync-unmappedBox {
  padding: 10px 12px;
  border-radius: 8px;
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 8%, var(--dsw-alias-bg-base));
  border: 1px solid color-mix(in srgb, var(--dsw-alias-state-warn-primary) 26%, transparent);
}

/* ---- History & Recycle Bin ---- */
.ssync-emptyState {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 10px;
  padding: 40px 16px;
  color: var(--dsw-alias-label-secondary);
}
.ssync-emptyInline {
  padding: 20px 8px;
  text-align: center;
  font-size: 12.5px;
  color: var(--dsw-alias-label-secondary);
}
.ssync-historyList, .ssync-trashList {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.ssync-historyRow {
  padding: 9px 11px;
  border-radius: 8px;
  background: var(--dsw-alias-bg-base);
  border: 1px solid var(--dsw-alias-border-l1);
}
.ssync-historyTop {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}
.ssync-historyLeft, .ssync-historyRight {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.ssync-historyTime {
  font-size: 12px;
  color: var(--dsw-alias-label-secondary);
  font-variant-numeric: tabular-nums;
}
.ssync-historyCounts {
  font-size: 12px;
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
  font-variant-numeric: tabular-nums;
}
.ssync-historyErr {
  margin-top: 6px;
  font-size: 12px;
  color: var(--dsw-alias-state-error-primary);
}
.ssync-historyWarnWrap {
  margin-top: 6px;
}
.ssync-warnToggle {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 2px 0;
  border: none;
  background: transparent;
  color: var(--dsw-alias-state-warn-primary);
  font-size: 11.5px;
  font-family: inherit;
  cursor: pointer;
}
.ssync-warnList {
  margin: 6px 0 0;
  padding: 6px 10px 6px 22px;
  border-radius: 6px;
  background: var(--dsw-alias-bg-layer-2);
  font-size: 11.5px;
  color: var(--dsw-alias-label-secondary);
  display: flex;
  flex-direction: column;
  gap: 3px;
}
.ssync-trashTopBar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  margin-bottom: 10px;
}
.ssync-trashTopBtns {
  display: flex;
  align-items: center;
  gap: 6px;
  flex: none;
}
.ssync-trashRow {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 9px 11px;
  border-radius: 8px;
  background: var(--dsw-alias-bg-base);
  border: 1px solid var(--dsw-alias-border-l1);
}
.ssync-trashInfo {
  min-width: 0;
  flex: 1;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.ssync-trashMeta {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 11.5px;
  color: var(--dsw-alias-label-secondary);
  flex-wrap: wrap;
}

/* ---- Portaled Popovers & Modals ---- */
.ssync-popover {
  position: fixed;
  z-index: 12000;
  background: var(--dsw-alias-bg-overlay);
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 10px;
  box-shadow: 0 10px 30px color-mix(in srgb, var(--dsw-alias-label-primary) 16%, transparent);
  color: var(--dsw-alias-label-primary);
}
.ssync-dropdownMenu {
  width: 288px;
  padding: 6px;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.ssync-menuItem {
  width: 100%;
  text-align: left;
  padding: 8px 10px;
  border: none;
  border-radius: 7px;
  background: transparent;
  cursor: pointer;
  font-family: inherit;
  color: var(--dsw-alias-label-primary);
}
.ssync-menuItem:hover {
  background: var(--dsw-alias-bg-layer-2);
}
.ssync-menuItemTitle {
  font-size: 12.5px;
  font-weight: 500;
}
.ssync-menuItemWarn .ssync-menuItemTitle {
  color: var(--dsw-alias-state-warn-primary);
}
.ssync-menuItemDesc {
  font-size: 11px;
  color: var(--dsw-alias-label-secondary);
  margin-top: 2px;
  line-height: 1.35;
}
.ssync-menuDivider {
  height: 1px;
  background: var(--dsw-alias-border-l1);
  margin: 4px 6px;
}

.ssync-modalBackdrop {
  position: fixed;
  inset: 0;
  z-index: 13000;
  background: color-mix(in srgb, var(--dsw-alias-bg-base) 65%, transparent);
  backdrop-filter: blur(2px);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 16px;
}
.ssync-modal {
  width: min(440px, 100%);
  padding: 18px 20px;
  border-radius: 12px;
  background: var(--dsw-alias-bg-overlay);
  border: 1px solid var(--dsw-alias-border-l2);
  box-shadow: 0 14px 38px color-mix(in srgb, var(--dsw-alias-label-primary) 22%, transparent);
}
.ssync-modalHeader {
  display: flex;
  align-items: center;
  gap: 9px;
}
.ssync-modalIcon {
  display: inline-flex;
  color: var(--dsw-alias-brand-primary);
}
.ssync-modalIconWarn {
  color: var(--dsw-alias-state-warn-primary);
}
.ssync-modalTitle {
  margin: 0;
  font-size: 15px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary);
}
.ssync-modalBody {
  margin: 10px 0 16px;
  font-size: 13px;
  line-height: 1.55;
  color: var(--dsw-alias-label-secondary);
}
.ssync-modalActions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
}

/* ---- Sidebar Footer Quick Action ---- */
.ssync-sbWrap {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  max-width: 100%;
}
.ssync-sbWrapRail {
  justify-content: center;
}
.ssync-sbMain {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  border: 1px solid transparent;
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  border-radius: 8px;
  cursor: pointer;
  font-family: inherit;
  font-size: 12.5px;
  font-weight: 500;
  transition: background-color 120ms ease, color 120ms ease;
}
.ssync-sbMainWide {
  height: 30px;
  padding: 0 8px;
}
.ssync-sbMainRail {
  width: 32px;
  height: 32px;
  padding: 0;
}
.ssync-sbMain:hover:not(:disabled),
.ssync-sbMoreBtn:hover {
  background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-primary);
}
.ssync-sbMain:disabled { opacity: 0.72; cursor: wait; }
.ssync-sbIconBox {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
}
.ssync-sbDot {
  position: absolute;
  right: -2px;
  bottom: -2px;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--dsw-alias-state-idle-primary);
  border: 1px solid var(--dsw-alias-bg-base);
}
.ssync-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  flex: none;
  background: var(--dsw-alias-state-idle-primary);
}
.ssync-sbDot[data-state="ok"], .ssync-dot[data-state="ok"] { background: var(--dsw-alias-state-success-primary); }
.ssync-sbDot[data-state="error"], .ssync-dot[data-state="error"] { background: var(--dsw-alias-state-error-primary); }
.ssync-sbDot[data-state="warn"], .ssync-dot[data-state="warn"] { background: var(--dsw-alias-state-warn-primary); }
.ssync-sbDot[data-state="running"], .ssync-dot[data-state="running"] { background: var(--dsw-alias-brand-primary); }
.ssync-sbLabel {
  white-space: nowrap;
  max-width: 96px;
  overflow: hidden;
  text-overflow: ellipsis;
}
.ssync-sbFeedback[data-kind="ok"] { color: var(--dsw-alias-state-success-primary); }
.ssync-sbFeedback[data-kind="err"] { color: var(--dsw-alias-state-error-primary); }
.ssync-sbFeedback[data-kind="warn"] { color: var(--dsw-alias-state-warn-primary); }
.ssync-sbMoreBtn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 28px;
  padding: 0;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  cursor: pointer;
}
.ssync-railToast {
  position: fixed;
  z-index: 12050;
  padding: 4px 9px;
  border-radius: 7px;
  font-size: 11.5px;
  font-weight: 500;
  background: var(--dsw-alias-bg-overlay);
  border: 1px solid var(--dsw-alias-border-l2);
  color: var(--dsw-alias-label-primary);
  box-shadow: 0 6px 18px color-mix(in srgb, var(--dsw-alias-label-primary) 16%, transparent);
  pointer-events: none;
}
.ssync-railToast[data-kind="ok"] { color: var(--dsw-alias-state-success-primary); }
.ssync-railToast[data-kind="err"] { color: var(--dsw-alias-state-error-primary); }
.ssync-railToast[data-kind="warn"] { color: var(--dsw-alias-state-warn-primary); }

.ssync-sbPopover {
  width: 276px;
  padding: 12px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.ssync-popHead {
  display: flex;
  align-items: center;
  justify-content: space-between;
}
.ssync-popTitle {
  font-size: 12.5px;
  font-weight: 600;
}
.ssync-popSection {
  display: flex;
  flex-direction: column;
  gap: 5px;
}
.ssync-popLabel {
  font-size: 11px;
  color: var(--dsw-alias-label-secondary);
}
.ssync-popSummaryBox {
  padding: 8px 9px;
  border-radius: 8px;
  background: var(--dsw-alias-bg-layer-2);
  border: 1px solid var(--dsw-alias-border-l1);
  display: flex;
  flex-direction: column;
  gap: 3px;
}
.ssync-popSummaryMeta {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 11px;
  color: var(--dsw-alias-label-secondary);
}
.ssync-popSummaryText {
  font-size: 12px;
  color: var(--dsw-alias-label-primary);
  word-break: break-word;
}
.ssync-popActions {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.ssync-popActionPair {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 6px;
}
`

    // ---- Plugin Entry ------------------------------------------------------
    const inject = ['slots', 'locale']

    function apply(ctx) {
      pluginCtxRef = ctx
      const t = createTranslator(null)

      // Register bilingual dictionaries
      ctx.effect(
        () => ctx.locale.register(NS, { zh, en }),
        'dsh-simple-sync: locale',
      )

      // Mount scoped theme-aware stylesheet
      ctx.effect(() => {
        if (typeof document === 'undefined') return undefined
        let tag = document.querySelector(`style[data-plugin-css=${JSON.stringify(CSS_ID)}]`)
        if (tag === null) {
          tag = document.createElement('style')
          tag.dataset.plugin = PLUGIN_ID
          tag.dataset.pluginCss = CSS_ID
          tag.textContent = CSS
          document.head.appendChild(tag)
        } else {
          tag.textContent = CSS
        }
        return () => {
          tag?.remove()
        }
      }, 'dsh-simple-sync: styles')

      // Cleanup polling timers on plugin unload
      ctx.effect(() => () => {
        store.dispose()
      }, 'dsh-simple-sync: store cleanup')

      ctx.effect(() => observeSessionRefresh(ctx), 'dsh-simple-sync: session refresh')

      // Slot 1a: Settings section page
      ctx.slots.inject('settings.section', () => ctx.slots.register({
        name: 'settings.section',
        id: 'simple-sync',
        order: 55,
        locale: NS,
        label: () => t('nav.title'),
      }, SimpleSyncSettingsPage))

      // Slot 1b: Settings navigation icon
      ctx.slots.inject('settings.section.icon', () => ctx.slots.register({
        name: 'settings.section.icon',
        id: 'simple-sync',
        order: 55,
      }, SimpleSyncNavIcon))

      // Slot 2: Sidebar footer quick sync action
      ctx.slots.inject('sidebar.footer.action', () => ctx.slots.register({
        name: 'sidebar.footer.action',
        id: 'simple-sync-quick',
        order: 20,
        locale: NS,
        label: () => t('sidebar.label'),
      }, SidebarSyncAction))
    }

    exports.inject = inject
    exports.apply = apply
    return module.exports
  },
})
