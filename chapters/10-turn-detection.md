# 第 10 章：轮次检测与中断处理

> 人类对话中最微妙的部分不是说了什么，而是什么时候该停下来听。一个好的对话者能够从语音的停顿、语调的变化、语义的完整性中判断对方是否说完了。对于语音 Agent 来说，这个判断——被称为"轮次检测"（Turn Detection）——是决定对话体验自然度的关键因素。判断过早，Agent 会打断用户的思路；判断过晚，用户会觉得 Agent 反应迟钝。本章深入分析 `voice/audio_recognition.py` 中的轮次检测机制，以及框架如何处理对话中的中断和误中断。

## TurnDetectionMode：四种模式加一种自定义

轮次检测模式定义于 `livekit-agents/livekit/agents/voice/audio_recognition.py` 第 72 行：

```python
TurnDetectionMode = Literal["stt", "vad", "realtime_llm", "manual"] | _TurnDetector
```

这个类型定义揭示了框架提供的五种轮次检测策略。让我们逐一分析每种模式的机制和适用场景。

### "vad" 模式：基于静音的快速检测

VAD（Voice Activity Detection）模式是最直觉的策略——当检测到用户停止说话（一段时间的静音）时，判定轮次结束。

这种模式的优势在于速度。VAD 模型（如 Silero）在本地运行，推理延迟只有几毫秒。一旦检测到 `END_OF_SPEECH` 事件，框架几乎可以立即触发 LLM 推理。

但速度带来了一个代价：**VAD 无法区分思考停顿和真正的轮次结束**。当用户说"我想要……呃……那个蓝色的"时，"呃"之前和之后的停顿对 VAD 来说是一样的。如果 endpointing 延迟设得太短，Agent 会在用户说"我想要"后就急忙回复；设得太长，又会在用户真正说完后多等几秒，感觉迟钝。

框架通过 `min_endpointing_delay` 和 `max_endpointing_delay` 两个参数来平衡这个问题。最小延迟保证了不会过于激进地判定轮次结束，最大延迟保证了不会让用户等待太久。

### "stt" 模式：基于语义的准确检测

STT 模式利用语音识别引擎的 `FINAL_TRANSCRIPT` 事件作为轮次结束的信号。这种模式依赖于 STT 引擎自身的 endpointing 能力——大多数商用 STT 引擎（如 Deepgram、Google Speech-to-Text）内部已经有基于语义和声学特征的轮次判断逻辑。

STT 模式的优势在于更高的准确性。STT 引擎综合了声学特征（音调、语速、停顿时长）和语言模型（语句是否完整），其判断通常比纯 VAD 更可靠。

然而，STT 模式的延迟更高。`FINAL_TRANSCRIPT` 事件通常在用户停止说话 300-800 毫秒后才到达（取决于 STT 引擎的配置和网络延迟），而 VAD 的 `END_OF_SPEECH` 事件在 200-400 毫秒内就能到达。

### "realtime_llm" 模式：服务端检测

这是最新的模式，利用 OpenAI Realtime API 等服务端模型的内置轮次检测能力。在这种模式下，音频流直接发送到 LLM 服务，由服务端决定何时开始生成回复。

框架在验证阶段会检查模型是否支持此功能（参见 `agent_activity.py` 第 196-203 行）：

```python
if mode == "realtime_llm" and not llm_model.capabilities.turn_detection:
    logger.warning(
        "turn_detection is set to 'realtime_llm', but the LLM is not a RealtimeModel "
        "or the server-side turn detection is not supported/enabled"
    )
    mode = None
```

服务端检测的优势在于它能利用模型对语义的理解——模型不仅"听"到了用户的声音，还"理解"了用户在说什么，因此能更准确地判断用户是否已经表达完整了。代价是完全依赖远程服务的可用性和延迟。

### "manual" 模式：完全由开发者控制

