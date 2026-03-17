import { defineConfig } from 'vitepress'

export default defineConfig({
  title: 'LiveKit Agents 源码解析',
  description: '实时多模态 Agent 框架，语音/视频流与 WebRTC 集成',
  lang: 'zh-CN',
  base: '/',

  head: [
    ['link', { rel: 'icon', type: 'image/png', href: '/logo.png' }],
  ],

  themeConfig: {
    logo: { src: '/logo.png', alt: 'LiveKit Agents' },
    nav: [
      { text: '开始阅读', link: '/chapters/01-overview' },
      { text: '目录', link: '/contents' },
      { text: 'GitHub', link: 'https://github.com/coolclaws/livekit-agents-book' },
    ],
    sidebar: [
      {
        text: '第一部分：宏观认知',
        items: [
          { text: '01 - 项目概览', link: '/chapters/01-overview' },
          { text: '02 - 仓库结构', link: '/chapters/02-repo-structure' },
        ],
      },
      {
        text: '第二部分：核心抽象',
        items: [
          { text: '03 - Agent 与生命周期', link: '/chapters/03-agent' },
          { text: '04 - AgentSession 容器', link: '/chapters/04-agent-session' },
          { text: '05 - ChatContext 与 Instructions', link: '/chapters/05-chat-context' },
          { text: '06 - Tool 系统与函数调用', link: '/chapters/06-tools' },
        ],
      },
      {
        text: '第三部分：执行引擎',
        items: [
          { text: '07 - AgentServer 与作业调度', link: '/chapters/07-agent-server' },
          { text: '08 - 进程隔离与 IPC', link: '/chapters/08-ipc' },
          { text: '09 - 语音处理流水线', link: '/chapters/09-voice-pipeline' },
          { text: '10 - 轮次检测与中断处理', link: '/chapters/10-turn-detection' },
        ],
      },
      {
        text: '第四部分：模型接口层',
        items: [
          { text: '11 - STT 语音识别', link: '/chapters/11-stt' },
          { text: '12 - TTS 语音合成', link: '/chapters/12-tts' },
          { text: '13 - LLM 与 RealtimeModel', link: '/chapters/13-llm' },
        ],
      },
      {
        text: '第五部分：WebRTC 与 I/O',
        items: [
          { text: '14 - RoomIO 与 WebRTC 集成', link: '/chapters/14-room-io' },
          { text: '15 - 音频编解码与流控', link: '/chapters/15-audio-codec' },
        ],
      },
      {
        text: '第六部分：高级特性',
        items: [
          { text: '16 - 插件系统', link: '/chapters/16-plugin-system' },
          { text: '17 - 可观测性与遥测', link: '/chapters/17-telemetry' },
          { text: '18 - 测试框架与评估', link: '/chapters/18-testing' },
        ],
      },
      {
        text: '附录',
        items: [
          { text: '附录 A - 推荐阅读路径', link: '/chapters/appendix-a-reading-path' },
          { text: '附录 B - 核心类型速查', link: '/chapters/appendix-b-type-reference' },
          { text: '附录 C - 名词解释', link: '/chapters/appendix-c-glossary' },
        ],
      },
    ],
    outline: { level: [2, 3], label: '本页目录' },
    search: { provider: 'local' },
    footer: {
      message: '基于 MIT 协议发布',
      copyright: 'Copyright © 2025-present',
    },
  },

  markdown: { lineNumbers: true },
})
