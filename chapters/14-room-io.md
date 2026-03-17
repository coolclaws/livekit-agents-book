# 第 14 章：RoomIO 与 WebRTC 集成

> 前面几章我们深入剖析了 STT、TTS、LLM 这些"思考"组件。但一个 AI 语音助手光会思考不够——它还需要"耳朵"来听取用户的声音，"嘴巴"来播放合成的语音，以及"神经系统"来连接这些器官与外部世界。RoomIO 正是这个神经系统：它将 Agent 的流式处理管道与 LiveKit 的 WebRTC 房间桥接在一起，让 AI 模型能够像一个真人参与者一样加入音视频通话。

## RoomIO 的角色与定位

`RoomIO` 类定义在 `livekit-agents/livekit/agents/voice/room_io/room_io.py` 中。它不是处理管道的一部分，而是管道的"两端"——一端连接 WebRTC 房间（接收用户音频、发送 Agent 音频），另一端连接 `AgentSession`（提供输入流、消费输出流）。

```python
class RoomIO:
    def __init__(self, agent_session: AgentSession, room: rtc.Room, *,
                 participant: rtc.RemoteParticipant | str | None = None,
                 options: NotGivenOr[RoomOptions] = NOT_GIVEN):
```

构造函数接受两个核心参数：`agent_session` 是 Agent 会话，`room` 是 LiveKit 的 `rtc.Room` 对象。`participant` 参数指定要绑定的远程参与者——在大多数场景下，Agent 只需要关注一个特定的用户。

为什么 RoomIO 需要知道具体的参与者，而不是监听房间里所有人？因为在实际部署中，一个房间可能有多个参与者（比如一个用户和一个观察者），但 Agent 通常只应该与一个用户对话。`participant` 参数让这个绑定关系显式化。

## I/O 抽象层

在深入 RoomIO 之前，需要理解 `livekit-agents/livekit/agents/voice/io.py` 中定义的 I/O 抽象层。这是一组可组合的输入/输出接口，构成了 Agent 与外部世界交互的标准契约。

### AudioInput

`AudioInput` 是音频输入流的抽象，实现了 `AsyncIterator[rtc.AudioFrame]` 协议：

```python
class AudioInput:
    def __init__(self, *, label: str, source: AudioInput | None = None):
        ...
    async def __anext__(self) -> rtc.AudioFrame:
        if self.source:
            return await self.source.__anext__()
        raise NotImplementedError
```

注意 `source` 参数——这是一个装饰器（Decorator）模式。`AudioInput` 可以包装另一个 `AudioInput`，形成处理链。例如，一个降噪过滤器可以包装原始的房间音频输入，在传递给 STT 之前先处理音频。

`on_attached()` 和 `on_detached()` 回调通知输入流它是否正在被使用。这对于资源管理很重要——一个被 detach 的音频输入可以暂停数据接收以节省带宽。

### AudioOutput

`AudioOutput` 是音频输出的抽象，设计比输入复杂得多，因为它需要管理播放状态：

```python
class AudioOutput(ABC, rtc.EventEmitter[Literal["playback_finished", "playback_started"]]):
    @abstractmethod
    async def capture_frame(self, frame: rtc.AudioFrame) -> None: ...
    @abstractmethod
    def flush(self) -> None: ...
    @abstractmethod
    def clear_buffer(self) -> None: ...
```

三个核心方法定义了完整的播放生命周期：`capture_frame()` 接收音频帧（可以快于实时推入），`flush()` 标记当前段完成（触发 `playback_finished` 事件），`clear_buffer()` 立即停止播放并清空缓冲区（用于用户打断 Agent 时）。

`AudioOutput` 同样支持链式组合——`next_in_chain` 参数允许在音频到达最终输出之前插入中间处理层。框架中的 `TranscriptSynchronizer` 就利用了这个机制，在音频播放的同时同步字幕。

`wait_for_playout()` 方法让调用者可以等待所有已推入的音频段播放完毕。这在需要确保 Agent 说完一段话后再进行下一步操作的场景中很有用。内部实现使用段计数器来跟踪进度——每次 `capture_frame()` 被调用时如果是新段会增加计数，每次 `playback_finished` 回调会减少计数。

### AgentInput 与 AgentOutput

`AgentInput` 和 `AgentOutput` 是 `AgentSession` 的 I/O 容器，管理着音频、视频、文本等多种 I/O 通道。它们提供了 `set_audio_enabled()` 等方法来动态启用/禁用特定通道：

