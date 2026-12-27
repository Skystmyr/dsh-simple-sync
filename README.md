# dsh-simple-sync

面向 DeepSeek Harness（DSH）的轻量、零第三方依赖跨设备增量同步与备份插件，全面兼容 **DSH 0.3.0-rc.4** 与 **DSH 0.4.0-rc.1**，支持 **GitHub（Git）** 与 **坚果云（WebDAV）** 双后端。

> Simple, zero-dependency incremental sync & backup plugin for DeepSeek Harness (DSH), fully compatible with **DSH 0.3.0-rc.4** and **DSH 0.4.0-rc.1**, supporting **GitHub Git** and **Jianguoyun WebDAV** backends.

---

## 核心特性

- **双代 DSH 全面兼容（v1.1.0）**：原生适配 **DSH 0.4.0-rc.1** 与 **DSH 0.3.0-rc.4**，在状态面板自动展示运行时兼容信息（兼容版本、会话后端与计时器服务）。
- **三方基线增量同步**：对比本地现状、上次同步基线（Baseline）与远端清单（Manifest），精准识别新增、修改与删除，搭配墓碑标记（Tombstone）防止“删了又复活”。
- **双后端支持**：
  - **GitHub（Git）**：推荐使用。将数百个会话文件打包推送，速度快且不受 WebDAV 请求频率限制；通过独立影子仓库避免污染工作区，使用 `GIT_ASKPASS` 注入 Token，不落明文 URL。
  - **坚果云（WebDAV）**：内置并发控制、最小请求间隔、全局冷却退避与连续 503/429 自动熔断保护。
- **DSH 0.4 多目录工作区与跨设备身份映射**：
  - 支持 `Workspace.defaultEnvironmentId` 与多目录环境（`EnvironmentStore.setResources`），附加目录采用严格路径映射以保障安全（可通过 `syncMultiDirEnvironments` 开关控制）。
  - 通过 `identities.json` 与 **Protocol v2** 稳定维护跨设备 Workspace ID 与 Environment ID 映射，避免不同机器生成不同本地 ID 导致的关联断裂。
- **会话兼容性与后端安全探测**：
  - 跨设备同步会话时自动重映射 `environment/change` 中的环境 ID，保持多目录会话上下文连贯。
  - 自动探测会话存储后端（JSONL / SQLite），检测到 SQLite 后端时触发安全保护与提示，避免误操作数据库文件。
- **独立定时任务（Schedule）模块**：
  - 可选开启（默认关闭），支持同步 `storages/schedule.json`（含 DSH 0.4 v3 格式）并自动重映射跨设备工作区 ID。
  - 默认关闭多设备并发执行（`allowMultiDeviceExecution: false`），跨机导入的活跃定时任务自动暂停以防重复触发。
- **四层工作区删除保护与熔断机制**：
  - 结合基线核验、墓碑校验、本地目录保留（仅移出 DSH 侧边栏注册记录）与工作区删除熔断，避免空远端或跨版本差异导致批量误删工作区。
- **停止同步与断点续传**：同步进行中支持一键点击「停止同步」（`POST /api/simple-sync/stop` 或 Agent 工具 `simple_sync_stop`），通过 `AbortSignal` 立即中断等待并保留已完成文件的基线检查点，下次增量同步可续传。
- **安全防护与 7 天回收站**：
  - **LWW 自动决断**：按时间戳先后自动合并，减少弹窗打扰。
  - **7 天本地回收站**：被覆盖或删除的本地旧文件先进入回收站，支持一键还原。
  - **哨兵保护与 50% 删除熔断**：防止空远端或异常情况导致本地数据被批量误删。
  - **凭据隔离**：WebDAV 应用密码与 GitHub Token 仅保存在本机 DSH 凭据库，绝不上传。
