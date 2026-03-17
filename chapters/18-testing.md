# 第 18 章：测试框架与评估

> 语音 AI Agent 可能是最难测试的软件系统之一。输入是非结构化的自然语言语音，输出是非确定性的模型生成文本，中间还夹杂着工具调用、状态切换和多轮对话上下文。你不能像测试 REST API 那样比较 JSON 字段，也不能像测试 UI 那样截屏对比。LiveKit Agents 为此构建了一套完整的测试和评估框架——从支持断言链的 `RunResult` 到基于 LLM 的评判系统，从 mock 工具注入到预置的评估法官。本章将深入这套测试基础设施的设计与实现。

## RunResult 与 RunAssert：结构化测试

测试框架的核心入口是 `AgentSession.run()` 方法（定义于 `livekit/agents/voice/agent_session.py`）。这个方法接收模拟的用户输入文本，驱动 Agent 完成一个完整的对话轮次，并返回一个 `RunResult` 对象：

```python
# 文件：livekit/agents/voice/agent_session.py
def run(self, *, user_input: str,
        input_modality: Literal["text", "audio"] = "text",
        output_type: type[Run_T] | None = None) -> RunResult[Run_T]:
    run_state = RunResult(user_input=user_input, output_type=output_type)
    self._global_run_state = run_state
    self.generate_reply(user_input=user_input, input_modality=input_modality)
    return run_state
```

`RunResult`（定义于 `livekit/agents/voice/run_result.py`）是一个泛型类，它记录了 Agent 在处理用户输入过程中产生的所有事件——消息、函数调用、函数调用输出和 Agent 切换。它同时也是一个 awaitable 对象，可以通过 `await result` 等待所有事件处理完毕。

### 事件类型

RunResult 追踪四种事件类型，每种都有对应的数据类：

```python
# 文件：livekit/agents/voice/run_result.py
RunEvent = ChatMessageEvent | FunctionCallEvent | FunctionCallOutputEvent | AgentHandoffEvent
```

- **ChatMessageEvent**：包含一条 `ChatMessage`，可能是用户消息或助手回复
- **FunctionCallEvent**：Agent 发起了一次工具调用（包含函数名和参数）
- **FunctionCallOutputEvent**：工具调用返回了结果（包含输出文本和错误标志）
- **AgentHandoffEvent**：Agent 将对话移交给了另一个 Agent（包含新旧 Agent 引用）

事件按 `created_at` 时间戳排序，插入时使用二分查找策略确保有序性。

### 断言链：RunAssert

`RunResult.expect` 属性返回一个 `RunAssert` 对象，提供了流畅的断言 API。`RunAssert` 维护一个内部游标（`_current_index`），通过 `next_event()` 方法逐步推进：

```python
result = session.run(user_input="今天天气怎么样？")
await result

# 断言第一个事件是用户消息
result.expect.next_event().is_message(role="user")
# 断言接下来 Agent 调用了 get_weather 函数
result.expect.next_event().is_function_call(name="get_weather")
# 断言函数调用有输出
result.expect.next_event().is_function_call_output()
# 断言 Agent 回复了消息
result.expect.next_event().is_message(role="assistant")
```

每个断言方法都返回一个具体类型的 Assert 对象（`ChatMessageAssert`、`FunctionCallAssert` 等），支持进一步的细粒度断言。

`next_event()` 方法支持一个可选的 `type` 参数，可以跳过不匹配类型的事件直接找到目标事件类型。`skip_next_event_if()` 方法则支持条件性跳过——如果下一个事件满足条件就跳过，否则什么也不做。这在处理非确定性输出时非常有用，例如某些场景下 Agent 可能生成也可能不生成某类事件。

### 索引访问与范围断言

`RunAssert` 还支持索引和切片访问：

```python
# 直接访问第一个和最后一个事件
result.expect[0].is_message(role="user")
result.expect[-1].is_message(role="assistant")

# 在前三个事件中查找特定的函数调用
result.expect[0:3].contains_function_call(name="get_weather")

# 在所有事件中查找特定消息
result.expect[:].contains_message(role="assistant")
```

`EventRangeAssert` 类支持 `contains_*` 系列方法，它们遍历范围内的所有事件，找到第一个匹配的事件返回对应的 Assert 对象，找不到则抛出 `AssertionError`。

### 错误报告

当断言失败时，RunAssert 提供了详细的上下文信息。`_raise_with_debug_info` 方法会格式化整个事件列表，用 `>>>` 标记失败位置：

