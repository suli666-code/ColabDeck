# 更新日志

## 2026-12-17

### Google Drive 自动挂载

- 支持一次性 Google Drive OAuth 授权，以及导入已有 rclone 配置或 Token JSON。
- 支持按 Colab 账号绑定云盘，或设置全局默认云盘供未单独配置的账号复用。
- 新实例优先使用 rclone FUSE 挂载至 `/content/drive/MyDrive`，并准备 `/content/workspace` 工作区。
- 挂载任务提前取得 Helper Kernel 优先锁，减少终端和监控请求对启动阶段的争用。
- 增加挂载方式、耗时及阶段计时反馈；自动挂载失败时提供官方授权回退，并在授权完成后继续挂载。
- 实例释放时清理挂载相关任务与远端资源。

### OAuth 配置与桌面端

- 账号管理界面支持配置和加密保存 Colab、Drive 两组 OAuth 客户端。
- 支持从数据目录 `.env` 加载客户端配置，并兼容 UTF-8 BOM。
- 修复令牌刷新同步失败后残留进行中 Promise、阻碍后续恢复的问题；账号恢复后同步界面状态。
- 文件管理器与授权提示可直接打开对应账号的 Drive 配置入口，MCP Bridge 同步挂载结果与回退信息。
- Windows 打包改为先在临时目录生成安装包，减少已有解包目录文件被占用时的影响。

### 配置教程与验证

- 新增 [Google Cloud 全流程配置教程](./docs/google-cloud-setup.md)，优先介绍正式版发布后分别换发 Colab、Drive 刷新令牌，避免 Testing 的 7 天期限。
- 说明品牌配置、域名所有权、Desktop 客户端、所需权限、自动挂载验证和常见错误，附 Personal 模式新建单账号应用流程。
- 增加凭据导入与加密存储、令牌续期、账号绑定、自动挂载与回退等单元及集成测试。
