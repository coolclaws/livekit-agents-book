# 第 11 章：STT 语音识别

> 语音识别是 AI 语音交互链条的第一环——它将用户的声波转化为机器可理解的文字。然而，实时语音识别远比"调用一个 API"复杂得多：音频是持续流入的，识别结果需要逐步返回，不同供应商的能力参差不齐，网络故障随时可能发生。LiveKit Agents 的 STT 模块正是为应对这些挑战而设计，它通过一套精心抽象的接口，让开发者以统一的方式使用 Deepgram、Google、AssemblyAI 等完全不同的语音识别服务。

## STT 抽象基类

STT 模块的核心设计位于 `livekit-agents/livekit/agents/stt/stt.py`。这个文件定义了整个语音识别子系统的骨架——`STT` 抽象基类和 `RecognizeStream` 流式接口。

`STT` 类继承自 `ABC`（抽象基类）和 `rtc.EventEmitter`，这个双重继承揭示了它的两个核心角色：定义接口契约，以及作为事件系统的参与者。构造函数接受一个 `STTCapabilities` 对象，声明该实例支持哪些能力：

```python
@dataclass
class STTCapabilities:
    streaming: bool
    interim_results: bool
    diarization: bool = False
    aligned_transcript: Literal["word", "chunk", False] = False
    offline_recognize: bool = True
```

为什么要显式声明能力？因为不同供应商的差异巨大。Deepgram 天然支持流式识别和中间结果，而某些供应商只能做批量识别。框架需要在运行时知道这些差异，才能正确地选择适配策略——例如，当 `streaming` 为 `False` 时，框架会自动用 `StreamAdapter` 包装这个 STT 实例。

### 批量识别与流式识别

`STT` 基类提供了两种识别模式。批量模式通过 `recognize()` 方法实现，接受一个 `AudioBuffer`（已缓存的完整音频段），返回单个 `SpeechEvent`。流式模式通过 `stream()` 方法实现，返回一个 `RecognizeStream` 实例。

批量识别的实现值得细看。`recognize()` 方法内置了重试逻辑——它根据 `conn_options.max_retry` 控制重试次数，使用指数退避策略间隔重试。每次成功识别后，它会计算推理耗时并发射 `metrics_collected` 事件。这种设计意味着调用者无需自己处理网络故障和性能监控，基类已经统一处理了。

```python
async def recognize(self, buffer: AudioBuffer, *, language=..., conn_options=...) -> SpeechEvent:
    for i in range(conn_options.max_retry + 1):
        try:
            start_time = time.perf_counter()
            event = await self._recognize_impl(buffer, language=language, conn_options=conn_options)
            # ... 发射指标事件 ...
            return event
        except APIError as e:
            # ... 重试逻辑 ...
```

子类只需实现 `_recognize_impl()` 这个抽象方法，专注于与供应商 API 的交互，而不必关心重试和指标收集。

## SpeechEvent 事件体系

STT 的识别结果以 `SpeechEvent` 的形式传递，其 `type` 字段使用 `SpeechEventType` 枚举来区分不同类型的事件。这套事件体系的设计深思熟虑，它覆盖了实时语音识别的完整生命周期：

- `START_OF_SPEECH`：检测到用户开始说话。如果 STT 供应商不支持此事件，框架会在收到第一个中间结果时自动发射。
- `INTERIM_TRANSCRIPT`：流式中间结果，文字会随着用户继续说话而不断更新。这对实时字幕显示至关重要。
- `PREFLIGHT_TRANSCRIPT`：一种介于中间结果和最终结果之间的状态——框架已经"足够确信"这段文字不会大幅变化，可以开始预生成 LLM 回复，但技术上仍可能被修正。
- `FINAL_TRANSCRIPT`：最终结果，不会再变化。这是触发 LLM 生成回复的标准信号。
- `END_OF_SPEECH`：检测到用户停止说话。
- `RECOGNITION_USAGE`：使用量指标事件，报告已处理的音频时长。

为什么需要 `PREFLIGHT_TRANSCRIPT` 这个看似多余的中间状态？这是一个延迟优化设计。在传统流程中，必须等到 `FINAL_TRANSCRIPT` 才能开始 LLM 推理，但 `PREFLIGHT_TRANSCRIPT` 让框架可以提前开始"预热"LLM——如果最终结果与预飞结果一致，就节省了等待时间；如果不一致，则丢弃预生成的内容重新开始。

每个 `SpeechEvent` 包含一个 `alternatives` 列表，每个元素是一个 `SpeechData` 对象，包含识别文本、置信度、语言代码、起止时间、词级时间戳（`words`）和说话人 ID（`speaker_id`）等信息。

## RecognizeStream 流式识别

`RecognizeStream` 是流式识别的核心抽象，定义在同一个文件中。它实现了 `AsyncIterator[SpeechEvent]` 协议，使得消费端可以用简洁的 `async for` 循环来接收事件。

流式识别的数据流是双向的。输入端通过 `push_frame()` 推送音频帧，`flush()` 标记当前段的结束，`end_input()` 标记整个输入的结束。输出端是异步迭代器产出的 `SpeechEvent` 序列。

