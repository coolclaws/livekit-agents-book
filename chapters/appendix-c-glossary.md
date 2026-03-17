# 附录 C：名词解释

> 本书涉及大量来自 WebRTC、AI 和框架自身的专业术语。本附录以字母顺序整理了全书使用的核心名词，给出简洁的定义和在 LiveKit Agents 语境下的具体含义，供阅读过程中快速查阅。

## A

**AEC（Acoustic Echo Cancellation，声学回声消除）**
一种音频处理技术，用于消除扬声器播放的声音被麦克风重新采集后形成的回声。在语音 Agent 场景中，如果不做 AEC 处理，Agent 自己说出的声音会被麦克风拾取并再次送入 STT，导致 Agent "听到自己的声音"并产生混乱的循环反馈。WebRTC 层通常内建了 AEC 功能。

**Agent**
在 LiveKit Agents 框架中，`Agent` 是一个 Python 类（定义于 `voice/agent.py`），代表 AI 智能体本身。它封装了 Agent 的人设指令（instructions）、可用工具（tools）和行为回调。Agent 是轻量的，可以在一次会话中动态切换——例如将用户从"客服 Agent"移交给"技术支持 Agent"。

**AgentServer**
框架的最外层服务进程（定义于 `worker.py`），负责与 LiveKit 服务器建立 WebSocket 连接，接收"有人加入房间"的事件，并决定是否派遣 Agent。一个 AgentServer 可以管理多个并发的 Agent 任务。

**AgentSession**
管理一次完整会话生命周期的核心类（定义于 `voice/agent_session.py`）。它协调 VAD、STT、LLM、TTS 各组件的交互，处理用户打断，管理对话历史，并支持 Agent 之间的切换。

**AsyncIterator / AsyncGenerator**
Python 异步编程中的核心概念。`AsyncIterator` 是支持异步迭代的对象（实现 `__aiter__` 和 `__anext__`），`AsyncGenerator` 是使用 `async def` + `yield` 定义的异步生成器函数。LiveKit Agents 大量使用这两种模式实现流式数据处理。

## B

**Barge-in（打断）**
用户在 Agent 说话过程中开始说话，从而中断 Agent 当前的语音输出。LiveKit Agents 通过 VAD 检测到用户语音活动后，会取消正在进行的 TTS 合成和音频播放。打断处理的质量直接影响对话的自然度。

## C

**ChatContext**
对话历史容器（定义于 `llm/chat_context.py`），存储了一次会话中的所有消息、工具调用和工具输出。它在每次 LLM 推理时作为上下文传入，让模型"记住"之前的对话内容。

## D

**DTLS（Datagram Transport Layer Security）**
基于 UDP 的传输层安全协议，WebRTC 用它来加密媒体数据的控制通道。DTLS 握手在 ICE 连接建立之后执行，为后续的 SRTP 媒体加密提供密钥交换。

## E

**EOU（End of Utterance，话语结束）**
检测用户何时说完一句话的过程。LiveKit Agents 结合 VAD 的静音检测和话轮检测模型（turn detector）来判断用户的话轮是否结束。这是一个关键的时间节点——过早判断会打断用户的思考停顿，过晚判断会增加 Agent 的响应延迟。

## F

**Function Calling（函数调用 / 工具调用）**
LLM 的一种能力，允许模型在生成回复的过程中请求调用外部函数（工具）来获取信息或执行操作。例如，当用户问"北京天气怎么样"时，LLM 可以生成一个 `get_weather(city="北京")` 的函数调用请求，框架执行该函数并将结果反馈给 LLM 以生成最终回复。

## I

**ICE（Interactive Connectivity Establishment）**
WebRTC 用于发现和建立端到端网络连接的协议。ICE 会尝试多种网络路径（直连、STUN 打洞、TURN 中继），选择最优的一条。在 LiveKit Agents 中，ICE 协商由 LiveKit SDK 自动处理。

**IPC（Inter-Process Communication，进程间通信）**
框架使用 IPC 在主进程（AgentServer）和子进程（Agent 任务）之间传递消息。LiveKit Agents 的 IPC 基于 Unix 域套接字实现，使用 Protocol Buffers 进行序列化。

## J

**JobContext**
封装了一个 Agent 任务的完整运行上下文，包括房间信息、连接状态和参与者列表。它是 Agent 感知外部世界的窗口——通过 JobContext，Agent 可以获取当前房间中的所有参与者信息。

**JobExecutor**
为每个 Agent 任务创建和管理独立子进程的组件。进程隔离确保一个 Agent 的崩溃不会影响同一服务器上的其他 Agent。

## L

**LLM（Large Language Model，大语言模型）**
语音 Agent 的"大脑"，负责理解用户意图并生成回复文本。在 LiveKit Agents 的管道中，LLM 接收 STT 产出的转录文本和对话历史，输出流式的回复文本供 TTS 合成。

## M

**MCP（Model Context Protocol，模型上下文协议）**
由 Anthropic 发起的开放协议，用于标准化 LLM 与外部数据源和工具之间的连接方式。LiveKit Agents 通过 MCP 插件支持此协议，允许 Agent 使用任何兼容 MCP 的工具服务器。

## O

