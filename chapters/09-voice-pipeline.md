# 第 9 章：语音处理流水线

> 如果说 AgentServer 是框架的"大脑"，那么语音处理流水线就是它的"神经系统"——数据在这里被感知、理解、思考、表达。一段用户语音从麦克风采集，经过 VAD 检测、STT 转录、LLM 推理、TTS 合成，最终以 Agent 的声音回响在用户耳边。这条链路上每多一毫秒的延迟，对话的自然度就下降一分。本章将深入分析 `voice/generation.py` 和 `voice/agent_activity.py` 中流水线各阶段的实现，理解框架如何在保持代码清晰的同时将端到端延迟降到最低。

## 流水线全景

语音处理流水线的核心逻辑分布在两个文件中：`voice/generation.py` 负责各阶段的具体执行，`voice/agent_activity.py` 负责各阶段的编排协调。整条流水线可以概括为：

```
音频输入 → VAD → STT → LLM → 工具执行 → TTS → 音频输出
```

但这并不是一条简单的线性管道。在实际运行中，多个阶段可以并行推进——LLM 生成的第一个词可以立即送入 TTS，不需要等待整个句子生成完毕；TTS 合成的第一帧音频可以立即送入 WebRTC 轨道，不需要等待整个回复合成完毕。这种逐块流转的能力是框架低延迟的关键。

## generation.py 中的四个核心函数

`voice/generation.py`（位于 `livekit-agents/livekit/agents/voice/generation.py`）定义了流水线各阶段的执行逻辑。每个阶段都遵循相同的模式：创建一个 asyncio Task 和一个数据容器，Task 在后台执行，数据容器收集结果。

### perform_llm_inference()：大模型推理

```python
def perform_llm_inference(
    *,
    node: io.LLMNode,
    chat_ctx: ChatContext,
    tool_ctx: ToolContext,
    model_settings: ModelSettings,
) -> tuple[asyncio.Task[bool], _LLMGenerationData]:
```

这个函数启动 LLM 推理并返回一个 Task 和一个 `_LLMGenerationData` 对象。`_LLMGenerationData` 包含两个核心的 `Chan`（异步通道）：`text_ch` 用于输出生成的文本片段，`function_ch` 用于输出函数调用请求。

实际的推理逻辑在 `_llm_inference_task()` 中（参见 `generation.py` 第 85-195 行）。它将 `io.LLMNode` 的输出（一个 `AsyncIterable[ChatChunk]`）分流到两个通道中：

```python
async for chunk in llm_node:
    if isinstance(chunk, ChatChunk):
        if chunk.delta.tool_calls:
            for tool in chunk.delta.tool_calls:
                function_ch.send_nowait(fnc_call)
        if chunk.delta.content:
            text_ch.send_nowait(chunk.delta.content)
```

这里有一个设计细节值得注意：`io.LLMNode` 可以返回三种类型——字符串（完整回复）、`AsyncIterable[str]`（流式文本）、或 `AsyncIterable[ChatChunk]`（流式结构化数据）。框架对这三种情况都做了处理，使得 LLM 节点的实现者可以根据底层模型的能力选择最合适的返回类型。

`_LLMGenerationData` 还记录了 `ttft`（Time To First Token）——从推理开始到第一个 token 到达的时间。这个指标对于衡量 LLM 的响应速度至关重要，框架将其嵌入到 OpenTelemetry 的 span 中用于可观测性。

### perform_tts_inference()：语音合成

```python
def perform_tts_inference(
    *,
    node: io.TTSNode,
    input: AsyncIterable[str | FlushSentinel],
    model_settings: ModelSettings,
    text_transforms: Sequence[TextTransforms] | None,
) -> tuple[asyncio.Task[bool], _TTSGenerationData]:
```

TTS 阶段接收一个字符串流作为输入——这个流直接来自 LLM 阶段的 `text_ch`。这种流式连接意味着 LLM 生成的每一个文本片段都会立即被送入 TTS，而不是等待整个回复生成完毕。

`_TTSGenerationData` 包含两个输出：`audio_ch` 输出音频帧，`timed_texts_fut` 输出带时间戳的文本。后者用于同步显示字幕——框架知道每个词在音频流中的精确时间位置，可以在播放到该位置时同步显示对应的文字。

TTS 推理任务中有一个 `FlushSentinel` 的概念（参见 `generation.py` 第 280-311 行）。当 LLM 的输出中包含 `FlushSentinel` 时，TTS 会将当前积累的文本片段作为一个独立的段落进行合成。这允许在一次 LLM 调用中产生多个独立的语音片段，而不是将所有文本拼接成一大段。

### perform_audio_forwarding()：音频输出

```python
def perform_audio_forwarding(
    *,
    audio_output: io.AudioOutput,
    tts_output: AsyncIterable[rtc.AudioFrame],
) -> tuple[asyncio.Task[None], _AudioOutput]:
```

音频转发是流水线的最后一环——将 TTS 合成的音频帧送入 WebRTC 轨道进行播放。这个阶段看似简单，实则包含了自动重采样的逻辑：

