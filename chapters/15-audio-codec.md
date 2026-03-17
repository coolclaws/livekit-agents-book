# 第 15 章：音频编解码与流控

> 在实时语音交互中，音频数据是一切的载体。从麦克风采集的原始声波，到 STT 引擎消费的语音帧，再到 TTS 合成的音频输出，每一步都涉及格式转换、采样率匹配和速率控制。LiveKit Agents 在框架层面将这些复杂的音频工程细节封装成了一组精心设计的工具链，让开发者可以专注于 AI 逻辑，而无需手动处理 PCM 缓冲区或重采样算法。本章将深入剖析框架中的音频处理全链路——从基础帧操作到编解码器，从流控 pacer 到背景音频混合。

## 音频帧：数据流的原子单位

在整个 LiveKit Agents 框架中，`rtc.AudioFrame` 是音频数据流转的基本单位。每一个 AudioFrame 对象都携带了完整的自描述元数据：PCM 采样数据（`data`）、采样率（`sample_rate`）、通道数（`num_channels`）和每通道采样数（`samples_per_channel`）。

为什么选择 PCM 作为内部传输格式？这是一个经过深思熟虑的设计决策。PCM（Pulse-Code Modulation，脉冲编码调制）是未经压缩的原始音频表示，具有三个关键优势：第一，它是无损的，不会在内部流转过程中引入任何质量损失；第二，它是通用的，几乎所有 AI 模型（STT、VAD、TTS）都直接消费 PCM 数据；第三，它便于处理，对 PCM 数据进行混音、音量调节、重采样等操作都可以用简单的数值运算完成，不需要先解码再编码。

框架采用 16 位有符号整数（int16）作为采样精度，每个采样占 2 字节。这在 `AudioByteStream` 的构造函数中可以看到明确的体现：

```python
# 文件：livekit/agents/utils/audio.py
self._bytes_per_sample = num_channels * ctypes.sizeof(ctypes.c_int16)
```

16 位精度提供了 96dB 的动态范围，对于语音场景完全足够，同时又不会像 32 位浮点那样占用过多的内存和带宽。

## AudioByteStream：帧尺寸归一化

实际应用中，音频数据的来源千差万别——TTS 引擎可能一次返回几毫秒的碎片，文件解码可能一次产出几秒的大块。如果不加处理地直接传递，下游组件将面临处理效率低下（碎片过多）或延迟过高（块过大）的问题。

`AudioByteStream`（定义于 `livekit/agents/utils/audio.py`）就是解决这个问题的核心工具。它是一个有状态的缓冲区，将不规则大小的音频字节流切分为固定大小的帧。其工作原理非常直观：内部维护一个 `bytearray` 缓冲区，每次调用 `push()` 方法时追加新数据；当缓冲区中的数据足够填满一个完整帧时，就切割出一个 `rtc.AudioFrame` 对象。

默认帧大小为采样率的十分之一，即 100 毫秒的音频数据。例如，对于 48kHz 单声道音频，每帧包含 4800 个采样，占 9600 字节。这个默认值在延迟和效率之间取得了良好的平衡。

当流结束时，`flush()` 方法会将缓冲区中残留的不完整帧也输出出去，确保不会丢失尾部数据。如果残留数据不是完整采样的整数倍（意味着数据已损坏），则打印警告并丢弃。

## 编解码器系统

TTS 服务商返回的音频数据通常不是裸 PCM，而是经过编码的格式——MP3、WAV、OGG/Opus、AAC、FLAC 等。框架的编解码器子系统（位于 `livekit/agents/utils/codecs/` 目录）负责将这些格式统一解码为 PCM AudioFrame。

### AudioStreamDecoder：流式解码器

`AudioStreamDecoder`（定义于 `livekit/agents/utils/codecs/decoder.py`）是编解码器系统的核心类。它是一个有状态的流式解码器——你不需要等待整个音频文件下载完成，可以逐块推送数据，解码器会实时产出 PCM 帧。

解码器内部采用了一个精巧的双路径设计：

**WAV 快速路径。** 对于 WAV 格式，解码器使用了一个完全在事件循环中运行的 `_WavInlineDecoder`，通过状态机逐步解析 RIFF 头、fmt chunk 和 data chunk。WAV 的 data 段本身就是 PCM 数据，因此"解码"过程极轻量——只需要跳过文件头，剩下的字节直接送入 AudioByteStream 即可。这种设计避免了为 WAV 文件启动额外的线程。

**通用解码路径。** 对于 MP3、AAC、OGG 等压缩格式，解码器通过 `StreamBuffer` 桥接异步和同步世界：异步代码通过 `push()` 方法向 StreamBuffer 写入数据，一个独立的线程池线程使用 PyAV（FFmpeg 的 Python 封装）从 StreamBuffer 中读取并解码。解码后的帧通过 `call_soon_threadsafe` 安全地发送回事件循环。

