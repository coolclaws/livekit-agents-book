# 第 17 章：可观测性与遥测

> 一个语音 AI Agent 在开发环境跑通远远不够——部署到生产环境后，你需要回答一系列关键问题：端到端延迟是多少？哪个环节最慢？LLM 消耗了多少 token？TTS 每秒合成了多少字符？用户打断了多少次？Agent 有没有调用了错误的工具？LiveKit Agents 的可观测性系统从一开始就内建于框架之中，而非事后补丁。它基于 OpenTelemetry 标准构建，覆盖了分布式追踪、Prometheus 指标、会话录制和用量聚合四大维度，为生产环境的调试、监控和成本控制提供了完整的数据基础。

## 为什么选择 OpenTelemetry

在设计可观测性系统时，LiveKit Agents 没有发明自己的遥测格式，而是全面拥抱了 OpenTelemetry（OTLP）标准。这个选择的理由非常充分。

OpenTelemetry 是 CNCF（云原生计算基金会）的旗舰项目，已经成为云原生可观测性的事实标准。几乎所有主流的可观测性平台——Datadog、Grafana、New Relic、Jaeger、Zipkin、LangFuse——都原生支持 OTLP 协议。选择 OpenTelemetry 意味着开发者可以将 Agent 的遥测数据无缝接入自己已有的监控基础设施，而无需为 LiveKit 单独搭建一套系统。

这种"厂商中立"的立场尤其重要。语音 AI 应用通常是更大系统的一部分——可能运行在 Kubernetes 上，与微服务架构共存。如果框架使用私有的遥测格式，运维团队就需要维护两套监控系统。而基于 OpenTelemetry，Agent 的追踪信息可以直接与其他服务的 span 链接起来，形成完整的分布式调用链。

## 分布式追踪

### 动态 Tracer

追踪系统的核心是 `_DynamicTracer` 类（定义于 `livekit/agents/telemetry/traces.py`），它包装了 OpenTelemetry 的 `Tracer` 接口。之所以需要一个"动态"的包装器，是因为 tracer provider 的配置可能在应用启动后才确定——例如，只有在 Agent 连接到 LiveKit Cloud 之后，才知道应该将追踪数据发往哪个端点。

```python
# 文件：livekit/agents/telemetry/traces.py
class _DynamicTracer(Tracer):
    def set_provider(self, tracer_provider: trace_api.TracerProvider) -> None:
        self._tracer_provider = tracer_provider
        self._tracer = trace.get_tracer(
            self._instrumenting_module_name,
            tracer_provider=self._tracer_provider,
        )
```

全局的 `tracer` 实例以 `"livekit-agents"` 作为 instrumentation 名称创建。框架中的各个关键路径（LLM 推理、TTS 合成、工具执行等）都通过 `@tracer.start_as_current_span()` 装饰器创建 span，形成层次化的追踪树。

### Span 属性体系

`livekit/agents/telemetry/trace_types.py` 定义了一套完整的 span 属性常量，分为多个命名空间：

**LiveKit 专有属性（`lk.*` 前缀）。** 包括 `lk.speech_id`（语音轮次标识）、`lk.agent_label`（Agent 标签）、`lk.chat_ctx`（对话上下文快照）、`lk.response.text`（LLM 响应文本）、`lk.response.function_calls`（函数调用列表）等。这些属性为调试特定的对话轮次提供了完整的上下文。

**OpenTelemetry GenAI 语义约定（`gen_ai.*` 前缀）。** 遵循 OpenTelemetry 官方的 GenAI 语义规范，包括 `gen_ai.operation.name`、`gen_ai.request.model`、`gen_ai.usage.input_tokens`、`gen_ai.usage.output_tokens` 等。遵循这些规范意味着 Agent 的 LLM 调用数据可以被任何支持 GenAI 语义约定的可观测性工具正确解析和展示。

**事件名称（`gen_ai.*.message`）。** 对话历史中的每条消息都转换为对应的 OpenTelemetry 事件：系统消息（`gen_ai.system.message`）、用户消息（`gen_ai.user.message`）、助手消息（`gen_ai.assistant.message`）和工具消息（`gen_ai.tool.message`）。

### 元数据注入

`_MetadataSpanProcessor` 是一个自定义的 SpanProcessor，它在每个 span 启动时自动注入一组元数据属性（如 `room_id` 和 `job_id`）。这确保了即使开发者自己创建的 span 也能携带房间和任务信息，方便在可观测性平台中按房间或任务过滤追踪数据。

## Prometheus 指标

