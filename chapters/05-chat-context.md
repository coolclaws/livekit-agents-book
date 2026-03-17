# 第 5 章：ChatContext 与 Instructions

> 大语言模型的"记忆"完全依赖于每次请求时传入的上下文窗口。对话历史的管理——哪些消息该保留、以什么格式传递给哪个模型、如何在并发环境中保持一致性——是 Agent 框架中看似简单实则暗藏陷阱的核心问题。LiveKit Agents 通过 ChatContext 类给出了一套精心设计的解决方案，同时通过 Instructions 类引入了模态感知的指令系统。

## ChatContext：对话历史的容器

ChatContext 定义在 `livekit-agents/livekit/agents/llm/chat_context.py` 中，是整个对话系统的数据中枢。它的核心结构出人意料地简洁：

```python
# 文件: livekit-agents/livekit/agents/llm/chat_context.py
class ChatContext:
    def __init__(self):
        self._items: list[ChatItem] = []
```

`items` 是一个有序的 `ChatItem` 列表，按照时间顺序记录对话中的每一个条目。ChatContext 的设计哲学是**忠实记录，按需转换**——它以一种与具体 LLM 提供商无关的中间格式存储对话历史，在实际调用模型时再转换为目标格式。

为什么不直接使用 OpenAI 的消息格式？因为 LiveKit Agents 支持多家 LLM 提供商，每家的 API 格式差异显著。如果以某一家的格式作为内部表示，切换提供商时就需要在不同格式之间做"翻译"，而这种翻译往往会丢失信息。统一的中间格式避免了这个问题。

## ChatItem：对话的原子单位

ChatItem 是一个联合类型（discriminated union），涵盖了对话中可能出现的所有条目类型：

```python
# 文件: livekit-agents/livekit/agents/llm/chat_context.py
ChatItem = ChatMessage | FunctionCall | FunctionCallOutput | AgentHandoff | ConfigUpdate
```

让我们逐一理解每种类型的角色。

**ChatMessage** 是最常见的条目，代表用户或 Agent 发送的一条消息。它包含角色（`role`）、内容（`content`）、可选的指标数据（`metrics`）和元数据（`metadata`）。内容不仅限于文本——ChatMessage 支持多模态内容，包括图片（`ImageContent`）和音频（`AudioContent`）。

**FunctionCall** 记录 LLM 发起的工具调用——函数名和参数。它与 ChatMessage 分离为独立的类型，而不是嵌套在消息内部，这是因为在多步工具调用场景中，一次 LLM 回复可能同时包含文本内容和多个工具调用，将它们扁平化为独立条目更便于管理和查询。

**FunctionCallOutput** 对应工具调用的返回结果。它通过 `call_id` 与对应的 FunctionCall 关联。这种显式的关联关系让框架在构造 LLM 请求时能够正确地将调用和结果配对——这是所有 LLM 提供商都要求的。

**AgentHandoff** 记录 Agent 之间的切换事件。在复杂的多 Agent 系统中，一个 Agent 可能将对话转交给另一个更专业的 Agent，这个事件需要被记录在对话历史中。

**ConfigUpdate** 则记录会话配置的动态变更，如指令更新或模型切换。

## add_message()：时间有序的消息插入

向 ChatContext 添加消息的主要方法是 `add_message()`：

```python
# 文件: livekit-agents/livekit/agents/llm/chat_context.py
def add_message(self, role: str, content: str | list) -> ChatMessage:
    ...
```

这个方法有一个不太直观但非常重要的行为：它不是简单地将新消息追加到列表末尾，而是根据消息的**创建时间戳**插入到正确的位置，以维持时间顺序。

为什么需要这种复杂性？因为在实时语音交互中，消息的产生是异步的。用户的语音转录和 Agent 的回复可能几乎同时完成，但它们被添加到 ChatContext 的时机取决于各自的处理链路延迟。按创建时间排序而非插入时间排序，保证了对话历史的逻辑顺序与实际发言顺序一致。

## copy()：并发安全的快照机制

`copy()` 方法是 ChatContext 最关键的设计之一：