手动模式下，框架不会自动触发轮次检测。开发者需要通过 `commit_user_turn()` 方法显式地告知框架"用户说完了"。

这种模式适用于高度定制的交互场景——比如 IVR（Interactive Voice Response）系统中，用户需要按特定按键来确认输入，或者在多方通话中需要自定义的发言控制逻辑。

### 自定义 _TurnDetector：协议驱动的扩展

当内置模式都不满足需求时，开发者可以实现 `_TurnDetector` 协议来自定义轮次检测逻辑：

```python
class _TurnDetector(Protocol):
    async def predict_end_of_turn(
        self, chat_ctx: llm.ChatContext, *, timeout: float | None = None
    ) -> float: ...
    async def unlikely_threshold(self, language: LanguageCode | None) -> float | None: ...
    async def supports_language(self, language: LanguageCode | None) -> bool: ...
```

`predict_end_of_turn()` 接收当前的对话上下文，返回一个 0 到 1 之间的概率值，表示当前是否是轮次结束。框架会将这个概率与阈值（由 `unlikely_threshold()` 返回）进行比较来做最终决策。

这个设计允许开发者使用任何外部模型或规则来判断轮次——你可以训练一个专门的轮次检测模型，或者实现基于关键词触发的简单规则。

## 自动降级策略

框架不仅提供了多种模式，还实现了智能的自动降级逻辑（参见 `agent_activity.py` 第 170-243 行的 `_validate_turn_detection()` 方法）。

当开发者没有显式指定模式时，框架按照以下优先级自动选择：

1. 如果 LLM 是 `RealtimeModel` 且支持服务端轮次检测 → 使用 `realtime_llm`
2. 如果提供了 VAD 模型 → 使用 `vad`
3. 如果提供了 STT 模型 → 使用 `stt`
4. 否则 → 使用 `manual`

更重要的是，当开发者指定的模式与可用的组件不匹配时，框架会发出警告并降级到可用的模式。例如，指定了 `"vad"` 但没有提供 VAD 模型时：

```python
if mode == "vad" and not vad_model:
    logger.warning(
        "turn_detection is set to 'vad', but no VAD model is provided."
    )
    mode = None
```

这种防御性设计避免了运行时的硬错误——在快速原型开发阶段，开发者可能忘记配置某个组件，框架会优雅地降级而非直接崩溃。

## AudioRecognition：语音事件的处理中枢

`AudioRecognition` 类（定义于 `audio_recognition.py` 第 100 行）是轮次检测的具体实现者。它接收来自 VAD 和 STT 的原始事件，经过处理后通过 `RecognitionHooks` 回调通知 `AgentActivity`。

### 音频数据的分发

当音频帧到达时，`push_audio()` 方法将它同时分发给 VAD 和 STT：

```python
def push_audio(self, frame: rtc.AudioFrame, *, skip_stt: bool = False) -> None:
    self._sample_rate = frame.sample_rate
    if not skip_stt and self._stt_ch is not None:
        self._stt_ch.send_nowait(frame)
    if self._vad_ch is not None:
        self._vad_ch.send_nowait(frame)
```

VAD 和 STT 各自运行在独立的 asyncio Task 中，通过独立的 `Chan` 接收音频帧。这种并行处理是必要的——VAD 需要实时判断用户是否在说话（延迟要求极低），而 STT 需要积累足够的音频数据才能产生有意义的转录结果。

### 语音事件的生命周期

一次完整的用户发言会经历以下事件序列：

1. **`START_OF_SPEECH`**：VAD 检测到语音开始。`AudioRecognition` 记录 `_speech_start_time`，将 `_speaking` 标志设为 `True`。
2. **`INTERIM_TRANSCRIPT`**：STT 产生中间转录结果。这些结果是不稳定的——随着更多音频到达，STT 可能修改之前的识别结果。框架将其存储在 `_audio_interim_transcript` 中。
3. **`PREFLIGHT_TRANSCRIPT`**：某些 STT 引擎（如 Deepgram）提供的"预发布"转录。它比 interim 更稳定，但仍可能被后续的 final 结果覆盖。框架利用它来触发预生成机制。
4. **`FINAL_TRANSCRIPT`**：确定性的转录结果。框架将其追加到 `_audio_transcript`，并清空 `_audio_interim_transcript`。
5. **`END_OF_SPEECH`**：VAD 检测到语音结束。

