# 第 2 章：仓库结构

> 阅读一个大型开源项目的源码，第一步永远是搞清楚目录结构。目录结构是架构意图的物理映射——它告诉你哪些概念被归为一类，哪些关注点被刻意分离，以及开发者期望你从哪里开始阅读。LiveKit Agents 的仓库结构经过精心组织，清晰地反映了"核心框架 + 插件生态"的架构理念。

## 顶层目录布局

克隆 `github.com/livekit/agents` 仓库后，你会看到以下顶层结构：

```
agents/
├── livekit-agents/          # 核心框架包
├── livekit-plugins/         # 60+ 供应商插件
├── examples/                # 使用示例
├── tests/                   # 测试套件
├── pyproject.toml           # 构建配置
├── makefile                 # 开发命令
└── ...
```

这个布局体现了一个重要的设计决策：**核心框架和插件被拆分为独立的 Python 包**。`livekit-agents/` 是一个独立的可安装包，`livekit-plugins/` 下的每个子目录也是独立的可安装包。用户只需安装核心包和自己需要的插件，而不必拉取全部 60 多个插件的依赖。

这种拆分的原因很实际——不同的 AI 服务商有不同的 SDK 依赖，如果将所有插件打包在一起，安装时会拉取大量可能永远用不到的库。一个只使用 OpenAI 和 Deepgram 的项目，没有理由安装 Google Cloud 和 Azure 的 SDK。

### examples 目录

`examples/` 目录包含了丰富的使用示例，涵盖了从基础语音助手到医疗问诊、快餐点餐等垂直场景。这些示例不仅是教学用途，也是框架能力的活文档——当你想知道某个功能是否被支持时，先去 `examples/` 找找往往比翻文档更快。

### 构建系统

项目使用 `hatchling` 作为构建后端，在 `pyproject.toml` 中配置。选择 `hatchling` 而非 `setuptools` 是因为它对 monorepo 和命名空间包有更好的原生支持，而这恰好是 LiveKit Agents 的项目结构所需要的。

## 核心包结构

核心框架的代码全部位于 `livekit-agents/livekit/agents/` 目录下。这是本书分析的重点区域，让我们逐层展开。

### 根目录文件

```
livekit-agents/livekit/agents/
├── __init__.py              # 公共导出
├── worker.py                # AgentServer（1393 行）
├── job.py                   # 任务管理
├── plugin.py                # 插件基础设施
├── vad.py                   # 语音活动检测接口
├── types.py                 # 核心类型定义
└── version.py               # 版本号
```

`__init__.py` 是框架的公共 API 门面。它精心挑选了需要暴露给用户的类和函数，并重新导出（re-export）。阅读这个文件可以快速了解框架认为哪些是"一等公民"。

`worker.py` 是整个框架中最庞大的单文件，长达 1393 行，实现了 `AgentServer` 类。它之所以如此庞大，是因为它承担了多重职责：与 LiveKit 服务器的信令通信、任务调度、子进程管理、健康检查等。在后续章节中我们会详细分析这个文件。

`plugin.py` 定义了插件注册和发现的基础机制。每个插件在加载时会向框架注册自己，框架通过这个注册表来解析模型字符串（如 `"openai/gpt-4o"`）。

### voice 子目录——会话与管道

```
livekit-agents/livekit/agents/voice/
├── agent_session.py         # AgentSession 核心
├── agent.py                 # Agent 类定义
├── agent_activity.py        # Agent 执行循环
├── generation.py            # 生成管道
├── room_io.py               # WebRTC 房间 I/O
├── transcription.py         # 转写管理
├── avatar.py                # 虚拟形象支持
├── ivr.py                   # IVR（交互式语音应答）
└── events.py                # 会话事件定义
```

`voice/` 是框架的"心脏"。为什么叫 `voice` 而不是 `session` 或 `pipeline`？因为这个子目录的核心职责就是处理语音交互的完整流程。命名直接反映了功能意图，而非抽象的技术概念。

`agent_session.py` 实现了 `AgentSession` 类，它是整个语音交互的协调中枢。它负责创建和管理 VAD、STT、LLM、TTS 的实例，协调它们之间的数据流转，处理用户打断、Agent 切换等复杂场景。

