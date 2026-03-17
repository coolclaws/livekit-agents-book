# 第 12 章：TTS 语音合成

> 如果说 STT 是 AI 语音交互的"耳朵"，那么 TTS 就是它的"嘴巴"。语音合成的挑战不仅在于让机器说出自然的语音，更在于如何在流式场景下协调文本生成与音频合成的节奏——LLM 逐字吐出文本，TTS 需要在文本完整之前就开始合成音频，而合成出的音频又不能太快也不能太慢地推给用户。LiveKit Agents 的 TTS 模块通过一套精密的流式架构解决了这些问题。

## TTS 抽象基类

TTS 的核心抽象定义在 `livekit-agents/livekit/agents/tts/tts.py` 中。与 STT 模块类似，`TTS` 类继承自 `ABC` 和 `rtc.EventEmitter`，但它多了两个构造参数：`sample_rate` 和 `num_channels`。

```python
class TTS(ABC, rtc.EventEmitter[...], Generic[TEvent]):
    def __init__(self, *, capabilities: TTSCapabilities, sample_rate: int, num_channels: int):
```

为什么 TTS 需要声明采样率而 STT 不需要？因为数据流方向相反。STT 接收外部音频，采样率由输入决定；TTS 产出音频，下游（WebRTC 房间）需要知道音频的格式才能正确播放。这是一个看似微小但影响全局的设计决策——它让 `FallbackAdapter` 能够在不同采样率的 TTS 之间自动重采样。

`TTSCapabilities` 数据类声明了两个关键能力：

```python
@dataclass
class TTSCapabilities:
    streaming: bool
    aligned_transcript: bool = False
```

`streaming` 标识是否支持 WebSocket 流式合成，`aligned_transcript` 标识是否能返回词级时间戳。词级时间戳对于实现同步字幕至关重要——前端需要知道每个词在音频中的精确位置，才能做到文字与语音的逐词同步。

## 双轨合成接口

TTS 基类提供了两个合成入口：`synthesize()` 和 `stream()`。

`synthesize(text)` 接受一段完整文本，返回一个 `ChunkedStream` 对象。即使是"非流式"合成，返回类型仍然是异步可迭代的——因为即使 API 是一次性返回完整音频，音频也会被切成固定大小的帧逐个产出。这种统一的流式接口让下游消费者无需区分数据来源。

`stream()` 返回一个 `SynthesizeStream` 对象，支持逐块推入文本并实时获取音频。这是与 LLM 流式输出配合的关键——LLM 每产出一个 token，就推入 TTS 的流中，TTS 在积累到足够上下文后开始合成。

一个巧妙的辅助方法 `_synthesize_with_stream()` 解决了一类特殊情况：某些 TTS 供应商只支持流式 API（如 WebSocket），不提供单次合成端点。这个方法创建一个流式会话，将完整文本一次性推入，然后等待结果——用流式 API 模拟了非流式行为。

## SynthesizedAudio 与 AudioEmitter

`SynthesizedAudio` 数据类是 TTS 输出的基本单元：

```python
@dataclass
class SynthesizedAudio:
    frame: rtc.AudioFrame
    request_id: str
    is_final: bool = False
    segment_id: str = ""
    delta_text: str = ""
```

`is_final` 标记当前段的最后一帧，`segment_id` 区分不同的合成段（在流式模式下，每次 flush 产生一个新段）。

`AudioEmitter` 是 TTS 模块中最复杂的组件，它负责将插件产出的原始音频数据转化为标准化的 `SynthesizedAudio` 帧序列。它处理了多个关键问题：

**编解码。** TTS 供应商返回的音频格式各异——有的返回原始 PCM，有的返回 MP3 或 Opus。`AudioEmitter` 通过 `mime_type` 参数判断格式，对非 PCM 格式使用 `AudioStreamDecoder` 进行实时解码。

**帧切分。** 不同供应商返回的音频块大小不一致。`AudioEmitter` 使用 `AudioByteStream` 将输入数据重新切分为固定大小的帧（默认 200ms），确保下游收到均匀的音频块。

**段管理。** 在流式模式下，一次 TTS 会话可能包含多个段。`AudioEmitter` 通过 `start_segment()` / `end_segment()` 管理段的生命周期，确保每个段的最后一帧正确标记 `is_final=True`。

**延迟感知 flush。** 一个特别精巧的设计是"延迟感知"：`AudioEmitter` 跟踪已发送音频的总时长和实际经过的时间，如果音频生成速度慢于实时（即音频即将播完但新音频还没到），它会主动触发 flush，让已缓存的帧尽快送出，避免播放端出现断续。

## StreamAdapter

`StreamAdapter`（`tts/stream_adapter.py`）将非流式 TTS 包装为流式接口。它的策略与 STT 的 `StreamAdapter` 不同——STT 使用 VAD 切分音频，TTS 使用句子分词器切分文本。

内部流程是：接收 LLM 逐字推入的文本 → 通过 `SentenceTokenizer` 分句 → 每积累一个完整句子就调用底层 TTS 的 `synthesize()` → 将音频帧逐个推出。

