---
name: colab-deck
description: 通过本机 ColabDeck 桌面端自动化操控 Google Colab GPU/TPU 算力卡：查看账号 CCU 余额、开/关算力卡、上传本地项目代码、在桌面端实时同屏终端中执行训练命令、主动值守监控训练输出与显存状态、捕捉 OOM/报错/完成事件、以及将权重和日志下载回本机或挂载 Google Drive。当用户提到 Colab、GPU 训练、A100/L4/T4、在远端跑实验、监控训练进度或同步权重数据时自动使用。
---

# ColabDeck 自动化训练操控指南

你可以通过 `colab-deck` MCP 工具直接操控本机运行的 ColabDeck 桌面端（若软件尚未启动，首次调用工具会自动在系统托盘静默拉起）。在 Capy 中工具名前缀为 `colab-deck__`，例如 `colab-deck__get_workbench_status`。

## 核心工作原则

1. **先摸清全局再动手**：涉及 Colab 操作时，优先调用 `get_workbench_status` 查看当前已连接算力卡、账号 CCU 余额、挂载状态与活动传输。若已有健康可用的 GPU 实例且符合需求，优先复用，不要重复开机浪费 CCU。
2. **智能同步本地代码**：需要把本地项目传到远端训练时，优先调用 `upload_local_path`（默认自动跳过 `.git`、`node_modules`、`__pycache__`、`.venv` 等冗余目录并打包秒传到 `/content/workspace/<项目名>`）。
3. **实时同屏终端跑训练**：
   - 使用 `terminal_send` 向桌面端共享实时终端输入训练命令。用户在 ColabDeck 窗口里能看到与你完全同步的滚动终端输出，并可随时人工接管。
   - **长耗时训练值守**：启动训练后，循环调用 `watch_training`（每次可等待 20~60 秒，传入上次返回的 `sinceSeq` 避免重复读旧日志）。该工具会自动折叠 `tqdm` 进度条刷屏并剥离 ANSI 颜色码，捕获到异常（CUDA OOM / Traceback / NaN）、实例被抢占或训练完成时会立刻唤醒返回并触发桌面系统通知。
   - **旁路诊断不打断前台**：训练在前台终端跑着时，如需查目录、读完整日志、看进程或修改小脚本，请使用 `exec_background` 在后台辅助通道执行，不要往正在跑训练的前台终端硬塞命令。
4. **Google Drive 自动挂载与授权**：若用户已在 ColabDeck 中配置过一次性 Google Drive 自动挂载凭据（rclone / Drive OAuth），`connect_runtime` 默认会等待自动挂载并打通 `/content/workspace`（无需人工授权）；若未配置或自动挂载降级官方流程，调用 `mount_drive` 返回 `auth_required` 时会自动拉起浏览器并后台检测授权完成，也可提示用户点击“允许”后调用 `continue_drive_auth`。
5. **异常与算力释放策略**：
   - **训练报错时保留算力卡**，第一时间读取堆栈诊断原因、修改代码或调整参数后重跑。
   - **训练正常完成时默认保留算力卡**，并按需用 `download_to_local_path` 将模型权重、图表或日志下载回本机。仅在用户明确交代“跑完关机 / 释放算力”时，才调用 `disconnect_runtime` 释放实例。
