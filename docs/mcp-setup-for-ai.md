# ColabDeck MCP 接入指引（面向 AI 助手）

本文档面向 **AI Agent / Coding 助手**（Claude Code、Codex、Cursor、Antigravity、Windsurf、Capy 等）编写，可直接作为上下文投喂给 AI，让其自助完成本机 ColabDeck MCP Server 的探测、配置、连通性验证以及后续自动化算力操控。

---

## 1. 架构与运行机制

- **传输协议**：基于 `@modelcontextprotocol/sdk` 的 **stdio MCP Server**（入口文件 `mcp-bridge.cjs`）。
- **守护进程发现**：
  1. 优先读取 `%LOCALAPPDATA%\colab-deck\daemon.json`（或 `$COLAB_DECK_DATA_DIR/daemon.json`）中的 `url`；
  2. 兜底探测 `http://127.0.0.1:3845`（或 `http://127.0.0.1:$COLAB_DECK_PORT`）；
  3. 通过 `GET /api/health` 校验返回满足 `ok === true && app === "colab-deck"`。
- **自动静默拉起**：
  - 若桌面端尚未启动，首次调用任意 MCP 工具时，`mcp-bridge.cjs` 会自动删除子进程环境变量中的 `ELECTRON_RUN_AS_NODE`，使用 `COLAB_DECK_EXE_PATH`（或自身 `process.execPath`）以 `--hidden` 参数在系统托盘静默拉起桌面端，最多等待 **20 秒**完成健康检查。
- **安全边界**：本地 HTTP/WS 服务仅绑定 `127.0.0.1`，校验 loopback `Host` / `Origin` 头；所有 Google OAuth 与 Drive 凭据均由桌面端使用 AES-256-GCM 加密保存在本地 SQLite 中，AI 无需且不应直接读取密钥文件。

---

## 2. AI 自助探测本机路径（Windows PowerShell 只读命令）

在写入 MCP 配置前，AI 可运行以下只读命令自动发现本机精确路径：

```powershell
# 1. 优先检查桌面端自动生成的 Capy 标准 mcpServers 配置（已包含精确 command / args / env）
$capyCfg = Join-Path $env:LOCALAPPDATA 'colab-deck\capy\colab-deck-mcp.json'
if (Test-Path $capyCfg) { Write-Host "=== CAPY MCP CONFIG ==="; Get-Content $capyCfg }

# 2. 检查当前运行/最近启动的守护进程发现文件（获取 exePath 与监听端口）
$daemonJson = Join-Path $env:LOCALAPPDATA 'colab-deck\daemon.json'
if (Test-Path $daemonJson) {
  Write-Host "=== DAEMON.JSON ==="
  $d = Get-Content $daemonJson | ConvertFrom-Json
  $d | Format-List
  $bridge = Join-Path (Split-Path $d.exePath -Parent) 'resources\mcp-bridge.cjs'
  Write-Host "Derived mcp-bridge.cjs exists: $(Test-Path $bridge) -> $bridge"
}

# 3. 兜底检查仓库构建产物（如未安装 EXE 而是源码构建）
Get-Item ".\packages\desktop\dist-app\mcp-bridge.cjs", ".\release\win-unpacked\ColabDeck.exe" -ErrorAction SilentlyContinue |
  Select-Object FullName
```

> 优先级：若 `colab-deck-mcp.json` 已存在且 `command` 与 `args[0]` 路径均有效，直接复用其中的配置项；否则使用 `daemon.json` 推导出的 `ColabDeck.exe` + `resources\mcp-bridge.cjs`。

---

## 3. 环境变量契约

| 环境变量 | 是否必填 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `ELECTRON_RUN_AS_NODE` | 使用 `ColabDeck.exe` 时**必填** | 无 | 必须设为 `"1"`，使 Electron 可执行文件以纯 Node stdio 进程运行 `mcp-bridge.cjs`（否则会误启动 GUI 窗口导致 stdio 握手失败）。 |
| `COLAB_DECK_EXE_PATH` | 使用系统 `node` 时必填 | 无 | 指向 `ColabDeck.exe` 绝对路径，用于在守护进程未运行时静默拉起桌面端。 |
| `COLAB_DECK_DATA_DIR` | 可选 | `%LOCALAPPDATA%\colab-deck` | 存放 `daemon.json`、加密 SQLite 数据库与 `capy/colab-deck-mcp.json` 的目录。 |
| `COLAB_DECK_PORT` | 可选 | `3845` | `daemon.json` 缺失时的兜底探测端口。 |