```python
class AgentInput:
    @property
    def audio(self) -> AudioInput | None: ...
    @audio.setter
    def audio(self, stream: AudioInput | None) -> None: ...
    def set_audio_enabled(self, enable: bool) -> None: ...
```

当 audio 属性被设置时，旧的输入流会收到 `on_detached()` 通知，新的输入流收到 `on_attached()` 通知。这个生命周期管理确保了资源的正确获取和释放。

## 房间输入：_ParticipantInputStream

`_ParticipantInputStream`（`voice/room_io/_input.py`）是 RoomIO 的输入引擎，它负责从 WebRTC 房间中提取音频和视频流。

这个类的核心挑战是处理 WebRTC 的动态性——参与者可能随时加入、离开，音轨可能随时被发布或取消发布。`_ParticipantInputStream` 通过监听 `track_subscribed` 和 `track_unpublished` 事件来动态适应这些变化：

```python
self._room.on("track_subscribed", self._on_track_available)
self._room.on("track_unpublished", self._on_track_unavailable)
```

当新的音轨可用时，`_on_track_available()` 会创建一个 `rtc.AudioStream` 或 `rtc.VideoStream` 来读取媒体数据，并启动一个 `_forward_task` 将帧逐个推入 `_data_ch` 通道。当音轨不可用时，旧的 stream 被关闭，系统尝试订阅该参与者的其他可用音轨。

`_ParticipantAudioInputStream` 继承了通用的 `_ParticipantInputStream` 并添加了音频特有的功能：

**噪声消除。** 通过 `noise_cancellation` 参数支持 LiveKit 的内置噪声消除或自定义音频处理器。处理器以 `rtc.FrameProcessor` 的形式注入，对每一帧进行实时处理。

**预连接音频缓冲。** 这是一个解决 Agent 连接延迟问题的精妙设计。在 Agent 还未完全连接到房间时，用户可能已经开始说话了。`PreConnectAudioHandler`（`voice/room_io/_pre_connect_audio.py`）在 Agent 连接之前就开始缓冲用户的音频数据。一旦连接建立，这些缓冲的帧会被优先推入输入流，确保用户的话不会丢失。

```python
if self._pre_connect_audio_handler and AudioTrackFeature.TF_PRECONNECT_BUFFER in publication.audio_features:
    frames = await self._pre_connect_audio_handler.wait_for_data(publication.track.sid)
    for frame in self._resample_frames(self._apply_audio_processor(frames)):
        if self._attached:
            await self._data_ch.send(frame)
```

**静音帧注入。** 当音轨结束时（用户断开连接），系统会推入一个 0.5 秒的静音帧。为什么？因为 STT 通常需要一段静音来触发最终识别结果（`FINAL_TRANSCRIPT`）。没有这个静音帧，最后一段语音可能永远不会被最终确认。

## 房间输出：_ParticipantAudioOutput

`_ParticipantAudioOutput`（`voice/room_io/_output.py`）将合成的音频帧发送到 WebRTC 房间。它的实现围绕一个核心组件：`rtc.AudioSource`——LiveKit RTC SDK 提供的音频源。

初始化时，它创建一个 `AudioSource`，将其封装为 `LocalAudioTrack`，发布到房间中，并等待远端订阅：

```python
async def _publish_track(self) -> None:
    track = rtc.LocalAudioTrack.create_audio_track(self._track_name, self._audio_source)
    self._publication = await self._room.local_participant.publish_track(track, self._publish_options)
    await self._publication.wait_for_subscription()
```

`capture_frame()` 方法接收 TTS 产出的音频帧，通过 `AudioByteStream` 将其重新切分为固定大小的帧（默认 50ms），然后放入内部缓冲通道 `_audio_buf`。一个独立的 `_forward_audio` 任务从通道中取出帧并送入 `AudioSource`。

这种生产者-消费者分离的设计有两个好处。第一，`capture_frame()` 是非阻塞的，TTS 不会被音频播放的速度拖慢。第二，中断处理变得简洁——`clear_buffer()` 只需设置一个事件标志，`_forward_audio` 任务检测到标志后跳过剩余帧。

暂停/恢复功能也在输出端实现。`pause()` 清除 `_playback_enabled` 事件（一个 `asyncio.Event`），`_forward_audio` 任务在每次发送帧之前检查这个事件——如果未设置就等待，实现了播放暂停。