除了分布式追踪，框架还通过 Prometheus 客户端库暴露了一组实时指标。这些指标定义在 `livekit/agents/telemetry/metrics.py` 中：

```python
# 文件：livekit/agents/telemetry/metrics.py
PROC_INITIALIZE_TIME = prometheus_client.Histogram(
    "lk_agents_proc_initialize_duration_seconds", ...)
RUNNING_JOB_GAUGE = prometheus_client.Gauge(
    "lk_agents_active_job_count", ...)
CHILD_PROC_GAUGE = prometheus_client.Gauge(
    "lk_agents_child_process_count", ...)
CPU_LOAD_GAUGE = prometheus_client.Gauge(
    "lk_agents_worker_load", ...)
```

**`lk_agents_proc_initialize_duration_seconds`**（Histogram）：子进程初始化耗时的分布，帮助识别启动过慢的问题（例如模型加载时间过长）。

**`lk_agents_active_job_count`**（Gauge，livesum 模式）：当前活跃的 Agent 任务数。使用 `livesum` 多进程模式，确保在进程退出时自动减少计数，避免进程崩溃导致的指标泄漏。

**`lk_agents_child_process_count`**（Gauge）：子进程总数，用于监控资源使用情况。

**`lk_agents_worker_load`**（Gauge）：Worker 的负载百分比，可用于水平扩缩容的决策依据。

### 指标暴露

`livekit/agents/telemetry/http_server.py` 定义了一个轻量的 HTTP 服务器，在 `/metrics` 端点暴露 Prometheus 格式的指标数据。这个服务器继承自框架通用的 `HttpServer`，支持多进程模式——当启用了 `PROMETHEUS_MULTIPROC_DIR` 环境变量时，它会从所有子进程的共享目录中收集指标数据并合并返回。

Prometheus 或兼容的指标收集器（如 Grafana Agent）可以定期抓取这个端点，将指标存入时序数据库供告警和仪表盘使用。

## AI 组件指标

框架为每个 AI 组件定义了专门的指标数据模型（位于 `livekit/agents/metrics/base.py`），这些不是 Prometheus 指标，而是结构化的事件数据：

### LLMMetrics

```python
# 文件：livekit/agents/metrics/base.py
class LLMMetrics(BaseModel):
    duration: float          # 请求总耗时
    ttft: float              # Time to First Token
    completion_tokens: int   # 输出 token 数
    prompt_tokens: int       # 输入 token 数
    prompt_cached_tokens: int # 缓存命中的 token 数
    tokens_per_second: float # 生成速度
    cancelled: bool          # 是否被打断取消
```

`ttft`（Time to First Token）是衡量 LLM 响应速度最直观的指标——从请求发出到收到第一个 token 的耗时。在语音场景中，用户对延迟的感知极为敏感，TTFT 通常需要控制在 500ms 以内。`cancelled` 字段记录请求是否因用户打断而被取消，用于分析打断率和优化策略。

### STTMetrics

STT 指标关注两个维度：`duration`（请求耗时）和 `audio_duration`（推送的音频时长）。`streamed` 字段标记是否使用了流式识别模式。流式模式下 `duration` 通常为 0（因为连接是持久的），此时 `audio_duration` 更能反映实际工作量。

### TTSMetrics

TTS 指标中最关键的是 `ttfb`（Time to First Byte）——从发送文本到收到第一帧音频的耗时。这直接影响用户感知的 Agent 响应速度。`characters_count` 记录了合成的字符数，`audio_duration` 记录了合成的音频时长，两者结合可以计算合成效率。

### VADMetrics

VAD 指标包括 `idle_time`（空闲时间）、`inference_duration_total`（推理总耗时）和 `inference_count`（推理次数）。这些数据可以帮助评估 VAD 模型的 CPU 开销是否在可接受范围内。

### EOUMetrics

`EOUMetrics`（End of Utterance）记录了话轮结束检测的时序数据：`end_of_utterance_delay`（从 VAD 检测到语音结束到决定结束用户话轮的延迟）、`transcription_delay`（获取最终转录的延迟）和 `on_user_turn_completed_delay`（调用回调函数的延迟）。这三个指标共同构成了从"用户停止说话"到"Agent 开始回复"的端到端延迟分解。

## 用量聚合

`UsageCollector`（定义于 `livekit/agents/metrics/usage_collector.py`）将分散的组件指标汇聚为一份统一的用量摘要。它实现了 `__call__` 方法，可以直接作为指标回调注册：