---

## 4. 主流 AI 客户端配置模板

请将下方示例中的 `<INSTALL_DIR>` / `<USER>` / `<REPO_ROOT>` 替换为第 2 步探测到的本机绝对路径（JSON 中反斜杠需转义为 `\\`）。

### 4.1 标准 `mcpServers` JSON（Claude Code / Cursor / Windsurf / Antigravity / Capy）

**模式 A：已安装桌面端 EXE（推荐，无需额外安装 Node.js）**

```json
{
  "mcpServers": {
    "colab-deck": {
      "command": "<INSTALL_DIR>\\ColabDeck.exe",
      "args": ["<INSTALL_DIR>\\resources\\mcp-bridge.cjs"],
      "env": {
        "ELECTRON_RUN_AS_NODE": "1",
        "COLAB_DECK_EXE_PATH": "<INSTALL_DIR>\\ColabDeck.exe",
        "COLAB_DECK_DATA_DIR": "C:\\Users\\<USER>\\AppData\\Local\\colab-deck"
      }
    }
  }
}
```

**模式 B：源码构建 + 系统 Node.js 22+**

```json
{
  "mcpServers": {
    "colab-deck": {
      "command": "node",
      "args": ["<REPO_ROOT>\\packages\\desktop\\dist-app\\mcp-bridge.cjs"],
      "env": {
        "COLAB_DECK_EXE_PATH": "<REPO_ROOT>\\release\\win-unpacked\\ColabDeck.exe",
        "COLAB_DECK_DATA_DIR": "C:\\Users\\<USER>\\AppData\\Local\\colab-deck"
      }
    }
  }
}
```

> 若使用源码开发模式（`electron.exe`），`COLAB_DECK_EXE_PATH` 可指向 `electron.exe`，`mcp-bridge.cjs` 会自动在同目录查找 `main.cjs` 并以 `--hidden` 启动。

### 4.2 Codex CLI (`~/.codex/config.toml`)

也可直接在 ColabDeck 桌面端顶栏点击 **`MCP` → `Codex`**（或系统托盘菜单）自动写入；手动写入模板如下：

```toml
[mcp_servers.colab-deck]
command = '<INSTALL_DIR>\ColabDeck.exe'
args = ['<INSTALL_DIR>\resources\mcp-bridge.cjs']

[mcp_servers.colab-deck.env]
ELECTRON_RUN_AS_NODE = '1'
COLAB_DECK_EXE_PATH = '<INSTALL_DIR>\ColabDeck.exe'
COLAB_DECK_DATA_DIR = 'C:\Users\<USER>\AppData\Local\colab-deck'
```

### 4.3 Capy 快速导入

1. 桌面端会自动生成 `%LOCALAPPDATA%\colab-deck\capy\colab-deck-mcp.json`；
2. 也可在桌面端顶栏点击 **`MCP` → `Capy`**（或托盘菜单「重新生成 Capy MCP 导入配置」）生成并复制到剪贴板；
3. 在 Capy 的「设置 → MCP & plugins → Add server → Advanced」中粘贴导入即可。
4. 在 Capy 中工具名前缀为 `colab-deck__`（例如 `colab-deck__get_workbench_status`）。

---

## 5. 接入后自助验证步骤

配置生效并重启/重载 MCP 会话后，按以下顺序验证：

1. 调用 `get_workbench_status`：
   - 预期返回 `settings`、`accounts`、`runtimes`、`driveOAuthConfigured`、`driveCredentials`、`ledgerSummary`、`transfers`；
   - 若桌面端此前未打开，本次调用可能耗时 3~15 秒（自动托盘启动）。
2. 若 `accounts` 为空：
   - 调用 `start_google_login`（可选传 `waitSec: 60`）打开浏览器授权，或提示用户在桌面端账号中心完成登录。
3. 若已有健康可用的 `runtimes` 且加速器满足需求，直接复用；否则依次调用 `list_accounts_and_specs` → `connect_runtime` 申请实例。

---

## 6. 20 个 MCP 工具完整速查表

