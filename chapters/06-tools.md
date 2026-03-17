# 第 6 章：Tool 系统与函数调用

> 大语言模型的核心能力是文本生成，但真正有用的 AI 智能体必须能够"做事"——查询数据库、调用 API、操控外部系统。Tool 系统赋予了 Agent 这种"从思考到行动"的能力。LiveKit Agents 的工具系统设计将函数调用视为一等公民，从装饰器定义到 JSON Schema 生成、从多提供商格式适配到 MCP 协议集成，构建了一套完整且优雅的工具调用基础设施。

## function_tool 装饰器：工具定义的起点

定义一个可供 Agent 使用的工具，只需要一个装饰器：

```python
# 文件: livekit-agents/livekit/agents/llm/tool_context.py
from livekit.agents.llm import function_tool
from livekit.agents.voice.events import RunContext

@function_tool
async def get_weather(context: RunContext, city: str) -> str:
    """获取指定城市的当前天气"""
    return f"{city} 的天气：晴，22°C"
```

这段代码背后发生了什么？`@function_tool` 装饰器将一个普通的 Python 异步函数包装为 `FunctionTool` 对象。在包装过程中，它完成了三件关键工作。

**第一，提取元信息。** 装饰器使用 `docstring_parser` 库解析函数的文档字符串，提取描述信息；读取函数签名，获取参数名称和类型注解。这些信息被封装在 `FunctionToolInfo` 数据类中：

```python
# 文件: livekit-agents/livekit/agents/llm/tool_context.py
@dataclass
class FunctionToolInfo:
    name: str
    description: str | None
    flags: ToolFlag
```

**第二，保持可调用性。** `FunctionTool` 继承了 `functools.update_wrapper` 的处理，保留了原函数的名称、文档字符串和签名信息。装饰后的对象既是一个 Tool 描述符，又是一个可直接调用的函数。

**第三，支持描述符协议。** `FunctionTool` 实现了 `__get__` 方法，使其可以作为类的方法使用。当工具函数定义在类中时，框架自动处理 `self` 参数的绑定：

```python
# 文件: livekit-agents/livekit/agents/llm/tool_context.py
def __get__(self, obj: Any, objtype: type | None = None) -> Self:
    if obj is None:
        return self
    # 将工具绑定到实例，跳过 self 参数
    bound_tool = self.__class__(self._func, self._info, instance=obj)
    sig = inspect.signature(self._func)
    params = list(sig.parameters.values())[1:]
    bound_tool.__signature__ = sig.replace(parameters=params)
    return bound_tool
```

这个设计让你可以将工具函数组织在 Agent 类中，通过 `self` 访问 Agent 的状态，而不需要任何额外的胶水代码。`find_function_tools()` 函数会自动扫描类或对象的成员，收集所有被 `@function_tool` 装饰的方法。

## 装饰器的多种使用方式

`@function_tool` 通过 `@overload` 支持多种调用形式：

```python
# 形式一：直接装饰，使用函数名和 docstring 作为元信息
@function_tool
async def search_database(ctx: RunContext, query: str) -> str:
    """搜索产品数据库"""
    ...

# 形式二：自定义名称和描述
@function_tool(name="db_search", description="在产品库中搜索商品")
async def search_database(ctx: RunContext, query: str) -> str:
    ...

# 形式三：使用原始 JSON Schema（适用于动态生成的工具）
@function_tool(raw_schema={
    "name": "db_search",
    "description": "搜索产品数据库",
    "parameters": {
        "type": "object",
        "properties": {"query": {"type": "string"}},
        "required": ["query"]
    }
})
async def search_database(ctx: RunContext, **kwargs) -> str:
    ...
```

形式三创建的是 `RawFunctionTool` 而非 `FunctionTool`。两者的区别在于：`FunctionTool` 的 JSON Schema 由框架根据类型注解自动生成，而 `RawFunctionTool` 使用开发者手动提供的 Schema。原始模式在需要精确控制 Schema 结构（如复杂的嵌套类型）或动态生成工具（如从 API 文档自动创建工具）时特别有用。