**Opus**
WebRTC 标准指定的音频编解码器，工作在 48kHz 采样率。Opus 在低比特率下表现出色，支持从 6kbps 到 510kbps 的范围，在语音和音乐场景下都有优秀的质量。在 LiveKit Agents 中，Opus 编解码在 WebRTC 传输层自动处理，框架内部统一使用 PCM 格式。

**OTLP（OpenTelemetry Protocol）**
OpenTelemetry 项目定义的数据传输协议，用于将追踪（traces）、指标（metrics）和日志（logs）数据发送到可观测性后端。LiveKit Agents 使用 OTLP/HTTP 协议将遥测数据导出到 LiveKit Cloud 或第三方平台。

## P

**PCM（Pulse-Code Modulation，脉冲编码调制）**
未经压缩的原始数字音频格式。LiveKit Agents 在框架内部统一使用 16 位有符号整数 PCM 作为音频传输格式。选择 PCM 的原因是它无损、通用且便于处理。

**Pipeline（管道）**
指 VAD → STT → LLM → TTS 的流式处理链路。在 LiveKit Agents 中，管道不是一个具体的类，而是由 AgentSession 协调的一系列异步任务组成的逻辑概念。数据以 `AsyncIterable` 的方式在各节点间流式传递。

**Plugin（插件）**
LiveKit Agents 的扩展机制。每个 AI 服务商的集成（OpenAI、Deepgram、ElevenLabs 等）都作为独立的 Python 包（pip 包）发布。插件通过继承 `Plugin` 基类并调用 `register_plugin()` 注册到框架。

**Preemptive Generation（预生成）**
一种优化策略，在用户还没说完话时就开始生成候选回复。当用户话轮结束后，如果预生成的回复与最终转录匹配，可以直接使用，从而显著减少响应延迟。

## R

**RealtimeModel（实时模型）**
支持音频直入直出的多模态 AI 模型，如 OpenAI Realtime API 和 Google Gemini Live API。与传统的 STT → LLM → TTS 管道不同，RealtimeModel 直接接收用户音频并输出回复音频，跳过了文本转换步骤，理论上可以实现更低的延迟和更自然的对话体验。

**RoomIO**
连接 WebRTC 房间的 I/O 层（定义于 `voice/room_io/`），负责从房间接收用户音频/视频轨道，并将 Agent 的语音发送回房间。RoomIO 在 AgentSession 和 WebRTC 传输层之间起到桥梁作用。

## S

**SFU（Selective Forwarding Unit）**
LiveKit 服务器的核心架构。SFU 不像 MCU 那样混合所有参与者的媒体流，而是选择性地转发——每个参与者将自己的媒体上传到 SFU，SFU 根据需要将其他参与者的媒体转发给该参与者。这种架构在延迟和可扩展性之间取得了良好平衡。

**SRTP（Secure Real-time Transport Protocol）**
加密的实时传输协议，WebRTC 用它来传输加密后的音频和视频数据。SRTP 的密钥通过 DTLS 握手获得。

**STT（Speech-to-Text，语音识别）**
将语音音频转换为文字的技术。在 LiveKit Agents 的管道中，STT 接收经过 VAD 过滤的用户语音帧，输出文本转录结果供 LLM 处理。框架支持流式 STT（边听边转录）和非流式 STT（整段识别）两种模式。

## T

**Tool（工具）**
LLM 可以调用的外部功能。在 LiveKit Agents 中，工具通过 `@function_tool` 装饰器定义。工具可以是查询天气的 API 调用、预订会议室的数据库操作、或将对话转交给另一个 Agent 的切换动作。

**TTS（Text-to-Speech，语音合成）**
将文字转换为语音音频的技术。在 LiveKit Agents 的管道中，TTS 接收 LLM 生成的回复文本，输出 PCM 音频帧供 WebRTC 传输。框架支持流式 TTS（边生成边播放）以最小化延迟。

**TTFB / TTFT**
两个常用的延迟指标。TTFB（Time to First Byte）通常用于 TTS——从发送文本到收到第一帧音频的耗时。TTFT（Time to First Token）通常用于 LLM——从发出请求到收到第一个生成 token 的耗时。

**Turn Detection（话轮检测）**
判断用户是否说完了一段话（即"话轮"是否结束）的技术。LiveKit Agents 使用专门的话轮检测模型（turn-detector 插件），综合 VAD 的静音检测和语义分析来做出判断。准确的话轮检测是自然对话体验的关键。

## V

**VAD（Voice Activity Detection，语音活动检测）**
检测音频中是否存在人声的技术。在 LiveKit Agents 中，VAD 是管道的第一个环节——它过滤掉静音段，只将包含语音的音频帧传递给 STT。框架默认使用 Silero VAD 模型。

## W

**WebRTC（Web Real-Time Communication）**
一套开放的网络标准，用于在浏览器和服务器之间进行实时音视频通信。LiveKit Agents 使用 WebRTC 作为传输层，将 Agent 的语音和视频以极低延迟传输给终端用户。WebRTC 处理了 NAT 穿透、编解码、抖动缓冲、拥塞控制等复杂的网络问题。

**Worker**
在 LiveKit 生态中，Worker 是指运行 Agent 代码的服务节点。一个 Worker 进程（即 AgentServer）可以同时处理多个 Agent 任务，每个任务运行在独立的子进程中。
