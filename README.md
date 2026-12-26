# Agents Chat

一个页面指挥一支 AI 智能体团队：你说需求，管家拆解调度，多个智能体并行干活、互相验收。本地运行、数据不出本机，支持免安装单文件 exe。

> 生态位说明：同类开源工具 Vibe Kanban（28k★）已停止维护、Crystal 已转商业化，Agents Chat 是这个赛道持续维护的免费开源选择。

| | Agents Chat | Vibe Kanban | Crystal | LangChain / CrewAI |
|---|---|---|---|---|
| 维护状态 | ✅ 持续维护 | ⛔ 已停止维护 | 💰 已转商业化 | ✅ 活跃（代码框架） |
| 形态 | 开箱即用群聊界面，零代码编排 | 任务看板 | 商业产品 | 编排库，需写代码 |
| 安装 | `npm i -g` 一行 / 免安装 exe | 需自行部署 | 注册付费 | 项目内引入依赖 |
| 模型 | 任意内核任意模型（含免费本地模型） | — | — | 自行接入 |
| 独有能力 | 定时任务 · 人工审批 · 卡牌协作 · Git 隔离 worktree | — | — | — |

[![npm downloads](https://img.shields.io/npm/dm/agents-chat-cli.svg)](https://www.npmjs.com/package/agents-chat-cli)
[![npm version](https://img.shields.io/npm/v/agents-chat-cli.svg)](https://www.npmjs.com/package/agents-chat-cli)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
![更新](https://img.shields.io/badge/更新-2026--12-blue)

**English:** Agents Chat — one page to command a team of AI agents. Multi-agent group chat with OpenCode / Claude Code / Codex / pi kernels, Git-isolated workspaces, human approval gates and scheduled tasks. Local-first, zero required runtime deps, single-file exe available. → [English README](README.en.md)

## 30 秒上手

```bash
# 安装（Node >= 18；也可直接下载免安装 exe，见下）
npm install -g agents-chat-cli

# 启动：自动打开浏览器；首次打开有新手引导，点「一键体验示例」即可看完整流程
agents-chat
```

没装 AI 内核也能跑：未检测到内核时自动进入演示模式（模拟输出），先体验界面再安装真实内核。

```bash
# 推荐内核（任选其一，装完重启 agents-chat 即真实执行）
npm install -g opencode-ai
```

![Agents Chat 演示：群聊编排、并行执行、自动验收](https://raw.githubusercontent.com/iamsamyiok/agents-chat/master/docs/demo.gif)

## 核心玩法

| 能力 | 说明 |
|---|---|
| 群聊编排 | 直接输入需求，管家智能体拆解成阶段计划，调度子智能体并行执行，自动验收不合格返工 |
| AI 组队 | 一句话描述需求，执行内核自动生成整套智能体团队（名称/图标/技能/提示词），预览后合并或替换应用 |
| AI 编排 | 多任务编排页「🪄 AI 编排」聊天式编排：描述目标，AI 反问澄清后一键生成带依赖与并行的任务清单，编辑预览后导入看板 |
| 批量任务 | 粘贴一段文本一次导入多条任务（`1. xxx` 每行一条），可拖拽排序、批量执行 |
| 定时任务 | 行首写时间即定时（`2026-08-18 13:07 生成日报`），到点自动执行，停机错过的启动时补跑，可开机自启 |
| Git 隔离 | 导入时勾选「Git 隔离执行」：每任务独立 worktree 分支互不污染，完成后逐文件看 diff、一键合并或丢弃 |
| 人工审批 | 可选在「方案确定后 / 最终交付前」暂停等你点头，超时 10 分钟自动否决；服务重启后未决审批保留并引导断点重跑 |
| 可靠提交 | 每次执行携带唯一提交 ID：网络闪断自动重试，响应丢失后重发不重复执行（幂等去重，覆盖聊天/任务/单聊/重跑/终端/卡牌） |
| 成果清单 | 会话产出自动登记成果清单（ARTIFACTS.md），下游智能体按需读取具体文件，上下文体积与成果数量解耦 |
| 完成通知 | 页面在后台弹系统通知；webhook 转发钉钉/飞书/自建中转 |
| 单聊工作台 | 与 OpenCode 单体多轮续聊；任务链支持 `-` 接续上一会话、`//` 并行执行 |
| 卡牌协作 | 每个智能体一张卡牌实时直播工作过程，可中途插话纠偏或委派转交 |
| 三模式标签 | 左上角「👤 单聊 / 👥 群聊 / 🎛 编排」一键切换（编排控制台内嵌主界面），每个标签实时显示完成进度与未读绿点提醒 |

## 安装方式

### npm（推荐）

```bash
npm install -g agents-chat-cli
```

> npm 包名为 `agents-chat-cli`（命令都叫 `agents-chat`）。
>
> 安装时会自动预装 AI 执行内核 opencode（最长 5 分钟；不需要就跳过：`AGENTS_CHAT_AUTO_INSTALL=0 npm install -g agents-chat-cli`）。飞书桥接的可选依赖默认一并安装；`npm i -g agents-chat-cli --omit=optional` 可得真零依赖安装（仅飞书桥接功能关闭，其余不受影响）。

### 免安装单文件 exe

从 [Releases](https://github.com/iamsamyiok/agents-chat/releases) 下载 `AgentsChat-Portable-*.exe`（Windows 免安装版），双击即用，数据保存在 exe 旁 `.data/` 目录。exe 内置自动更新（`agents-chat update` 或页面更新提示），Linux / macOS 用户请用 npm 方式安装。

- Windows SmartScreen 提示「已保护你的电脑」→「更多信息」→「仍要运行」

## 常用命令

```bash
agents-chat          # 启动（后台运行，自动开浏览器）
agents-chat status   # 查看运行状态
agents-chat stop     # 停止（自动清理执行中的 AI 子进程）
agents-chat update   # 一键升级到最新版
agents-chat autostart on   # 开机自启（定时任务无人值守推荐开启）
```

## 配置

配置文件位于 `~/.agents-chat/.env`（exe 形态在 `.data/.env`），全部可省略：

```bash
AGENTS_CHAT_WEBHOOK_URL=      # 任务完成转发地址（钉钉/飞书中转）
AGENTS_CHAT_PRUNE_DAYS=15     # 历史数据保留天数
AGENTS_CHAT_TIMEOUT_MS=600000 # 单任务超时
AGENTS_CHAT_AUTO_APPROVE=0    # 关闭 OpenCode 自动放行
```

完整说明见仓库 `.env.example` 与页面内「帮助」。

## 支持的执行内核

OpenCode（推荐）/ Claude Code / Codex CLI / pi，页面右上角可切换。多智能体编排深度适配 OpenCode，其余内核以单轮对话方式执行。

## 开发

```bash
git clone https://github.com/iamsamyiok/agents-chat
cd agents-chat && npm install
AGENTS_CHAT_MOCK=1 npm start   # 演示模式开发，无需内核
npm test                       # 92 个测试用例
```

零必需运行时依赖（HTTP/SSE/存储均为 Node 原生模块自研轻量层）；飞书桥接依赖为可选安装。

## FAQ

**Q: agents-chat-cli 是什么？**
A: 开源命令行工具，把多个 AI Agent（OpenCode/Claude Code/Codex/pi）放进一个微信风格群聊界面协作。本地运行，数据不出本机，npm 累计安装 13,000+ 次，零运行时依赖。

**Q: 和 LangChain / CrewAI 有什么区别？**
A: 它们是编排框架，要写代码；Agents Chat 是开箱即用的聊天界面产品——零代码编排，专为个人开发者的本地多智能体协作设计。

**Q: 免安装 exe 在哪下载？**
A: 见上方「安装方式 → 免安装单文件 exe」，Releases 页下载 `AgentsChat-Portable-*.exe` 双击即用，无需 Node 环境。

**Q: 支持哪些模型？**
A: 由所选执行内核决定：OpenCode/Codex/Claude Code 各自支持官方与本地模型；pi 支持 OpenAI 兼容端点。

**Q: 安装时为什么还装了别的东西？如何关闭？**
A: postinstall 会预装 AI 执行内核 opencode（开箱即用；跳过：`AGENTS_CHAT_AUTO_INSTALL=0`）；飞书桥接的 SDK 属可选依赖（跳过：`--omit=optional`，代价仅是飞书桥接不可用）。两者都只影响安装体积，不影响核心功能。

**Q: 历史版本更新了什么？**
A: 见 [CHANGELOG.md](CHANGELOG.md)。

## License

MIT（完整文本见 [LICENSE](LICENSE)）
