# 第 7 章：AgentServer 与作业调度

> 在前面的章节中，我们了解了框架的整体架构和各组件的职责边界。现在是时候深入探究框架的"大脑"了——`AgentServer` 类。这个位于 `worker.py` 中、长达 1393 行的庞然大物，承担着与 LiveKit 服务器通信、接收任务分配、创建执行器、管理负载均衡等核心职责。理解 AgentServer 的设计，就是理解整个框架如何从一个静态的代码库变成一个能够响应实时事件的运行时系统。

## 从 Worker 到 AgentServer 的重命名

翻阅源码的 git 历史，你会注意到 `AgentServer` 最初叫做 `Worker`。这个重命名不是随意的——它反映了框架对自身定位的重新思考。

"Worker" 这个术语暗示了一个被动的执行者，它只是接收任务并执行。但在实际架构中，这个组件做的远不止于此：它维护 WebSocket 连接、报告自身负载、管理进程池、提供 HTTP 健康检查端点。它更像是一个"服务器"而不是一个"工人"。

为了保持向后兼容，源码中仍然保留了别名。在 `worker.py` 中可以看到 `WorkerOptions = ServerOptions`、`WorkerType = ServerType` 这样的兼容性声明（参见 `livekit-agents/livekit/agents/worker.py` 第 78 行和第 244 行）。这种处理方式在开源项目中很常见——API 名称的演进需要一个平滑的过渡期。

## AgentServer 的构造参数

理解一个类的构造参数，就是理解它的设计空间。让我们逐一分析 `AgentServer.__init__()` 中最关键的参数（参见 `livekit-agents/livekit/agents/worker.py` 第 262-288 行）。

### job_executor_type：执行模式的选择

```python
class JobExecutorType(Enum):
    PROCESS = "process"
    THREAD = "thread"
```

这个参数决定了每个任务以何种方式隔离运行。`PROCESS` 模式为每个任务创建独立的子进程，`THREAD` 模式则在同一进程内使用异步任务。

框架的默认值体现了一个有趣的平台差异：在 Windows 上默认使用 `THREAD`，在其他平台上默认使用 `PROCESS`（参见 `worker.py` 第 124-128 行）。这是因为某些 Windows 版本的 Python 在创建子进程时会遇到 `BrokenPipeError`，而非 Windows 平台则优先选择进程隔离以获得更好的稳定性。

### load_threshold：基于 CPU 的可用性判断

```python
_default_load_threshold = ServerEnvOption(dev_default=math.inf, prod_default=0.7)
```

`load_threshold` 是一个 0 到 1 之间的浮点数，代表 CPU 使用率的阈值。当服务器的 CPU 负载超过这个值时，它会向 LiveKit 服务器报告自己"不可用"，从而不再接收新任务。

注意开发模式和生产模式的默认值差异：开发模式设为 `math.inf`（永远不会超过阈值），生产模式设为 `0.7`。这个设计很合理——开发时你不希望因为 CPU 占用过高而无法测试，但生产环境必须预留 30% 的 CPU 余量来保证已有任务的音频处理质量。

为什么选择 CPU 而不是内存作为负载指标？因为语音处理的瓶颈在 CPU。VAD 推理、音频重采样、WebRTC 编解码——这些都是计算密集型操作。内存虽然也需要监控，但框架选择在进程级别通过 `job_memory_limit_mb` 来处理内存问题，而非在调度层面。

### num_idle_processes：预热池大小

```python
num_idle_processes: int | ServerEnvOption[int] = ServerEnvOption(
    dev_default=0, prod_default=min(math.ceil(get_cpu_monitor().cpu_count()), 4)
)
```

这个参数控制着进程池中保持"预热"状态的空闲进程数量。预热的进程已经完成了初始化，可以立即接受新任务，避免了进程启动和初始化的冷启动延迟。

生产模式的默认值取 CPU 核心数和 4 的较小值。为什么上限是 4？因为空闲进程虽然没有在处理任务，但仍然占用内存。在一个 32 核的服务器上预热 32 个进程是对资源的浪费——同一时刻突然涌入 32 个新任务的概率极低。

### permissions：房间访问权限

