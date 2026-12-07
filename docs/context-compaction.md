# 上下文压缩对比

首轮正式对照**已完成**。四种配置均取得有效的前后配对。样本校验、评分汇总、运行编排与恢复已通过离线验收，三个适配器均已通过本机回环和真实路由验收。本地样本为 199,994 token、18 道题。 [历史样本与标准答案](context-compaction-sample.md)

## 要回答的问题

同一份约 200k token 的纯文本会话，在 Codex CLI、DSH 和 Pi 各自压缩一次后，后续请求占用多少空间？模型还能答对多少来自旧对话的问题？

用 DSH 的两组保留设置判断，空间差异有多少来自近期原话留得更长。再用 Codex 原生压缩的结果判断，接入它能否在保留相近信息的情况下腾出更多空间。

## 实验分组

| 分组 | 版本基准 | 压缩设置 |
|---|---|---|
| Codex 原生 | Codex CLI `0.174.0` | 用手动压缩触发原生远端 `compaction`，沿用 CLI 自己的保留规则。 |
| DSH 默认 | DSH `0.2.2-rc.5` | 用标准压缩后端和默认保留策略。近期保留量为扣除实际请求输出预留后的消息预算的 16%，向下取整。 |
| DSH 保留 20k | DSH `0.2.2-rc.5` | 用相同后端和触发方式，设置 `retainTokens: 20000`。 |
| Pi 默认 | Pi Coding Agent `1.8.0` | 用 `openai-codex` 路由和 Pi 内置文本摘要。默认最近消息的保留目标约为 20,000 token。 |