`agent.py` 定义了 `Agent` 类——一个相对轻量的数据容器，封装了 Agent 的身份信息（指令、工具、对话历史）。它与 `AgentSession` 的分离是一个精心的设计决策，我们将在第 3 章详细讨论。

`room_io.py` 是 WebRTC 世界与 AI 管道之间的桥梁。它从 LiveKit 房间接收参与者的音频轨道，将音频帧送入 VAD/STT 管道；同时将 TTS 合成的音频帧发布为 Agent 的音频轨道。这种双向桥接使得 Agent 在 WebRTC 层面看起来就像一个普通的房间参与者。

### llm 子目录——语言模型抽象

```
livekit-agents/livekit/agents/llm/
├── __init__.py              # LLM 公共 API
├── _llm.py                  # LLM 基类
├── chat_context.py          # ChatContext 对话上下文
├── tool_context.py          # 工具调用上下文
├── realtime.py              # 实时多模态 LLM
├── mcp.py                   # Model Context Protocol
└── _provider_format/        # 供应商消息格式转换
```

`llm/` 子目录定义了与大语言模型交互的全部抽象。`_llm.py` 中的 `LLM` 基类规定了所有 LLM 插件必须实现的接口——核心是 `chat()` 方法，接收 `ChatContext` 并返回一个异步流式响应。

`chat_context.py` 实现了 `ChatContext` 类，这是框架中最常被使用的数据结构之一。它管理着完整的对话历史——系统提示、用户消息、助手回复、工具调用结果——并提供了便捷的增删改查方法。

`_provider_format/` 子目录值得特别关注。不同的 LLM 供应商（OpenAI、Anthropic、Google）对消息格式有不同的要求。框架在这里实现了格式转换层，将统一的内部表示转换为各供应商期望的格式。这种设计避免了在每个插件中重复实现转换逻辑。

`realtime.py` 定义了实时多模态 LLM 的接口（如 OpenAI 的 Realtime API 和 Google 的 Gemini Live），这类模型可以直接处理音频输入并产生音频输出，跳过传统的 STT → 文本 LLM → TTS 管道。

### stt 与 tts 子目录

```
livekit-agents/livekit/agents/stt/
├── __init__.py
├── _stt.py                  # STT 基类
├── fallback_adapter.py      # 降级适配器
├── stream_adapter.py        # 流式适配器
└── multi_speaker_adapter.py # 多说话人适配器

livekit-agents/livekit/agents/tts/
├── __init__.py
├── _tts.py                  # TTS 基类
├── fallback_adapter.py      # 降级适配器
├── stream_adapter.py        # 流式适配器
└── stream_pacer.py          # 流速控制器
```

STT 和 TTS 子目录的结构高度对称，这不是巧合——它反映了框架对这两个组件的统一抽象思路。两者都有基类、降级适配器和流式适配器。

`fallback_adapter.py` 实现了一个重要的生产级特性：当主 STT/TTS 服务不可用时，自动切换到备用服务。在实时语音场景中，服务中断意味着用户会听到沉默——这比网页上显示一个错误提示要严重得多。

`stream_adapter.py` 解决了另一个实际问题：有些 STT/TTS 服务只提供批量 API（发送完整音频，返回完整文本），不支持流式处理。流式适配器将批量接口包装为流式接口，使其能无缝接入框架的流式管道。

`tts/stream_pacer.py` 控制 TTS 音频的播放节奏。合成的音频往往会一次性大量到达，如果不加控制地全部推入 WebRTC 轨道，会导致缓冲区溢出或不自然的播放节奏。`stream_pacer` 按照音频的实际时长来控制推送速率。

### inference 子目录——模型解析

```
livekit-agents/livekit/agents/inference/
├── __init__.py
└── ...                      # 统一模型字符串解析
```

`inference/` 目录实现了框架最具用户体验价值的特性之一：统一模型字符串解析。当用户写下 `stt="deepgram/nova-3"` 时，这个模块负责将字符串拆解为供应商名和模型名，查找已注册的 Deepgram 插件，实例化对应的 STT 对象，并传入正确的模型参数。