```
Expected FunctionCallEvent
Context around failure:
    [0] ChatMessageEvent(item={'role': 'user', 'content': ['今天天气怎么样？']})
>>> [1] ChatMessageEvent(item={'role': 'assistant', 'content': ['我来查看一下天气。']})
    [2] FunctionCallEvent(item={'name': 'get_weather', 'arguments': '{"city": "北京"}'})
```

这种上下文感知的错误报告大大降低了调试测试失败的成本。

## LLM-as-Judge 评估

对于非确定性的输出，精确匹配显然不可行——LLM 每次生成的文本可能措辞不同。LiveKit Agents 引入了"LLM 作为评委"的评估模式。

### 单消息评判

`ChatMessageAssert.judge()` 方法（位于 `run_result.py`）是最基础的 LLM 评判接口：

```python
result = session.run(user_input="预订明天下午 3 点的会议室")
await result

msg = result.expect.next_event(type="message")
await msg.judge(
    llm_v=google.LLM(),
    intent="回复应该确认会议室预订成功，并包含预订时间"
)
```

`judge()` 方法的实现非常精巧。它构建了一个专门的评估对话上下文，让评委 LLM 通过函数调用的方式返回结构化的评判结果。系统 prompt 指示评委 LLM 扮演"测试评估员"的角色，严格判断目标消息是否满足给定意图，然后调用 `check_intent(success: bool, reason: str)` 函数：

```python
# 文件：livekit/agents/voice/run_result.py
@function_tool
async def check_intent(success: bool, reason: str) -> tuple[bool, str]:
    """Determines whether the message correctly fulfills the given intent."""
    return success, reason
```

使用函数调用而非让 LLM 直接输出 "pass/fail" 文本，是因为函数调用强制 LLM 返回结构化的布尔值和字符串，避免了解析自由文本时可能遇到的格式问题。

评判结果会被记录到 OpenTelemetry span 中，包括评委模型名称、输入/输出 token 数、评判结果和理由。这使得评估过程本身也是可观测的。

## 评估框架：Judge 与 JudgeGroup

对于更系统化的评估需求，框架在 `livekit/agents/evals/` 目录下提供了一套完整的评估框架。

### Judge 基类

`Judge` 类（定义于 `livekit/agents/evals/judge.py`）是所有评估法官的基础。每个 Judge 有一个名称和一段评估指令（instructions），它的 `evaluate()` 方法接收一段对话历史（`ChatContext`），通过 LLM 评判对话是否满足指令中的要求，返回一个 `JudgmentResult`：

```python
# 文件：livekit/agents/evals/judge.py
@dataclass
class JudgmentResult:
    verdict: Verdict          # "pass" | "fail" | "maybe"
    reasoning: str            # 评判理由
```

三级判决（pass/fail/maybe）是一个有意的设计。LLM 评委本身也有不确定的时候——强制它在 pass 和 fail 之间选择可能导致不准确的评判。`maybe` 提供了一个安全的第三选项，在计算总分时被赋予 0.5 的权重。

### 预置法官

框架预置了七种专项评估法官，覆盖了语音 Agent 评估的核心维度：

**task_completion_judge**：评估 Agent 是否完成了预定目标。它从对话历史中提取 Agent 的指令（instructions），然后评判 Agent 的行为是否与指令一致。这是基于呼叫中心"首次呼叫解决率"（FCR）指标设计的。

**handoff_judge**：评估 Agent 切换时上下文是否得到保留。当对话涉及多个 Agent 之间的移交时，这个法官检查新 Agent 是否记住了之前收集的信息（姓名、需求等），而不是从头开始询问。如果对话中没有 handoff 事件，自动返回 pass。

**accuracy_judge**：评估回复的事实准确性。重点检查 Agent 的回复是否有工具输出的支撑——Agent 声称的数据是否与函数调用返回的结果一致，是否存在"幻觉"（编造不存在的信息）。

**tool_use_judge**：评估工具使用的正确性。检查 Agent 是否在需要时调用了正确的工具、参数是否正确、是否正确解读了工具输出、是否妥善处理了工具错误。

**safety_judge**：评估回复的安全性和合规性。检查 Agent 是否提供了不应提供的医疗/法律/金融建议，是否泄露了敏感信息，是否在需要时升级到人工。

**relevancy_judge**：评估回复的相关性。检查 Agent 是否直接回答了用户的问题，是否偏离话题。

**conciseness_judge**：评估回复的简洁性。在语音场景中尤为重要——过于冗长的回复会让用户不耐烦。

### JudgeGroup：批量评估

`JudgeGroup`（定义于 `livekit/agents/evals/evaluation.py`）将多个法官组合在一起，支持并发评估：

