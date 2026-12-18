# 本机运行说明

## 首次启用

此组件可选。先将技能安装到固定的 Codex 主目录。请自行通过官方渠道安装 Windows 版 Antigravity CLI，程序位置为 `%LOCALAPPDATA%\agy\bin\agy.exe`。此版本仅接受已核验的 1.5.32 发布文件和配套权限文件。模型使用权限取决于当前 Google 账号，桌面 App 的模型菜单无法证明 CLI 的可用性。

在 PowerShell 中选择安装后的入口。如安装时自定义了 `--codex-home`，请把 `$env:CODEX_HOME` 设为同一绝对路径，确保监控记录与插件使用同一目录。

```powershell
$codexHome = if ($env:CODEX_HOME) { $env:CODEX_HOME } else { Join-Path $HOME '.codex' }
$entry = Join-Path $codexHome 'skills/gemini-reviewer/scripts'
node "$entry/check-environment.mjs"
```

预检校验本地发布文件、登录状态和模型列表，不提交项目材料。已有专用登录且预检显示 `gemini-4-neon-xhigh` 时跳过登录。若预检明确提示缺少 Google OAuth 登录，在自己的交互式终端中手动运行以下命令。

```powershell
node "$entry/login.mjs"
```

登录助手在核对发布文件后，以与审核相同的独立主目录调用官方 `agy login`，并在完成后重新预检。由用户在官方流程中选择 Google 账号并确认授权。不要把验证码、浏览器会话或密钥交给代理。安装、测试和审核均不会自动发起此登录。预检失败时先区分网络、登录、模型可用性和版本问题。

审核器在 `%LOCALAPPDATA%\agy\codex-review\profile` 管理专用代理和钩子，在相邻的 `sessions` 目录保存逐次调用证据。专用钩子指向安装后的脚本，避免在源码目录和安装目录交替运行。如果现有钩子或代理与当前安装不符，运行器会拒绝覆盖。请先核对原安装位置和变更来源，保留原配置。不要公开该目录或包含请求、响应、决定和原始日志的工作目录。

## 发起审核

在任务 work 目录保存 UTF-8 JSON，文件路径用绝对路径。示例中的材料和公开标题需替换为本次范围。文件依次对应 F1、F2。保留审核时的不可变副本，核验后再修改正式文件。只发送文件名和带行号文本，标题用于本机面板。单个文件上限 160000 字节，合计含需求 240000 字节，最多 24 个文件。按完整功能拆分较大审查。

在项目根目录中准备一份允许发往 Google 的独立文本快照 `work/v1/example.mjs`。下面的示例使用当前目录，不把安装路径写入请求。

```powershell
$workDir = (Resolve-Path -LiteralPath './work').Path
$source = (Resolve-Path -LiteralPath "$workDir/v1/example.mjs").Path
$request = @{
    title = '提醒函数边界审核'
    requirements = '达到提醒阈值时只提示一次。请列出可复现的逻辑偏差。'
    files = @($source)
}
$request | ConvertTo-Json -Depth 4 | Out-File -LiteralPath "$workDir/request.json" -Encoding utf8 -NoClobber
if ($?) {
    node "$entry/review.mjs" "$workDir/request.json" "$workDir/result.json"
    if ($LASTEXITCODE -in 0,2) {
        node "$entry/verify-result.mjs" "$workDir/request.json" "$workDir/result.json"
    }
}
```

每次使用不存在的输出文件。启动等待上限 90 秒。初始化通过后，初审和复审均使用 --print-timeout 0，等待本轮完成。20 分钟时只在监控活动中提醒一次，继续接收同一会话的报告。保留手动取消、权限校验、输出大小限制和错误处理。退出码 0 表示通过调用及格式校验，读 report.verdict 区分 PASS 与 ISSUES。退出码 2 表示 INCOMPLETE，1 表示执行或校验失败。核验脚本复算材料与报告哈希、比对会话钩子和统计，不能替代语义验证。调用详情与 Token 计数取自官方 CLI，模型证据来自 init 和 PreInvocation/PostInvocation，不宣称 Google 内部推理可见。监控只展示已通过结构校验的公开报告和筛选元数据。Google 服务会收到审核材料，官方 CLI 可能在本地保留会话。

发现问题后先复现，再为每个问题按顺序给出处理结果，index 从 1 开始。action 取 accepted 或 dismissed。runId 和 responseSha256 分别复制结果中的 id 和 responseSha256。不要发给模型。

```json
{"runId":"实际运行ID","responseSha256":"实际结果哈希","decisions":[{"index":1,"action":"accepted","reason":"本地复现的证据和处理方式"}]}
```

```powershell
node "$entry/verify-result.mjs" "$workDir/request.json" "$workDir/result.json" "$workDir/decisions.json"
```

逐项决定保存为结果旁的 .decisions.json，监控只更新统计。复审请求增加 round 和 parent，分别为 1 或 2、上一轮结果 id，保留原 requirements，files 指向修复后的快照，使用新输出文件。首次审核省略 round 和 parent。

## CLI 在响应途中断开

- 本地运行器只提交一次输入。官方 CLI 在同一会话内可能先标记本次响应为 ERROR，再发送 error_message 并自行重试。面板提示中断后继续等待本次进程的最终状态，禁止手动重复提交或拼接多次输出。interruptions 只数可观察到的中断段，不代表底层请求次数。
- 诊断步骤不能算作答复。仍须收到唯一完成的回复、单轮 SUCCESS、正常退出、同一会话、既定模型及严格权限、前后两次正确的调用钩子和合法报告。未恢复、工具步骤、会话变化、重复回复、畸形事件或钩子不匹配均失败。
- 失败时区分 CLI 传输中断、流格式、模型与权限、会话、工具、最终状态、钩子及报告校验。只记录固定分类，不复制错误正文或未完成内容。先查看 monitor 事件、结果的 error 与本次调用钩子，再按本次运行时间核对官方 CLI 日志里的重试类别。不要直接发送日志或会话内容。

## 本机维护

- 使用 LOCALAPPDATA 下 agy/bin/agy.exe 和独立的 agy/codex-review/profile，不改变桌面项目及其全局规则。权限由空工作区、禁用默认组件的审核代理、严格模式、拒绝列表及工具钩子共同限制。CLI 初始化可列出内置工具，实际记录含工具步骤时审核失败。此为应用层控制。
- CLI 固定本次已验证的 Windows 1.5.32 和官方 SHA-512，审核运行时关闭自动更新。其他入口升级后需重新核对 Google 官方发布文件、登录、模型、权限和两个方向的真实审核，再更新校验值。不要仅修改版本号跳过审查。
- 重新载入全局规则后按条件触发，未命中时不调用模型。使用程序仅对本次材料发起一次任务，不启动定时扫描。