```python
# 文件：livekit/agents/utils/codecs/decoder.py
# 通用解码路径使用 ThreadPoolExecutor 在后台线程中运行 FFmpeg
self._executor = ThreadPoolExecutor(max_workers=1, thread_name_prefix="AudioDecoder")
```

为什么不把所有格式都走线程池？因为 WAV 解码几乎没有计算开销，额外的线程切换和同步反而是不必要的负担。而压缩格式的解码涉及大量 CPU 运算，放在后台线程避免阻塞事件循环是正确的做法。

### MIME 类型映射

`_mime_to_av_format()` 函数维护了一张 MIME 类型到 PyAV 容器格式的映射表，支持 MP3、AAC、FLAC、WAV、Opus/OGG、WebM 和 MP4 等常见格式。TTS 插件返回音频时通常会附带 MIME 类型信息，解码器据此选择正确的解码策略。

## 采样率与重采样

不同的 AI 服务商使用不同的采样率：Deepgram STT 通常工作在 16kHz，某些电话场景使用 8kHz，TTS 引擎可能输出 24kHz 或 44.1kHz 的音频，而 WebRTC 传输层统一使用 48kHz。框架必须在这些采样率之间进行自动转换。

重采样由 `rtc.AudioResampler` 完成，这是 LiveKit Rust SDK 提供的高性能本地实现。在整个框架中，有多处使用了重采样器：

**编解码器层。** `_WavInlineDecoder` 在检测到 WAV 文件的采样率与目标采样率不匹配时，会创建一个 `rtc.AudioResampler` 进行实时转换。通用解码路径则使用 PyAV 内置的 `av.AudioResampler`，在解码的同时完成重采样。

**音频转发层。** `generation.py` 中的 `_audio_forwarding_task` 函数在将 TTS 输出转发到音频输出设备时，会检查帧的采样率是否与输出设备的采样率匹配。如果不匹配，它会惰性创建一个 `rtc.AudioResampler`：

```python
# 文件：livekit/agents/voice/generation.py
if (
    not out.first_frame_fut.done()
    and audio_output.sample_rate is not None
    and frame.sample_rate != audio_output.sample_rate
    and resampler is None
):
    resampler = rtc.AudioResampler(
        input_rate=frame.sample_rate,
        output_rate=audio_output.sample_rate,
        num_channels=frame.num_channels,
    )
```

这种惰性初始化的设计很巧妙——只在真正需要重采样时才创建重采样器实例，避免了不必要的资源分配。

## 流控：SentenceStreamPacer

在语音管道中，LLM 生成文本的速度和 TTS 消费文本的速度之间存在天然的不匹配。LLM 可能在几秒内吐出大段文本，而 TTS 需要逐句合成并播放，每句话的播放可能需要数秒。如果不加控制地将 LLM 输出全部推给 TTS，会导致两个问题：一是浪费——如果用户在中途打断，已经发送给 TTS 但尚未播放的文本全部浪费；二是质量下降——TTS 在获得更多上下文时通常能产出更自然的语音。

`SentenceStreamPacer`（定义于 `livekit/agents/tts/stream_pacer.py`）正是为了解决这些问题而设计的。它的核心策略是：监控当前剩余的未播放音频时长，只在剩余音频低于阈值时才向 TTS 发送下一批文本。

```python
# 文件：livekit/agents/tts/stream_pacer.py
class SentenceStreamPacer:
    def __init__(self, *, min_remaining_audio: float = 5.0, max_text_length: int = 300):
```

默认的 `min_remaining_audio` 是 5 秒——当播放队列中的音频不足 5 秒时，pacer 才会放行下一批句子。`max_text_length` 限制了每次发送给 TTS 的最大文本长度为 300 字符。

内部实现中，pacer 维护一个句子缓冲区（`self._sentences`），通过两个异步任务协作：`_recv_task` 从上游的 SentenceStream 接收分好句的文本并存入缓冲区；`_send_task` 根据音频播放进度决定何时向下游释放句子。第一个句子总是立即发送（`first_sentence = True`），以最小化首字节延迟。

这个设计体现了一个重要的工程权衡：延迟 vs. 资源效率。发送得太快会浪费 TTS 配额（用户打断后未播放的音频全部浪费），发送得太慢会导致音频播完后出现静音间隙。5 秒的默认缓冲区在大多数场景下能很好地平衡这两个目标。

## generation.py：音频流转的调度中心

`livekit/agents/voice/generation.py` 是语音管道中音频流转的调度中心。它定义了三类关键的转发任务：