```python
# 文件：livekit/agents/metrics/usage_collector.py
class UsageCollector:
    def collect(self, metrics: AgentMetrics) -> None:
        if isinstance(metrics, LLMMetrics):
            self._summary.llm_prompt_tokens += metrics.prompt_tokens
            self._summary.llm_completion_tokens += metrics.completion_tokens
        elif isinstance(metrics, TTSMetrics):
            self._summary.tts_characters_count += metrics.characters_count
```

`UsageSummary` 数据类包含了所有维度的累计用量：LLM 的输入/输出 token 数（细分到文本、音频、图像 token）、TTS 的字符数和音频时长、STT 的音频时长。这些数据可用于：估算 API 成本、设置使用配额告警、在会话结束时生成用量报告。

## 会话录制

框架支持多维度的会话录制，通过 `SessionReport` 和 `recording_options` 控制：

- **transcript**：记录完整的对话文本历史，包括系统消息、用户消息、助手回复和工具调用
- **audio**：录制会话音频，以 OGG 格式存储
- **traces**：记录分布式追踪数据
- **logs**：记录日志事件

在 `traces.py` 的 `_upload_session_report` 函数中，录制数据通过 multipart 请求上传到 LiveKit Cloud 的可观测性端点。对话历史被序列化为 JSON，音频录制以二进制附件的形式上传。上传过程使用短期 JWT 令牌进行身份验证，令牌有效期为 6 小时，快到期时自动刷新。

每条对话消息在上传时还会携带详细的时序指标：`started_speaking_at`（开始说话的时间戳）、`stopped_speaking_at`（停止说话的时间戳）、`transcription_delay`、`end_of_turn_delay`、`llm_node_ttft`、`tts_node_ttfb` 和 `e2e_latency`（端到端延迟）。这些指标为逐轮次的延迟分析提供了数据基础。

## LiveKit Cloud 集成

对于使用 LiveKit Cloud 的用户，可观测性系统提供了开箱即用的体验。`_setup_cloud_tracer` 函数（位于 `traces.py`）在 Agent 连接到 Cloud 时自动配置：

1. 创建 `TracerProvider` 并注册 `OTLPSpanExporter`，将追踪数据发送到 Cloud 的 OTLP 端点
2. 创建 `LoggerProvider` 并注册 `OTLPLogExporter`，将日志发送到 Cloud
3. 自动注入 `room_id` 和 `job_id` 元数据到所有 span 和日志

所有与 Cloud 的通信都使用 gzip 压缩减少带宽消耗。身份验证通过 `_AuthRefreshingSession` 自动管理——这是一个自定义的 `requests.Session`，会在每次请求前检查 JWT 令牌是否即将过期，如有需要则自动刷新。

## 实践指导

### 延迟调试

当用户反馈"Agent 回复太慢"时，分布式追踪是最有力的调试工具。一个典型的语音轮次会产出以下 span 链：

```
agent_turn
├── eou_detection        # 话轮结束检测
├── llm_node             # LLM 推理
│   └── function_tool    # 工具执行（如果有）
└── tts_node             # TTS 合成
```

通过查看每个 span 的耗时，可以精确定位瓶颈在哪里。常见的瓶颈包括：EOU 检测延迟过高（可以调低阈值）、LLM TTFT 过长（可以换用更快的模型或启用 prompt caching）、TTS TTFB 过慢（可以换用流式 TTS 或更快的服务商）。

### 成本监控

通过 `UsageCollector` 收集的用量数据，可以实时估算每个会话的 API 成本。典型的做法是在会话结束时打印或上报用量摘要，并设置告警阈值——例如，当单个会话的 token 消耗超过 10 万时触发告警。

### 质量监控

通过追踪数据中的 `cancelled` 标记和打断率，可以评估 Agent 的对话质量。如果大量 LLM 响应被标记为 cancelled，可能意味着 Agent 说得太长或偏离了用户意图，需要调整 prompt 或缩短回复长度。

## 本章小结

本章分析了 LiveKit Agents 的可观测性系统。基于 OpenTelemetry 标准的分布式追踪为每个语音轮次构建了层次化的 span 树，覆盖从话轮检测到 LLM 推理到 TTS 合成的完整链路。Prometheus 指标提供了进程级别的实时监控数据。结构化的 AI 组件指标（LLMMetrics、STTMetrics、TTSMetrics、VADMetrics、EOUMetrics）捕捉了延迟、吞吐量和用量等关键维度。UsageCollector 将分散的指标聚合为统一的用量摘要。会话录制支持完整的对话历史和音频回溯。这套系统的设计哲学是"内建而非外挂"——可观测性不是事后添加的功能，而是框架骨架的一部分。
