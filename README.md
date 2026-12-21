# dsh-simple-sync

面向 DeepSeek Harness（DSH）的轻量、零第三方依赖跨设备增量同步与备份插件，支持 **GitHub（Git）** 与 **坚果云（WebDAV）** 双后端。

> Simple, zero-dependency incremental sync & backup plugin for DeepSeek Harness (DSH), supporting **GitHub Git** and **Jianguoyun WebDAV** backends.

---

## 核心特性

- **三方基线增量同步**：对比本地现状、上次同步基线（Baseline）与远端清单（Manifest），精准识别新增、修改与删除，搭配墓碑标记（Tombstone）防止“删了又复活”。
- **双后端支持**：
  - **GitHub（Git）**：推荐使用。将数百个会话文件打包推送，速度快且不受 WebDAV 请求频率限制；通过独立影子仓库避免污染工作区，使用 `GIT_ASKPASS` 注入 Token，不落明文 URL。
  - **坚果云（WebDAV）**：内置并发控制、最小请求间隔、全局冷却退避与连续 503/429 自动熔断保护。
- **停止同步与断点续传**：同步进行中支持一键点击「停止同步」（`POST /api/simple-sync/stop` 或 Agent 工具 `simple_sync_stop`），通过 `AbortSignal` 立即中断等待并保留已完成文件的基线检查点，下次增量同步可续传。
- **安全防护**：
  - **LWW 自动决断**：按时间戳先后自动合并，减少弹窗打扰。
  - **7 天本地回收站**：被覆盖或删除的本地旧文件先进入回收站，支持一键还原。
  - **哨兵保护与 50% 删除熔断**：防止空远端或异常情况导致本地数据被批量误删。
  - **凭据隔离**：WebDAV 应用密码与 GitHub Token 仅保存在本机 DSH 凭据库，绝不上传。
- **自动路径发现与映射**：自动探测 DSH 数据目录、Profile 目录与用户目录，支持跨机路径占位符与工作区映射。
- **7 大可开关模块**：插件清单、全量历史会话、工作区、技能、核心配置（设置/模型/MCP/提示词）、插件数据（含 Mnemon 记忆）、会话附件（默认关闭）与可选 AES-256-GCM 加密凭据同步。
- **代理自适应**：支持自动识别系统/Clash Verge 代理、自定义代理或单通道独立直连。

---

## 安装方式

1. 将本仓库克隆或下载到本地目录（例如 `dsh-simple-sync`）。
2. 打开 DSH → **插件** → **添加插件**，选择该目录安装并启用。
3. 在 **设置 → 极简同步备份**（或左侧边栏底部快捷同步按钮）配置 **GitHub 私有仓库** 或 **坚果云 WebDAV**。

> **建议**：日常与首次全量同步（尤其历史会话较多时）优先选择 **GitHub 私有仓库**，数百个会话文件可在数十秒内打包完成。

---

## 运行测试

```bash
node --test --test-isolation=none test/sync.test.mjs
```

> 零第三方依赖，仅需 Node.js 与 DSH 运行环境（Git 后端需本机安装 `git`）。

---

## 更新日志（v1.0.1）

- **修复部分失败误报成功**：存在失败项、手动停止或触发限流时，`ok` 明确返回 `false`，并准确区分状态摘要。
- **坚果云 WebDAV 限流保护**：默认并发度调为 `1`，增加 `350ms` 最小请求间隔、全局共享冷却退避（`3s → 8s → 15s`），连续 6 次触发 429/503 自动抛出 `WEBDAV_RATE_LIMITED` 快速熔断，避免空转。
- **新增「停止同步」功能**：
  - 后端：`manager.stopSync()` + `POST /api/simple-sync/stop` + Agent 工具 `simple_sync_stop`。
  - 引擎：`AbortSignal` 支持与可中断退避睡眠（`sleepAbortable`），停止后保留已完成基线检查点。
  - 前端：设置页顶部操作区与侧边栏快捷弹窗在同步中显示「停止同步」按钮。
- **修复进度阶段翻译缺失**：补齐 `progress.reading-remote`、`progress.planning`、`progress.syncing`、`progress.stopping` 的中英文文案。

---

## License

[MIT](./LICENSE)