**LLM 推理转发（`perform_llm_inference`）。** 将 LLM 的流式输出拆分为文本通道和函数调用通道。文本通道（`text_ch`）将 LLM 生成的文本逐块传递给 TTS；函数调用通道（`function_ch`）将工具调用传递给执行器。同时记录 TTFT（Time to First Token）等延迟指标。

**TTS 推理转发（`perform_tts_inference`）。** 将文本输入流式传递给 TTS 节点，并将产出的 AudioFrame 通过 `audio_ch` 输出。它还处理 `FlushSentinel`——当 LLM 在输出中插入刷新标记时，TTS 推理会结束当前段并开始新段，支持多段落的语音合成。

**音频输出转发（`perform_audio_forwarding`）。** 将 TTS 产出的 AudioFrame 转发到 `AudioOutput`（最终到达 WebRTC 轨道）。这里的关键职责包括：按需重采样、记录所有已发送的帧（用于被打断时的回溯），以及监听 `playback_started` 事件以记录首帧播放时间戳。

## 背景音频

`BackgroundAudioPlayer`（定义于 `livekit/agents/voice/background_audio.py`）为语音 Agent 增加了一个非常人性化的功能：在 Agent 思考或沉默时播放背景声音。没有这个功能，用户在等待 Agent 回复时只会听到死寂的静音，体验很差。

框架内置了多种背景音频剪辑：城市环境声（`city-ambience.ogg`）、森林环境声（`forest-ambience.ogg`）、办公室环境声（`office-ambience.ogg`）、嘈杂房间声（`crowded-room.ogg`）、键盘打字声（`keyboard-typing.ogg`）和等候音乐（`hold_music.ogg`）。

BackgroundAudioPlayer 支持两种声音类型：

**环境声（ambient_sound）。** 持续循环播放，为对话营造空间感。文件类型的声源会自动循环（通过 `_loop_audio_frames` 异步生成器不断重播同一文件）。

**思考声（thinking_sound）。** 仅在 Agent 进入 "thinking" 状态时播放，Agent 开始回复后自动停止。这通过监听 `agent_state_changed` 事件实现。

```python
# 文件：livekit/agents/voice/background_audio.py
def _agent_state_changed(self, ev: AgentStateChangedEvent) -> None:
    if ev.new_state == "thinking":
        self._thinking_handle = self.play(self._thinking_sound)
    elif self._thinking_handle:
        self._thinking_handle.stop()
```

底层实现使用了 `rtc.AudioMixer` 将多路音频混合到一条独立的 WebRTC 音频轨道上发布。混音器的 blocksize 设为 4800 采样（48kHz 下为 100ms），队列缓冲设为 400ms——故意保持较小，以确保停止播放后声音能在 400ms 内消失，不会有明显的尾巴。

音量控制通过 NumPy 实现：将 int16 PCM 数据转换为 float32，乘以对数音量系数，再裁剪回 int16 范围。使用对数缩放（`10 ** (np.log10(volume))`）是因为人耳对响度的感知是对数的。

## 完整的音频处理链

现在让我们将所有模块串联起来，看看一个完整的语音交互中音频数据是如何流转的：

```
用户麦克风 → [WebRTC/Opus 解码] → PCM 48kHz
    → [RoomIO 输入] → [重采样至 16kHz] → VAD/STT
    → [文本] → LLM → [文本] → SentenceStreamPacer → TTS
    → [PCM 24kHz] → [重采样至 48kHz] → [AudioOutput]
    → [WebRTC/Opus 编码] → 用户扬声器
```

WebRTC 传输层使用 Opus 编解码器进行音频压缩。Opus 是 WebRTC 标准指定的音频编解码器，工作在 48kHz 采样率，支持从 6kbps 到 510kbps 的比特率范围，在语音和音乐场景下都有优秀的表现。但在框架内部，所有 AI 处理组件之间传递的都是 PCM 数据——Opus 的编码和解码完全由 WebRTC 层透明处理。

这种"外层压缩传输，内层无损处理"的分层架构，既保证了网络传输的效率，又为 AI 组件提供了最高质量的音频数据。

## 本章小结

本章深入分析了 LiveKit Agents 的音频处理全链路。`rtc.AudioFrame` 作为统一的数据载体，以 16 位 PCM 格式在各组件间流转。`AudioByteStream` 将不规则的音频数据归一化为固定大小的帧。编解码器子系统通过双路径设计（WAV 快速路径和通用 FFmpeg 路径）将多种格式统一解码为 PCM。采样率转换由 `rtc.AudioResampler` 在需要时自动完成。`SentenceStreamPacer` 通过监控播放进度实现了 TTS 的智能流控。`BackgroundAudioPlayer` 则通过混音器为对话增添了环境声和思考声。这些模块共同构成了一个高效的音频处理链，让开发者可以将注意力集中在 AI 逻辑上，而非底层的音频工程细节。
