# ColabDeck

[简体中文](./README.md) | [English](./README.en.md)

ColabDeck 是一个面向 Google Colab 算力管理、远程交互终端、双向文件同步、训练监控与 AI Agent（MCP）自动化的本地 Web / Electron 桌面工作台。

## 首次配置：推荐先配置长期令牌

请按 [Google Cloud 全流程配置教程](./docs/google-cloud-setup.md) 操作。**第一推荐：将已有 External 项目发布为正式版，再分别重新授权 Colab 和 Drive**，避免测试模式每 7 天重新登录。教程逐步说明项目创建、两个 API 的启用、品牌页面与域名、Desktop OAuth 客户端、权限配置、令牌换发、自动挂载验证及故障恢复；另附新建单账号应用的 Personal 模式流程。

「长期」表示可用刷新令牌持续换取短期访问令牌，不保证永久有效。完整更新说明见 [更新日志](./CHANGELOG.md)。

---

## 核心特性

- **多 Google 账号管理与本地加密存储**：支持 Loopback OAuth2 + PKCE 浏览器登录、多账号切换与 `invalid_grant` 状态隔离；所有 OAuth 令牌及凭据使用 **AES-256-GCM**（`CredentialVault`）加密保存在本地 SQLite 数据库中。
- **GPU / TPU / CPU 运行时管理与 CCU 监控**：统一管理多个 Colab Runtime（连接、保活、释放），实时轮询各账号的 CCU 余额、消耗速率与可用加速器规格。
- **稳定交互式终端（xterm.js）**：内置 `TerminalBridge`，支持多标签会话隔离、输出控制序列清洗以及上游瞬断时的自动令牌刷新与透明重连。
- **Google Drive 与本地目录双向同步**：提供独立文件管理器停靠栏，支持 Colab SSD 与已挂载 Google Drive 的浏览、文本预览/写入、打包上传（POSIX tar.gz）、文件夹下载与本地目录同步。
- **Google Drive 一次授权、后续实例自动挂载**。推荐使用 Drive OAuth，个人云盘通过 google-drive-ocamlfuse 挂载。导入的 rclone 配置仍使用 rclone。凭据可按账号绑定或设为全局默认。
- **遥测监控与后台训练任务**：通过 Helper Kernel 与遥测服务实时采集 GPU 显存/温度/功耗/利用率、系统内存与 CUDA 训练进程，支持终止指定 PID、后台命令执行与训练状态追踪。
- **算力使用账本**：自动记录各账号和实例的运行时长与 CCU 消耗，支持账本查看与导出。
- **Electron 桌面端与 MCP Bridge**：支持系统托盘后台常驻、桌面通知，以及通过 stdio MCP Server（20 个工具）无缝对接 Codex 等 AI 编程助手。

---

## 项目架构

本仓库采用 `pnpm` workspace monorepo 结构：

| 包名 | 路径 | 职责说明 |
| --- | --- | --- |
| `@colab-deck/shared` | `packages/shared` | 共享 TypeScript 类型定义、Zod 校验 Schema 与 SSE 事件契约 |
| `@colab-deck/server` | `packages/server` | Fastify HTTP/WebSocket 后端服务、SQLite 加密持久化、Colab v1/v2 客户端、终端桥接与同步服务 |
| `@colab-deck/web` | `packages/web` | React 19 + Vite + Tailwind CSS v4 + xterm.js + Recharts 前端工作台 |
| `@colab-deck/desktop` | `packages/desktop` | Electron 桌面外壳、托盘守护进程、esbuild 打包脚本与 MCP stdio Bridge |

---

## 环境要求

- **Node.js**：`>= 22.0.0`（推荐 **Node.js 24+**，后端使用 Node 内置 `node:sqlite`）
- **pnpm**：`11.x`（可通过 `corepack enable` 或 `npm install -g pnpm` 安装）

---

## 快速开始

### 1. 安装依赖

```bash
pnpm install
```

### 2. 配置环境变量

真实账号使用前，先完成 [Google Cloud 配置与长期令牌授权](./docs/google-cloud-setup.md)。也可在桌面端账号管理弹窗配置 Colab、Drive 客户端并加密保存，无需手动编辑文件。Windows 桌面端支持读取 `%LOCALAPPDATA%\colab-deck\.env`。

复制 `.env.example` 为 `.env`：

```bash
cp .env.example .env
```

环境变量说明：