```python
if frame.sample_rate != audio_output.sample_rate and resampler is None:
    resampler = rtc.AudioResampler(
        input_rate=frame.sample_rate,
        output_rate=audio_output.sample_rate,
    )
```

不同的 TTS 服务商可能输出不同采样率的音频（16kHz、22kHz、24kHz、44.1kHz 等），但 WebRTC 轨道的采样率是固定的。框架在转发阶段自动处理采样率转换，使得上游组件不需要关心下游的采样率要求。

`_AudioOutput` 还包含一个 `first_frame_fut`，它在第一帧音频开始实际播放时被 resolve。这个时间点对于延迟测量非常重要——它代表的是用户实际听到 Agent 声音的时刻，而非音频帧到达缓冲区的时刻。

### perform_tool_executions()：工具调用

```python
def perform_tool_executions(
    *,
    session: AgentSession,
    speech_handle: SpeechHandle,
    tool_ctx: ToolContext,
    tool_choice: NotGivenOr[llm.ToolChoice],
    function_stream: AsyncIterable[llm.FunctionCall],
    ...
) -> tuple[asyncio.Task[None], _ToolOutput]:
```

当 LLM 的输出包含函数调用时，工具执行阶段负责实际调用这些函数并收集结果。`function_stream` 来自 LLM 阶段的 `function_ch`——同样是流式连接，LLM 生成函数调用请求后会立即传递到执行阶段。

工具执行有一个重要的特性：**迭代调用**。如果工具返回的结果需要 LLM 进一步处理（比如 LLM 需要根据查询结果生成最终回复），框架会自动触发下一轮 LLM 推理。这个过程最多迭代若干次，防止无限循环。

## SpeechHandle：语音轮次的生命周期

`SpeechHandle`（定义于 `livekit-agents/livekit/agents/voice/speech_handle.py`）代表一次 Agent 语音回复的完整生命周期。它是流水线各阶段的协调中枢。

```python
class SpeechHandle:
    SPEECH_PRIORITY_LOW = 0
    SPEECH_PRIORITY_NORMAL = 5
    SPEECH_PRIORITY_HIGH = 10
```

优先级系统允许框架在多个语音回复排队时决定播放顺序。比如，一个由用户语音触发的常规回复使用 `NORMAL` 优先级，而一个系统通知（如"您的账户余额不足"）可以使用 `HIGH` 优先级来插队。

`SpeechHandle` 内部维护了三个关键的 Future：

- `_interrupt_fut`：当用户打断 Agent 说话时被 resolve。
- `_done_fut`：当整个回复（包括音频播放和工具调用）完成时被 resolve。
- `_scheduled_fut`：当回复被调度器选中开始播放时被 resolve。

这种基于 Future 的状态管理使得外部代码可以异步等待特定的生命周期事件，而不需要轮询。

## AgentActivity：编排引擎

`AgentActivity`（定义于 `livekit-agents/livekit/agents/voice/agent_activity.py`）实现了 `RecognitionHooks` 协议，是音频识别事件和流水线执行之间的桥梁。

### 事件驱动的推理触发

`AgentActivity` 监听来自 `AudioRecognition` 的事件，在适当的时机触发 LLM 推理。核心流程是：

1. **`on_start_of_speech()`**：VAD 检测到用户开始说话。如果此时 Agent 正在说话且允许中断，则取消 Agent 的当前语音。
2. **`on_interim_transcript()`** 和 **`on_final_transcript()`**：STT 产生的中间和最终转录。用于更新对话上下文。
3. **`on_end_of_turn()`**：轮次检测判定用户已结束发言。此时启动完整的流水线：LLM 推理 → 工具执行 → TTS 合成 → 音频输出。
4. **`on_preemptive_generation()`**：预生成机制触发——在用户还在说话时就开始准备回复。

### 语音调度队列

`AgentActivity` 维护了一个基于堆（heap）的优先级队列来管理多个待播放的语音回复：

```python
self._speech_q: list[tuple[int, float, SpeechHandle]] = []
```

每个元素是一个三元组：`(-priority, timestamp, speech_handle)`。使用负优先级是因为 Python 的 `heapq` 是最小堆——优先级越高，负值越小，排在堆顶。当优先级相同时，按时间戳排序，先创建的先播放。

调度任务 `_scheduling_atask` 持续运行，从队列中取出优先级最高的语音回复进行播放，当前回复完成后再取下一个。

## 预生成机制

预生成（Preemptive Generation）是框架中最精妙的延迟优化之一。它的核心思路是：**不要等用户说完才开始思考回复，而是在用户还在说话的过程中就开始准备**。

当 STT 产生 `FINAL_TRANSCRIPT`（确定性的部分转录）时，框架会评估当前的对话上下文并启动一次"投机性"的 LLM 推理。如果用户随后说的内容与预生成时的上下文一致，这次推理的结果可以直接使用，从而将感知延迟降低到接近零。

