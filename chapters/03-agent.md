# 第 3 章：Agent 与生命周期

> 在 LiveKit Agents 框架中，`Agent` 是最核心的概念之一——它代表了"AI 智能体是谁"这个问题的答案。它的指令定义了人设，它的工具定义了能力，它的对话上下文定义了记忆。但 `Agent` 本身是轻量的、无状态的，真正驱动它运行的是 `AgentSession`。理解这两者的分工与协作，是掌握框架设计的关键一步。

## Agent 类：智能体的身份定义

`Agent` 类定义在 `livekit-agents/livekit/agents/voice/agent.py` 中。从代码量来看，它出人意料地简洁——这恰恰体现了其设计意图：Agent 是一个轻量的身份容器，而非重型的运行时引擎。

### 构造参数

```python
# 文件: livekit-agents/livekit/agents/voice/agent.py
class Agent:
    def __init__(
        self,
        *,
        instructions: str | Instructions = "",
        tools: list[Tool | Toolset] = [],
        chat_ctx: ChatContext | None = None,
        stt: str | STT | None = None,
        llm: str | LLM | None = None,
        tts: str | TTS | None = None,
        vad: str | VAD | None = None,
    ): ...
```

让我们逐一理解每个参数的设计意图：

**`instructions`：系统提示。** 这是定义 Agent "人设"的核心参数。它可以是一个简单的字符串，也可以是一个 `Instructions` 对象（稍后详述）。系统提示会作为对话历史的第一条消息发送给 LLM，引导模型的行为风格和能力边界。

**`tools`：可用工具列表。** 工具使 Agent 能够执行具体操作——查询数据库、调用 API、控制设备等。每个工具可以是一个 `Tool` 对象（通常通过 `@function_tool` 装饰器创建），也可以是一个 `Toolset`（工具集合，如 MCP 服务器提供的工具组）。

**`chat_ctx`：对话上下文。** 一个 `ChatContext` 实例，包含了 Agent 的初始对话历史。如果不传，框架会自动创建一个空的上下文。这个参数使得你可以在创建 Agent 时预设一些对话内容，比如之前交互的摘要。

**`stt`/`llm`/`tts`/`vad`：模型覆盖。** 这四个参数允许在 Agent 级别覆盖 `AgentSession` 的默认模型配置。为什么需要这个能力？考虑一个场景：会话中的主 Agent 使用 GPT-4o 进行通用对话，但当需要切换到一个专业的医疗问诊 Agent 时，你可能希望使用经过医疗微调的模型。Agent 级别的模型覆盖正是为此设计的。

### 为什么 Agent 接受字符串形式的模型标识

注意 `stt`、`llm`、`tts`、`vad` 参数同时接受字符串和对象两种形式。字符串形式（如 `"openai/gpt-4o"`）是框架推理层（`inference/` 模块）提供的语法糖——它在运行时被解析为对应的插件实例。

这种双重接口的设计兼顾了两个需求：简单场景下用字符串快速指定，复杂场景下用对象进行精细配置。例如，当你需要传入自定义参数时，可以直接构造插件对象：

```python
from livekit.plugins.openai import LLM

agent = Agent(
    instructions="You are a creative writer",
    llm=LLM(model="gpt-4o", temperature=0.9)
)
```

## Instructions 类：模态感知的提示

`Instructions` 类定义在 `livekit-agents/livekit/agents/llm/chat_context.py` 中，它解决了一个实际问题：同一个 Agent 在语音模态和文本模态下可能需要不同的行为风格。

```python
# 文件: livekit-agents/livekit/agents/llm/chat_context.py
instructions = Instructions(
    audio="Respond conversationally with natural speech patterns. "
          "Keep answers brief and use casual language.",
    text="Respond in a formal, structured tone. "
         "Use bullet points and clear formatting."
)
```

当 Agent 通过语音与用户交互时，框架使用 `audio` 指令；当通过文本聊天交互时，使用 `text` 指令。这种区分是有充分理由的——适合朗读的文本和适合阅读的文本有着截然不同的特征。语音回复应当简短、口语化、避免复杂的列表结构；文本回复则可以更长、更结构化。

如果只传入一个普通字符串作为 `instructions`，它会被同时用于两种模态——对于大多数场景来说这就足够了。`Instructions` 类是为那些需要精细控制的高级场景准备的。

## Agent 的只读属性

`Agent` 提供了一组只读属性来访问其内部状态：