这些事件并不总是严格按照上述顺序出现。VAD 和 STT 是并行运行的独立系统，`END_OF_SPEECH` 可能在 `FINAL_TRANSCRIPT` 之前或之后到达。框架通过一系列状态标志（`_speaking`、`_last_final_transcript_time`、`_last_speaking_time`）来协调这些异步事件的处理。

### 轮次结束的判定

在 VAD 模式下，当 `_speaking` 变为 `False` 且有待处理的转录文本时，框架调用 `_run_eou_detection()` 启动轮次结束检测。如果配置了自定义的 `_TurnDetector`，它会将当前的对话上下文发送给检测器，获取一个轮次结束的概率值，然后根据阈值做出决策。

如果没有自定义检测器，框架使用基于时间的简单策略——在 VAD 的 `END_OF_SPEECH` 之后等待 `min_endpointing_delay` 到 `max_endpointing_delay` 之间的时间，如果没有新的语音活动，则判定轮次结束。

## 中断处理

对话中的中断（interruption）是一个常见但棘手的问题。当 Agent 正在说话时，用户突然插话，Agent 应该怎么做？

### 基本中断逻辑

当 `allow_interruptions` 为 `True` 时（这是默认值），`AgentActivity` 在收到 `on_start_of_speech()` 事件时会检查是否有正在播放的 Agent 语音。如果有，它会取消当前的 `SpeechHandle`：

Agent 的语音被取消意味着：TTS 合成停止、音频播放停止、关联的 `_interrupt_fut` 被 resolve。整个流水线的各个阶段会通过 Future 和 Chan 的关闭信号感知到中断，并优雅地清理自己的状态。

`SpeechHandle` 中定义了一个 5 秒的中断超时（`INTERRUPTION_TIMEOUT = 5.0`），确保中断处理不会无限期地等待资源释放。

### 误中断检测

真实环境中的音频信号远比理想情况复杂——背景噪声、回声、短暂的清嗓子都可能被 VAD 误判为语音开始，从而错误地中断 Agent 的回复。框架通过 `resume_false_interruption` 机制来应对这个问题。

当 Agent 的语音被中断后，如果 VAD 很快检测到语音结束（说明这只是一个短暂的噪声），且没有产生有意义的 STT 转录文本，框架会判定这是一次"误中断"，并恢复 Agent 被中断的语音。

`AgentActivity` 中维护了 `_paused_speech` 字段来跟踪被中断的语音：

```python
# for false interruption handling
self._paused_speech: SpeechHandle | None = None
self._false_interruption_timer: asyncio.TimerHandle | None = None
```

当检测到误中断时，框架发出 `AgentFalseInterruptionEvent`，通知应用层这次中断是误判。之前暂停的语音可以从断点处继续播放，用户几乎感觉不到中断的发生。

## AEC 预热与回声消除

AEC（Acoustic Echo Cancellation，回声消除）预热是语音 Agent 面临的一个独特挑战。当 Agent 开始说话时，它自己的声音会通过扬声器播放出来，然后被麦克风捕获，再次送入 VAD 和 STT。如果没有适当的处理，Agent 会"听到"自己的声音，并将其误判为用户的语音输入。

WebRTC 层通常包含 AEC 模块来消除这种回声，但 AEC 需要一定的"预热"时间来学习当前环境的声学特征。在预热完成之前，回声消除的效果可能不理想。