> 当仅有一个活跃实例时，标注「可省」的 `runtimeId` 参数会自动解析为当前实例。

### 6.1 账号与工作台状态（4）

| 工具名 | 核心参数 | 功能说明 |
| --- | --- | --- |
| `get_workbench_status` | 无 | 获取全局状态（账号/CCU、运行实例、Drive 凭据、账单汇总、活动传输）；未启动会自动拉起。 |
| `list_accounts_and_specs` | `accountId?`, `refreshCcu?` (默认 `true`) | 刷新并查询所有账号 CCU 余额及可用 GPU/TPU 规格与参考费率。 |
| `activate_account` | `accountId` | 切换当前激活使用的 Google 账号（后续开机默认使用该账号）。 |
| `start_google_login` | `waitSec?` (`0~120`, 默认 `0`) | 发起 Google OAuth 登录并打开系统浏览器，可选轮询等待完成。 |

### 6.2 运行时与遥测控制（4）

| 工具名 | 核心参数 | 功能说明 |
| --- | --- | --- |
| `connect_runtime` | `accelerator` (`T4`/`L4`/`A100`/`V5E1`/`V28`/`CPU`, 默认 `L4`), `variant?`, `fallbackAccelerators?`, `highMem?`, `retryOnUnavailable?`, `retryIntervalSec?`, `maxRetryAttempts?`, `waitForDriveMount?` (默认 `true`), `accountId?`, `label?` | 申请并连接 Colab 实例，支持降级链、缺卡排队重试以及等待 Drive 自动挂载就绪。 |
| `disconnect_runtime` | `runtimeId?` (可省), `reason?` | 断开并释放指定实例，同时自动结算 CCU 账单。 |
| `get_telemetry` | `runtimeId?` (可省), `fresh?` (默认 `true`), `mode?` (`baseline`/`deep`, 默认 `deep`) | 采集 GPU 显存/温度/功耗/利用率、RAM/磁盘与 CUDA 进程列表。 |
| `kill_process` | `pid`, `signal?` (`SIGTERM`/`SIGKILL`, 默认 `SIGTERM`), `runtimeId?` (可省) | 终止远端指定进程 PID。 |

### 6.3 终端与训练监控（4）

| 工具名 | 核心参数 | 功能说明 |
| --- | --- | --- |
| `terminal_send` | `command?`, `rawKeys?`, `interrupt?` (发送 Ctrl+C), `waitMs?` (默认 `1500`), `tailLines?` (默认 `120`), `runtimeId?` (可省) | 向桌面端**实时同屏主终端**发送命令或按键，返回 `startSeq`/`nextSeq` 与清洗后输出。 |
| `terminal_read` | `sinceSeq?`, `tailLines?` (默认 `200`), `stripAnsi?` (默认 `true`), `collapseProgressBars?` (默认 `true`), `runtimeId?` (可省) | 读取主终端增量或尾部输出，默认剥离 ANSI 并折叠 `tqdm` 进度条 `\r` 刷屏。 |
| `exec_background` | `command`, `cwd?` (默认 `/content/workspace`), `timeoutMs?` (默认 `30000`), `runtimeId?` (可省) | 在后台辅助通道（Jupyter Helper Kernel）执行命令，不打断前台训练终端。 |
| `watch_training` | `sinceSeq?`, `waitSec?` (默认 `30`, `1~300`), `completionPatterns?`, `errorPatterns?`, `idleGpuAlertSec?`, `detectShellIdle?`, `runtimeId?` (可省) | 阻塞式值守训练：实时监听输出与 GPU 状态，遇 OOM/Traceback/NaN/抢占/完成立即唤醒并触发桌面通知。 |

### 6.4 Google Drive 挂载与文件同步（8）