- **`id`**：Agent 的唯一标识符，自动生成。用于在日志和遥测数据中追踪特定 Agent 实例。
- **`instructions`**：当前的系统提示。返回 `str` 或 `Instructions` 对象。
- **`tools`**：当前注册的工具列表。
- **`chat_ctx`**：当前的对话上下文。

这些属性被设计为只读是有意为之的。Agent 的状态变更应当通过明确的方法调用（如 `session.update_agent()`）来进行，而不是通过直接修改属性。这种设计使得状态变更可以被框架拦截和处理——例如，当 Agent 的工具列表变化时，框架需要通知 LLM 更新可用的 function 定义。

## Agent 生命周期回调

`Agent` 类定义了两个关键的生命周期回调方法，开发者可以通过重写它们来插入自定义逻辑：

### on_enter：Agent 激活时

```python
# 文件: livekit-agents/livekit/agents/voice/agent.py
class MyAgent(Agent):
    async def on_enter(self):
        """当 Agent 成为会话中的活跃 Agent 时调用"""
        # 加载用户偏好
        user_prefs = await load_user_preferences(self.session.user_id)
        # 发送欢迎消息
        await self.session.say(f"你好！上次我们聊到了{user_prefs.last_topic}。")
```

`on_enter()` 在 Agent 成为当前会话活跃 Agent 时被调用。这包括两种情况：会话首次启动时的初始 Agent，以及通过 Agent 切换（handoff）接管会话的新 Agent。

这个回调的典型用途包括：加载用户特定的配置、发送欢迎语、初始化外部资源连接等。它是异步的（`async`），可以安全地执行 I/O 操作。

### on_exit：Agent 离开时

```python
# 文件: livekit-agents/livekit/agents/voice/agent.py
class MyAgent(Agent):
    async def on_exit(self):
        """当 Agent 不再是活跃 Agent 时调用"""
        # 保存对话摘要
        summary = await summarize_conversation(self.chat_ctx)
        await save_to_database(summary)
```

`on_exit()` 在 Agent 失去活跃状态时调用——通常是因为另一个 Agent 接管了会话。这个回调适合执行清理工作：保存对话状态、释放外部资源、记录日志等。

生命周期回调的设计遵循了一个原则：**让 Agent 能够感知自己在会话中的"进出"，从而管理自己的资源**。这在多 Agent 切换的场景中尤为重要。

## Agent 切换（Handoff）

LiveKit Agents 支持在同一个会话中动态切换 Agent。这通过 `session.update_agent()` 方法实现：

```python
# 文件: 示例代码
class TriageAgent(Agent):
    def __init__(self):
        super().__init__(
            instructions="你是一个分诊助手。判断用户需要哪个部门的帮助。",
            tools=[self.transfer_to_billing, self.transfer_to_tech]
        )

    @function_tool
    async def transfer_to_billing(self):
        """将用户转接到账单部门"""
        billing_agent = BillingAgent()
        await self.session.update_agent(billing_agent)

    @function_tool
    async def transfer_to_tech(self):
        """将用户转接到技术支持"""
        tech_agent = TechSupportAgent()
        await self.session.update_agent(tech_agent)
```

当 `session.update_agent()` 被调用时，框架执行以下步骤：

1. 调用当前 Agent 的 `on_exit()` 回调
2. 替换会话中的活跃 Agent
3. 调用新 Agent 的 `on_enter()` 回调
4. 更新 LLM 的系统提示和工具定义

Agent 切换的设计动机来自真实的业务场景。在客服系统中，一个"分诊 Agent"负责理解用户意图，然后将对话转交给专业领域的 Agent（账单、技术支持、投诉处理等）。每个专业 Agent 有自己的指令、工具和行为模式。

值得注意的是，Agent 切换时**对话上下文默认是延续的**——新 Agent 可以看到之前的对话历史。这确保了用户不需要重复描述自己的问题。当然，开发者也可以在新 Agent 的 `chat_ctx` 中只保留摘要信息，以控制上下文长度。

## Agent 与 AgentSession 的分离

理解 `Agent` 和 `AgentSession` 为什么是两个独立的类，是理解框架设计的关键。

**`Agent` 回答的是"这个智能体是谁"的问题**——它的人设、能力、知识。它是声明式的（declarative），描述的是静态属性。

**`AgentSession` 回答的是"智能体如何运行"的问题**——音频流怎么处理、VAD 怎么配置、什么时候该打断、如何管理并发请求。它是命令式的（imperative），管理的是动态状态。

这种分离带来了几个具体好处：