- **可开关模块化同步**：插件清单、全量历史会话、工作区（含多目录环境）、技能、核心配置（设置/模型/MCP/提示词）、插件数据（含 Mnemon 记忆）、定时任务（默认关闭）、会话附件（默认关闭）与可选 AES-256-GCM 加密凭据同步。
- **代理自适应**：支持自动识别系统/Clash Verge 代理、自定义代理或单通道独立直连。

---

## 兼容性矩阵与跨版本指南（0.3 ↔ 0.4）

| 能力维度 | DSH 0.3.0-rc.4 | DSH 0.4.0-rc.1 |
| --- | --- | --- |
| 工作区存储 | 单目录工作区（v1/v2） | `Workspace.defaultEnvironmentId` + 多目录环境（`EnvironmentStore.setResources`） |
| 跨设备身份映射 | 自动归一化路径映射 | `identities.json` + Protocol v2（Workspace ID & Environment ID 双映射） |
| 会话同步 | JSONL 全量增量同步 | JSONL 增量同步 + `environment/change` ID 重映射 + SQLite 后端安全探测 |
| 定时任务同步 | `schedule.json` v2（可选模块） | `schedule.json` v3 + 工作区 ID 重映射 + 默认导入暂停防重跑 |
| 自动定时同步器 | `timer` 服务 | 兼容 `std:timer` 与旧版 `timer` 服务 |

### 跨版本混用安全建议（0.3 ↔ 0.4）

1. **升级前先同步一次**：建议将参与同步的所有设备统一升级至 `dsh-simple-sync` v1.1.0，并在升级 DSH 0.4 前先完成一次增量同步，以建立稳定的基线。
2. **多目录工作区向下兼容**：在 0.4 创建的多目录工作区同步到 0.3 时，主目录仍可正常识别，附加目录仅在 0.4 环境下生效；附加目录采用严格路径映射，未映射的附加目录不会盲目创建。
3. **定时任务跨机防重复触发**：建议保持 `allowMultiDeviceExecution` 为关闭状态，仅在主工作设备上手动恢复需要的定时任务。
4. **工作区删除保护**：若不同版本间出现工作区结构变更，四层工作区删除保护与删除熔断会自动拦截异常的批量删除，且删除同步永远只移除 DSH 注册项、不删除本地硬盘文件夹。
5. **SQLite 会话后端提示**：若某台 DSH 0.4 设备启用了 SQLite 会话存储，插件会在状态栏高亮提示并跳过不安全的裸文件覆盖，避免数据库损坏。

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

## 更新日志

### v1.1.0

- **全面兼容 DSH 0.4.0-rc.1（同时保持 DSH 0.3.0-rc.4 完整兼容）**：
  - **工作区与多目录环境**：适配 `Workspace.defaultEnvironmentId` 与 `EnvironmentStore.setResources`，新增 `syncMultiDirEnvironments` 开关（默认开启，附加目录严格路径映射）。
  - **跨设备身份映射（Protocol v2）**：引入 `identities.json`，稳定映射跨设备 Workspace ID 与 Environment ID。
  - **会话环境重映射与后端探测**：自动重映射会话中的 `environment/change` 环境 ID，并检测会话后端（JSONL / SQLite）实施安全防护。
  - **独立定时任务同步模块（Schedule v3）**：新增可选 `schedules` 模块（默认关闭），支持 v2/v3 格式与工作区 ID 重映射；新增 `allowMultiDeviceExecution` 选项（默认关闭，导入任务自动暂停防多机重复触发）。
  - **自动同步调度兼容**：同时支持 DSH 0.4 的 `std:timer` 与 0.3 的 `timer` 服务。
  - **四层工作区删除保护与删除熔断**：强化跨设备、跨版本工作区删除的校验与熔断拦截。
  - **前端状态展示增强**：概览栏展示运行时兼容性徽章（DSH 兼容版本、会话后端、计时器服务），内容配置区新增多目录环境开关与定时任务模块。

### v1.0.1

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