断线重连的处理同样优雅：监听 `room.reconnected` 事件，重新发布音轨：

```python
def _on_reconnected(self) -> None:
    if self._republish_task:
        self._republish_task.cancel()
    self._republish_task = asyncio.create_task(self._publish_track())
```

## RoomIO 的生命周期管理

回到 `RoomIO` 本身。`start()` 方法是整个系统的组装点——它创建输入和输出实例，注册事件处理器，并将它们绑定到 `AgentSession`：

```python
async def start(self) -> None:
    # 创建音频输入
    self._audio_input = _ParticipantAudioInputStream(self._room, ...)
    # 创建音频输出
    self._audio_output = _ParticipantAudioOutput(self._room, ...)
    # 绑定到 AgentSession
    self._agent_session.input.audio = self.audio_input
    self._agent_session.output.audio = self.audio_output
```

参与者发现是自动的。`_init_task()` 等待房间连接就绪，然后遍历已有参与者。它会过滤掉不符合条件的参与者——比如"代发布"参与者（`ATTRIBUTE_PUBLISH_ON_BEHALF`）和不符合类型过滤的参与者（通过 `participant_kinds` 配置）。

模拟器检测是一个有趣的实用功能。如果检测到参与者的属性中包含 `lk.simulator=true`，RoomIO 会自动禁用音频 I/O，只保留文本通道。这让自动化测试能够在不处理实际音频的情况下测试 Agent 的对话逻辑。

参与者断连处理体现了生产环境的考量。当绑定的参与者断开连接时，RoomIO 根据 `close_on_disconnect` 配置决定是否自动关闭 Agent 会话。默认情况下，非正常断连会触发会话关闭——这避免了 Agent 在用户已经离开后继续占用资源。

## 为什么选择 WebRTC

RoomIO 建立在 WebRTC 之上，这个技术选择有深层考量。

**延迟。** WebRTC 针对实时通信优化，端到端延迟通常在 100-200ms。相比之下，基于 HTTP 的音频传输很难做到这个延迟级别。对于语音助手来说，200ms 以内的延迟是"感觉像在跟真人对话"的门槛。

**内置功能。** WebRTC 自带回声消除（AEC）、自动增益控制（AGC）、噪声抑制（NS）等音频前处理功能。如果使用原始 WebSocket 传输音频，开发者需要自己实现这些功能。

**NAT 穿越。** WebRTC 的 ICE 框架自动处理 NAT 穿越，让 Agent 和用户即使在复杂的网络环境下也能建立直接连接。

LiveKit 的 SFU（Selective Forwarding Unit）架构在此基础上增加了服务端中继能力。不同于 P2P 的 WebRTC，SFU 架构中所有媒体流都经过服务器——这带来了集中控制（如录制、转码）和更好的多方通信扩展性。Agent 作为一个"参与者"连接到 SFU，与其他参与者通过服务器交换媒体流。

## 连接流程

从 Agent 启动到开始对话，完整的连接流程是：

```
AgentServer 接收 Job → JobExecutor 创建子进程 → JobContext 建立 →
rtc.Room.connect() 连接到 LiveKit Server → RoomIO.start() 初始化 I/O →
等待参与者 → 订阅音轨 → 开始收发音频
```

这条链路中，`rtc.Room.connect()` 执行了 WebRTC 的完整连接流程——WebSocket 信令交换、ICE 候选收集、DTLS 握手、SRTP 密钥协商。这些细节全部被 `livekit-rtc` Python SDK 封装了，上层代码只需要一个 URL 和一个 token。

## 本章小结

RoomIO 是 LiveKit Agents 中最"接地气"的模块——它直接面对网络的不确定性、参与者的动态行为和实时音频的严苛时序要求。`AudioInput` / `AudioOutput` 抽象层定义了可组合的 I/O 接口；`_ParticipantInputStream` 通过事件驱动机制动态适应 WebRTC 音轨的变化；`_ParticipantAudioOutput` 实现了帧缓冲、中断处理和断线重连；预连接音频缓冲确保了用户在 Agent 连接期间说的话不会丢失。WebRTC 和 SFU 架构为整个系统提供了低延迟、高可靠的传输基础。RoomIO 将所有这些复杂性封装在一个简洁的接口之后，让 Agent 开发者可以专注于 AI 逻辑，而不必关心音视频传输的底层细节。