## RunContext：工具的执行环境

工具函数的第一个参数 `context: RunContext` 是框架注入的执行上下文：

```python
# 文件: livekit-agents/livekit/agents/voice/events.py
class RunContext(Generic[Userdata_T]):
    # 提供对 session、agent、userdata 的访问
    # 以及对当前语音生成句柄的控制
    ...
```

RunContext 是泛型的——它的 `Userdata_T` 类型参数与 `AgentSession[Userdata_T]` 保持一致。这意味着如果你的 Session 绑定了 `CustomerData` 类型的 userdata，在工具函数中通过 `context.session.userdata` 访问时，IDE 能正确推断类型。

RunContext 还提供了两个重要的控制方法：

- `disallow_interruptions()`：标记当前工具执行期间不允许用户打断。适用于需要完整执行的关键操作（如支付确认）。
- `wait_for_playout()`：等待当前已生成的语音播放完毕后再继续。适用于需要在"说完某句话"之后才执行动作的场景。

## ToolContext：工具的容器

ToolContext 是一个无状态的工具容器，负责管理和索引所有可用的工具：

```python
# 文件: livekit-agents/livekit/agents/llm/tool_context.py
class ToolContext:
    def __init__(self, tools: Sequence[Tool | Toolset]) -> None:
        self.update_tools(tools)
```

它在内部维护了三个索引：`_fnc_tools_map`（函数工具的名称映射）、`_provider_tools`（提供商工具列表）和 `_tool_sets`（工具集列表）。这种扁平化的索引结构使得按名称查找工具的时间复杂度为 O(1)——在工具调用的热路径上，这一点很重要。

`update_tools()` 方法还会检测重复的函数名称，并在发现时抛出异常：

```python
if tool.info.name in self._fnc_tools_map:
    raise ValueError(f"duplicate function name: {tool.info.name}")
```

这个严格的校验是有意为之的。LLM 通过函数名称来选择要调用的工具，如果存在同名工具，模型的行为将变得不可预测。在工具注册阶段就报错，比在运行时出现莫名其妙的调用失败要好得多。

## Toolset：工具的逻辑分组

当工具数量增多时，将相关的工具组织在一起变得重要。Toolset 抽象类提供了这种分组能力：

```python
# 文件: livekit-agents/livekit/agents/llm/tool_context.py
class Toolset(ABC):
    @dataclass
    class ToolCalledEvent:
        ctx: RunContext
        arguments: dict[str, Any]

    @dataclass
    class ToolCompletedEvent:
        ctx: RunContext
        output: Any | Exception | None

    @property
    @abstractmethod
    def tools(self) -> list[Tool]: ...
```

Toolset 不仅是工具的集合，还定义了工具生命周期事件——`ToolCalledEvent` 和 `ToolCompletedEvent`。这使得开发者可以在 Toolset 级别统一处理日志记录、权限校验、性能监控等横切关注点，而不需要在每个工具函数中重复这些逻辑。

## 工具 Schema 的提供商格式转换

LLM 不仅需要知道有哪些工具可用，还需要每个工具的 JSON Schema 描述来理解参数结构。ToolContext 的 `parse_function_tools()` 方法负责这个转换：

```python
# 文件: livekit-agents/livekit/agents/llm/tool_context.py
def parse_function_tools(
    self,
    format: Literal["openai", "google", "aws", "anthropic"] | str,
    **kwargs: Any,
) -> list[dict[str, Any]]:
    if format == "openai":
        return _provider_format.openai.to_fnc_ctx(self, **kwargs)
    elif format == "google":
        return _provider_format.google.to_fnc_ctx(self, **kwargs)
    elif format == "anthropic":
        return _provider_format.anthropic.to_fnc_ctx(self, **kwargs)
    elif format == "aws":
        return _provider_format.aws.to_fnc_ctx(self, **kwargs)
    ...
```