```python
@dataclass
class WorkerPermissions:
    can_publish: bool = True
    can_subscribe: bool = True
    can_publish_data: bool = True
    can_update_metadata: bool = True
    can_publish_sources: list[models.TrackSource] = field(default_factory=list)
    hidden: bool = False
```

`WorkerPermissions` 定义了 Agent 加入 WebRTC 房间时的权限集。默认情况下 Agent 拥有完整权限——可以发布音视频轨道、订阅其他参与者的轨道、发送数据消息、更新元数据。

`hidden` 字段值得注意：当设为 `True` 时，Agent 对房间内的其他参与者不可见。这在某些场景下很有用，比如一个只负责记录会议内容的 Agent，它不需要也不应该出现在参与者列表中。

## 服务器生命周期

AgentServer 的生命周期可以分为四个阶段，对应 `run()` 方法的核心逻辑（参见 `worker.py` 第 465-599 行）。

### 阶段一：初始化与启动

当 `run()` 被调用时，服务器首先进行一系列初始化工作：创建 HTTP 健康检查服务器、初始化进程池、建立与 LiveKit 服务器的 WebSocket 连接。

```python
self._http_server = http_server.HttpServer(
    self._host, ServerEnvOption.getvalue(self._port, devmode)
)
```

HTTP 服务器的端口在开发模式下默认为 0（随机分配），在生产模式下默认为 8081。这个 HTTP 端点主要服务于编排系统（如 Kubernetes）的健康检查——当 `/` 路径返回 200 时，表示服务正常。

进程池的初始化会根据 `num_idle_processes` 的配置预先创建并初始化指定数量的空闲进程。这一步可能需要几秒钟，框架在 `ProcPool.start()` 中设置了超时机制以避免启动时无限阻塞。

### 阶段二：等待任务分配

服务器通过 WebSocket 与 LiveKit 服务器保持长连接。在此期间，它周期性地向 LiveKit 报告两项关键信息：

1. **工作状态**：每 2.5 秒（`UPDATE_STATUS_INTERVAL`）报告一次自己是否可用。
2. **负载数值**：每 0.5 秒（`UPDATE_LOAD_INTERVAL`）计算一次 CPU 负载。

负载的计算使用了滑动平均算法（`MovingAverage`），取最近 5 个采样点的平均值（每 0.5 秒一个采样点，覆盖 2.5 秒的窗口）。这样做是为了平滑 CPU 使用率的瞬时波动，避免因为一次短暂的计算峰值就错误地将服务器标记为不可用。

### 阶段三：任务执行

当 LiveKit 服务器决定将一个任务分配给当前 AgentServer 时，分配流程如下：

1. LiveKit 发送 `JobAssignment` 消息。
2. AgentServer 从进程池中取出一个预热好的进程（如果没有则临时创建）。
3. 通过 IPC 通道向子进程发送 `StartJobRequest`。
4. 子进程在隔离环境中执行用户定义的入口函数。

这里有一个 7.5 秒的任务分配超时（`ASSIGNMENT_TIMEOUT`）。如果 AgentServer 在 7.5 秒内无法将任务分配给子进程，任务会被标记为失败。这个超时保证了任务不会无限期地卡在分配阶段。

### 阶段四：优雅关闭

当服务器收到 `SIGTERM` 或 `SIGINT` 信号时，进入 drain（排空）模式。在这个模式下，服务器会：

1. 停止接受新任务（向 LiveKit 报告不可用）。
2. 等待所有正在执行的任务完成，最长等待 `drain_timeout` 秒（默认 1800 秒，即 30 分钟）。
3. 超时后强制关闭所有子进程。

30 分钟的默认 drain 超时看似很长，但对于语音 Agent 来说是合理的。一通客服电话可能持续 20 分钟以上，在用户通话过程中突然中断会造成极差的体验。

## @server.rtc_session() 装饰器

这是开发者与 AgentServer 交互的主要接口。它的实现揭示了一个重要的设计约束——当前版本只支持注册一个入口函数。

```python
def decorator(f):
    if self._entrypoint_fnc is not None:
        raise RuntimeError(
            "The AgentServer currently only supports registering only one rtc_session"
        )
    self._entrypoint_fnc = f
    self._request_fnc = on_request
    self._session_end_fnc = on_session_end
    self._agent_name = agent_name
    self._server_type = type
    return f
```