| 变量名 | 默认值 | 说明 |
| --- | --- | --- |
| `COLAB_DECK_PORT` | `3845` | 后端服务监听端口 |
| `COLAB_DECK_DATA_DIR` | 系统本地应用数据目录 | SQLite 数据库（`colab-deck.db`）与主密钥（`master.key`）存储目录 |
| `COLAB_OAUTH_CLIENT_ID` | 空 | Google OAuth 2.0 Client ID（Live 模式必需，也可在运行时通过设置接口写入并加密保存） |
| `COLAB_OAUTH_CLIENT_SECRET` | 空 | Google OAuth 2.0 Client Secret（Live 模式必需） |
| `DRIVE_OAUTH_CLIENT_ID` | 空 | Drive 自动挂载用 Desktop Client ID，也可在账号管理弹窗单独配置 |
| `DRIVE_OAUTH_CLIENT_SECRET` | 空 | 与 Drive Client ID 配对的 Secret；保存客户端后仍需完成一次浏览器 Drive 授权 |
| `COLAB_MOCK` | `0` | 设为 `1` 可启用离线 Mock 模式，无需 Google 账号即可体验全部工作台功能 |

### 3. 启动开发或生产模式

- **离线 Mock 体验（无需 Google OAuth 凭据）**：

```bash
# Windows PowerShell
$env:COLAB_MOCK="1"; pnpm --filter @colab-deck/shared build; pnpm dev:server
```

另开终端启动前端开发服务器：

```bash
pnpm dev:web
```

然后访问 `http://127.0.0.1:5173`。

- **完整构建并以单端口启动**：

```bash
pnpm build
pnpm start
```

Windows 用户也可直接运行 `scripts\dev.cmd`（开发模式）或 `scripts\start.cmd`（构建后启动）。

### 4. 构建桌面端与 Windows 安装包

```bash
# 构建全量包及 Electron 主进程/MCP Bridge
pnpm build:desktop

# 启动本地 Electron 桌面应用
pnpm --filter @colab-deck/desktop dev

# 打包 Windows NSIS 安装程序（输出到 release/）
pnpm pack:exe
```

---

## MCP / Codex 集成

`@colab-deck/desktop` 内置 `mcp-bridge.cjs`（基于 `@modelcontextprotocol/sdk` 的 stdio MCP Server），可通过服务端的 `CodexIntegrationService`（`/api/codex/sync`）自动发现并写入配置。

> **给 AI 助手的完整接入指引**：请直接将 [docs/mcp-setup-for-ai.md](./docs/mcp-setup-for-ai.md) 交给 Claude Code、Codex、Cursor、Antigravity、Capy 等 AI 工具，其中包含本机路径自助探测命令、各客户端配置模板、20 个 MCP 工具速查表与推荐工作流。

暴露的 MCP 工具涵盖：
- **账号与状态**：`get_workbench_status`、`list_accounts_and_specs`、`activate_account`、`start_google_login`
- **运行时控制**：`connect_runtime`、`disconnect_runtime`、`get_telemetry`、`kill_process`
- **终端与训练**：`terminal_send`、`terminal_read`、`exec_background`、`watch_training`
- **Drive 与文件同步**：`mount_drive`、`continue_drive_auth`、`upload_local_path`、`download_to_local_path`、`list_remote_files`、`read_remote_file`、`write_remote_file`、`mutate_remote_path`

### Capy 接入

桌面端会自动生成可导入 Capy 的 MCP 配置 `%LOCALAPPDATA%\colab-deck\capy\colab-deck-mcp.json`（`mcpServers` JSON，服务 Key 为 `colab-deck`）。也可以点击工具栏「接入 Capy」或托盘菜单「重新生成 Capy MCP 导入配置」重新生成并复制到剪贴板，然后在 Capy 的「设置 → MCP & plugins → Add server → Advanced」中粘贴导入。

仓库内置 `.agents/skills/colab-deck/SKILL.md` 仓库技能，Capy 在设备线程中会自动读取，按 ColabDeck 工作流操控算力卡、终端与训练监控。

---

## 开发与测试命令

```bash
# 全量类型检查
pnpm typecheck

# 运行单元测试与集成测试（Vitest）
pnpm test

# 全量构建
pnpm build
```

---

## 安全提示

- 请勿将 `.env`、`*.db`、`master.key` 或真实的 OAuth 客户端密钥提交到版本控制中（默认已被 `.gitignore` 忽略）。
- 本地服务默认仅绑定 `127.0.0.1` 并校验 loopback `Host` / `Origin` 头。

---

## 开源协议

本项目基于 [MIT License](./LICENSE) 开源。
