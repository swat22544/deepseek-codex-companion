# 使用接口

从当前任务根目录调用。单次 UTF-8 请求为对象，必须显式提供 backend，允许 harness、qwen-a、qwen-b。新请求缺少 backend 会在发送前拒绝，旧结果仍可按原通道回看。旧 zcode 请求明确拒绝。双路本地适合互相独立的包，不自动拆分、复制、转发或重试。

```json
{
  "version":1,"independent":true,
  "tasks":[
    {"id":"format","request":{"backend":"qwen-a","taskType":"implement","mode":"propose","title":"时间格式化","instruction":"仅给 duration.mjs 候选，导出 duration(s)。","input":"非负安全整数秒转 HH:MM:SS，小时不截断。其他输入返回 null。","artifactNames":["duration.mjs"]}},
    {"id":"cases","request":{"backend":"qwen-b","taskType":"test-design","mode":"text","title":"时间边界用例","instruction":"只返回 JSON 数组，给出输入与预期。","input":"非负安全整数秒转 HH:MM:SS，小时不截断。其他输入返回 null。"}}
  ]
}
```

单包取 request 内层。批次任选 2 至 3 个不同通道，可加相互独立的 harness。id 使用小写英文字母开头的字母、数字或短横线，最长48位，不重复。新结果目录不能已存在。

```powershell
$codexHome = if ($env:CODEX_HOME) { $env:CODEX_HOME } else { Join-Path $HOME '.codex' }
$entry=Join-Path $codexHome 'skills/deepseek-helper/scripts'
node "$entry/delegate-batch.mjs" "$PWD/work/batch.json" "$PWD/work/results-001"
node "$entry/verify-result.mjs" "$PWD/work/results-001/format.json"
node "$entry/verify-result.mjs" "$PWD/work/results-001/cases.json"
node "$entry/delegate.mjs" "$PWD/work/one.json" "$PWD/work/one-result.json"
```

- taskType 支持 extract、classify、format、draft、analyze、review、debug、plan、implement、test-design。instruction 非空，input 字符串，feedback 可选，三项合计最多96000字节。title 可选，面板公开，不写隐私。mode 默认 text。taskSize、totalTimeoutMs、idleTimeoutMs 见 [预算规则](timeouts.md)。
- inspect/propose 可指定 files 绝对路径数组。仅 UTF-8 常规文件，排除隐私、凭据、二进制及符号链接。文件使用 f1、f2 等编号。Harness 至多80个，单个256KiB、合计2MiB。本地限制12个，总材料120000字节，最终含指令与转义的消息上限80000字节。较长材料先选最小相关片段或拆分。模型不能修改快照。结果 snapshots 记录路径、原始哈希和大小，提交前再次对照基线。
- 所有新任务的 reasoningEffort 固定为 `xhigh`，可以省略，显式传其他值会被拒绝。taskSize 的 medium 是时间预算，与思考档位无关。DeepSeek 的 [官方映射](https://api-docs.deepseek.com/zh-cn/guides/thinking_mode/) 是 xhigh → high。Harness 原生参数使用 high，结果 modelSelection 分别记录 requestedEffort=xhigh 和 reasoningEffort=high。
- Qwen A 和 B 都向推理服务发送 reasoning_effort=xhigh。以单路上下文容量 262144 作为 max_tokens 请求值，实际可生成量还受输入长度和两路共享缓存约束。思考与公开答复共享该额度。localEvidence 记录 requestedEffort、maxTokens 和流完成证据。generation 记录 maxTokens、finish 及服务回报的 promptTokens、completionTokens，缺失计数不猜测。只发送单次文本请求。提取结果按需要强制约定“只输出一个 JSON 值”，引用行号需独立核对。propose 时使用 artifactNames 预声明建议的平铺文件名，提供后要求精确匹配，最多3个，单个最多256KiB。控制器校验 JSON 并通过 helper_write_artifact 隔离写入。禁止模型层工具调用。选择本地时不支持指定自定义端点、模型或认证信息。
- Harness 保留 helper_list_files、helper_read_file、helper_search_text 三个按快照的只读工具；propose 增加 helper_write_artifact，最多12个文件，单个256KiB、总1MiB。text 无工具。maxToolCalls 默认24，1至80。预览文件显示截断时先补充有效上下文。候选不是自动应用的修改。
- Qwen 的自动总时间是提醒点。taskSize 为 small、medium、large 时分别在 15、20、45 分钟提醒一次，默认无进展保护分别为 3、7、10 分钟。除非用户要求总时限，不传 totalTimeoutMs 或旧 timeoutMs。若只需延长等待停滞的时间，单独指定 idleTimeoutMs。
- 每路候选在当前任务 work/deepseek-runs/ 下的独立目录。批次结果包含各 id.json 和 batch-result.json。localConcurrency.status=observed 仅表示两路在重叠时间各有至少两个粗粒度活动样本。no_overlap_observed 表示没观察到重叠，insufficient_samples 为样本不足，not_measured 为缺一路证据。不要为提高采样数重跑用户任务。
- 本地通道只连接操作者配置的受信私网。设置环境变量 QWEN_LOCAL_HOST（推理主机 IPv4）、QWEN_LOCAL_ADDRESS（本机有线网卡 IPv4）和可选的 QWEN_LOCAL_PORT（默认 8080）。仅接受 RFC 1918 私网地址，不经过 DNS、代理或重定向。请求和验证结果时使用同一组配置。HTTP 明文仅适合隔离直连网络。保持固定的模型名和接口，不接收请求中的路由覆盖。槽位互斥使用本机回环 UDP 42671/42672，冲突即拒绝。
- 每份结果均须由主代理独立核验，达到全局审核条件时才使用 Gemini。官方 DeepSeek 别名版本以 [更新日志](https://api-docs.deepseek.com/zh-cn/updates/) 为准。Gemini 请使用独立技能。
