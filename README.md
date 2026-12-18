<div align="center">

<picture>
  <source media="(max-width: 640px)" srcset="docs/readme/hero-compact.svg" />
  <img src="docs/readme/hero.svg" alt="DeepSeek Codex Companion" width="960" />
</picture>

**Codex 统筹任务，DeepSeek 与本地双路 Qwen 协作，Gemini 独立审核。**

[![版本](https://img.shields.io/github/package-json/v/swat22544/deepseek-codex-companion?style=flat-square&label=version)](package.json)
[![平台](https://img.shields.io/badge/Windows-Node.js%2020.3%2B-687BBD?style=flat-square)](#安装与升级)

[安装与升级](#安装与升级) · [双路本地推理](#双路本地推理) · [独立审核](#独立审核) · [监看与验收](#监看与验收) · [更新记录](CHANGELOG.md)

<img src="https://img.mengyilong.vip/4fvt76.png" alt="Codex 与辅助代理协作开发的项目插画" width="900" />

</div>

## 如何分工

1.5.0 提供两个 Codex Skill 和一个只读监控插件。按任务选择已配置的通道，每份结果由主代理核验后采用。安装包不含模型权重、推理服务器、第三方程序或账号。

| 入口 | 适合的任务 | 模型与思考设置 |
| --- | --- | --- |
| `harness` | 复杂推演、跨文件分析、实现草案 | DeepSeek Harness 的 `deepseek-flash`，请求 `xhigh`，原生执行 `high` |
| `qwen-a`、`qwen-b` | 提取、分类、局部函数、独立测试 | 同一 Qwen3.8-27B 服务的两个并发通道，均请求 `xhigh` |
| `gemini-reviewer` | 审核脱敏快照、复核已采纳问题 | 独立的 Antigravity 官方 CLI，固定 Gemini 4 Neon Extra |

DeepSeek 使用滚动别名，2026-12-14 的映射为 DeepSeek-V4.1-Flash-1214。服务更新后可能变化。Qwen 服务没有独立回报思考档位。Gemini 使用独立入口，不作为批次 backend，也不操作 Gemini 桌面应用。

## 安装与升级

在 Windows 使用 Node.js 20.3 或以上版本，建议使用 Node.js 24。进入仓库根目录后运行以下命令。

```powershell
node scripts/install.mjs --help
node scripts/install.mjs
```

安装器会复制技能和插件、生成本地插件市场并输出 `nextCommands`。按输出注册插件，在 Codex 的 `/hooks` 中审阅并信任 Hook。已注册 `deepseek-monitor@local-personal` 时先核对现有来源，避免重复注册。加载旧版本的监控进程需要重启后才会使用新文件。

- **从 1.4.x 升级**时使用 `node scripts/install.mjs --overwrite`。安装器先备份原组件，输出 `backupDirectory`。旧 ZCode 路径只留在备份里。停止使用 `--zcode-home`，并为单包与批次中的每一项明确指定 backend。历史 GLM 记录仍可回看。
- **自定义目录**可使用 `--codex-home`。运行时让 `CODEX_HOME` 指向相同目录。使用 `--skip-gemini` 可跳过审核器并保留已有安装。
- **使用 Harness** 前安装并配置 DeepSeek Harness。本版按 0.2.2-rc.5 的执行器适配。默认程序目录为 `D:/DeepSeek Harness`，可在安装时指定 `--dsh-home` 或运行时设置 `DEEPSEEK_HARNESS_HOME`。Harness 数据目录由 `DSH_HOME` 指定，默认使用主目录下的 `.dsh`。
- **全局规则**按需合并[示例](examples/AGENTS.deepseek.md)。安装器不自动登录、调用模型或写入全局信任。插件在提交任务和恢复、压缩、派生会话时加载规则。若宿主没有发现插件 Hook，可执行 `node scripts/register-task-hooks.mjs --help` 查看单独登记方式。

## 单包调用

从项目目录启动，以下示例假定当前目录为本仓库。示例请求会将一段虚构工单文本发送给 DeepSeek。结果路径请使用新文件。

```powershell
$codexHome = if ($env:CODEX_HOME) { $env:CODEX_HOME } else { Join-Path $HOME '.codex' }
$entry = Join-Path $codexHome 'skills/deepseek-helper/scripts'
New-Item -ItemType Directory -Force work | Out-Null
node "$entry/delegate.mjs" "$PWD/examples/text-request.json" "$PWD/work/result-001.json"
node "$entry/verify-result.mjs" "$PWD/work/result-001.json"
```

`text` 只使用输入文本，`inspect` 读取已选快照，`propose` 写入隔离候选目录。候选不会自动应用到项目。详见[请求协议](skills/deepseek-helper/references/request.md)及[验收规则](skills/deepseek-helper/references/verification.md)。

## 双路本地推理

先准备受信的隔离网络和兼容 ninfer 服务。服务需要支持模型列表、流式聊天和 `qwen3.8-27b`，并允许两个并发请求。在调用和校验结果的进程中提供相同的环境配置。若要由 Codex 自动调用，应让启动 Codex 的环境也包含这些变量。

| 变量 | 用途 |
| --- | --- |
| `QWEN_LOCAL_HOST` | 推理服务器的私网 IPv4 地址 |
| `QWEN_LOCAL_ADDRESS` | 本机直连网卡的私网 IPv4 地址 |
| `QWEN_LOCAL_PORT` | 服务端口，默认 8080 |

两端必须是不同的 RFC 1918 地址。该通道使用绑定本机网卡的明文 HTTP，仅适合受信隔离网络。任务内容无权更改端点。配置缺失时包含本地任务的批次在派发前失败，单独运行 Harness 无需这些变量。

```powershell
node "$entry/delegate-batch.mjs" "$PWD/examples/local-batch.json" "$PWD/work/local-001"
node "$entry/verify-result.mjs" "$PWD/work/local-001/byte-format.json"
node "$entry/verify-result.mjs" "$PWD/work/local-001/byte-cases.json"
```

[仅本地示例](examples/local-batch.json)让一路起草函数，另一路根据契约生成用例。[三路示例](examples/parallel-batch.json)另加一项独立的云端审查。只提交相互独立的工作包，每个通道至多一项。批次以新目录保存逐项结果及 `batch-result.json`。客户端活动窗口重叠只能说明观察到了并发活动。

## 独立审核

审核器使用 Windows Antigravity 官方 CLI 1.5.32 和独立的 Google OAuth 配置。安装到固定目录后执行预检。若确实缺少登录，按[首次配置说明](skills/gemini-reviewer/references/run.md)在交互终端运行 `login.mjs`。审核前确认用户授权、目标文件和内容脱敏。

```powershell
$review = Join-Path $codexHome 'skills/gemini-reviewer/scripts'
node "$review/check-environment.mjs"
# 按运行说明准备 work/review-request.json，文件列表使用绝对路径
node "$review/review.mjs" "$PWD/work/review-request.json" "$PWD/work/review-result.json"
node "$review/verify-result.mjs" "$PWD/work/review-request.json" "$PWD/work/review-result.json"
```

查看 `report.verdict`。当结论为 `ISSUES` 时逐项复现并登记处理依据，采纳后使用新快照和同一需求复审。结论为 `INCOMPLETE` 时仍需补足证据。CLI 中途报告传输错误时，等待同一进程自行恢复或返回最终失败。只有完整的单轮答复、正确的前后调用证据和合格的报告才通过校验。

## 监看与验收

通过插件的 `monitor_open` 或以下本机入口打开监控面板。返回的链接含访问令牌，仅供本机使用。面板汇总 Qwen A、B 并保留各自状态，展示独立审核结论、采纳计数和公开回复。

```powershell
node "$codexHome/plugins/deepseek-monitor/server/launch.mjs"
```

![以模拟任务展示三组监控状态](docs/monitor-preview-1.5.png)

| 通道 | 小、中、大任务的时间策略 | 无进展保护 |
| --- | --- | --- |
| Qwen A / B | 15、20、45 分钟各档只提醒一次，继续等待原调用 | 3、7、10 分钟 |
| DeepSeek Harness | 5、20、45 分钟为总时限 | 3、7、10 分钟 |
| Gemini | 初始化后 20 分钟提醒一次，继续接收原会话 | 由独立审核器处理 |

Qwen 单路请求上限为 262,144 tokens，实际可用量受输入、思考和共享缓存影响。心跳不延长无进展时限。显式设置 `timeoutMs` 或 `totalTimeoutMs` 会启用硬时限。长度截断会报告已知用量并拒绝残缺结果。参阅[时间预算](skills/deepseek-helper/references/timeouts.md)、[错误诊断](skills/deepseek-helper/references/diagnostics.md)和[机械检查器](skills/deepseek-helper/references/verification-contract.md)。

## 离线测试与隐私

运行 `node scripts/test.mjs` 测试安装、任务注册、受控调用、审核器和面板。入口只枚举正式测试目录。离线通过后，实际模型、额度与服务能力仍需在各自环境中核实。历史记录见[变更日志](CHANGELOG.md)。

只发送必要且已脱敏的材料。本地的配置、请求、日志、快照、候选、审核结果、账号和备份都应留在公开仓库之外。项目由社区维护，与所列产品的官方发布无隶属关系。