`agent_name` 参数值得特别关注。当设置了 `agent_name` 时，框架启用"显式调度"模式：任务不会自动分配给房间，而是需要在用户的连接令牌中指定 Agent 名称，或通过 `AgentDispatch` API 手动触发。这在多 Agent 场景中非常有用——同一个 LiveKit 集群上可能运行着客服 Agent、翻译 Agent、记录 Agent，你需要明确地告诉系统为某个房间派遣哪个 Agent。

## JobContext：入口函数的上下文

当入口函数被调用时，它接收一个 `JobContext` 对象（定义于 `livekit-agents/livekit/agents/job.py`）。这个对象是 Agent 感知外部世界的窗口，包含了：

- `room`：已连接的 LiveKit 房间实例，可以通过它访问参与者列表和音视频轨道。
- `job`：任务的元信息，包括房间 ID、任务 ID 等。
- `agent`：连接到该任务的 Agent 身份信息。

`JobContext` 还提供了一个关键函数 `get_job_context()`，它通过 Python 的 `contextvars` 机制让任何在任务执行链路上的代码都能获取当前的任务上下文，而无需显式传递参数。

## EventEmitter 模式

`AgentServer` 继承自 `utils.EventEmitter[EventTypes]`，支持两个事件：

```python
EventTypes = Literal["worker_started", "worker_registered"]
```

`worker_started` 在服务器完成初始化并开始监听任务时触发，`worker_registered` 在服务器成功向 LiveKit 注册自身后触发。这两个事件的区分反映了服务器启动过程的两个阶段——启动可能成功（进程池初始化完毕、HTTP 服务开始监听），但注册可能失败（网络问题、认证错误等）。

## CLI 集成

在实际使用中，开发者很少直接调用 `server.run()`。取而代之的是通过 CLI 模块来启动服务器：

```python
if __name__ == "__main__":
    cli.run_app(server)
```

`cli.run_app()` 封装了丰富的启动模式（参见 `livekit-agents/livekit/agents/cli/cli.py`）：

- **start 模式**：生产环境启动，连接到 LiveKit 服务器并注册自身。
- **dev 模式**：开发环境，启用热重载、控制台交互等便利功能。
- **connect 模式**：直接连接到指定房间，常用于调试特定场景。
- **console 模式**：在终端中模拟语音交互，使用麦克风和扬声器。

CLI 模块使用 `typer` 库构建命令行界面，并通过 `rich` 库提供美观的终端输出。开发模式下，你甚至可以在终端中看到实时的转录文本和 Agent 的回复。

## 负载均衡的全局视角

当多个 AgentServer 实例运行在不同的机器上时，LiveKit 服务器充当负载均衡器的角色。每个 AgentServer 定期报告自己的 CPU 负载，LiveKit 根据这些信息将新任务分配给负载最低的服务器。

这种设计将负载均衡的复杂性从框架侧移到了 LiveKit 服务器侧。AgentServer 只需要做好两件事：准确地报告自己的负载，以及快速地响应任务分配。这种分离使得框架的实现保持简洁，同时允许 LiveKit 在服务器侧实现更智能的调度策略。

负载计算的默认实现 `_DefaultLoadCalc` 使用了单例模式和独立的后台线程（参见 `worker.py` 第 81-111 行）。后台线程每 0.5 秒采样一次 CPU 使用率，通过滑动平均平滑后返回。使用单独的线程而非 asyncio 任务是刻意为之——CPU 监控不应该受到 asyncio 事件循环繁忙程度的影响，否则在事件循环过载时恰好无法准确报告负载，这就陷入了一个恶性循环。

## 本章小结

AgentServer 是 LiveKit Agents 框架的运行时核心，它将一个静态的 Python 脚本转变为一个能够持续响应实时事件的服务。它的设计体现了几个关键思路：通过 `ServerEnvOption` 在开发和生产环境之间切换不同的默认值，用 CPU 负载而非内存作为调度的核心指标，通过进程预热池消除任务启动的冷启动延迟，以及通过 30 分钟的 drain 超时保障语音会话的完整性。在下一章中，我们将深入 AgentServer 背后的进程隔离和 IPC 通信机制，揭开那些预热进程是如何被创建、监控和管理的。