**Agent 可复用。** 同一个 Agent 定义可以被多个 Session 使用。你可以定义一个 `CustomerServiceAgent` 类，每次有新用户连接时创建一个新的 Session，但复用同一个 Agent 定义。

**Agent 可切换。** 如前所述，一个 Session 中可以动态切换不同的 Agent。如果 Agent 和 Session 是同一个对象，切换就意味着销毁整个运行时环境再重建——这不仅浪费资源，还会导致音频流中断。

**关注点分离。** Agent 的开发者只需要关心业务逻辑——写好指令、定义好工具。Session 的复杂性（音频处理、流式管道、WebRTC 交互）被完全封装在框架内部。

从设计模式的角度看，这类似于 MVC 中 Model 和 Controller 的分离，或者 React 中组件（Component）和渲染引擎（Reconciler）的分离。定义"是什么"和管理"怎么运行"是两个正交的关注点，将它们耦合在一起只会增加复杂性。

## agent_activity：执行循环

`livekit-agents/livekit/agents/voice/agent_activity.py` 实现了 Agent 的执行循环（execution loop）。当一个 Agent 在 Session 中激活时，`agent_activity` 负责驱动整个交互流程：

1. 监听来自 RoomIO 的用户音频输入
2. 将音频送入 VAD 检测语音段落
3. 将检测到的语音段落送入 STT 获取文本
4. 将文本作为用户消息添加到 ChatContext
5. 调用 LLM 生成回复（流式）
6. 将 LLM 的流式输出送入 TTS 合成语音
7. 将合成的语音通过 RoomIO 发送到房间

这个循环并非简单的线性管道——它需要处理大量的边界情况。比如：用户在 Agent 说话时打断了怎么办？LLM 调用了一个工具需要等待结果怎么办？TTS 合成失败了怎么降级？`agent_activity` 正是处理这些复杂交互逻辑的地方。

`agent_activity` 被设计为一个独立模块而非 `AgentSession` 的内部方法，原因是它的生命周期与 Agent 而非 Session 绑定。当 Agent 切换时，旧 Agent 的 activity 被终止，新 Agent 的 activity 被创建。Session 本身持续存在，但 activity 随 Agent 更替。

## 完整生命周期示例

让我们通过一个完整示例把以上概念串联起来：

```python
# 文件: 示例代码
from livekit.agents import AgentSession, Agent, cli
from livekit.agents.llm import function_tool

class ReceptionistAgent(Agent):
    def __init__(self):
        super().__init__(
            instructions="你是一个前台接待助手。帮助用户找到正确的服务。",
            tools=[self.book_appointment, self.check_hours]
        )

    async def on_enter(self):
        # Agent 被激活时执行
        print(f"ReceptionistAgent {self.id} activated")

    async def on_exit(self):
        # Agent 被替换时执行
        print(f"ReceptionistAgent {self.id} deactivated")

    @function_tool
    async def book_appointment(self, date: str, service: str):
        """为用户预约服务"""
        result = await api.create_booking(date=date, service=service)
        return f"已为您预约 {date} 的 {service} 服务。"

    @function_tool
    async def check_hours(self, department: str):
        """查询部门营业时间"""
        hours = await api.get_hours(department)
        return f"{department} 的营业时间是 {hours}。"

server = cli.create_server()

@server.rtc_session()
async def entrypoint(ctx):
    session = AgentSession(
        stt="deepgram/nova-3",
        llm="openai/gpt-4o",
        tts="cartesia/sonic"
    )
    agent = ReceptionistAgent()
    await session.start(agent=agent, room=ctx.room)
    # 此时：
    # 1. Session 创建并初始化所有组件
    # 2. agent.on_enter() 被调用
    # 3. agent_activity 启动执行循环
    # 4. Agent 开始监听房间音频并响应
```

这个例子展示了一个接待员 Agent 的完整定义：它有自己的指令和工具，通过生命周期回调感知激活与退出，通过 `session.start()` 进入运行状态。

## 本章小结

本章深入分析了 `Agent` 类的设计与生命周期管理。`Agent` 是一个轻量的身份容器，通过 `instructions`、`tools`、`chat_ctx` 定义智能体的人设与能力，通过 `on_enter()` 和 `on_exit()` 回调感知生命周期事件。它与 `AgentSession` 的分离体现了"声明是什么"与"管理怎么运行"的正交关注点分离。Agent 切换机制使得多 Agent 协作成为可能，而 `agent_activity` 模块则驱动着 Agent 激活期间的完整交互循环。下一章，我们将进入 `AgentSession` 的内部，探究会话管理的核心机制。