```python
@dataclass
class _PreemptiveGeneration:
    speech_handle: SpeechHandle
    user_message: llm.ChatMessage
    info: _PreemptiveGenerationInfo
    chat_ctx: llm.ChatContext
    tools: list[llm.Tool | llm.Toolset]
    tool_choice: llm.ToolChoice | None
    created_at: float
```

`_PreemptiveGenerationInfo` 包含了触发预生成时的转录文本和置信度。当轮次最终确定时，`AgentActivity` 会比较预生成时的转录和最终转录：如果一致，直接使用预生成的结果；如果不一致（用户在后续修改了表述），则丢弃预生成结果，启动新的推理。

这种投机执行（speculative execution）在计算机体系结构中有着悠久的历史——CPU 的分支预测就是同样的思路。代价是偶尔浪费一次 LLM 调用，收益是显著降低了大多数场景下的响应延迟。

## 异步生成器：流水线的连接器

理解了各阶段的实现后，让我们退一步看它们是如何连接在一起的。答案是 Python 的 `AsyncIterable` 和 `Chan`（异步通道）。

框架中的 `aio.Chan` 是一个自定义的异步通道实现（位于 `livekit-agents/livekit/agents/utils/aio/channel.py`），类似于 Go 语言中的 channel。生产者通过 `send_nowait()` 发送数据，消费者通过 `async for` 循环接收数据。通道被关闭后，消费者的循环自然结束。

流水线的连接方式是：

```
LLM Task → text_ch(Chan) → TTS Task → audio_ch(Chan) → Audio Forwarding Task
         → function_ch(Chan) → Tool Execution Task
```

每个阶段作为独立的 asyncio Task 运行，通过 Chan 传递数据。这种设计有三个重要优势：

**内存高效**。数据逐块流转，任何时刻内存中只保留少量数据。一段 30 秒的语音回复不需要在内存中缓冲完整的音频数据。

**自然的背压支持**。如果下游处理速度慢于上游生产速度（比如 TTS 合成很快但网络发送很慢），`send_nowait()` 会将数据缓冲在 Chan 内部。当 Chan 的消费者重新 ready 时，数据才会继续流转。这避免了内存无限增长的风险。

**可组合性**。每个阶段只关心自己的输入和输出接口（`AsyncIterable`），不需要知道上下游是谁。你可以在 LLM 和 TTS 之间插入一个文本后处理阶段，或者在 TTS 和音频输出之间插入一个音效叠加阶段，只要它们遵循相同的流式接口。

## 工具调用的迭代循环

当 LLM 的回复中包含函数调用时，流水线进入一个特殊的迭代模式。完整的流程是：

1. LLM 推理产生函数调用请求（通过 `function_ch`）。
2. `perform_tool_executions()` 执行这些函数，收集返回值。
3. 函数返回值被追加到对话上下文中。
4. 启动新一轮 LLM 推理，让模型看到函数的返回值并生成最终回复。
5. 如果新一轮推理又产生了函数调用，重复步骤 2-4。

这个迭代循环是有上限的，防止 LLM 陷入"调用函数 → 再调用函数 → 再调用函数"的无限循环。每次迭代都会创建新的 `SpeechHandle.num_steps`，`AgentActivity` 通过跟踪步骤数来确保不超过限制。

在迭代期间，TTS 和音频输出可能已经在播放上一轮的文本回复。如果新一轮 LLM 推理产生了新的文本，它会被追加到 TTS 的输入流中，实现无缝衔接。这种"边执行工具边说话"的能力极大地提升了对话的流畅度——用户不会在 Agent 查询数据库时听到长时间的沉默。

## 错误处理与韧性

流水线的每个阶段都可能失败——LLM 服务可能超时、TTS 服务可能返回错误、工具函数可能抛出异常。框架在多个层面做了韧性设计。

在 Task 级别，每个阶段的 Task 都使用了 `@utils.log_exceptions` 装饰器。未捕获的异常会被记录到日志中，而不是静默丢失。当 Task 完成（无论成功或失败）时，关联的 Chan 会被关闭，下游阶段会感知到上游的结束并优雅退出。

```python
llm_task.add_done_callback(lambda _: text_ch.close())
llm_task.add_done_callback(lambda _: function_ch.close())
```

在 `SpeechHandle` 级别，如果流水线中的某个阶段失败，`_done_fut` 会被设置为异常状态，`AgentActivity` 会捕获这个异常并发出 `ErrorEvent`，然后继续处理下一个语音回复。一次失败的回复不会导致整个 Agent 会话崩溃。

## 本章小结

语音处理流水线是 LiveKit Agents 框架中技术密度最高的部分。`generation.py` 中的四个核心函数——`perform_llm_inference()`、`perform_tts_inference()`、`perform_audio_forwarding()`、`perform_tool_executions()`——各自独立为 asyncio Task，通过 `Chan` 异步通道以流式方式连接。这种设计实现了三个关键目标：极低的端到端延迟（各阶段并行流转）、高效的内存使用（逐块传递而非整体缓冲）、良好的可组合性（每个阶段只依赖流式接口）。预生成机制则将延迟优化推到了极致——在用户还没说完的时候，Agent 就已经开始准备回答了。
