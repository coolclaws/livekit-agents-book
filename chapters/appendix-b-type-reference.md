# 附录 B：核心类型速查

> 在阅读 LiveKit Agents 源码时，你会频繁遇到几十个核心类型。它们分散在不同的模块中，初次阅读时很容易迷失。本附录以表格形式整理了框架中最重要的类型，按功能分类，标注了定义文件路径和关键属性，供你在阅读过程中随时查阅。

## 核心框架类型

这些类型构成了框架的骨架，几乎每个章节都会涉及。

| 类型 | 文件路径 | 说明 | 关键属性/方法 |
|---|---|---|---|
| `Agent` | `voice/agent.py` | AI 智能体定义，包含人设和工具 | `instructions`，`tools`，`chat_ctx`，`on_user_turn_completed()` |
| `AgentSession` | `voice/agent_session.py` | 管理一次会话的完整生命周期 | `start()`，`run()`，`generate_reply()`，`interrupt()`，`current_agent` |
| `AgentServer` | `worker.py` | 最外层服务进程，接收 LiveKit 事件 | `rtc_session()`，`session()`，`start()` |
| `JobContext` | `job.py` | 封装一个任务的完整上下文 | `room`，`participant`，`agent`，`connect()` |
| `JobExecutor` | `ipc/job_executor.py` | 为每个任务创建独立子进程 | `start()`，`close()`，`status` |
| `SpeechHandle` | `voice/speech_handle.py` | 代表一次语音生成的句柄 | `id`，`done()`，`interrupt()`，`is_interrupted` |

## 模型抽象类型

这些是各 AI 组件的抽象基类，插件通过继承它们来提供具体实现。

| 类型 | 文件路径 | 说明 | 关键方法 |
|---|---|---|---|
| `STT` | `stt/stt.py` | 语音识别抽象基类 | `recognize()`，`stream()` |
| `TTS` | `tts/tts.py` | 语音合成抽象基类 | `synthesize()`，`stream()` |
| `LLM` | `llm/llm.py` | 大语言模型抽象基类 | `chat()`，`model` 属性 |
| `VAD` | `vad.py` | 语音活动检测抽象基类 | `stream()` |
| `RealtimeModel` | `llm/realtime.py` | 实时多模态模型基类 | `session()`，`aclose()` |
| `LLMStream` | `llm/llm.py` | LLM 流式响应对象 | `__aiter__()`，`usage`，`chat_ctx` |
| `SentenceStream` | `tokenize/tokenize.py` | 文本分句流 | `push_text()`，`flush()`，`end_input()` |
| `SentenceStreamPacer` | `tts/stream_pacer.py` | TTS 输入流控 | `wrap()`，`min_remaining_audio` |

## 数据类型

这些类型用于在组件之间传递数据。

| 类型 | 文件路径 | 说明 | 关键属性 |
|---|---|---|---|
| `ChatContext` | `llm/chat_context.py` | 对话历史容器 | `items`，`add_message()`，`copy()`，`to_dict()` |
| `ChatMessage` | `llm/chat_context.py` | 单条对话消息 | `id`，`role`，`content`，`text_content`，`interrupted` |
| `ChatItem` | `llm/chat_context.py` | 对话项的联合类型 | `type`（message / function_call / function_call_output / agent_handoff） |
| `ChatChunk` | `llm/llm.py` | LLM 流式输出的单个块 | `id`，`delta`，`usage` |
| `ChoiceDelta` | `llm/llm.py` | LLM 输出增量 | `content`，`role`，`tool_calls` |
| `FunctionCall` | `llm/tool_context.py` | 工具调用描述 | `id`，`call_id`，`name`，`arguments` |
| `FunctionCallOutput` | `llm/tool_context.py` | 工具调用返回值 | `call_id`，`name`，`output`，`is_error` |
| `FunctionTool` | `llm/tool_context.py` | 函数工具定义 | `name`，`description`，`parameters` |
| `ToolContext` | `llm/tool_context.py` | 工具集合容器 | `function_tools`，`provider_tools`，`toolsets` |
| `CompletionUsage` | `llm/llm.py` | Token 用量统计 | `prompt_tokens`，`completion_tokens`，`total_tokens` |
| `rtc.AudioFrame` | LiveKit Rust SDK | 音频帧 | `data`，`sample_rate`，`num_channels`，`samples_per_channel`，`duration` |

## 配置与选项类型

这些类型用于配置框架的行为。

| 类型 | 文件路径 | 说明 | 关键属性 |
|---|---|---|---|
| `ModelSettings` | `voice/agent.py` | 模型参数配置 | `temperature`，`tool_choice`，`extra_kwargs` |
| `AudioConfig` | `voice/background_audio.py` | 背景音频配置 | `source`，`volume`，`probability` |
| `StreamPacerOptions` | `tts/stream_pacer.py` | 流控参数 | `min_remaining_audio`，`max_text_length` |
| `APIConnectOptions` | `types.py` | API 连接参数 | `timeout`，`max_retry` |
| `WorkerPermissions` | `types.py` | Worker 权限配置 | `can_publish`，`can_subscribe`，`can_publish_data` |

