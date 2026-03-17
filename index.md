---
layout: home

hero:
  name: LiveKit Agents 源码解析
  text: 实时多模态 Agent 框架
  tagline: 语音/视频流与 WebRTC 集成 — 深入理解实时 AI Agent 的架构设计
  image:
    src: /logo.png
    alt: LiveKit Agents
  actions:
    - theme: brand
      text: 开始阅读
      link: /chapters/01-overview
    - theme: alt
      text: 查看目录
      link: /contents
    - theme: alt
      text: GitHub
      link: https://github.com/livekit/agents

features:
  - icon:
      src: /icons/architecture.svg
    title: 架构深度解析
    details: 从 AgentServer 到 AgentSession，逐层拆解 Worker、Job、Pipeline 的设计哲学与实现细节。
  - icon:
      src: /icons/voice.svg
    title: 语音流水线全链路
    details: VAD → STT → LLM → TTS 完整音频处理链路，覆盖轮次检测、中断恢复与预生成优化。
  - icon:
      src: /icons/plugin.svg
    title: 60+ 插件生态
    details: 统一抽象层接入 OpenAI、Anthropic、Deepgram、ElevenLabs 等主流 AI 服务，即插即用。
  - icon:
      src: /icons/realtime.svg
    title: 实时 WebRTC 集成
    details: 基于 LiveKit 的 WebRTC 基础设施，实现低延迟双向音视频流与房间管理。
---
