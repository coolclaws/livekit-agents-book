# 第 13 章：LLM 与 RealtimeModel

> 大语言模型是 AI 语音助手的大脑——它理解用户意图、生成回复内容、决定何时调用工具。然而，LLM 的接入绝非"发一个 HTTP 请求"那么简单：不同供应商的消息格式天差地别，流式输出需要逐块解析，工具调用需要在流中被正确识别和组装，而新兴的"实时模型"更是从根本上改变了语音交互的架构——模型直接处理音频，绕过了传统的 STT→LLM→TTS 管道。LiveKit Agents 的 LLM 模块在这些复杂性之上建立了一层清晰的抽象。

## LLM 抽象基类

LLM 的核心接口定义在 `livekit-agents/livekit/agents/llm/llm.py` 中。`LLM` 类的设计极为精简——它只有一个抽象方法 `chat()`：

```python
class LLM(ABC, rtc.EventEmitter[...], Generic[TEvent]):
    @abstractmethod
    def chat(
        self,
        *,
        chat_ctx: ChatContext,
        tools: list[Tool] | None = None,
        conn_options: APIConnectOptions = DEFAULT_API_CONNECT_OPTIONS,
        parallel_tool_calls: NotGivenOr[bool] = NOT_GIVEN,
        tool_choice: NotGivenOr[ToolChoice] = NOT_GIVEN,
        extra_kwargs: NotGivenOr[dict[str, Any]] = NOT_GIVEN,
    ) -> LLMStream: ...
```

`chat()` 不是异步方法——它是同步的，立即返回一个 `LLMStream`。实际的 API 调用在 `LLMStream` 的后台任务中异步执行。这个设计决策有深意：调用者可以先获得 stream 对象，设置事件监听器或进行其他准备，然后再开始消费流中的数据。

参数设计也值得注意。`chat_ctx`（ChatContext）封装了完整的对话历史；`tools` 是可用工具的列表；`tool_choice` 控制模型是否以及如何选择工具调用。`extra_kwargs` 是一个开放的字典，允许传递供应商特有的参数（如 OpenAI 的 `reasoning_effort` 或 `temperature`），这种"开放扩展、封闭核心"的设计让基类保持简洁的同时不限制高级用法。

## LLMStream 的流式处理

`LLMStream` 是 LLM 模块中最重要的类。它实现了 `AsyncIterator[ChatChunk]` 协议，每个 `ChatChunk` 包含：

```python
class ChatChunk(BaseModel):
    id: str
    delta: ChoiceDelta | None = None
    usage: CompletionUsage | None = None
```

`ChoiceDelta` 的设计体现了流式输出的本质——每个 chunk 只携带增量内容：

```python
class ChoiceDelta(BaseModel):
    role: ChatRole | None = None
    content: str | None = None
    tool_calls: list[FunctionToolCall] = Field(default_factory=list)
    extra: dict[str, Any] | None = None
```

文本内容通过 `content` 字段逐 token 返回。工具调用更复杂——函数名和参数都是分块到达的。`LLMStream` 的子类需要在流中正确识别工具调用的开始（新的 `tool_call.id`），累积参数的 JSON 片段，并在完成时构造完整的 `FunctionToolCall` 对象。

`LLMStream` 内建了重试逻辑和指标收集。`_main_task()` 方法中的重试循环会检查错误的 `retryable` 属性——API 超时可以重试，但如果模型已经开始输出内容（表明请求已被处理），重试就没有意义了。

指标监控任务 `_metrics_monitor_task()` 在另一个 goroutine 中运行，通过 `aio.itertools.tee()` 分叉事件流。它追踪 TTFT（首 token 时间）、总时长、token 数量和吞吐率（tokens/second），并将指标通过 `metrics_collected` 事件发射出去。

`LLMStream` 还提供了两个便利方法：`to_str_iterable()` 将 chunk 流转换为纯字符串迭代器（忽略工具调用），`collect()` 将整个流收集为一个 `CollectedResponse` 对象。后者特别适合非流式场景或需要完整响应的工具执行逻辑。

## RealtimeModel：绕过管道

`RealtimeModel`（`llm/realtime.py`）代表了一种全新的交互范式。传统管道中，音频经过 STT → 文本 → LLM → 文本 → TTS → 音频的链条。但 OpenAI 的 Realtime API 等新兴模型可以直接处理音频输入并产生音频输出——模型本身就是"耳朵加嘴巴"。

`RealtimeCapabilities` 声明了这类模型的特有能力：

```python
@dataclass
class RealtimeCapabilities:
    message_truncation: bool
    turn_detection: bool
    user_transcription: bool
    auto_tool_reply_generation: bool
    audio_output: bool
    manual_function_calls: bool
```

`turn_detection` 表示模型内建了端点检测（不需要外部 VAD），`user_transcription` 表示模型能顺带输出用户语音的文字转录，`audio_output` 表示模型直接生成语音（不需要外部 TTS）。

`RealtimeSession` 是实际的会话抽象，其 API 设计与 LLM 截然不同。它不使用 `chat()` → `LLMStream` 的请求-响应模式，而是维护一个持续的双向通道：

```python
class RealtimeSession(ABC, rtc.EventEmitter[EventTypes | TEvent], ...):
    def push_audio(self, frame: rtc.AudioFrame) -> None: ...
    def push_video(self, frame: rtc.VideoFrame) -> None: ...
    def generate_reply(self, *, instructions=...) -> asyncio.Future[GenerationCreatedEvent]: ...
    def commit_audio(self) -> None: ...
    def interrupt(self) -> None: ...
```