## 事件与状态类型

这些类型用于在组件之间传递状态变化和事件通知。

| 类型 | 文件路径 | 说明 | 关键属性 |
|---|---|---|---|
| `AgentStateChangedEvent` | `voice/events.py` | Agent 状态变更事件 | `new_state`（listening / thinking / speaking） |
| `RunContext` | `voice/events.py` | 工具执行上下文 | `session`，`speech_handle`，`function_call` |
| `UserState` | `voice/events.py` | 用户状态 | `speaking`，`committed_transcript` |
| `RunResult` | `voice/run_result.py` | 测试运行结果 | `events`，`expect`，`final_output`，`done()` |
| `RunEvent` | `voice/run_result.py` | 测试事件联合类型 | ChatMessageEvent / FunctionCallEvent / FunctionCallOutputEvent / AgentHandoffEvent |

## 指标类型

这些类型用于可观测性和性能监控。

| 类型 | 文件路径 | 说明 | 关键属性 |
|---|---|---|---|
| `LLMMetrics` | `metrics/base.py` | LLM 调用指标 | `ttft`，`duration`，`prompt_tokens`，`completion_tokens`，`tokens_per_second` |
| `STTMetrics` | `metrics/base.py` | STT 调用指标 | `duration`，`audio_duration`，`streamed` |
| `TTSMetrics` | `metrics/base.py` | TTS 调用指标 | `ttfb`，`duration`，`audio_duration`，`characters_count` |
| `VADMetrics` | `metrics/base.py` | VAD 推理指标 | `idle_time`，`inference_duration_total`，`inference_count` |
| `EOUMetrics` | `metrics/base.py` | 话轮结束检测指标 | `end_of_utterance_delay`，`transcription_delay`，`on_user_turn_completed_delay` |
| `RealtimeModelMetrics` | `metrics/base.py` | 实时模型指标 | `ttft`，`input_tokens`，`output_tokens`，`input_token_details`，`output_token_details` |
| `UsageSummary` | `metrics/usage_collector.py` | 累计用量摘要 | `llm_prompt_tokens`，`llm_completion_tokens`，`tts_characters_count`，`stt_audio_duration` |
| `AgentMetrics` | `metrics/base.py` | 指标联合类型 | STTMetrics / LLMMetrics / TTSMetrics / VADMetrics / EOUMetrics / RealtimeModelMetrics |

## 评估类型

这些类型用于 Agent 质量评估。

| 类型 | 文件路径 | 说明 | 关键属性 |
|---|---|---|---|
| `JudgmentResult` | `evals/judge.py` | 单个法官的评判结果 | `verdict`（pass/fail/maybe），`reasoning`，`passed`，`failed` |
| `EvaluationResult` | `evals/evaluation.py` | 批量评估结果 | `judgments`，`score`，`all_passed`，`majority_passed` |
| `Judge` | `evals/judge.py` | 评估法官基类 | `name`，`instructions`，`evaluate()` |
| `JudgeGroup` | `evals/evaluation.py` | 法官组合 | `llm`，`judges`，`evaluate()` |

## 插件与推理类型

| 类型 | 文件路径 | 说明 | 关键属性 |
|---|---|---|---|
| `Plugin` | `plugin.py` | 插件基类 | `title`，`version`，`package`，`register_plugin()` |
| `AudioByteStream` | `utils/audio.py` | 音频字节流缓冲器 | `push()`，`flush()`，`clear()` |
| `AudioStreamDecoder` | `utils/codecs/decoder.py` | 流式音频解码器 | `push()`，`end_input()`，`aclose()` |
| `BackgroundAudioPlayer` | `voice/background_audio.py` | 背景音频播放器 | `start()`，`play()`，`aclose()`，`publication` |
| `PlayHandle` | `voice/background_audio.py` | 音频播放句柄 | `done()`，`stop()`，`wait_for_playout()` |

## 使用说明

以上表格中的文件路径均相对于 `livekit/agents/` 目录。例如，`voice/agent.py` 的完整路径为 `livekit/agents/voice/agent.py`。

类型之间存在层次关系。例如，`AgentSession` 持有一个 `Agent` 引用，`Agent` 持有一个 `ChatContext`，`ChatContext` 包含多个 `ChatItem`。理解这些关系有助于在调试时快速定位数据流向。

标注为"联合类型"（Union Type）的条目表示该类型是多种具体类型的联合，Python 代码中使用 `|` 语法定义。例如 `AgentMetrics = STTMetrics | LLMMetrics | TTSMetrics | VADMetrics | EOUMetrics | RealtimeModelMetrics`。