内部实现上，`RecognizeStream` 使用了两个 `aio.Chan` 通道：`_input_ch` 接收音频帧，`_event_ch` 发送识别事件。一个后台任务（`_main_task`）运行子类实现的 `_run()` 方法，负责实际的识别逻辑。

一个精巧的细节是自动重采样。如果子类通过 `sample_rate` 参数声明了期望的采样率，而推入的音频帧采样率不匹配，`RecognizeStream` 会自动创建 `rtc.AudioResampler` 进行转换：

```python
def push_frame(self, frame: rtc.AudioFrame) -> None:
    if self._needed_sr and self._needed_sr != frame.sample_rate:
        if not self._resampler:
            self._resampler = rtc.AudioResampler(frame.sample_rate, self._needed_sr, ...)
```

这免除了每个插件实现者自己处理采样率转换的负担。

## 适配器模式

STT 模块最有价值的设计之一是它的三个适配器类，它们解决了现实世界中不同供应商能力不一致的问题。

### StreamAdapter

`StreamAdapter`（`stt/stream_adapter.py`）解决的问题是：有些 STT 供应商只支持批量识别，不支持流式识别，但框架的语音管道需要统一的流式接口。

它的解决方案优雅而实用：内部持有一个 VAD（语音活动检测）实例和一个非流式 STT 实例。VAD 负责从连续音频流中切分出有声段，每当 `END_OF_SPEECH` 事件触发时，将缓存的音频帧合并后传给 STT 的 `recognize()` 方法。这样，一个只支持批量识别的 STT 被包装成了流式接口。

```python
async def _recognize() -> None:
    async for event in vad_stream:
        if event.type == VADEventType.END_OF_SPEECH:
            merged_frames = utils.merge_frames(event.frames)
            t_event = await self._wrapped_stt.recognize(buffer=merged_frames, ...)
```

### FallbackAdapter

`FallbackAdapter`（`stt/fallback_adapter.py`）是生产环境的关键组件。它接受一个 STT 实例列表，按优先级顺序尝试——如果第一个失败，自动切换到第二个，以此类推。

更精妙的是它的恢复机制。当某个 STT 被标记为不可用后，`FallbackAdapter` 会在后台创建一个恢复任务，用当前音频数据尝试这个 STT。一旦恢复成功，就将其重新标记为可用，并发射 `stt_availability_changed` 事件。这意味着临时故障不会永久排除一个 STT——系统会自动愈合。

### MultiSpeakerAdapter

`MultiSpeakerAdapter`（`stt/multi_speaker_adapter.py`）处理多说话人场景。它要求底层 STT 支持说话人分离（diarization），通过音频 RMS 能量分析识别主说话人。当检测到说话人切换时（新说话人的 RMS 显著高于当前主说话人），它会更新主说话人标识。

这个设计的关键决策是使用 RMS 能量而非复杂的说话人嵌入模型。RMS 计算极其廉价，可以实时运行，而说话人嵌入模型的延迟对于实时场景是不可接受的。通过 `threshold_multiplier` 和 `decay_to_equal_time` 等参数，系统在灵敏度和稳定性之间取得了平衡。

## 推理层与模型解析

`inference/stt.py` 实现了 LiveKit 云推理层的 STT 封装。它允许开发者使用 `"deepgram/nova-3"` 或 `"assemblyai/universal-streaming"` 这样的字符串标识符来指定模型，框架自动解析供应商和模型名称，建立到 LiveKit Agent Gateway 的 WebSocket 连接。

连接建立后，音频帧被 Base64 编码后通过 WebSocket 发送，识别结果以 JSON 消息返回。这种设计的优势是统一了所有供应商的接入方式——开发者不需要为每个供应商单独配置 API Key 和端点，只需要 LiveKit 的凭证即可。

推理层还支持 fallback 配置，可以在 WebSocket 会话创建时指定备选模型列表，让服务端在主模型不可用时自动切换。

## 为什么使用异步可迭代

整个 STT 模块大量使用 `AsyncIterable` 和 `AsyncIterator`。这个选择绝非偶然——它是流式音频处理的最佳抽象。

音频数据天然是无界的流。用户什么时候说完话、说多长时间，都是未知的。异步可迭代允许消费者按需拉取数据（pull-based），而不是被数据推着走（push-based）。当下游处理变慢时，上游自然暂停，形成天然的背压（backpressure）机制。

同时，异步可迭代与 Python 的 `async for` 语法完美配合，让管道的组装代码读起来像同步代码一样直观，却享有异步的全部性能优势。

## 本章小结

STT 模块的设计体现了 LiveKit Agents 的核心哲学：通过精心的抽象隔离复杂性。`STT` 基类和 `RecognizeStream` 定义了统一的接口契约；`SpeechEventType` 枚举覆盖了实时语音识别的完整生命周期；三个适配器（`StreamAdapter`、`FallbackAdapter`、`MultiSpeakerAdapter`）优雅地解决了供应商能力差异、高可用和多说话人等现实问题；推理层通过模型字符串解析实现了"一行代码切换供应商"的开发体验。这套设计让框架能够在保持接口简洁的同时，适应生产环境的严苛要求。