`AgentSession` 中的 `aec_warmup_duration` 参数指定了预热时长。在预热期间，框架会忽略 VAD 的语音检测事件，防止 Agent 被自己的声音误触发。这是一个务实的工程折衷——理论上 AEC 应该完美消除回声，但在各种硬件环境（笔记本扬声器、外接音箱、蓝牙耳机）下，完美的回声消除几乎不可能。

## Debounce 机制

在快速变化的音频事件流中，防止事件处理的重复触发至关重要。框架提供了通用的防抖工具 `Debounced`（定义于 `livekit-agents/livekit/agents/utils/aio/debounce.py`）：

```python
class Debounced(Generic[T]):
    def __init__(self, func: Callable[[], Coroutine[Any, Any, T]], delay: float):
        self._func = func
        self._delay = delay
        self._task: asyncio.Task[T] | None = None

    def schedule(self) -> asyncio.Task[T]:
        self.cancel()
        async def _func_with_timer() -> T:
            await asyncio.sleep(self._delay)
            return await self._func()
        self._task = asyncio.create_task(_func_with_timer())
        return self._task
```

`schedule()` 方法的语义是：取消之前的定时任务（如果有），然后创建一个新的定时任务，在 `delay` 秒后执行。如果在 `delay` 内再次调用 `schedule()`，之前的任务被取消，计时器重新开始。

这种机制在轮次检测中的典型应用是：当 VAD 检测到多个短暂的语音片段时（"嗯……啊……那个"），每次检测到语音结束都会调用一次 `schedule()`，但只有最后一次的计时器会到期触发 LLM 推理。这样就避免了对每个"嗯"都触发一次 LLM 调用。

`Debounced` 还提供了 `run()` 方法用于立即执行（跳过延迟），以及 `cancel()` 方法用于取消待执行的任务。`is_running()` 方法返回当前是否有任务在等待或执行中。这个简洁的 API 覆盖了防抖场景的所有常见需求。

## 延迟与准确性的权衡

轮次检测本质上是一个延迟-准确性的权衡问题。框架通过多个维度的参数来让开发者根据具体场景调节这个权衡：

**endpointing 延迟范围**：`min_endpointing_delay` 和 `max_endpointing_delay` 定义了从语音结束到判定轮次结束的时间窗口。对于快节奏的客服对话，可以设置较短的延迟（200-400ms）；对于需要深思的咨询场景，可以设置较长的延迟（800-1500ms）。

**模式选择**：VAD 模式更快但更容易误判，STT 模式更准确但更慢，realtime_llm 模式最智能但完全依赖远程服务。开发者可以根据对延迟和准确性的不同偏好选择合适的模式。

**预生成的激进程度**：预生成机制在用户还在说话时就开始准备回复，牺牲了偶尔的无用计算来换取更低的感知延迟。对于 API 调用成本敏感的场景，可以通过调整预生成的触发条件来控制投机执行的频率。

值得注意的是，框架允许在运行时动态调整这些参数。`AudioRecognition.update_options()` 方法可以在会话进行中修改 endpointing 延迟和轮次检测模式（参见 `audio_recognition.py` 第 151-178 行）。这意味着 Agent 可以根据对话的进展调整自己的"倾听"策略——比如在用户表达复杂需求时自动增加 endpointing 延迟，在简短的是非问答中减少延迟。

## 本章小结

轮次检测和中断处理是语音 Agent 从"技术原型"到"可用产品"的最后一公里。框架提供了四种内置的轮次检测模式（VAD、STT、realtime_llm、manual）加上自定义协议扩展，配合智能的自动降级策略，让开发者能够在不同场景下找到延迟与准确性的最佳平衡点。误中断检测机制和 AEC 预热处理则解决了真实环境中不可避免的噪声和回声问题。而贯穿整个系统的 Debounce 机制和基于 Future 的异步状态管理，确保了在高频事件流中不会出现重复处理或竞态条件。这些看似细碎的工程细节，累加起来就是一个自然、流畅的对话体验。