音频帧通过 `push_audio()` 持续推入，回复通过 `generation_created` 事件产出。每个 `GenerationCreatedEvent` 包含 `message_stream`（文本或音频的异步流）和 `function_stream`（工具调用流）。

为什么需要两套完全不同的接口？因为 Realtime API 的交互模型从根本上与 HTTP API 不同。HTTP API 是请求-响应的，每次 `chat()` 调用都是一个独立的推理；Realtime API 是持续连接的，模型维护内部状态，服务端可以主动决定何时开始回复（通过 turn detection）。这种差异无法通过简单的接口适配消除，必须用不同的抽象来表达。

## Provider Format 系统

LLM 模块中一个被低估但极其重要的组件是 `_provider_format/` 目录。不同的 LLM 供应商对消息格式有完全不同的要求：

**OpenAI 格式**（`_provider_format/openai.py`）：消息是 `role` + `content` 的数组，工具调用作为 `tool_calls` 嵌入在 assistant 消息中，工具结果作为独立的 `tool` 角色消息。图片通过 `image_url` 或 Base64 inline。

**Anthropic 格式**（`_provider_format/anthropic.py`）：系统消息需要被提取出来作为单独的参数传递，不能混在消息列表中。工具调用使用 `tool_use` / `tool_result` 类型的 content block，与 OpenAI 的 `function_call` 风格不同。消息按角色分组，相邻同角色消息合并。

**Google 格式**（`_provider_format/google.py`）：使用 `Contents` + `Parts` 的嵌套结构。角色名不同（`model` 而非 `assistant`），工具调用和结果使用 `function_call` / `function_response` 的 part 类型。系统消息同样需要抽取。

这些差异不是表面的——它们反映了各供应商对"对话"的不同建模。LiveKit Agents 通过 `ChatContext.to_provider_format(format="openai"|"anthropic"|"google")` 统一处理这些转换。开发者只需操作统一的 `ChatContext`，框架在调用具体供应商时自动转换格式。

这种设计的价值在切换供应商时体现得淋漓尽致：将 `"openai/gpt-4o"` 改为 `"google/gemini-2.5-flash"`，无需修改任何业务代码，框架自动处理消息格式的差异。

## FallbackAdapter

LLM 的 `FallbackAdapter`（`llm/fallback_adapter.py`）与 STT/TTS 版本的设计一脉相承，但有一个独特的参数 `retry_on_chunk_sent`。默认为 `False`，意味着如果 LLM 已经开始输出内容后出错，不会切换到 fallback——因为下一个 LLM 会从头开始生成，可能产生不一致的内容。只有在明确需要"即使中途失败也要重试"的场景下，才设为 `True`。

恢复机制同样存在：被标记为不可用的 LLM 会在后台被周期性测试，恢复成功后重新加入可用列表。

## 推理层封装

`inference/llm.py` 实现了 LiveKit 云推理层的 LLM 封装。它使用 OpenAI 兼容的 API 格式（这也是为什么内部使用 `openai` Python SDK 作为客户端），通过 LiveKit Agent Gateway 路由到实际的模型供应商。

支持的模型字符串格式为 `"provider/model"`，如 `"openai/gpt-4o"`、`"google/gemini-2.5-flash"`、`"deepseek-ai/deepseek-v3"` 等。推理层还处理了一个实际问题：不同模型对参数的支持不同。例如，OpenAI 的推理模型（o1、o3 系列）不支持 `temperature`、`top_p` 等采样参数。`drop_unsupported_params()` 函数根据模型前缀自动过滤不支持的参数：

```python
_UNSUPPORTED_PARAMS: dict[str, set[str]] = {
    "o1": _REASONING_UNSUPPORTED_PARAMS,
    "o3": _REASONING_UNSUPPORTED_PARAMS,
    "o4": _REASONING_UNSUPPORTED_PARAMS,
    "gpt-5": _REASONING_UNSUPPORTED_PARAMS,
}
```

这种"预知供应商限制并自动适配"的设计，避免了开发者在切换模型时遇到令人困惑的参数错误。

## 流式设计的深层考量

整个 LLM 模块的流式设计基于一个核心洞察：在语音交互中，LLM 的输出不是"完成后一次性使用"，而是"一边生成一边消费"。每产出一个 token，下游的 TTS 就可以开始积累文本并准备合成。

这种设计要求 `LLMStream` 的实现必须是"真正"的流式——每个 chunk 必须在到达时立即通过 `_event_ch` 发出，而不是缓存后批量发出。`aio.Chan` 通道提供了无缓冲的发送语义（`send_nowait`），确保数据零延迟地从生产者到达消费者。

生成器 yield chunk 的粒度直接影响端到端延迟。如果一个实现把多个 chunk 合并后 yield，就会引入不必要的延迟。框架通过 `tee()` 分叉机制确保指标监控和数据消费互不干扰——消费者的处理速度不影响指标的采集精度。

## 本章小结

LLM 模块承担了 AI 语音助手中最复杂的接口适配工作。`LLM` 基类和 `LLMStream` 定义了统一的流式对话接口；`RealtimeModel` 和 `RealtimeSession` 为直接处理音频的新一代模型提供了独立的抽象；`_provider_format/` 目录中的格式转换器消除了 OpenAI、Anthropic、Google 等供应商之间的消息格式差异；`FallbackAdapter` 提供多供应商故障转移；推理层通过模型字符串解析和参数自动适配，让"一行代码切换模型"成为现实。这套设计的核心哲学是：让开发者面对一个统一、简洁的接口，而将供应商的碎片化隐藏在框架内部。