```python
# 文件: livekit-agents/livekit/agents/llm/chat_context.py
def copy(self,*, exclude: ... = None) -> ChatContext:
    ...
```

它创建当前对话历史的一份独立快照。这个方法的存在回答了一个核心问题：**当 LLM 正在推理时，新的用户消息到达了怎么办？**

考虑这个时序：

1. 用户说了一句话，触发 LLM 推理
2. LLM 推理需要 2 秒
3. 在这 2 秒内，用户又说了一句话
4. STT 将新的话转录完成，添加到 ChatContext

如果 LLM 推理直接引用 ChatContext 的 `items` 列表，那么在推理过程中列表的内容会发生变化——这可能导致不可预测的行为。`copy()` 在推理开始前创建一份快照，LLM 基于这份冻结的快照进行推理，而新消息被安全地添加到原始的 ChatContext 中，等待下一轮推理。

`copy()` 还支持 `exclude` 参数，可以在复制时过滤掉特定类型的条目或特定的工具调用。这在构造不同用途的上下文时非常有用——比如在做对话摘要时，你可能想排除所有的工具调用细节。

## _ReadOnlyChatContext：防止意外修改

框架还提供了一个 `_ReadOnlyChatContext` 子类，通过 `_ImmutableList` 包装器阻止对 `items` 列表的修改操作：

```python
# 文件: livekit-agents/livekit/agents/llm/chat_context.py
class _ReadOnlyChatContext(ChatContext):
    # items 被包装为不可变列表
    # append, insert, extend 等操作会抛出异常
    ...
```

这个只读版本被用在事件回调等场景中——当框架向外部代码暴露 ChatContext 时，使用只读版本防止外部代码意外修改对话历史。这是一种"防御性编程"的典型实践，在多组件协作的框架中尤为重要。

## Instructions：模态感知的指令系统

Instructions 类的设计体现了 LiveKit Agents 对语音场景的深刻理解：

```python
# 文件: livekit-agents/livekit/agents/llm/chat_context.py
class Instructions:
    def __init__(self, *, audio: str | None = None, text: str | None = None):
        self.audio = audio
        self.text = text
```

它继承自 `str`，同时维护了两个变体：`audio`（语音模态下使用的指令）和 `text`（文本模态下使用的指令）。`as_modality()` 方法允许根据当前输入模态切换指令变体。

为什么同一个 Agent 需要不同模态的指令？因为用户通过语音和文字交互时的行为模式截然不同。语音场景下，你可能需要这样的指令："回答要简洁，每次不超过两句话，因为用户在等待你说完才能回话。" 而文本场景下，同一个 Agent 可以使用更详细的指令："可以使用 Markdown 格式，给出分步骤的详细回答。"

这种设计使得一个 Agent 可以同时服务于语音和文本渠道，而不需要为每种模态创建独立的 Agent 配置。指令在运行时根据实际的输入模态动态切换。

## 多模态内容支持

ChatContext 不仅支持文本消息，还原生支持图片和音频内容：

```python
# 文件: livekit-agents/livekit/agents/llm/chat_context.py
class ImageContent:
    # 支持 URL 引用或直接的 VideoFrame 数据
    # 可选的尺寸调整参数
    ...

class AudioContent:
    # 包含音频帧数据
    # 可选的文本转录
    ...
```

`ImageContent` 支持两种输入方式：通过 URL 引用外部图片，或者直接传入 `VideoFrame` 对象（例如从 WebRTC 房间捕获的视频帧）。`AudioContent` 则携带原始音频帧和可选的转录文本。

这种多模态支持不是事后添加的——它从 ChatContext 的最底层就被考虑到了。每条 ChatMessage 的 `content` 字段可以是纯文本字符串，也可以是一个混合了文本、图片和音频的列表。这反映了 LiveKit Agents 的核心定位：它不是一个为文本设计然后"支持"语音的框架，而是一个从第一天就为多模态交互而生的框架。

## 提供商格式转换

ChatContext 存储的是提供商无关的中间格式，但最终要转换为具体 LLM 提供商的 API 格式。这个转换工作由 `_provider_format/` 目录下的模块完成：