各提供商的工具 Schema 格式差异同样显著。OpenAI 使用嵌套在 `"function"` 键下的结构，支持 `strict` 模式强制参数校验；Anthropic 直接使用顶层的 `input_schema` 字段；Google 的 Gemini 使用 `functionDeclarations` 数组。每个转换器处理这些差异，开发者只需要用 Python 类型注解定义参数，框架自动生成正确的 Schema。

OpenAI 转换器还支持一个 `strict` 参数，启用后会在 Schema 中设置 `"strict": true`，要求模型严格遵守参数类型约束。这个选项对于需要精确参数的工具（如数据库查询）特别重要。

## 工具执行流程

当 Agent 在对话中需要调用工具时，整个执行流程跨越了多个模块。让我们追踪一次完整的工具调用。

**第一步：LLM 返回函数调用。** 在 `voice/generation.py` 的 LLM 推理任务中，框架监听 LLM 响应流中的 `function_call` 数据块。当检测到工具调用时，将其解析为 `FunctionCall` 对象并写入函数调用通道。

**第二步：参数解析与函数执行。** `_execute_tools_task` 从通道中读取函数调用，通过 `tool_ctx.function_tools` 映射找到对应的工具函数，使用 `prepare_function_arguments()` 将 JSON 参数转换为 Python 调用参数，然后异步执行工具函数。多个工具调用会以 `asyncio.create_task()` 并发执行。

**第三步：结果写回 ChatContext。** 工具执行完成后，`FunctionCall` 和 `FunctionCallOutput` 被添加到对话历史中。

**第四步：带上下文重新推理。** 如果工具执行结果需要 LLM 的进一步处理（`_reply_required` 为 `True`），框架将更新后的 ChatContext 再次发送给 LLM。这次 LLM 能看到工具的返回结果，可以据此生成文本回复或发起更多的工具调用。

**第五步：迭代控制。** 步骤二到四可能循环多次。AgentSession 通过 `max_tool_steps` 参数（默认值 3）限制最大迭代次数。当达到上限时，框架设置 `tool_choice="none"`，强制 LLM 生成文本回复而非继续调用工具：

```python
# 文件: livekit-agents/livekit/agents/voice/agent_activity.py
max_steps_reached = speech_handle.num_steps >= self._session.options.max_tool_steps + 1
# 如果达到上限，后续推理使用 tool_choice="none"
```

这个 3 次的默认上限是一个经过深思熟虑的工程权衡。太小会限制 Agent 处理复杂任务的能力（有些任务确实需要多步工具调用），太大则可能让模型陷入无意义的循环调用，浪费计算资源并延长用户等待时间。在实时语音场景中，用户对延迟极度敏感，3 次迭代已经可能意味着数秒的等待。

## 错误处理：ToolError 与 StopResponse

框架提供了两种专用异常来控制工具执行的行为：

```python
# 文件: livekit-agents/livekit/agents/llm/tool_context.py
class ToolError(Exception):
    def __init__(self, message: str) -> None:
        """异常消息会作为工具输出返回给 LLM"""
        self._message = message

class StopResponse(Exception):
    def __init__(self) -> None:
        """阻止 Agent 为当前工具调用生成回复"""
        ...
```

`ToolError` 的设计很巧妙——它的错误消息会作为 `FunctionCallOutput` 返回给 LLM。这意味着 LLM 能够"看到"错误信息并据此调整策略。比如，当 `get_weather` 工具因为城市名无效而失败时，LLM 可以向用户询问正确的城市名称，而不是简单地报告系统错误。

`StopResponse` 则用于更特殊的场景——当工具函数决定"这次不需要 Agent 说话"时抛出。例如，一个"转接人工客服"的工具在完成转接后，可能不希望 Agent 再说任何话。

## MCP 集成：连接外部工具服务器

Model Context Protocol（MCP）是一种标准化的协议，允许 Agent 连接到外部工具服务器。LiveKit Agents 在 `llm/mcp.py` 中提供了完整的 MCP 集成：