```python
async def _synthesize() -> None:
    async for ev in sent_stream:
        if not (text := ev.token.strip()):
            continue
        async with self._tts._wrapped_tts.synthesize(text, ...) as tts_stream:
            async for audio in tts_stream:
                output_emitter.push(audio.frame.data.tobytes())
            output_emitter.flush()
```

分句的粒度是一个关键权衡。句子太短（如单个词），TTS 缺乏上下文，韵律不自然；句子太长，用户等待时间增加。默认的 `SentenceTokenizer` 按标点分句，在大多数场景下取得了合理的平衡。

## SentenceStreamPacer

`SentenceStreamPacer`（`tts/stream_pacer.py`）是一个控制文本发送节奏的组件，它解决了一个微妙但重要的问题：LLM 通常生成文本的速度远快于 TTS 合成音频的速度。如果不加控制，所有文本会一股脑涌入 TTS，造成两个问题：

1. **浪费。** 如果用户中途打断 Agent，已经发送给 TTS 但尚未播放的文本全部浪费了。
2. **质量。** 某些 TTS 供应商在接收大量文本时表现不稳定。

`SentenceStreamPacer` 的策略是：发送第一句后暂停，监控已播放音频的剩余时长。只有当剩余音频低于阈值（默认 5 秒）时，才发送下一批文本。它通过 `min_remaining_audio` 和 `max_text_length` 两个参数控制行为。

```python
if first_sentence or (generation_stopped and remaining_audio <= self._options.min_remaining_audio):
    batch = []
    while self._sentences:
        batch.append(self._sentences.pop(0))
        if first_sentence or sum(len(s) for s in batch) >= self._options.max_text_length:
            break
```

这种"刚好够用"的发送策略在响应速度和资源效率之间取得了精妙的平衡。

## FallbackAdapter

TTS 的 `FallbackAdapter`（`tts/fallback_adapter.py`）与 STT 版本的设计理念一致，但多了一个独特的复杂性：采样率兼容。不同 TTS 供应商的输出采样率可能不同（Cartesia 使用 44100Hz，Deepgram 使用 24000Hz），`FallbackAdapter` 在初始化时检测这种差异，并在需要时自动创建 `rtc.AudioResampler`。

```python
for t in tts:
    needs_resampling = sample_rate != t.sample_rate
    if needs_resampling:
        logger.info(f"resampling {t.label} from {t.sample_rate}Hz to {sample_rate}Hz")
```

流式模式下的 fallback 还有一个额外挑战：如果主 TTS 在合成到一半时失败了怎么办？`FallbackAdapter` 的策略是检查 `pushed_duration`——如果已经有音频被推出了，就跳过 fallback，因为切换到另一个 TTS 重新合成会导致内容重复。这是一个务实的工程决策：宁可中断，不可重复。

## 合成流水线全貌

从 LLM 输出到用户耳中，完整的流水线是：

```
LLM text chunks → SentenceTokenizer → TTS synthesize/stream → AudioEmitter → AudioOutput → WebRTC Room
```

每一步都是异步流式的。LLM 输出一个 token，`SentenceTokenizer` 缓存并在句子完成时释放，TTS 接收句子并开始合成，`AudioEmitter` 将音频切帧并推出，`AudioOutput` 将帧送入 WebRTC 的 `AudioSource`，最终通过网络到达用户。

这条流水线的端到端延迟取决于最慢的环节。在实践中，TTS 的"首字节时间"（Time to First Byte, TTFB）通常是瓶颈——它是从 TTS 收到文本到返回第一个音频帧的时间。框架通过 `TTSMetrics` 精确追踪这个指标：

```python
async def _metrics_monitor_task(self, event_aiter):
    start_time = time.perf_counter()
    ttfb = -1.0
    async for ev in event_aiter:
        if ttfb == -1.0:
            ttfb = time.perf_counter() - start_time
        audio_duration += ev.frame.duration
```

## 推理层封装

`inference/tts.py` 实现了 LiveKit 云推理层的 TTS 封装。与 STT 类似，它使用 `"cartesia/sonic-3"` 或 `"elevenlabs/eleven_flash_v2_5"` 这样的模型字符串来指定供应商和模型。

推理层使用 WebSocket 连接池（`ConnectionPool`），通过 `session.create` 消息初始化会话，然后在同一连接上发送文本并接收 Base64 编码的音频。连接池的 `max_session_duration=300` 意味着每个 WebSocket 连接最多存活 5 分钟后会被回收并创建新连接，避免长连接的潜在问题。

## 本章小结

TTS 模块的架构设计紧紧围绕一个核心命题：如何在"文字还没写完"的时候就开始"说话"。`TTS` 基类和 `TTSCapabilities` 定义了统一的合成接口；`ChunkedStream` 和 `SynthesizeStream` 分别对应非流式和流式两种合成模式；`AudioEmitter` 解决了编解码、帧切分和段管理等底层复杂性；`StreamAdapter` 将非流式 TTS 包装为流式接口；`SentenceStreamPacer` 控制文本节奏以减少浪费；`FallbackAdapter` 提供生产级的高可用保障。整个模块是一部精密的流式机器，每个齿轮都围绕"最低延迟、最高可靠性"的目标运转。