这种设计的好处是显而易见的——用户不需要手动 `import` 插件、创建实例、配置参数。一个字符串就够了。但它也引入了"魔法"（magic），可能让初次阅读源码的开发者感到困惑。理解 `inference/` 的工作机制，是理解框架如何将简洁的用户 API 映射到复杂内部逻辑的关键。

### ipc 子目录——进程间通信

```
livekit-agents/livekit/agents/ipc/
├── channel.py               # IPC 通道
├── job_executor.py          # 任务执行器
├── proc_pool.py             # 进程池
└── ...
```

`ipc/` 目录实现了框架的进程隔离机制。主进程（`AgentServer`）为每个任务 fork 出一个子进程，通过 IPC 通道传递任务参数和状态更新。

为什么要做进程隔离而不是用更轻量的线程或协程？原因有二：第一，Python 的 GIL（全局解释器锁）限制了多线程的 CPU 并行能力；第二，也是更重要的，进程隔离提供了故障边界——一个 Agent 的内存泄漏或段错误不会波及其他 Agent。在面向用户的实时服务中，这种隔离性至关重要。

### utils 子目录——工具集

`utils/` 包含了大量通用工具函数和类：异步原语（`aio/`）、音频处理（`audio/`）、编解码器（`codecs/`）、图像处理（`images/`）、连接池（`connection_pool.py`）等。这些工具被核心框架和插件广泛使用。

## 插件目录结构

每个插件遵循统一的目录模式：

```
livekit-plugins/livekit-plugins-openai/
├── livekit/
│   └── plugins/
│       └── openai/
│           ├── __init__.py
│           ├── llm.py
│           ├── stt.py
│           ├── tts.py
│           └── ...
└── pyproject.toml
```

路径模式为 `livekit-plugins-NAME/livekit/plugins/NAME/`。注意 `livekit/` 和 `plugins/` 目录下没有 `__init__.py` 文件——这是 Python 命名空间包（namespace packages，PEP 420）的标志。

### 命名空间包机制

命名空间包是理解 LiveKit Agents 项目结构的关键概念。传统 Python 包要求每层目录都有 `__init__.py`，而命名空间包允许多个独立安装的包共享同一个包路径前缀。

在 LiveKit Agents 中，`livekit` 命名空间被核心框架（`livekit.agents`）和所有插件（`livekit.plugins.openai`、`livekit.plugins.deepgram` 等）共享。当 Python 解释器执行 `import livekit.plugins.openai` 时，它会在所有已安装包的路径中搜索匹配的目录，最终找到 `livekit-plugins-openai` 包中的模块。

这种机制使得插件可以作为独立的 pip 包发布和安装，同时在代码中呈现为统一命名空间下的子模块。对用户而言，`from livekit.plugins.openai import LLM` 看起来就像在导入核心框架的一部分。

## 依赖关系图

理解各层之间的依赖关系对于阅读源码至关重要：

```
外部 AI 服务（OpenAI, Deepgram, ...）
       ↑
  livekit-plugins-*（插件层）
       ↑
  livekit-agents（核心框架）
       ↑
  livekit-api / livekit-rtc（LiveKit SDK）
       ↑
  LiveKit Server（WebRTC 媒体服务器）
```

核心框架依赖于 LiveKit 的 Python SDK（`livekit-api` 和 `livekit-rtc`），后者提供了房间管理和 WebRTC 媒体处理能力。插件层依赖核心框架定义的抽象接口，并调用各外部 AI 服务的 SDK。

这种分层的依赖方向是单向的——核心框架不依赖任何插件，插件依赖核心框架但不依赖其他插件。这确保了各层可以独立开发、测试和发布。

## 本章小结

本章详细梳理了 LiveKit Agents 的仓库结构。顶层采用"核心 + 插件"的 monorepo 布局；核心包内部按功能领域划分为 `voice/`、`llm/`、`stt/`、`tts/`、`inference/`、`ipc/` 等子目录；插件通过 Python 命名空间包机制共享 `livekit` 命名空间。这种结构清晰地映射了框架的架构理念——关注点分离、插件化扩展、独立部署。带着对全局结构的理解，下一章我们将深入 `Agent` 类，探究 AI 智能体的定义与生命周期管理。