```python
# 文件: livekit-agents/livekit/agents/llm/mcp.py
class MCPServerHTTP(MCPServer):
    def __init__(
        self,
        *,
        url: str,
        transport_type: str = "auto",
        allowed_tools: list[str] | None = None,
        ...
    ) -> None:
        ...

class MCPServerStdio(MCPServer):
    def __init__(
        self,
        *,
        command: str,
        args: list[str],
        ...
    ) -> None:
        ...
```

MCP 集成支持两种传输方式。`MCPServerHTTP` 支持 HTTP 传输（Streamable HTTP 和 SSE），适用于远程 MCP 服务器。它还支持智能的传输类型自动检测——URL 以 `/mcp` 结尾时使用 Streamable HTTP，否则使用 SSE。`MCPServerStdio` 通过标准输入输出与本地子进程通信，适用于本地 MCP 工具。

MCP 工具在框架内部被转换为 `RawFunctionTool`（别名为 `MCPTool`），与本地定义的工具享有完全相同的待遇——它们出现在同一个 ToolContext 中，使用相同的 Schema 转换逻辑，遵循相同的执行流程。这种统一的抽象意味着 Agent 和 LLM 不需要区分工具是本地定义的还是来自 MCP 服务器的。

`allowed_tools` 参数提供了安全边界——你可以限制 Agent 只能使用 MCP 服务器提供的部分工具，而不是全部。这在连接功能丰富但不是所有功能都适合当前 Agent 的 MCP 服务器时非常有用。

## ToolFlag：工具的行为标记

ToolFlag 是一个 Flag 枚举，用于标记工具的特殊行为：

```python
# 文件: livekit-agents/livekit/agents/llm/tool_context.py
class ToolFlag(Flag):
    NONE = 0
    IGNORE_ON_ENTER = auto()
```

`IGNORE_ON_ENTER` 标记告诉框架在 Agent 首次进入会话时不要向 LLM 提供这个工具。这对于只在特定对话阶段才应该可用的工具很有用——例如，一个"结束对话"的工具可能只应在用户明确表达结束意图后才出现。

## 设计哲学：工具是一等公民

纵观整个 Tool 系统的设计，一个清晰的理念贯穿始终：**工具不是附加功能，而是框架的核心组成部分**。

这体现在多个层面。首先，工具定义的 API 极为简洁——一个装饰器加上类型注解就够了，不需要手动编写 JSON Schema。其次，工具的执行与 LLM 推理深度集成在同一个管道中，而不是作为外部回调存在。第三，错误处理是语义化的——`ToolError` 的消息直接参与 LLM 的推理，而不是被吞掉或者变成通用错误。第四，MCP 协议的集成让工具的来源透明化——无论是本地函数还是远程服务，对 Agent 和 LLM 来说都是一样的。

这种"一等公民"的设计选择反映了一个实践经验：在实际的 AI 应用中，Agent 的价值很大程度上取决于它能调用的工具。一个能流畅对话但无法查询订单、无法操作系统的 Agent，在生产环境中的用处有限。将工具系统设计得足够好用、足够可靠，是让开发者真正用好这个框架的关键。

## 本章小结

LiveKit Agents 的 Tool 系统以 `@function_tool` 装饰器为入口，通过 Python 类型注解自动生成 JSON Schema，经由 `_provider_format/` 下的转换模块适配 OpenAI、Anthropic、Google、AWS 等多家提供商的格式。`RunContext` 为工具函数提供了会话感知的执行环境，`ToolContext` 作为无状态容器管理工具的注册与索引，`Toolset` 支持工具的逻辑分组和生命周期事件。工具执行遵循"调用 → 结果回写 → 重新推理"的循环，由 `max_tool_steps` 参数保护不会无限循环。MCP 集成则将工具的边界从本地函数扩展到了整个 MCP 生态。下一章我们将把视线从数据和工具转向音频管道，看看语音数据如何在 VAD、STT、LLM、TTS 之间流式传递。