DSH 和 Pi 都会按合法的消息边界划分，配置值是保留目标。运行时记录实际保留内容。已核对本机 Codex CLI 和 DSH 的版本，以及 Pi `v1.8.0` 标签源码。实际可用的同一 GPT 模型及其路由由试跑确认。 [Codex 原生项](https://github.com/openai/codex/blob/rust-v0.174.0/codex-rs/core/src/compact_remote_v2_attempt.rs#L240-L274) · [DSH 保留策略](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.5/packages/compaction/compaction-basic/src/config.ts#L149-L198) · [Pi 保留设置](https://github.com/earendil-works/pi/blob/v1.8.0/packages/coding-agent/src/core/compaction/compaction.ts#L112-L122)

## 统一输入

- 首轮直接使用 `.tmp/compaction-200k/` 中已冻结的历史、18 道题和标准答案。历史按时间顺序选取两场同主题的会话片段，保留原文、角色和顺序。标准答案已人工核对，前、中、后各 6 题。 [样本来源与出题规则](context-compaction-sample.md)
- 正式样本的本地估算目标为 195,000–205,000 token。记录 tokenizer 名称、词表版本、估算值和消息数。按顺序将每条消息编码为单行 `JSON.stringify({ role, text })`，UTF-8 编码，每行以 LF 结束，对整份 JSONL 计算 SHA-256。保留样本正文内的换行和空格。历史样本保存在 `.tmp/`，问题和标准答案各自计算哈希。
- 适配器把历史写入宿主后，从有效会话投影回读，再计算消息哈希。对照组的实际普通请求还要复核历史段和完整提问。实验组复核压缩触发前的历史，后续由宿主选择的摘要范围和保留内容属于观测结果。用宿主事件或请求追踪标识实验消息，同时记录额外的系统提示和请求设置。发现截断、消息合并或顺序变化时，记下首个差异位置。
- 所有副本使用同一份提问文本，一次提交全部题目。要求最终回答为以题号为键的 JSON 对象，值使用字符串，未知填 `null`。标准答案只由本地评分器读取。评分对字符串执行 Unicode NFC 和去首尾空白，保留大小写，再精确匹配标准答案或预先登记的等价写法。逐题记录答对、答错、缺答或格式错误。

## 运行入口与输入协议

入口为 `node src/run.ts --mode <smoke|full> --config <path> [--resume <run-id>]`。`smoke` 对已有样本的同一连续区间调用真实模型，`full` 使用完整历史和 18 道题；`full` 忽略配置中的 `smoke` 子区间。路径相对于仓库根目录解析，样本和宿主配置集中在本机 JSON 文件，真实模型 ID 从配置传入。确定性的 `offline` 回放由 `node --test test/run.test.ts` 执行。

| 配置字段 | 类型 | 含义和校验 |
|---|---|---|
| `schemaVersion` | `1` | 必填，运行配置的格式版本。 |
| `sampleDir` | `string` | 默认 `.tmp/compaction-200k`。读取现有 `history.jsonl`、`questions.json`、`answers.json`、`manifest.json`。 |
| `model` | `{ id: string; effort: string }` | 真实模式两项均必填。`id` 和 `effort` 分别是四种配置共用的模型 ID 和答题推理档位，例如 `medium`。预检按所选模型在三端的能力取交集，发现降档、替换或不支持时结束预检。 |
| `codex` | `{ executable: string; provider: string; homeTemplate: string; maxInputTokens?: number; outputReserve?: number }` | 真实模式必填。指定固定版本二进制、provider ID 和实验专用配置目录。可提供已核实的模型输入上限或输出预留。每个尝试使用独立的 `CODEX_HOME` 和 trace 目录。 |
| `dsh` | `{ provider: string; profile: string; homeTemplate: string; executable?: string }` | 真实模式必填。`provider` 是实验 profile 里由 `dsh-llm-pi-ai` 注册的路由名；`executable` 缺省为 `dsh`。两组从相同 profile 派生，仅实验组覆盖 `retainTokens: 20000`。 |
| `pi` | `{ agentDirTemplate: string }` | 真实模式必填。选择 `openai-codex` provider 下同一模型。每个尝试使用独立 agent 目录和工作目录。 |
| `timeoutMs` | `{ prepare: number; compact: number; probe: number }` | 可省略，默认 `30000`、`600000`、`300000`；覆盖时各项须为正整数。 |
| `smoke` | `{ firstMessage: number; lastMessage: number; questionIds: string[] }` | `smoke` 必填。消息区间按文件顺序从 1 起算，两端均包含。题号须存在，且对应证据在区间内。四组使用同一区间和题号。 |

```sh
node src/run.ts --mode smoke --config <path>
node src/run.ts --mode full --config <path>
node src/run.ts --mode full --config <path> --resume <run-id>
node --test test/run.test.ts   # offline replay
```

CLI 只读取指定 JSON 配置，构造四组适配器并调用现有 `runExperiment`。配置正文、认证和模板内容不写入 stdout；运行目录和失败原因保留在 `runs/`。
分组 ID 固定为 `codex-native`、`dsh-default`、`dsh-retain-20k`、`pi-default`。配置中的目录是凭据和宿主配置的引用。写入运行记录的配置快照保留脱敏路由、版本、影响实验的设置和配置哈希。

| 样本文件 | 已有格式与读法 |
|---|---|
| `history.jsonl` | 每行 `{ "role": "user" \| "assistant", "text": "原文" }`。按实际行序编号，从 1 起算。末行 LF 计入哈希。连续同角色消息分别导入。 |
| `questions.json` | `{ [questionId]: string }`。按题号升序拼成一条用户消息，第一段固定为「请根据上文回答。只输出以题号为键的 JSON 对象，答案用字符串表示，未知填 null。」随后每行一个 `<题号> <题目>`，用 LF 连接。各组、各分支共用这一字符串，记录 UTF-8 SHA-256。 |
| `answers.json` | `{ [questionId]: { answer: string; accept: string[]; evidence: { message: number; excerpt: string } } }`。校验题号集合一致、证据行有效且包含摘录。按证据在原历史中的 token 位置归段。适配器只接收提问文本，评分器读取此文件。 |
| `manifest.json` | 启动时重算三个输入文件的 SHA-256，比对 `historySha256`、`questionsSha256`、`answersSha256`，并比对 `messages`。试跑在完整样本校验之后截取，保留原消息编号。 |

评分用 `js-tiktoken@1.0.21` 的 `o200k_base` 对各条消息的正文分别计数。证据位置取前序消息的累计 token 数，加上证据摘录首次出现之前的正文 token 数。用完整历史的正文 token 数划出等长的前、中、后三段。试跑沿用同一分段。

### 运行器调用的适配器接口

以下类型由本仓库定义。`src/run.ts` 调度分支，`src/sample.ts` 校验样本和构造提问，`src/report.ts` 评分并从结果重建汇总。`src/adapters/` 负责把这些操作转换成各宿主的正式协议。

```ts
type GroupId = 'codex-native' | 'dsh-default' | 'dsh-retain-20k' | 'pi-default'
type Branch = 'empty' | 'before' | 'after'
type HistoryMessage = { role: 'user' | 'assistant'; text: string }
type SampleMessage = HistoryMessage & { sampleMessage: number }
type ImportedMessage = { sampleMessage: number; nativeId: string }
type EvidenceRef = { path: string; selector: string | null }
type Usage = {
  inputTotal: number
  cacheRead: number | null
  cacheWrite: number | null
  output: number | null
  evidence: EvidenceRef
}
type Route = {
  provider: string
  model: string
  api: string | null
  endpoint: string | null
  effort: string | null
  contextWindow: number | null
  maxInputTokens: number | null
  outputReserve: number | null
}
type Session = {
  id: string
  importHistory(messages: readonly SampleMessage[], signal: AbortSignal): Promise<ImportedMessage[]>
  readHistory(signal: AbortSignal): Promise<{ messages: HistoryMessage[]; evidence: EvidenceRef }>
  compact(signal: AbortSignal): Promise<Compaction>
  probe(prompt: string, signal: AbortSignal): Promise<Probe>
  close(): Promise<void>
}
type Adapter = {
  resolveRoute(signal: AbortSignal): Promise<{ version: string; route: Route }>
  openSession(input: { cwd: string; evidenceDir: string; branch: Branch }, signal: AbortSignal): Promise<Session>
}
```

`nativeId` 取宿主消息 ID、事件序号或可从证据重定位的文件位置。`readHistory()` 通过宿主状态或持久化记录返回实验消息及其原顺序。运行器用导入映射排除有明确宿主来源的额外提示，复查原始角色和文本。证据路径相对于 `runs/<run-id>/`，`selector` 写 JSON 字段、行号或宿主事件 ID。`close()` 可重复调用，等待可用的证据落盘后释放会话。

## 适配器

### 模型调用与字段映射

`model.id` 和 `model.effort` 是实验配置。适配器分别映射到下列宿主接口，宿主负责鉴权、组装模型上下文及发送流式请求。记录中的 `Route` 保存所用 provider、模型、实际 API、可核对的 endpoint 和推理档位。provider 是宿主内的路由名，`api` 是该路由使用的协议，`endpoint` 是服务地址。相同模型 ID 可能经由不同服务入口，汇总据实标明。窗口和输出预留取自已核对的模型能力和实际请求字段。

| 宿主 | 普通答题怎样到达模型 | 实验配置映射 | 压缩怎样到达模型 |
|---|---|---|---|
| Codex `0.174.0` | 运行器调用本机 App Server 的 `turn/start`，Codex 的模型客户端使用当前 provider 和凭据发送 Responses 流式请求。 | `model.id` 传给 `thread/start.model`，选择 `modelProvider`。`model.effort` 写入线程的 `config.model_reasoning_effort`，答题时传 `turn/start.effort`。 | `thread/compact/start` 委托宿主。远端 V2 在 Responses 输入追加 `compaction_trigger`，读取返回的 `compaction` 项并安装检查点。该请求的推理档位由 Codex 的压缩逻辑选取。 |
| DSH `0.2.2-rc.5` | `agent.followup()` 交给 AgentLoop。运行时从 `request/header` 构建请求，交给实验 profile 注册的 `dsh-llm-pi-ai`，再由该路由选中的 pi-ai provider 发请求。 | `model.id` 传给 `agentOptions.model`。`model.effort` 用 `ReasoningEffortId(...)` 转为 `agentOptions.reasoningEffort`，随后写入生效的 `request/header.config.reasoningEffort`。 | `compactNow()` 选定旧消息段，经 `ctx.llm.stream()` 发文本摘要请求并加上摘要指令，仍通过注册的 provider。标准摘要器未传答题的 `reasoningEffort`，由摘要路由采用自身默认档位；两组共用相同摘要路由和档位配置。 |
| Pi `1.8.0` | `session.prompt()` 进入 Agent loop，再由 `ModelRuntime.streamSimple()` 解析认证，调用 `openai-codex` provider 的 `openai-codex-responses` 协议。 | 先取该 provider 下 ID 相同的 `Model` 对象，传给 `createAgentSession.model`。`model.effort` 映射到 `thinkingLevel`，再由 provider 映射到实际请求档位。 | `session.compact()` 在宿主选择旧消息段，将其序列化到文本摘要提示，通过同一套模型运行时发请求，并把摘要和切点写入会话。 |

Codex 的 App Server 字段以本机生成协议和离线回执为准。DSH 的字段已对照本机发布包，已安装的 `dsh-llm-pi-ai` 下游 `pi-ai` 版本为 `1.6.0`，实施锁文件还要记录实际解析版本。Pi 的字段已对照 `v1.8.0` 源码。三端的真实账号可用路由和商定的模型档位由空会话试跑确认。 [Codex App Server](https://learn.chatgpt.com/docs/app-server#turns) · [Codex 远端压缩请求](https://github.com/openai/codex/blob/rust-v0.174.0/codex-rs/core/src/compact_remote_v2.rs#L346-L375) · [DSH 推理适配器](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.5/packages/llm/llm-pi-ai/src/adapter.ts) · [DSH 文本摘要](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.5/packages/compaction/compaction-basic/src/summarizer.ts) · [Pi SDK](https://github.com/earendil-works/pi/blob/v1.8.0/packages/coding-agent/src/core/sdk.ts#L46-L59) · [Pi 内置摘要](https://github.com/earendil-works/pi/blob/v1.8.0/packages/coding-agent/src/core/compaction/compaction.ts#L650-L703)

| 适配器 | 导入和提问 | 压缩和完成证据 |
|---|---|---|
| Codex | 单独 `CODEX_HOME` 启动 App Server。初始化后创建持久化线程，用 `thread/inject_items` 注入 Responses `message` 项，用户正文用 `input_text`，助手正文用 `output_text`。回读有效历史后，用 `turn/start` 发题。 | `thread/compact/start` 的 `{}` 只确认接收。按线程和轮次等待 `contextCompaction` 完成及 `turn/completed`，再用该线程的 rollout trace 核对远端 V2 返回 `compaction` 项且新检查点已安装。采集用量时关联下一轮的普通请求。 |
| DSH | 普通 Node 进程使用独立 `DSH_HOME`、profile 和工作目录。通过 SessionStore 写入闭合的 `turn/start`、消息、step 和 `turn/end` 事件，建立真实路由的 `request/header`，回读会话投影。用现有 Agent loop 发题，锁定两组的普通请求和摘要路由。 | 在空闲 Agent 上调用实验环境中的 `BasicCompactionEngine.compactNow`。等待同一 `compactionId` 的 `compaction/start`、`compaction/summary`、`compaction/end` 和持久化完成，回读替换后的会话与保留原文。 |
| Pi | 固定 `@earendil-works/pi-coding-agent@1.8.0`，使用独立 agent 目录和 `SessionManager`。先用 `appendMessage` 建历史，再交给 `createAgentSession`，按 `buildSessionContext()` 核对并用 `session.prompt()` 发题。 | 用 `setAutoCompactionEnabled(false)` 关闭自动压缩，保持 `keepRecentTokens` 默认值，再调用 `session.compact()`。等待返回，核对新增的内置 `compaction` 记录及 `firstKeptEntryId`，回读有效上下文。 |

### Codex App Server

用 `codex app-server --listen stdio://` 启动。标准输入输出按行承载 RPC。请求用 `{id, method, params}`，响应按 `id` 匹配 `result` 或 `error`，通知按 `method` 分发。先启动事件读取器再发请求，按 `threadId`、`turn.id` 及事件到达顺序缓存，覆盖通知先于 RPC 响应的情况。字段已对照本机 `0.174.0` 生成的 TypeScript 协议。

| 操作 | 发出的 RPC 参数 | 读取和成功条件 |
|---|---|---|
| 初始化 | `initialize({clientInfo: {name: "context-compaction", title: null, version: "0.1.0"}, capabilities: {experimentalApi: true, requestAttestation: false}})` | 收到成功响应后发 `initialized` 通知，再用 `model/list` 分页查找配置的模型 ID。 |
| 建线程 | `thread/start({model: modelId, modelProvider, cwd, approvalPolicy: "never", sandbox: "read-only", ephemeral: false, allowProviderModelFallback: false, config: {model_reasoning_effort: effort}})` | 读取 `thread.id`、`thread.path`、生效的 `model`、`modelProvider` 和 `reasoningEffort`。用 `thread/read({threadId, includeTurns: false})` 补读路径。 |
| 注入并回读 | `thread/inject_items({threadId, items})`。每条为 `{type: "message", role, content: [{type: "input_text" 或 "output_text", text}]}`。按原序分批，每批最多 128 条且序列化后目标为 256 KiB 内，超预算的单条独立发送。 | 一批确认后再发下一批。根据线程路径读取 rollout 中的 `response_item`，以注入前记录的日志位置作为边界，回读完整序列并核对；RPC 回执提供接收状态。缺少可验证的回读记录时结束该分支。 |
| 压缩 | `thread/compact/start({threadId})` | 从发出前的事件游标取同一线程下一次 `turn/started`，用其轮次 ID 关联 `item/completed` 的 `contextCompaction` 和 `turn/completed`。`{}` 是接收回执。须确认远端 V2 返回 `compaction` 项并安装检查点。 |
| 发题 | `turn/start({threadId, effort, input: [{type: "text", text: prompt, text_elements: []}]})` | 用返回的 `turn.id` 关联完成事件，保存最终 `agentMessage` 文本。用 trace 关联首个普通请求；如果该次调用的用量只能从通知取得，须能将 `tokenUsage.last` 唯一归到该请求。 |
| 超时 | `turn/interrupt({threadId, turnId})`，前提是轮次 ID 已取得 | 保存已有响应和事件，关闭进程以结束本次尝试。再次执行从新线程重新注入。 |

将 `CODEX_ROLLOUT_TRACE_ROOT` 指向本次证据目录，用同一二进制执行 `codex debug trace-reduce <bundle>`。从 `state.json` 的普通推理请求关联 `raw_request_payload_id` 和 `prepared_prompt_payload_id`，通过 `raw_payloads` 定位请求。按 trace v3 读 `.zst` shard 和分片引用，校验解析出的 payload ID。遇到 `previous_response_id` 时用 trace 的完整请求或可重建的前缀核对历史；载荷缺失记为证据缺失。远端压缩读取 `compaction_requests` 的逻辑输入、返回的压缩项和该轮检查点。该版本的压缩 trace 快照没有单列实际请求档位，缺少其他直接证据时 `compaction.effort` 写 `null`。 [App Server 协议](https://learn.chatgpt.com/docs/app-server#inject-items-into-a-thread) · [压缩分流](https://github.com/openai/codex/blob/rust-v0.174.0/codex-rs/core/src/tasks/compact.rs#L49-L89) · [压缩 trace 快照](https://github.com/openai/codex/blob/rust-v0.174.0/codex-rs/core/src/compact_remote_v2_attempt.rs#L240-L273) · [Rollout trace v3](https://github.com/openai/codex/blob/rust-v0.174.0/codex-rs/rollout-trace/README.md)

回读用注入时的消息 ID 和 rollout 顺序核对。普通请求中只排除有来源记录的宿主消息。模型、档位、提问和历史取自实际发送的请求或可追溯的完整历史前缀。`prepared_prompt_payload_id` 用于辅助诊断。实验组把检查点的替换项与下一次实际请求中的原生压缩项关联。trace 的 provider 显示名通过 App Server 的配置映射到 provider ID。输入上限和输出预留优先使用实际请求读数。

### DSH 会话事件

`src/adapters/dsh.ts` 用 `child_process.fork()` 启动普通 Node 的 `dsh-worker.ts`，每次尝试设置独立的 `DSH_HOME` 和工作目录。子进程用 `@deepseek-ai/dsh/profile-boot` 的 `runProfile({environment, profile, patchFiles, args: []})` 启动，其中 `environment` 用 `createLaunchEnvironmentSnapshot()` 从子进程环境构造。实验 profile 挂载 SessionStore、AgentLoop、TokenMeter、会话持久化、`dsh-llm-pi-ai` 和 `dsh-compaction-basic`，由运行器负责发题。两组使用相同 profile 名，在各自目录应用保留配置，避免 profile 名改变 provider 所见的 User-Agent。 [DSH profile 启动源码](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.5/apps/cli/src/profile-boot.ts)

父子进程使用 Node IPC。父进程等 `{event: "ready"}` 后发送 `{id, op, params}`，`op` 对应适配器的 `resolveRoute`、`openSession`、`importHistory`、`readHistory`、`compact`、`probe`、`close`，`params` 传各方法的普通参数。子进程串行执行并回复 `{id, result}` 或 `{id, error: {code, message}}`。`AbortSignal` 留在进程内。超时时父进程发 `{op: "cancel", targetId}`，子进程触发对应的 `AbortController`，并在结束时调用 `shutdown.shutdown(0)`。启动失败或退出时终止挂起的父进程请求。

创建临时 `Session.create(SessionId(...))`，用包自带的构造函数和 `Session.append()` 生成 `seed`。真实 Agent 延迟到空会话首个 `probe()` 或有历史会话的 `importHistory()` 时创建。调用 `ctx.agents.create({sessionId, seed, meta: {cwd}, agentOptions: {provider, model, maxTokens, reasoningEffort}})`，其中 `reasoningEffort` 是三端共同档位对应的 DSH `ReasoningEffortId`。使用返回 handle 中的 `agent.session` 回读 `deriveMessages()`。

| 事件 | `data` 和写入顺序 |
|---|---|
| `turn/start` | `{turn}`，从 1 起算。每次从助手切回用户时闭合上一轮并开启新轮。 |
| `user/message` | `createUserMessage({content: [{type: "text", text}], source: {kind: "user"}})`，`surfaceOp: "append"`。连续用户消息各追加一条。 |
| `step/start` | `{turn, step}`。每条助手原文开一个 step，`step` 每轮从 1 起算。首个 step 追加 `request/header`，其 `data` 为 `{header: {config: {provider, model, maxTokens, reasoningEffort}}, reason: "initial"}`，其中路由、有效输出预留和推理档位来自预检。 |
| `assistant/message` | `{turn, step, stream: [], message: createAssistantMessage({content: [{type: "text", text}], source: {provider, model}})}`，`surfaceOp: "append"`。历史消息保留每条文本。 |
| `step/end`、`turn/end` | 分别为 `{turn, step}`、`{turn, reason: {kind: "completed"}}`。每条助手消息之后闭合 step，导入最后一条消息后闭合 turn。 |

`compactNow(agent, signal)` 原版把保留目标传成 `0`。给根锁文件中的 `dsh-compaction-basic` 加实验补丁，在此处从 `agent.session.requestHeader()` 读取路由，按 `ctx.llm.resolveModelInfo()` 的窗口和输出默认值执行 `resolveTargetPolicy`、`resolveCompactSpec`，把 `spec.retainTokens` 交给原切段函数。两组共用补丁并设置 `auto: false`。保留默认比例的组与固定 `20000` 的组分别记录解析值、原文切点和实际保留量。等待同一 `compactionId` 的 `compaction/start`、`compaction/summary`、`compaction/end` 及 flush，随后用 `deriveMessages()` 验证已替换部分历史。路由缺失或压缩返回 `null` 时，记录失败阶段。

发题用 `agent.followup(createUserMessage(...))`，等待 `agent.whenIdle()` 及本轮 `turn/end`。订阅 `agent/assistant-stream`，用 `frame.attemptId` 和其结束帧的 `outcome.seq` 关联本轮首个 `assistant/message` 的 `data.usage`。若先出现 `assistant/attempt`，保留首笔失败证据。为采集最终请求，在固定版 `dsh-llm-pi-ai` 的 `streamWithSnapshot()` 透传只读 `onPayload` 观察器，记录 `streamSimple()` 交给 provider 的请求体以及实际模型 ID。该观察器与保留补丁的版本和哈希已锁定。 [DSH 会话事件用例](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.5/packages/compaction/compaction-basic/tests/manual-compaction.spec.ts#L159-L187) · [手动压缩入口](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.5/packages/compaction/compaction-basic/src/index.ts#L374-L413) · [路由适配器](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.5/packages/llm/llm-pi-ai/src/adapter.ts)

### Pi SDK

1. 创建 `SessionManager.create(cwd, sessionDir)`。逐条 `appendMessage()`，记返回的 entry ID。用户消息使用 `{role: "user", content: [{type: "text", text}], timestamp}`。助手消息还填选中的 `api`、`provider`、`model`、`stopReason: "stop"` 和 Pi 的全零占位 `Usage`，表示导入记录没有历史用量。时间戳按消息原序递增，复用当前 SDK 的公开消息类型。
2. 用带独立 `agentDir` 的 `DefaultResourceLoader` 关闭外部扩展、技能、提示模板和上下文文件，只注册本仓库的只读证据监听器。调用 `createAgentSession({cwd, agentDir, model, thinkingLevel, sessionManager, resourceLoader, noTools: "all"})`，其中 `thinkingLevel` 是模型支持的 `model.effort` 对应值。核对 `session.thinkingLevel`，并从 `sessionManager.buildSessionContext().messages` 核对角色、正文和顺序。监听 Pi 的 `before_provider_request` 和 `provider_stream_event`，分别保存请求体与终态响应证据；监听器原样放行载荷。
3. 调用 `session.setAutoCompactionEnabled(false)`，关闭缓存预热。实验组 `await session.compact()` 后，在 `getBranch()` 核对新增的内置 `compaction` entry，读取 `firstKeptEntryId` 和可选汇总 `usage`，按原条目映射实际保留消息。内置摘要直接调用 `agent.streamFunction`，答题的 provider 事件监听器覆盖普通 Agent loop。若无实际摘要请求档位证据，`compaction.effort` 写 `null`。之后调用 `await session.prompt(prompt, {expandPromptTemplates: false})`，从发题前的分支尾部游标起，只取该轮新写入的首个助手消息用量及最终回答，用 `responseId` 或同轮唯一响应证据核对。超时取消压缩或 prompt，最后 `session.dispose()`。 [Pi SDK](https://github.com/earendil-works/pi/blob/v1.8.0/packages/coding-agent/docs/sdk.md) · [普通轮次的 provider 回调](https://github.com/earendil-works/pi/blob/v1.8.0/packages/agent/src/agent.ts#L449-L459) · [内置压缩调用](https://github.com/earendil-works/pi/blob/v1.8.0/packages/coding-agent/src/core/agent-session.ts#L2754-L2777) · [Pi 摘要用量汇总](https://github.com/earendil-works/pi/blob/v1.8.0/packages/coding-agent/src/core/compaction/compaction.ts#L935-L971)

## 执行与计量

运行器先查版本、路由和窗口，再为每种压缩配置准备三个独立会话。对照组（`before`）导入原始历史后直接答题，实验组（`after`）导入同一份历史后压缩一次再答题。空会话基线（`empty`）只发题以测量宿主开销。先冻结三端可访问的同一模型 ID，记录实际 provider、脱敏 endpoint、推理档位、窗口和有效输出预留。正式样本须同时容纳历史、宿主提示、题目和输出预留。关闭可配置的工具、扩展、自动标题及其他会发辅助请求的功能，记录宿主仍自带的设置。

```mermaid
flowchart TD
    A[读取并校验冻结样本] --> B{固定模型与各端窗口已核对}
    B -->|否| X[写入失败阶段和证据]
    B -->|是| C[为当前压缩配置创建三个独立会话]
    C --> D[空会话基线发题测宿主开销]
    C --> E{对照组和实验组的历史均与样本一致}
    E -->|否| X
    E -->|是| F[对照组直接发题]
    E -->|是| G[实验组执行一次压缩]
    G --> H{压缩路径和新检查点已核对}
    H -->|否| X
    H -->|是| I[实验组发同一份题]
    D --> J[保存首个普通请求的用量和回复]
    F --> J
    I --> J
    X --> K[按分支状态落盘并汇总]
    J --> K
```

```mermaid
sequenceDiagram
    participant R as 实验运行器
    participant A as 宿主适配器
    participant M as 模型服务
    R->>A: 创建实验组会话并导入原始历史
    A-->>R: 回读历史和哈希
    R->>A: 触发一次压缩并等待完成
    A->>M: 发送宿主自己的压缩或摘要请求
    M-->>A: 返回压缩项或摘要
    A-->>R: 回传压缩完成证据或错误
    alt 检查点与目标压缩路径已核对
        R->>A: 发送固定题目
        A->>M: 发出压缩后的首个普通请求
        M-->>A: 返回用量和回答
        A-->>R: 回传请求关联 ID 和最终回复
    else 失败、超时或证据缺失
        R->>A: 取消仍活动的操作并回收会话
    end
```

### 每一步怎样执行

| 步骤 | 调用与落盘 | 进入下一步的条件 |
|---|---|---|
| 读取配置与样本 | 校验配置版本、三份文件哈希、消息数和题目出处。构造固定提问并记录其 SHA-256。创建 `runs/<run-id>/`，写入清单。 | 样本和题库可复核。输入不一致时本批结束。 |
| 核对环境和路由 | 调用三端的 `resolveRoute()`，分别记录版本、模型、推理档位、provider、已知窗口和输出预留。DSH 读 `ctx.llm.resolveModelInfo()`，Pi 读选定模型的 `contextWindow` 和 `maxTokens`。Codex 的 `model/list` 用于确认模型和 `supportedReasoningEfforts`，窗口从同路由用量事件或已核对的路由配置取得。 | 三端均支持同一模型和同一档位后进入空会话测量。 |
| 跑空会话基线 | 对每种配置调用 `openSession({branch: "empty", ...})`，直接 `probe(prompt)`。把实际用量和题目命中写成该分支的结果。真实模式先跑完四种配置的空会话，再导入长历史。 | 以历史 token 估算加空会话实测输入量预估普通请求输入，与每端已核对的输入上限比较。已知输出预留时也检查 `contextWindow - outputReserve`。超过上限则在导入前结束该组，余量公式字段缺失时余量留空。 |
| 导入两份历史 | 对对照组和实验组分别调用 `openSession()`、`importHistory()`、`readHistory()`。每份回读历史按原角色、正文和顺序计算一个 SHA-256。摘要不一致时逐条定位首处差异，保存映射和回读证据。 | 两份都与样本一致。任一份不同或缺少回读证据时，分别写各自状态，这一组停止前后对照。 |
| 测对照组 | 调用 `before.probe(prompt)`。用实际请求复核完整历史、固定提问和实际模型，再取首个普通请求用量。 | 成功时进入实验组。失败时也运行已通过导入核对的实验组以保留独立结果，该组按缺少有效配对处理。 |
| 测实验组 | 调用 `after.compact()`，校验目标路径、恰好一个新检查点及有效历史替换，再调用 `after.probe(prompt)`。核对实际请求沿用已压缩的检查点与固定提问，读取首个普通请求的输入量和最终回答。 | 压缩证据成立后才发题。发题过程中发生额外压缩、工具、模型替换或摘要回退时记录失败。 |
| 评分与汇总 | 最终回答以一个 JSON 对象解析。字符串执行 NFC 和首尾去空白，再和同样处理的预设答案比较。缺键或 `null` 记 `missing`，不匹配记 `incorrect`，值类型错误或整体无法解析记 `invalid`。关闭宿主、落盘证据、追加分支终态，再从 JSONL 重建汇总。 | 两阶段 `status: "ok"` 才计入成对对照。失败或缺失时保留已测得的任何用量与逐题结果。 |

模型请求以发题后首个属于该轮的普通推理调用为准。辅助调用按证据标记为独立请求。首笔普通请求失败后即使下一笔成功，也记录首笔失败及后续回复。压缩完成、发题用量和最终回答各自有证据，分别关联到会话、轮次和请求。

用实际请求核对答题档位。Responses 路由读取 `reasoning.effort`，如果该模型用 `configuration_update` 携带档位，则一并读取该项并按请求中实际生效的值判定。档位不一致记 `EFFORT_MISMATCH`，无法取证记 `EFFORT_EVIDENCE_MISSING`。压缩或摘要请求的档位另记在 `compaction.effort`，宿主未暴露时填 `null`。 [Codex 配置](https://github.com/openai/codex/blob/rust-v0.174.0/codex-rs/config/src/config_toml.rs#L375-L379) · [Pi Codex 请求档位](https://github.com/earendil-works/pi/blob/v1.8.0/packages/ai/src/api/openai-codex-responses.ts#L508-L524)

| 读数 | 口径 |
|---|---|
| Codex 输入 | 按 `threadId`、`turnId` 匹配 `thread/tokenUsage/updated`，用追踪确认属于首个普通请求。读取 `tokenUsage.last.inputTokens`，其内已计缓存。记录 `cachedInputTokens` 和原始追踪，遇到同轮多次请求按请求证据取首笔。 |
| DSH 输入 | 取 `dsh-llm-pi-ai` 路由首个普通请求终态的 `inputTokens + cacheReadTokens + cacheWriteTokens`。有终态用量时，省略的缓存字段按零处理。 |
| Pi 输入 | 取首个普通请求最终 assistant message 的 `usage.input + usage.cacheRead + usage.cacheWrite`。Codex 路由的原始 Responses `input_tokens` 可供交叉核对。 |
| 节省与余量 | 对照组、实验组均为 `ok` 且有普通用量时计算 `savedInput = before.inputTotal - after.inputTotal`，保留负值。`headroom = commonWindow - referenceOutputReserve - after.inputTotal`，按实验组已记录的输入量计算。其中 `commonWindow` 取已核对的三端有效窗口最小值，`referenceOutputReserve` 取本批普通请求有效预留的最大值。窗口或预留无法核对时余量记为空。空会话用量作为宿主开销单独展示。 |
| 保留与得分 | 按持久化消息 ID 或位置追溯未改写的原文，记录实际消息 ID 和统一 tokenizer 的原文估算量。Codex opaque 压缩项记录类型和位置，内部内容及 token 数未知。报告两阶段各段答对数，以及从答对变为答错、缺答或格式错误的题号。压缩用量单独记录，允许缺失。 |

输入统计基于普通推理的单笔服务端用量，同轮累计快照只用来核对。压缩次数按成功提交的检查点计量，摘要用量按证据分别标为逐笔或汇总。发生额外压缩、摘要回退或模型重新路由时，该分支记为失败并保留证据。请求成功但拿不到匹配用量时保留答题结果，用量标为缺失。 [Codex 用量事件](https://learn.chatgpt.com/docs/app-server#turn-events) · [DSH 用量映射](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.5/packages/llm/llm-pi-ai/src/stream.ts) · [Pi Responses 用量映射](https://github.com/earendil-works/pi/blob/v1.8.0/packages/ai/src/api/openai-responses-shared.ts#L635-L658)

## 结果和验收

### 记录格式与恢复

下面是运行器写入 JSONL 的协议 v1。`Usage`、`Route`、`EvidenceRef`、`GroupId`、`Branch` 沿用前文类型。每行是一次尝试的终态。`startedAt` 和 `endedAt` 为 UTC ISO 8601 字符串，采样数字以整数 token 保存。

```ts
type Compaction = {
  kind: 'codex-remote-v2' | 'dsh-basic' | 'pi-builtin'
  checkpointId: string
  effort: string | null
  retainedMessageIds: number[] | null
  retainedTokensEstimated: number | null
  retainTarget: number | null
  usage: { scope: 'request'; calls: Usage[] } | { scope: 'compaction'; total: Usage } | null
  evidence: EvidenceRef[]
}
type RequestCheck = {
  promptSha256: string | null
  historySha256: string | null
  checkpointId: string | null
  evidence: EvidenceRef | null
}
type Probe = {
  requestId: string
  responseId: string | null
  actualRoute: Route
  finalText: string | null
  usage: Usage | null
  evidence: EvidenceRef[]
  requestCheck?: RequestCheck | null
}
type HistoryCheck = {
  expectedSha256: string
  projectedSha256: string | null
  requestHistorySha256: string | null
  firstMismatch: { message: number; field: 'role' | 'text' | 'count' } | null
  evidence: EvidenceRef[]
}
type QuestionScore = {
  id: string
  section: 'early' | 'middle' | 'late'
  actual: string | null
  verdict: 'correct' | 'incorrect' | 'missing' | 'invalid'
}
type AttemptResult = {
  schemaVersion: 1
  runId: string
  group: GroupId
  branch: Branch
  attempt: number
  startedAt: string
  endedAt: string
  status: 'ok' | 'failed' | 'missing'
  stage: 'prepare' | 'import' | 'compact' | 'probe' | 'score' | 'done'
  sessionId: string | null
  promptSha256: string
  history: HistoryCheck | null
  compaction: Compaction | null
  probe: Probe | null
  score: QuestionScore[] | null
  error: { code: string; message: string } | null
  evidence: EvidenceRef[]
}
```

`requestId` 优先用 provider 请求 ID，也可用具备请求级证据的宿主 ID。适配器从普通请求证据生成 `requestCheck`，运行器核对固定提问、对照组的历史哈希或实验组的检查点。取不到对应证据时记为 `missing`。适配器可用 `AdapterError` 传回失败或缺失状态以及已取得的 `probe`、`compaction` 和证据。

`retainedMessageIds` 是样本消息编号，`retainedTokensEstimated` 只统计可回读的原文，值未知时为 `null`。`compaction.usage` 有逐笔证据时填 `scope: "request"`，只有压缩记录的汇总用量时填 `scope: "compaction"`，取不到填 `null`。普通用量取 `probe.usage`。答题质量只影响 `score`，有效运行可以答错全部题目。

| 终态 | 判断和例子 |
|---|---|
| `ok` | 该分支已核对请求和模型，最终答复及普通用量可回查。实验组另须有目标压缩证据。 |
| `failed` | 已证实操作失败或违反实验条件。例如 `ROUTE_MISMATCH`、`EFFORT_MISMATCH`、`HISTORY_MISMATCH`、`CAPACITY_EXCEEDED`、`COMPACTION_PATH_MISMATCH`、`EXTRA_COMPACTION`、`FIRST_REQUEST_FAILED`、`TIMEOUT`。 |
| `missing` | 没有足够记录判断是否完成。例如 `READBACK_MISSING`、`PAIR_NOT_RUN`、`EFFORT_EVIDENCE_MISSING`、`USAGE_MISSING`、`COMPACTION_EVIDENCE_MISSING`、`INTERRUPTED_BEFORE_WRITE`。若已取得答案，则仍记录逐题评分。 |

| 文件 | 主要字段与写入时机 |
|---|---|
| `runs/<run-id>/manifest.json` | 启动时写 `schemaVersion`、`runId`、`mode`、`startedAt`、`implementationRef`、`configSha256`、`adapterConfigSha256`、`nodeVersion`、`sample`、`groups`。`sample` 保存输入文件的三个哈希、选中历史的哈希、提问哈希、消息区间和题号。`groups` 以分组 ID 为键，记录宿主版本、补丁哈希、`Route` 和压缩设置。路由预检后记下已核对的能力，发空会话题后补充生效值。 |
| `runs/<run-id>/results.jsonl` | 每次尝试结束追加一个 `AttemptResult`，用 `runId`、`group`、`branch`、`attempt` 唯一标识。已取得的数据随失败记录保留。 |
| `runs/<run-id>/evidence/<group>/<branch>/<attempt>/` | 开始尝试前写 `attempt.json`，记录尝试 ID、分支和启动时间。这里另外按宿主存原生 trace、会话事件、请求响应和用量，结果通过 `EvidenceRef` 关联。请求证据仅写脱敏头和所需载荷。 |
| `runs/<run-id>/summary.md` | 仅由 `manifest.json` 和 `results.jsonl` 生成，注明每项数据来源、使用的分支和尝试编号，以及成功、失败和缺失的分支数。按组展示三阶段输入、节省量、余量、原文保留和前后得分。 |

运行器串行追加 JSONL，每行以 LF 结束。同一个 `runId` 只由一个运行器写入。超时向在途操作发送取消，保存已有证据并关闭会话。有 `attempt.json` 且无结果行时，恢复先为该尝试补 `missing`，再递增 `attempt` 创建新会话。只有缺少末尾 LF 的尾行可在恢复时截除。清单和尝试标记使用原子写入。

恢复校验样本哈希、提问哈希、实现基线、配置摘要和宿主配置摘要。已有成功分支的宿主版本、provider、模型或档位发生变化时新建 `runId`。复用已有 `ok` 的分支，重新执行失败或缺失分支。汇总按分支选择最近一次成功尝试，没有成功尝试时展示最新终态。

### 实施顺序与验收

| 步骤 | 实现落点与出口 | 当前验收 |
|---|---|---|
| 样本读取与校验 | 加载已有历史和题库，核对哈希、序列与题目出处，能从原样本取连续试跑区间。 | 通过离线验收。31 项测试通过，完整样本回读 1,165 条消息、18 道题。验证了第 29–59 条消息的连续区间与第 01、02 题，完整样本的三份文件哈希与清单一致。 |
| 评分与汇总 | 校验回答格式和逐题得分，能从 JSONL 重建分段得分、输入用量和配对指标。 | 通过离线验收。49 项测试通过，覆盖题目评分、尝试选择、用量缺失与路由预检失败。实际样本本地复算 199,994 token，前、中、后各 6 题。 |
| 运行编排与恢复 | 以协议回放数据核对三种分支、失败写入、恢复与汇总，用本地验证覆盖关键状态。 | 通过离线验收。84 项测试通过，覆盖一次压缩、历史回读、路由和容量核对、部分证据落盘、超时回收及恢复。 |
| Codex 适配器 | 核对注入与回读、RPC 完成事件、远端压缩项和首笔请求用量的采集。 | 通过本机回环验收。105 项测试通过。以实际 CLI `0.174.0` 接本机 Responses 测试服务，分别核对空会话、对照组历史哈希、实验组的一次原生压缩与答题检查点。 |
| DSH 适配器 | 核对事件回放、两种保留设置实际切点的差异和首笔请求的用量采集。 | 通过本机回环验收。116 项测试通过。以 `0.2.2-rc.5` 在回环模型的同一窗口下验证默认 26,880 和固定 20,000 token 产生不同切点，并核对答题请求中的检查点与首笔用量。 |
| Pi 适配器 | 核对 SDK 历史回读、内置摘要检查点、保留边界和普通请求用量。 | 通过本机回环验收。2 项定向测试通过。以实际 SDK `1.8.0` 核对连续同角色消息的回读、一次内置摘要生成、切点后的原文、实际答题请求和首笔用量。 |
| 实验入口 | 从本机 JSON 配置建立四组适配器，使用原运行器生成结果和汇总。 | 通过定向验收，入口和运行器离线回放共 38 项测试通过。 |
| 真实路由试跑 | 用独立配置准备凭据。先核对实际模型、路由、窗口和输出预留，再从现有历史读取一段足以触发四种配置压缩的连续消息，选用出处落在该段内的现有题目。以两种 DSH 实际保留目标和 Pi 默认保留目标的最大值为下限，留出完整的可压缩旧消息。四种配置须核对历史、压缩路径、下一次普通推理的用量和得分。 | 通过。使用 `gpt-6.2-sol` 的 `medium` 档，四组的 12 个分支全部成功，4 组前后配对有效。见下方试跑记录。 |
| 正式对照 | 使用已冻结的会话样本和题目。同一批跑四种压缩配置，每种各测一次空会话基线、对照组和实验组。确认完整约 200k 历史进入对照组的普通推理请求，且实验组的压缩路径、压缩后用量和答题结果都能回溯。回写实测版本、实现提交、验收基线、运行 ID、证据路径和仍待验证的情况。首轮单次观测作为描述性结果。 | 通过。使用完整 199,994 token 历史及 18 道原题，12 个分支全部成功，4 组前后配对有效。见下方正式结果。 |

正式运行须有四组有效前后配对，并能复核各自的压缩方式和答题结果。若缺少三端共同可用的模型、窗口不足，或无法取得 Codex 原生压缩项的证据，先回写实际结果和原因，再确定可对齐的运行条件。

设计核对已用 Codex `0.174.0` 在本机验证 `initialize`、`thread/start`、`thread/inject_items` 和 rollout 回读。相邻的助手消息各自保留。线程配置传入 `model_reasoning_effort: "high"` 时，回执返回 `reasoningEffort: "high"`。DSH `0.2.2-rc.5` 已离线回读完整样本，1,165 条消息的整份哈希一致。Pi 调用和字段已对照 `v1.8.0` 源码。真实请求、压缩以及用量关联留在试跑验收。

### 真实路由试跑记录

运行 `run-20261207131224-268cd904` 使用实现 `aa2b42f`，取冻结样本第 1–378 条消息及这段历史内的 8 道原题。三端实际请求均使用 `gpt-6.2-sol` 的 `medium` 档。实测版本为 Codex CLI `0.174.0`、DSH `0.2.2-rc.5` 和 Pi `1.8.0`。 [试跑汇总](../runs/run-20261207131224-268cd904/summary.md) · [试跑记录](../runs/run-20261207131224-268cd904/results.jsonl)

| 配置 | 对照组答题输入 | 实验组答题输入 | 答对题数 |
|---|---:|---:|---:|
| Codex 原生 | 100,363 | 20,427 | 7/8 → 3/8 |
| DSH 默认 | 83,426 | 71,451 | 7/8 → 7/8 |
| DSH 保留 20k | 83,434 | 29,700 | 7/8 → 6/8 |
| Pi 默认 | 83,168 | 28,910 | 7/8 → 6/8 |

输入单位为服务端报告的 token。DSH 的默认保留目标实测为 59,520 token。Codex 的输出预留缺少可核对的数值，统一余量留空。

### 正式对照结果

运行 `run-20261207131623-e1746ed1` 使用实现 `2eb44b3`，以 Codex CLI `0.174.0`、DSH `0.2.2-rc.5` 和 Pi `1.8.0` 测量完整样本的 1,165 条消息和 18 道题。四份对照组实际答题请求的历史哈希均与冻结样本一致。四份实验组实际请求均关联手动压缩生成的检查点。所有答题请求使用 `gpt-6.2-sol` 的 `medium` 档。 [正式汇总](../runs/run-20261207131623-e1746ed1/summary.md) · [正式记录](../runs/run-20261207131623-e1746ed1/results.jsonl)

| 配置 | 空会话输入 | 对照组输入 | 实验组输入 | 答题输入节省 | 答对题数 |
|---|---:|---:|---:|---:|---:|
| Codex 原生 | 18,408 | 225,149 | 31,204 | 193,945 | 17/18 → 7/18 |
| DSH 默认 | 1,469 | 208,210 | 103,638 | 104,572 | 17/18 → 14/18 |
| DSH 保留 20k | 1,477 | 208,218 | 42,017 | 166,201 | 17/18 → 8/18 |
| Pi 默认 | 1,174 | 207,951 | 46,816 | 161,135 | 17/18 → 8/18 |

表中输入均为普通答题请求的服务端 token 计量。DSH 默认、DSH 保留 20k、Pi 的压缩阶段输入分别为 106,353、168,663 和 161,275 token，按各次压缩记录的汇总用量统计。Codex 原生压缩的输入用量与输出预留缺少可核对的数值，统一余量留空。

DSH 的目标按其内置字符估算计量器划定，报告中的保留原文使用 `o200k_base` 计数。本次约定的 59,520 和 20,000 两个目标分别保留了 96,658 和 36,875 个正文 token。Pi 默认保留了 42,186 个正文 token。此轮使用一份样本，每组观测一次。

### 三次压缩的输入用量推算

第三次压缩后，DSH 默认组的首笔请求预计需要 152,545 输入 token，为 Codex 原生的 2.45 倍。DSH 保留 20k 为 0.99 倍，Pi 默认为 1.75 倍。

推算沿用正式对照中一次手动压缩的实测输入比例。设 `B` 和 `A` 为压缩前后的答题请求输入量，输入保留率 `r = A / B`。假设每轮都增长到默认触发阈值 `T`，压缩后首笔输入为 `P ≈ T × r`。三轮压缩后各发一笔请求，合计为 `3 × P`。倍数以 Codex 原生组为分母，计算使用未舍入的数值。 [正式实测汇总](../runs/run-20261207131623-e1746ed1/summary.md)

阈值沿用本实验模型与各宿主固定版本的默认规则。Codex 为 `500,000 × 90%`。两组 DSH 只改变保留目标，触发阈值均为 `min(500,000 × 80%, 500,000 − 128,000 − 65,536)`。Pi 为 `500,000 − 16,384`。推算把各宿主的触发计量近似换算为普通请求输入 token。 [Codex 阈值](https://github.com/openai/codex/blob/rust-v0.174.0/codex-rs/protocol/src/openai_models.rs#L530-L551) · [DSH 阈值](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.5/packages/compaction/compaction-basic/src/config.ts#L59-L192) · [Pi 预留](https://github.com/earendil-works/pi/blob/v1.8.0/packages/coding-agent/src/core/compaction/compaction.ts#L111-L121) · [Pi 阈值](https://github.com/earendil-works/pi/blob/v1.8.0/packages/coding-agent/src/core/compaction/compaction.ts#L244-L250)

| 配置 | 触发阈值 `T` | 输入保留率 `r` | 第三次压缩后首笔输入 `P` | 三次压缩后各发一笔合计 `3P` | 相对 Codex |
|---|---:|---:|---:|---:|---:|
| Codex 原生 | 450,000 | 13.86% | 62,367 | 187,100 | 1.00× |
| DSH 默认 | 306,464 | 49.78% | 152,545 | 457,634 | 2.45× |
| DSH 保留 20k | 306,464 | 20.18% | 61,842 | 185,527 | 0.99× |
| Pi 默认 | 483,616 | 22.51% | 108,876 | 326,629 | 1.75× |

#### 连续对话的累计输入

设 `E` 为实测空会话输入，`d` 为每笔普通请求使历史净增的 token 数。一轮从 `s` 增长到 `T`，共发 `n = ceil((T − s) / d)` 笔请求，最后一笔补齐阈值。该轮输入总量为 `F(s) = (n − 1) × s + d × n × (n − 1) / 2 + T`。从空会话到第三次压缩后的首笔请求，普通请求累计为 `F(E) + 2 × F(P) + P`。

| 配置 | 累计新增历史 token | 累计普通请求输入 token | 相对 Codex |
|---|---:|---:|---:|
| Codex 原生 | 1,206,859 | 300,870,040 | 1.00× |
| DSH 默认 | 612,834 | 118,119,167 | 0.39× |
| DSH 保留 20k | 794,230 | 137,749,327 | 0.46× |
| Pi 默认 | 1,231,921 | 340,218,177 | 1.13× |

表中采用 `d = 1,000`。各组都触发三次，累计新增历史量随触发阈值和保留率变化。完整的模型输入还需加上三次压缩请求的输入。Codex 原生压缩请求的用量尚未取得，因此完整用量的倍数未知。