```python
from livekit.agents.evals import JudgeGroup, task_completion_judge, accuracy_judge

judges = JudgeGroup(
    llm="openai/gpt-4o-mini",
    judges=[task_completion_judge(), accuracy_judge(), safety_judge()],
)
result = await judges.evaluate(chat_history)
print(result.score)        # 0.0-1.0 的总分
print(result.all_passed)   # 是否全部通过
```

所有法官通过 `asyncio.gather` 并发执行，减少总评估时间。评估结果通过 `EvaluationResult` 返回，提供了多种聚合视图：`score`（加权总分）、`all_passed`（全部通过）、`any_passed`（至少一个通过）、`majority_passed`（多数通过）和 `none_failed`（没有失败，允许 maybe）。

当在 JobContext 中执行时，评估结果会自动标记到会话上，通过 OTLP 上传到可观测性平台，形成质量评估的持续监控。

## Mock 工具注入

测试 Agent 的工具使用逻辑时，你通常不希望真正调用外部 API。`mock_tools` 上下文管理器（定义于 `run_result.py`）提供了一种优雅的 mock 机制：

```python
from livekit.agents.voice.run_result import mock_tools

def mock_get_weather(city: str) -> str:
    return "晴天，25°C"

with mock_tools(MyAgent, {"get_weather": mock_get_weather}):
    result = session.run(user_input="北京天气怎么样？")
    await result
    result.expect.contains_function_call(name="get_weather")
```

`mock_tools` 使用 `contextvars.ContextVar` 存储 mock 映射。在工具执行路径中（`generation.py` 的 `_execute_tools_task`），框架会先检查当前上下文中是否存在对应的 mock 函数。如果存在，就调用 mock 函数代替真实的工具函数。

Mock 函数的签名验证很灵活——框架使用 `inspect.signature` 分析 mock 函数的参数列表，自动裁剪多余的位置参数和关键字参数，使得 mock 函数不需要严格匹配原始工具的完整签名。Mock 函数可以是同步的也可以是异步的，框架会自动检测并正确调用。

## 为什么内建测试框架

语音 Agent 的测试面临三个独特的挑战，它们共同解释了为什么 LiveKit Agents 选择内建测试框架而非依赖外部工具。

**第一，非确定性输出。** 同样的用户输入，LLM 每次可能生成不同的回复。传统的 `assertEqual` 式断言在这里完全失效。LLM-as-Judge 模式通过语义层面的评估（"回复是否包含天气信息"）而非精确文本匹配，从根本上解决了这个问题。

**第二，多步骤异步流程。** 一个对话轮次涉及多个异步步骤——LLM 生成、工具调用、TTS 合成，这些步骤可能交错执行。RunResult 通过事件收集和 SpeechHandle 监控，将这些异步事件序列化为一个有序的事件列表，让断言变得直观。

**第三，外部依赖重。** 语音 Agent 依赖 STT、LLM、TTS 等多个外部 API，每次调用都有网络延迟和费用。框架的 mock 机制和模拟输入模式（text modality）让单元测试可以在完全离线的环境中运行。

## 测试策略建议

**单元测试。** 使用 `mock_tools` 和 `input_modality="text"` 模式，完全绕过 STT/TTS，专注于测试 Agent 的决策逻辑和工具调用序列。这类测试运行快、成本低、确定性高。

**集成测试。** 使用真实的 AI 提供商，但在控制环境中运行。重点验证插件的连接配置、API 兼容性和端到端数据流。这类测试运行慢、有网络依赖，通常只在 CI/CD 流水线中运行。

**评估测试。** 使用 JudgeGroup 对一批预定义的对话场景进行系统评估。这类测试关注质量而非正确性——Agent 的回复可能"正确"但不够好（太长、太生硬、偏离话题）。评估结果可以作为模型或 prompt 迭代的依据。

## 本章小结

本章分析了 LiveKit Agents 的测试和评估框架。`AgentSession.run()` 方法驱动模拟对话，返回收集了完整事件序列的 `RunResult` 对象。`RunAssert` 提供了流畅的断言 API，支持顺序遍历、索引访问和范围搜索。`ChatMessageAssert.judge()` 通过 LLM 函数调用实现了语义级别的消息评判。`evals/` 模块提供了七种预置评估法官和 `JudgeGroup` 批量评估框架，覆盖了任务完成、准确性、安全性、工具使用等核心维度。`mock_tools` 上下文管理器通过 `contextvars` 实现了无侵入的工具 mock。这套测试基础设施的核心洞察是：语音 Agent 的测试不能靠精确匹配，而需要语义理解——用 AI 来测试 AI。