```
livekit-agents/livekit/agents/llm/_provider_format/
├── __init__.py
├── openai.py      # OpenAI Messages + Tools 格式
├── anthropic.py   # Anthropic System prompt + Messages 格式
├── google.py      # Google Contents 格式
├── aws.py         # AWS Converse API 格式
└── mistralai.py   # Mistral AI Messages 格式
```

每个模块提供 `to_chat_ctx()` 和 `to_fnc_ctx()` 函数，分别将 ChatContext 和 ToolContext 转换为对应提供商的格式。

为什么需要五个独立的转换器而不是一个通用的？因为各家提供商的差异远不止字段名称不同那么简单。以系统指令为例：OpenAI 将其作为角色为 `"system"` 的消息放在消息列表中；Anthropic 则有独立的 `system` 参数，不在消息列表内；Google 的 Gemini API 使用 `system_instruction` 字段。工具调用的格式差异更大——OpenAI 使用 `function_call`/`tool_calls`，Anthropic 使用 `tool_use` 内容块，Google 使用 `functionCall` 结构。

让我们以 OpenAI 转换器为例，看看它如何处理工具调用的分组：

```python
# 文件: livekit-agents/livekit/agents/llm/_provider_format/openai.py
def to_chat_ctx(chat_ctx: ChatContext, ...) -> list[dict]:
    # 将相邻的 FunctionCall 和 FunctionCallOutput
    # 分组为 OpenAI 要求的 tool_calls + tool 消息对
    ...
```

OpenAI 的 API 要求所有工具调用结果必须紧跟在包含 `tool_calls` 的 assistant 消息之后。如果 ChatContext 中的条目顺序不符合这个要求（比如中间插入了用户消息），转换器需要智能地重新组织消息顺序。这种提供商特有的约束被封装在各自的转换模块中，不会泄漏到 ChatContext 的通用接口。

## truncate() 与 _summarize()：上下文窗口管理

LLM 的上下文窗口是有限的，而对话可能持续很长时间。ChatContext 提供了两种策略来应对：

```python
# 文件: livekit-agents/livekit/agents/llm/chat_context.py
def truncate(self, *, max_items: int) -> ChatContext:
    # 保留最初的指令和最近的 N 个条目
    ...
```

`truncate()` 是简单粗暴的截断——只保留最近的 N 个条目，同时确保初始指令（Instructions）不会被截掉。它适用于对历史上下文要求不高的场景。

`_summarize()` 则更加精细——它使用 LLM 对较早的对话历史进行摘要压缩，将大量的历史消息替换为一段简洁的摘要文本，同时保留最近的几轮对话原文。这种方式在保持上下文理解的同时，显著减少了 token 消耗。

## merge()：多源上下文合并

`merge()` 方法支持将两个 ChatContext 合并为一个，同时防止重复条目：

```python
# 文件: livekit-agents/livekit/agents/llm/chat_context.py
def merge(self, other: ChatContext) -> ChatContext:
    # 基于条目 ID 去重
    # 保持时间顺序
    ...
```

这个方法在 Agent 切换场景中特别有用。当一个对话从 Agent A 切换到 Agent B 时，Agent B 可能有自己的初始上下文，需要与 Agent A 积累的对话历史合并。`merge()` 通过条目 ID 去重，确保不会出现重复的消息。

## 本章小结

ChatContext 是 LiveKit Agents 对话系统的数据基石。它以提供商无关的中间格式存储完整的对话历史，通过 `copy()` 机制解决异步推理中的并发安全问题，通过 `_ReadOnlyChatContext` 防止外部代码的意外修改。Instructions 类引入了模态感知的指令设计，让同一个 Agent 能够在语音和文本场景中使用不同的提示策略。`_provider_format/` 目录下的五个转换模块将通用的中间格式翻译为各家 LLM 提供商的特定 API 格式，将提供商差异封装在明确的边界内。在下一章中，我们将探讨 ChatContext 的亲密伙伴——Tool 系统，看看 Agent 如何通过函数调用与外部世界交互。
