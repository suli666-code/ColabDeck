# Google Cloud 手把手配置：长期令牌、Colab 登录与 Drive 自动挂载

本文对应 ColabDeck 当前账号管理界面。先把 Google Cloud 应用配置为适合长期使用的状态，再分别完成 Colab 和 Drive 授权。完成后，新建实例可复用已保存的 Drive 凭据自动挂载云盘。

**第一推荐：已有 External（外部）项目使用「正式版 + 重新授权」取得可持续续期的刷新令牌，避免每 7 天重新登录。** 如果你已完成配置，直接从[第 2 节](#2-第一推荐将-external-项目发布为正式版)开始。新建且只使用一个 Google 账号，也可以选择[Personal 模式](#9-新建单账号应用的另一条路径personal-模式)。

这里的「长期令牌」指 `refresh_token`，它用于换取新的短期 `access_token`。长期不代表永不过期；用户撤权、长期不使用、管理员策略或 Google 的令牌数量限制仍可能使其失效。

## 目录

1. [创建项目并启用两个 API](#1-创建项目并启用两个-api)
2. [第一推荐：将 External 项目发布为正式版](#2-第一推荐将-external-项目发布为正式版)
3. [创建 Desktop OAuth 客户端](#3-创建-desktop-oauth-客户端)
4. [配置数据访问权限](#4-配置数据访问权限)
5. [配置并重新授权 Colab](#5-配置并重新授权-colab)
6. [配置并重新授权 Drive](#6-配置并重新授权-drive)
7. [检查长期令牌和自动挂载](#7-检查长期令牌和自动挂载)
8. [常见错误与恢复](#8-常见错误与恢复)
9. [新建单账号应用：Personal 模式](#9-新建单账号应用的另一条路径personal-模式)
10. [环境变量和 rclone 导入](#10-可选环境变量与-rclone-导入)

## 1. 创建项目并启用两个 API

已有项目可以继续用，无需为了刷新令牌重新创建项目或客户端。

1. 登录 [Google Cloud Console](https://console.cloud.google.com/)。
2. 点击页面顶部项目选择器 → **新建项目 / New project**。
3. 项目名称填 `ColabDeck`，按页面要求选择组织或位置，然后点 **创建**。
4. 等待创建完成，在项目选择器中切换到它。记下项目 ID。
5. 打开 [API 库](https://console.cloud.google.com/apis/library)，启用以下两个服务：

   | 用途 | 服务 | 入口 |
   | --- | --- | --- |
   | Colab 登录后的算力规格、CCU 和实例操作 | `colaboratory.googleapis.com` | [Colaboratory 服务页面](https://console.cloud.google.com/apis/library/colaboratory.googleapis.com) |
   | Google Drive 自动挂载和文件访问 | `drive.googleapis.com` | [Google Drive API 页面](https://console.cloud.google.com/apis/library/drive.googleapis.com) |

6. 每个服务页面点击 **启用 / Enable**。已显示 **管理 / Manage** 的，说明已启用。
7. 回到 **API 和服务 → 已启用的 API 和服务**，确认两个服务都在当前项目中。

每次打开链接都检查顶部项目名称，避免把 API 开在 A 项目、OAuth 客户端建在 B 项目。Colaboratory 服务如果对当前项目不可用，保留页面错误，检查账号和项目权限；不要用 Vertex AI 的 Colab Enterprise 配置替代本教程中的服务。

本项目此前已通过自建 Desktop 客户端、启用 Colaboratory 服务并重新授权，成功取得 `colaboratory` scope、读取算力规格和启动实例。因此，不能仅凭授权页没有单独显示 Colaboratory 复选框，就认定自建客户端无法使用。

## 2. 第一推荐：将 External 项目发布为正式版

### 2.1 为什么先做这一步

External 应用处于 **Testing / 测试中** 时，ColabDeck 请求的 Colab、Drive 权限不属于仅基本个人资料的例外，测试授权及其刷新令牌受 7 天期限限制。定时刷新 access token 无法消除这个限制。[Google 受众群体说明](https://support.google.com/cloud/answer/15549945?hl=zh-Hans)

推荐顺序是：**完善品牌配置 → 发布应用 → 分别重新授权 Colab 与 Drive → 核验**。不要假设把状态切到正式版会自动延长之前已签发的测试令牌。

### 2.2 首次初始化 Google Auth Platform

已经能看到 Branding、Audience、Clients 菜单的，可跳到下一小节。

1. 打开 [Google Auth Platform 概览](https://console.cloud.google.com/auth/overview)。
2. 点 **开始使用 / Get started**。
3. 应用名称填 `ColabDeck`，用户支持邮箱选择自己的 Google 邮箱。
4. 受众群体选择 **外部 / External**。多账号使用要走这条路径；Internal 只适用于相应组织内部用户。
5. 开发者联系邮箱填自己能接收邮件的地址。
6. 阅读并勾选页面要求的条款，完成创建。

### 2.3 完善品牌页面，解决「如需发布应用，必须完成配置」

打开 [品牌 / Branding](https://console.cloud.google.com/auth/branding)，先按下面的最简步骤填写。

#### 个人自用：最简填写步骤

以下记录一种使用 GitHub 仓库的简化填写方案，供个人自用时尝试。能否保存和发布，以当前项目的控制台校验为准；它不等同于通过 Google 品牌验证。

1. **应用信息（必填）**
   - **应用名称**：`ColabDeck`。
   - **用户支持邮箱**：选择自己的 Google 邮箱。
   - **应用徽标（Logo）**：保持空白，不上传。External 正式版上传 Logo 涉及品牌验证。
2. **应用网域**
   - 如果页面没有标为必填，可先留空尝试保存；页面要求填写时再补充。
   - **应用首页**：填写自己的、与此应用有关的 GitHub 仓库，例如 `https://github.com/suli666-code/ColabDeck`。
   - **应用隐私权政策链接**：此简化方案填写同一个仓库链接。
   - **应用服务条款链接**：同样填写该仓库链接。
   - 普通仓库首页本身不能替代真实的隐私政策与服务条款；如果页面要求验证，应提供对应的实际内容和符合要求的网址。
3. **已获授权的网域（Authorized domains）**
   - 如果上面填写了 `github.com` 链接，该简化方案是在这里点击 **+ 添加网域**，尝试填写 `github.com`。
   - 控制台接受该值不代表你拥有 `github.com`。如果要求证明域名所有权，需改用自己可验证的域名，按下方完整配置处理。
4. **开发者联系信息（必填）**
   - 填写自己的 Google 邮箱。
5. **保存并发布**
   - 点击底部 **保存 / Save**，处理页面上的必填或校验提示。
   - 切换到左侧 **受众群体 / Audience**，点击 **发布应用 / Publish app** 并确认。
   - 确认 **发布状态** 已变为 **In production / 正式版**。保存品牌信息后是否能直接发布，以页面实际状态为准。
   - 若仅提示应用未验证，且符合个人或有限受众免验证情形、页面也允许继续，可暂不提交验证；如果验证要求阻止发布或授权，则需按提示处理，不能一律忽略。
6. **重新授权两份令牌**
   - 回到 ColabDeck，点一次 **添加账号**，重新完成 Colab 登录。
   - 再点 **浏览器一键授权 Drive**，重新完成 Drive 授权。
   - 两次都应在发布为正式版之后完成，详见第 5～7 节。

Google 的正式品牌配置要求与上述简化填写方案不同：External 正式版的相关链接应指向真实页面，并满足域名要求；个人或有限受众的免验证情形也有适用条件。参考 [品牌配置官方说明](https://support.google.com/cloud/answer/15549049?hl=zh-Hans) 和 [何时不需要验证](https://support.google.com/cloud/answer/13464323/?hl=zh-Hans)。

#### 页面要求域名或品牌验证时：完整配置

最简方案未能通过校验，或需要面向公众发布时，按以下项目逐一核对：

| 页面字段 | 填写方法 |
| --- | --- |
| 应用名称 | `ColabDeck`，与自己的应用说明一致 |
| 用户支持邮箱 | 自己能管理、能接收邮件的 Google 邮箱 |
| 应用徽标 | 没有需要可以不上传；上传徽标可能涉及品牌验证 |
| 应用首页 | 自己控制的网站中介绍此应用的公开 HTTPS 页面 |
| 隐私权政策链接 | 同一网站上真实的隐私政策页面，说明数据访问、用途、保存和删除方式 |
| 服务条款链接 | 对应的公开服务条款页面，按控制台要求提供 |
| 已获授权的网域 | 上述网址所属、由自己控制且可按要求验证的网域 |
| 开发者联系信息 | 自己能接收 Google 通知的邮箱 |

正式验证时，首页、隐私政策与服务条款应分别提供对应内容，网域须满足 Google 的所有权要求。

如果尚无可用网站，按下面操作准备：

1. 准备自己能管理的域名和网站托管服务。
2. 发布应用首页，例如 `https://你的域名/colabdeck/`，写明这是本地运行的 ColabDeck 配置，介绍算力管理、Drive 挂载功能，并链接隐私政策和条款。
3. 发布实际的隐私政策，例如 `https://你的域名/colabdeck/privacy`。说明 ColabDeck 在本机加密保存凭据，与 Google API 通信，并在自动挂载时将 Drive 凭据交给远端实例上的挂载程序。
4. 发布服务条款页面，例如 `https://你的域名/colabdeck/terms`。内容应与自己的实际使用或分发方式一致。
5. 用未登录的浏览器检查三个地址都能公开访问，不需要登录。
6. 在 [Google Search Console](https://search.google.com/search-console) 添加该网域资源，按提示在域名服务商添加 DNS 验证记录，回 Search Console 完成所有权验证。
7. 回 Branding 的 **已获授权的网域** 添加自己的域名，如 `example.com`，不带 `https://` 和路径。再填写对应页面的完整 HTTPS 地址。
8. 点击 **保存 / Save**。逐项处理红色校验提示；若要求品牌验证，进入 **查看问题 / View issues** 按具体问题修复。

个人或少量用户自用可能符合免 OAuth 验证情形，但这不等于所有字段都能留空，也不保证任何项目都能跳过控制台校验。Google 区分有限受众使用与面向公众的应用；扩大使用范围时应按要求完成验证。[何时不需要验证](https://support.google.com/cloud/answer/13464323/?hl=zh-Hans)

### 2.4 在 Audience 中发布应用

1. 打开 [受众群体 / Audience](https://console.cloud.google.com/auth/audience)。
2. 找到 **发布状态 / Publishing status**，确认当前是否为 **Testing**。
3. 点击 **发布应用 / Publish app**，阅读弹窗后确认。
4. 确认该处显示 **In production / 正式版**。
5. 如果提示先完成品牌配置，回上节逐项修复后再发布。如果提示需要验证，阅读 **验证中心 / Verification Center** 的具体要求。

**「Publish branding / 发布品牌」与 Audience 中的「Publish app / 发布应用」是不同操作。** 品牌审核通过或保存成功，不能替代检查 Audience 的实际发布状态。

如果还在测试阶段需要先试通登录，在 Audience 的 **测试用户 / Test users → 添加用户** 中添加将要登录的邮箱；正式使用仍应完成发布和后续重新授权。

## 3. 创建 Desktop OAuth 客户端

已有 Desktop Client ID 和 Secret 的，继续使用即可。

1. 打开 [客户端 / Clients](https://console.cloud.google.com/auth/clients)。
2. 点 **创建客户端 / Create client**。
3. 应用类型选择 **桌面应用 / Desktop app**，不要选 Web application。
4. 名称填 `ColabDeck Desktop`，点 **创建**。
5. 在创建结果中保存 **Client ID** 和 **Client secret**，可下载 JSON 到私人目录保存。部分新版界面关闭后不再显示完整 Secret，创建时就要保存。

ColabDeck 在本机启动 `http://127.0.0.1:<随机端口>/callback` 接收 OAuth 回调，并使用 PKCE。Desktop 类型支持这种本机回环流程，不需要手动填 Web 应用的重定向 URI。[桌面端 OAuth 官方说明](https://developers.google.com/identity/protocols/oauth2/native-app)

Colab 和 Drive 可以使用同一组自建 Desktop 客户端，但在 ColabDeck 中需要分别配置、分别授权。创建 Google Cloud 客户端本身不会替你完成 Google 账号授权。

## 4. 配置数据访问权限

1. 打开 [数据访问权限 / Data Access](https://console.cloud.google.com/auth/scopes)。
2. 点 **添加或移除作用域 / Add or remove scopes**。
3. 选择所需权限；列表没有时，在手动添加框逐条输入：

   ```text
   https://www.googleapis.com/auth/userinfo.profile
   https://www.googleapis.com/auth/userinfo.email
   https://www.googleapis.com/auth/colaboratory
   https://www.googleapis.com/auth/drive
   ```

4. 点击 **添加到表格 → 更新 → 保存**（按钮名称可能因语言版本不同）。
5. 若控制台拒绝某条 scope，先核对第 1 节的 API 是否在同一项目中启用，记录实际错误。

当前代码在 Colab 登录时请求 `profile`、`email`、`colaboratory`；Drive 授权单独请求 `profile`、`email`、完整 `drive` 权限。Drive 的读写挂载需要访问相应文件；仅 `drive.file` 或基本资料权限不能替代当前流程。

## 5. 配置并重新授权 Colab

**这一步应在发布为正式版之后完成。** 即使此前已能登录，也重新授权一次，以取得发布后使用的凭据。

1. 启动最新版 ColabDeck，打开右上角 **账号管理**。
2. 找到顶部 **Colab OAuth 客户端配置**。已配置时点 **修改**。
3. 填入第 3 节保存的 Client ID 和 Secret。
4. 点 **保存并刷新令牌**。已有相同配置可直接进行下一步。
5. 点击 **添加账号**，浏览器会打开 Google 授权页。
6. 选择要使用 Colab 算力的 Google 账号，核对应用信息。
7. 若出现自己的未验证应用提示，在确认是自己创建的客户端后按页面提供的 **高级 → 继续** 操作；若页面禁止继续，处理所示的账号或组织限制。
8. 授权页出现权限勾选框时，选中所需权限，再点 **继续 / 允许**。
9. 等页面显示成功，回 ColabDeck，确认账号恢复为 **active**，并检查规格列表与 CCU 能否刷新。

用同一个 Google 账号重新添加时会更新原账号。**只点「保存并刷新令牌」会尝试续期已有授权，不能替代这次浏览器重新授权。** 如果更换 Client ID，旧 refresh token 也不能直接迁移到新客户端。

不要把「浏览器登录成功」等同于 Colab 权限完整；没有单独的 Colaboratory 勾选框也不一定有问题。以实际取得的 scope 和规格接口能否成功为准。

## 6. 配置并重新授权 Drive

**Colab 授权与 Drive 授权是两份凭据。只重新登录 Colab，不能替换 Drive 的测试期令牌。**

1. 在同一账号管理弹窗中，向下找到 **Google Drive 自动挂载配置**。
2. 选择 **绑定范围**：
   - **全局通用主云盘**：让没有单独配置的 Colab 账号复用这份 Drive。
   - **仅绑定账号**：只供选中的 Colab 账号使用；需要作为兜底时再勾选 **同时设为全局默认兜底**。
3. 选择 **Drive OAuth 授权（推荐）** 标签。
4. 首次配置时填写 Client ID 和 Secret；与 Colab 使用同一客户端时，也需要在这里保存一次。界面已显示 Drive 客户端已保存时，可将两个框都留空沿用。
5. 点 **浏览器一键授权 Drive**。
6. 在浏览器中选择真正要挂载云盘的 Google 账号；它可以与提供算力的账号不同。
7. 核对应用，授予所需的 Drive 文件权限，再点 **继续 / 允许**。
8. 授权成功后回到 ColabDeck，确认列表出现凭据且状态为 **可用**。需要全局复用时检查 **全局默认兜底** 标记。
9. 原来就配置过的，在正式版发布后仍按上述步骤再授权一次；保留原绑定范围，避免意外换成别人的云盘。

配置完成后，ColabDeck 优先使用账号专属凭据，缺少专属凭据时使用全局默认凭据。专属客户端仍受 Google 的项目和用户配额限制。

个人云盘的 Drive OAuth 授权使用 [google-drive-ocamlfuse](https://github.com/astrada/google-drive-ocamlfuse) 自动挂载。已有有效授权可直接复用。新实例会下载并校验挂载程序，按需安装 FUSE 依赖。挂载期间，远端实例需要使用 Drive 凭据，包括刷新令牌。只在可信实例中运行可信代码。

## 7. 检查长期令牌和自动挂载

### 7.1 检查云端状态与授权时间

1. External 项目的 Audience 显示 **In production**。
2. 分别记录发布之后完成 **Colab 添加账号** 和 **Drive 浏览器授权** 的时间。
3. 确认两次授权均已成功，而不是仍停留在等待状态。

Google 当前此类流程通常返回不透明的刷新令牌，ColabDeck 也没有展示可证明「永久有效」的期限字段。本地看到 `active`、存在 refresh token 或刚刷新成功，只能证明当前可用；不能单凭这些信息证明已解除测试期限制。应结合云端状态和发布后的重新授权一起判断。

### 7.2 用界面与只读 API 核验

ColabDeck 保持运行，在 PowerShell 中执行：

```powershell
$settings = Invoke-RestMethod 'http://127.0.0.1:3845/api/settings'
$settings.settings | Select-Object mockMode, colabOAuthConfigured, driveOAuthConfigured

$accounts = Invoke-RestMethod 'http://127.0.0.1:3845/api/accounts'
$accounts.accounts | Select-Object email, status, scopes, updatedAt

$drive = Invoke-RestMethod 'http://127.0.0.1:3845/api/drive/credentials'
$drive | Select-Object driveOAuthConfigured, driveOAuthClientIdMask
$drive.credentials | Select-Object label, source, hasCustomClient, isDefault, status, updatedAt

Invoke-RestMethod 'http://127.0.0.1:3845/api/runtimes/specs'
```

自定义过端口的，替换 `3845`。预期结果：

| 检查项 | 应看到的结果 |
| --- | --- |
| `mockMode` | `false`，确认不是离线演示 |
| `colabOAuthConfigured` | `true` |
| Colab 账号 | `status: active`，scopes 包含 `https://www.googleapis.com/auth/colaboratory` |
| 规格接口 | 成功返回规格，而非 401/403 |
| `driveOAuthConfigured` | 自建 OAuth 方式为 `true` |
| Drive 凭据 | `source: oauth`、`hasCustomClient: true`、`status: active`，且绑定范围正确 |

这些接口提供状态摘要，不需要复制 access token、refresh token 或解密数据库。

### 7.3 实测新实例自动挂载

1. 新建一个 CPU 实例作验证；实例分配仍受账号资源和配额影响。
2. 等待界面提示 Drive 挂载完成。网络、镜像和运行时启动速度会影响耗时，不保证固定秒数。
3. 打开该实例终端，执行：

   ```bash
   mountpoint /content/drive/MyDrive
   ls -la /content/drive/MyDrive
   readlink -f /content/workspace
   ```

4. 确认挂载点存在，能看到正确云盘的文件；默认工作区链接应指向 `/content/drive/MyDrive/ColabDeck/workspace`。
5. 测试结束后释放刚创建的测试实例。保留你正在训练的其他实例。

access token 到期后，ColabDeck 会在需要时用 refresh token 换取新 token。若刷新令牌被撤销，仍需重新授权。Google 列出了长期未使用、撤权、令牌数量等失效原因。[刷新令牌说明](https://developers.google.com/identity/protocols/oauth2#expiration)

## 8. 常见错误与恢复

| 现象 | 排查与操作 |
| --- | --- |
| 发布时要求先完成 Branding | 回第 2.3 节检查必填项、真实网页、域名和校验问题，再回 Audience 发布 |
| 只点了「发布品牌」 | 回 Audience 检查 Publishing status 是否实际为 In production |
| 7 天后又要求登录 | 检查是否仍为 Testing，是否只重新授权了一份凭据，是否实际沿用了其他项目的客户端 |
| `unauthorized_client` | 核对 ID/Secret 是否成对、Desktop 类型是否正确；更换客户端后重新添加账号，不能复用旧客户端的 refresh token |
| `invalid_grant` | 授权失效或被撤销；先修正云端状态，再重做对应的 Colab 或 Drive 授权 |
| 登录成功但 Colab 返回 403 | 检查同项目 Colaboratory 服务、账号 scopes、账号资源与限制；启用 API 后重新添加账号 |
| `invalid_scope` | 检查服务是否启用、scope 是否拼写正确，以及项目/账号限制，保留完整错误而非反复新建客户端 |
| `redirect_uri_mismatch` | 检查是否误建成 Web 客户端，按第 3 节创建 Desktop 类型 |
| `403 access_denied` | Testing 时添加测试用户；同时检查授权是否被拒绝、组织策略或账号保护限制 |
| `client_user_mismatch` | Personal 客户端只能由创建者账号授权；多账号使用需要独立的 External 项目 |
| 新实例仍出现 Drive 手动授权 | 检查是否匹配到有效凭据，以及挂载程序下载、FUSE 依赖安装和工作区检查的结果 |
| 实例在挂载后很快消失 | 查看监控面板的挂载方式。若显示 `rclone`，可在账号管理中改用 Drive OAuth，确认新实例显示 `ocamlfuse`。[查看断连排查记录](./runtime-disconnect-diagnosis.md) |
| Drive 指向了不对的云盘 | 核对浏览器授权的 Drive 邮箱、账号专属绑定和全局默认，再以正确账号重新授权 |
| 不返回 refresh token | 先重新发起授权；仍失败时到 [Google 账号第三方连接](https://myaccount.google.com/connections) 移除对应应用后重新授权。撤权可能同时影响该应用的 Colab 和 Drive，请准备重做两份授权 |

## 9. 新建单账号应用的另一条路径：Personal 模式

仅自己一个 Google 账号使用、且从零创建时，可使用 Google 官方的 Personal 模式快捷流程。这种模式没有测试用户 7 天期限，不需要将 External 项目发布为正式版；但只能由创建者账号授权。[Personal 模式官方操作说明](https://support.google.com/cloud/answer/15544987?hl=zh-Hans)

1. 使用将来实际登录 Colab 和 Drive 的账号，打开 [Personal 模式创建入口](https://console.cloud.google.com/auth/overview/personal)。
2. 按页面提示选择已有 Personal 项目或创建新项目。
3. 应用类型选 **Desktop app**，接受相应条款并继续。
4. 在创建完成弹窗保存 Client ID 和 Secret。
5. 在该项目中按第 1 节确认两个 API 已启用，再按第 4～7 节配置和授权。

Personal 与 External/Internal 目前不能互相转换。你已经正常发布并使用的 External 项目，无需为了 Personal 迁移；如果多账号算力要共用同一份 Colab 客户端，应继续使用 External。新建另一项目或更换客户端后，两份凭据都要重新授权。

## 10. 可选：环境变量与 rclone 导入

### 环境变量

优先使用账号管理界面。桌面端也支持在 `%LOCALAPPDATA%\colab-deck\.env` 保存配置，源码运行可以从仓库根目录的 `.env.example` 复制为 `.env`：

```dotenv
COLAB_OAUTH_CLIENT_ID=你的Desktop客户端ID
COLAB_OAUTH_CLIENT_SECRET=你的客户端密钥
DRIVE_OAUTH_CLIENT_ID=你的Desktop客户端ID
DRIVE_OAUTH_CLIENT_SECRET=你的客户端密钥
COLAB_MOCK=0
```

修改文件后重启应用。进程环境变量优先于工作目录/仓库 `.env`，后者优先于数据目录 `.env`；界面此前加密保存的非空 OAuth 配置优先于这些环境值。已配置的用户要换客户端，直接在界面修改更明确。`.env` 为明文文件；界面配置则加密存入本地数据库。

### 导入已有 rclone 凭据

已经有可用 `rclone.conf` 或 Token JSON 的，在 Drive 配置区选 **导入 rclone.conf / Token**，粘贴内容，选择绑定范围并保存。需要自建客户端的 Token JSON 时，同时提供其匹配的 Client ID 和 Secret。不能给旧 token 随意换上另一套客户端。

导入的凭据仍由 rclone 挂载，以保留自定义根目录和共享云盘设置。导入无法延长签发项目的 Testing 期限。推荐优先完成正式版配置和一次性 Drive OAuth 授权。

不要将 `.env`、OAuth 下载 JSON、rclone 配置、数据库或 `master.key` 上传到 GitHub。迁移本地数据时应妥善保护数据库与主密钥；只拷贝数据库可能无法解密。