| 工具名 | 核心参数 | 功能说明 |
| --- | --- | --- |
| `mount_drive` | `runtimeId?` (可省) | 挂载 Google Drive（`/content/drive`）并接入 `/content/workspace`；需授权时自动拉起浏览器。 |
| `continue_drive_auth` | `runtimeId?` (可省) | 用户在浏览器点击“允许”后，调用此工具完成最终挂载。 |
| `upload_local_path` | `localPath`, `remotePath?` (默认 `/content/workspace`), `channel?` (`runtime_ssd`/`runtime_drive`), `excludePatterns?`, `runtimeId?` (可省) | 上传本机文件或目录（目录自动忽略 `.git`/`node_modules`/`__pycache__`/`.venv`/`dist`/`build` 并打包解压）。 |
| `download_to_local_path` | `remotePath`, `localPath`, `channel?`, `runtimeId?` (可省) | 下载远端文件（如权重、日志、图表）或整个目录到本地路径。 |
| `list_remote_files` | `dirPath?` (默认 `/content/workspace`), `channel?`, `query?`, `runtimeId?` (可省) | 列出远端 SSD 或 Drive 目录内容。 |
| `read_remote_file` | `filePath`, `channel?`, `runtimeId?` (可省) | 读取远端文本/配置文件预览内容。 |
| `write_remote_file` | `filePath`, `textContent`, `channel?`, `runtimeId?` (可省) | 直接写入或覆盖远端文本文件。 |
| `mutate_remote_path` | `action` (`rename`/`delete`), `path`, `newPath?` (rename 必填), `channel?`, `runtimeId?` (可省) | 重命名或删除远端文件/目录。 |

---

## 7. AI 操控 ColabDeck 标准工作流（SOP）

1. **先查后开**：永远先调用 `get_workbench_status`。若已有健康 GPU 实例满足需求则直接复用，避免重复开机消耗 CCU。
2. **智能同步代码**：本地项目上传优先用 `upload_local_path`（推荐传 `remotePath: "/content/workspace/<项目名>"`），利用自动过滤与打包加速传输。
3. **前台同屏训练 + 增量值守 + 旁路诊断**：
   - 训练主命令通过 `terminal_send` 发送到桌面端共享终端，方便用户实时同屏查看或人工接管；
   - 循环调用 `watch_training`（建议 `waitSec: 20~60`，并回传上次的 `nextSeq` 作为 `sinceSeq`）监控进度、提取 loss/epoch 并即时捕获 OOM / 报错 / 抢占；
   - 前台训练进行时，查日志、看进程、改脚本一律走 `exec_background` 或 `read_remote_file`/`write_remote_file`，不要往前台终端强行输入命令。
4. **Drive 授权处理**：若 `mount_drive` 返回 `auth_required`，提示用户在已自动打开的浏览器页面点击“允许”；桌面端会自动检测完成（也可在用户确认后调用 `continue_drive_auth`）。
5. **算力保留原则**：
   - 训练报错时**保留算力卡**，诊断修复后重跑；
   - 训练正常完成时**默认保留算力卡**，按需用 `download_to_local_path` 拉回权重与日志；仅在用户明确要求“跑完释放 / 关机”时才调用 `disconnect_runtime`。

---

## 8. 常见故障自愈排查

| 现象 | 原因 | 修复方式 |
| --- | --- | --- |
| 启动 MCP 后弹出了 ColabDeck 桌面窗口，且客户端报握手超时 | 漏配 `ELECTRON_RUN_AS_NODE="1"` | 在 `env` 中补上 `"ELECTRON_RUN_AS_NODE": "1"` 并重启 MCP 连接。 |
| 报错 `COLAB_DECK_EXE_PATH is not set or does not exist` | 使用 `node` 启动且未指定有效的 `ColabDeck.exe` 路径 | 重新执行第 2 步探测真实路径，修正 `COLAB_DECK_EXE_PATH`。 |
| `Timed out waiting for ColabDeck desktop daemon to start` | `daemon.json` 过期、端口冲突或旧进程异常卡死 | 检查 `%LOCALAPPDATA%\colab-deck\daemon.json` 是否指向旧版本路径，尝试手动启动 `ColabDeck.exe` 后再调用 `get_workbench_status`。 |
| `mount_drive` 返回 `auth_required` | 未配置 Drive OAuth/rclone 长期凭据，或自动挂载降级官方流程 | 引导用户在浏览器点“允许”，完成后调用 `continue_drive_auth`；长期方案可引导参考 [google-cloud-setup.md](./google-cloud-setup.md)。 |
| `terminal_send` / `exec_background` 报错找不到运行时 | 存在多个实例未传 `runtimeId`，或唯一实例已释放/被抢占 | 调用 `get_workbench_status` 确认最新 `runtimeId` 列表；若已断开则重新 `connect_runtime`。 |
