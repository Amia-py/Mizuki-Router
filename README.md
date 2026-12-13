# Mizuki-Router

> **解不开的心结，就系成蝴蝶结吧。**

[![License: AGPL v3](https://img.shields.io/badge/License-AGPL%20v3-blue.svg)](https://www.gnu.org/licenses/agpl-3.0)
[![Platform](https://img.shields.io/badge/platform-Windows-lightgrey.svg)](https://www.microsoft.com/windows)
[![Node](https://img.shields.io/badge/Node-%E2%89%A518-green.svg)](https://nodejs.org/)
[![Go Lite](https://img.shields.io/badge/lite-6.29%20MB-orange.svg)](dist-lite/README-LITE.md)

国产 Agent 还在快速迭代：能力不差，但提示词、稳定性、工具循环的打磨程度参差不齐。与其逐个硬啃，不如换个手法——**把解不开的心结，系成蝴蝶结**。

Mizuki-Router 就是那根缎带：在本机开一个统一入口，把一群各有短板的国产 Agent 后端桥接、调度、故障切换到成熟稳定的能力之上。一个本地端口，一群后端，一处选路。

## 它解决什么

一句话：**解不开的心结，就系成蝴蝶结吧。** 国产品牌各自的能力、额度与脾气是一堆解不开的结，这里不逐个硬解，而是把它们系成一个能用的整体。

- **一个端口**：Codex / Claude Code / 通用客户端都接到 `127.0.0.1:8899`。
- **虚拟模型**：客户端只写虚拟模型名（如 `auto` / `reasoning` / `fast`），改路由表即换后端，客户端零改动。
- **额度感知**：上游异常或额度耗尽时自动摘除、切换候选，冷却后恢复。
- **签到联动**：配合 [25-Auto-Token](https://github.com/Amia-py/25-Auto-Token) 每天续额度——**25 点，Token 见**，凌晨也不断签。

![Mizuki-Router health 状态面板](assets/health.png)

> 真实 `/health` 响应渲染：17 个后端、11 个启用，额度感知调度与状态一目了然。
> 截图由 [`scripts/gen-health-shot.cjs`](scripts/gen-health-shot.cjs) 生成，只含状态，不含凭据。

## 架构

每一根缎带都单独看不出什么，系在一起才是蝴蝶结。路由的做法也一样：不让客户端去理解每个后端的脾气，而是在中间把它们拢成一处。

```text
Codex Desktop/CLI --/v1/responses-----------\
                                            >  Mizuki-Router :8899 --\
Claude Code CLI --/v1/messages--------------/      |                  \
通用客户端 ------/v1/chat/completions--------      |                   \
                                          虚拟模型选路 + 额度感知调度
                                                  |
              +---------------+-------------------+------------------+
              |               |                   |                  |
         国产后端 A      国产后端 B          国产后端 C           …（启用 11 个）
              \               |                   /
               ---- 统一转成 Chat Completions 内部协议 ----
                        （入口进来先转它，响应再转回入口协议）
```

## 两个版本

| 版本 | 入口 | 体积 | 适合 |
| --- | --- | --- | --- |
| **完整版** | `node router.cjs` |源码 + Node 18+| 功能最全，适配器内嵌 |
| **Lite 版** | `dist-lite/router-lite.exe` | **6.29 MB 单文件** | 静态后端零依赖；协议后端经 Node 桥接复用适配器 |

Lite 版用 Go 重写了路由、协议转换、调度与静态后端直连，仅四类需签名/WASM 的协议后端拉起 Node 桥接。两者入口协议与配置完全兼容，客户端零改动。详见 [Lite 版说明](dist-lite/README-LITE.md)。

## 快速开始

**环境**：Windows 10/11、PowerShell 5.1+。Node.js 18+ 可由安装脚本自动下载，也可自己装。

### 一键安装（推荐）

从 [Releases](https://github.com/Amia-py/Mizuki-Router/releases/tag/v1.0.0) 下载任意一个：

| 文件 | 用法 |
| --- | --- |
| `Mizuki-Router-Setup.exe` | 双击运行，选目录 → 自动释放 Lite 核心 + 配置 → 问你要不要立刻启动。零依赖 |
| `Mizuki-Router-Setup.msi` | 标准 Windows 安装向导，装到 `Program Files\Mizuki-Router` |
| `install.ps1` | 源码仓库里直接跑：`powershell -ExecutionPolicy Bypass -File .\install.ps1`（完整版） |

安装器**不携带任何凭据**，只放程序和配置。装好后按下面的说明把 token 放进 `backends/`。脚本会自动探测 Node（找不到可用 `-AutoNodeDownload` 让它下载），并把 Codex / Claude Code 指过来（改前自动备份）。

### 手动安装

```powershell
git clone https://github.com/Amia-py/Mizuki-Router.git
cd Mizuki-Router

# 1. 按 router-config.json 准备后端凭据（放 backends/，已被 .gitignore 排除）
# 2. 启动路由，并把 Codex / Claude Code 指过来（会先备份原配置）
powershell -ExecutionPolicy Bypass -File .\scripts\start-router.ps1

# 3. 验证
Invoke-RestMethod http://127.0.0.1:8899/health
```

> `start-router.ps1` 只写死了 node 路径（`D:\nodejs\node.exe`）；`watchdog.ps1` 里还有项目绝对路径。换机器时先改这两处，或自行用 `node router.cjs` 启动。

改完后重启 Codex / Claude Code 才会用新端点。

### 恢复旧端点

每次启动都会生成带时间戳的备份：

- Codex：`~/.codex/config.toml.bak-mizuki-router-*`
- Claude Code：`~/.claude/settings.json.bak-mizuki-router-*`

把备份复制回去即可。

## 入口

| 路径 | 协议 | 使用者 |
| --- | --- | --- |
| `POST /v1/responses` | OpenAI Responses | Codex |
| `POST /v1/messages` | Anthropic Messages | Claude Code CLI |
| `POST /v1/chat/completions` | OpenAI Chat Completions | 通用 |
| `GET /v1/models` | 模型列表 | 两者都可用 |
| `GET /health` | 后端状态 / token / 额度状态 | 运维 |
| `POST /admin/drain` `{id,reason}` | 手动摘除后端 | 运维 |
| `POST /admin/recover` `{id}` | 手动恢复后端 | 运维 |

### 四个 Agent 客户端都走本路由（CLI + GUI）

| 客户端 | 形态 | 接入方式 |
| --- | --- | --- |
| Claude Code CLI | CLI | `~/.claude/settings.json` 的 `env`：`ANTHROPIC_BASE_URL=http://127.0.0.1:8899` + `ANTHROPIC_AUTH_TOKEN=workbuddy` |
| Codex CLI | CLI | `~/.codex/config.toml` 的 `[model_providers.workbuddy]`：`base_url=http://127.0.0.1:8899/v1`、`wire_api=responses` |
| Claude GUI（桌面版） | GUI | 用户级环境变量 `ANTHROPIC_BASE_URL` / `ANTHROPIC_AUTH_TOKEN` / `ANTHROPIC_MODEL` |
| Codex GUI（桌面版） | GUI | 用户级环境变量 `CODEX_APP_SERVER_OPENAI_BASE_URL=http://127.0.0.1:8899/v1` |

> `ANTHROPIC_AUTH_TOKEN=workbuddy` 只是占位，路由不校验这个值；不要在里面填真实 key。

## 虚拟模型

客户端只写虚拟模型名，`router-config.json` 的 `virtualModels` 决定实际后端与真实模型。**改表即换后端，客户端零改动。**

这一步就是打结的地方：客户端眼里只有一个名字，底下是哪几根缎带、按什么次序系，全在配置里。心结留在路由内部，递给客户端的是一个干净的蝴蝶结。

| 类别 | 名称 | 说明 |
| --- | --- | --- |
| 通用 | `auto` | 按候选顺序自动择优 |
| 通用 | `reasoning` | 推理优先的候选链 |
| 通用 | `fast` | 速度优先的候选链 |
| Claude Code 档位 | `opus` / `sonnet` / `haiku` | 对齐 Claude 三档，按 AA 分数与性价比排候选 |
| Claude Code 侧查询 | `claude-code-side-query` | 锁快模型，避免侧查询掉进慢推理 |
| 指定后端 | `kimi` / `qwenwork` / `qwenwork-intl` / `qoder` / `trae` / `trae-global` | 强制走某一家 |
| GPT 映射 | `gpt-6.2-sol` / `gpt-6.2-astra` / `gpt-6.1-*` / `gpt-6-*` / `gpt-5.*` | 把 GPT 档位映射到国产模型候选链 |

也可以直接填真实模型名，路由会在支持它的后端里按优先级挑。完整候选链与分数注释见 `router-config.json` 的 `virtualModels`。

## 自动调度（额度感知）

- 每个后端有状态 `healthy / drained`，以及 `requests / failures / lastError / drainedUntil`。
- **被动检测**：上游返回非 200（含 401/402/429），或响应体命中 `quotaSignals` 里的额度耗尽信号 → 标记 `drained`。
- **冷却**：由 `drainCooldownMs` 控制；当前配置 45 秒，未配置时默认 15 分钟。
- **自动切换**：选路跳过 drained；失败且尚未写出响应头时，换下一个候选，最多 `maxRetries` 次（当前 4）。
- **自动恢复**：冷却到期后自动恢复；也可 `POST /admin/recover` 立即恢复。
- 流已写出后的失败无法重试（客户端已收到部分数据），会发结束事件并标记该后端。

蝴蝶结不是系一次就完：哪根缎带松了（额度耗尽、上游报错），先解开它、换下一根，等它缓过来再系回去。调度做的就是这件事，只是不需要你动手。

## 后端

配置里共 17 个后端，默认启用 **11 个**，涵盖多家国产 Agent 产品——这就是拿来打结的 11 根缎带。本机压测：逐级摘除 7 个后端再恢复，均返回 HTTP 200。

- 凭据独立存放在本机 `backends/`，**不入库**；仓库只保留路由核心、配置模板与少量适配器。
- 启用/停用：`router-config.json` 的 `enabled` 字段。
- 屏蔽模型：`blockedModels` 里的 `step-5-preview`、`glm-5.2-sft-harmony` 不会参与选路。
- 浏览器登录状态：`browserState` 指向 `<backendId>-browser.json`，优先于旧凭据，失效自动回退。
- 各后端的凭据获取、抓包与私有协议细节不入库；请使用你有权使用的账号，并遵守对应平台的服务条款。

## 扩展新后端

1. 在 `router-config.json` 的 `backends` 加一项：`id / name / baseUrl / tokenSource / models / quotaSignals`。
2. `tokenSource` 支持 `file`（相对本目录）、`wincred`、`env` 三种；`browserState` 指向浏览器登录状态文件，**优先于旧凭据**、失效自动回退。
3. 若后端需改写 system prompt 以兼容，设 `rewriteSystem: true`。
4. 在 `virtualModels` 的候选列表里加入它，或直接用真实模型名调用。
5. 私有协议的后端写一个适配器，把它的协议转成 Chat Completions（放 `backends/<protocol>-adapter.js`，在配置里声明 `protocol`）。

## 已知限制

- 千问办公国际版桥（`:8891`）须保持运行（保活任务每小时检查重启）。
- Qoder 的 cosy-key 约 1h 过期，适配器每次请求实时刷新。
- 流中途失败的后端无法回滚已发出的内容，不能换后端重放。
- `start-router.ps1` / `watchdog.ps1` 含作者本机绝对路径，换机器需先改。

## 许可证

本项目采用 [GNU AGPL-3.0](LICENSE)：可自由使用、修改、分发；若以网络服务形式向用户提供修改后的版本，须公开对应源码。

## 安全与边界

- token / key 只存在本机（配置文件、Windows 凭据管理器或环境变量），**别外传、别提交**。
- 仓库只含路由核心、配置与适配器；`backends/*.json`、`*.pem`、`capture-*`、`tests/`、逆向文档、备份全部被 `.gitignore` 排除。
- 仅供个人学习与研究；请遵守各后端平台的服务条款，不要用于转售或批量滥用。

## 姊妹项目

| 项目 | 用途 | 关系 |
| --- | --- | --- |
| **Mizuki-Router**（本项目） | 本地多后端反代路由 | 白天把能力接起来 |
| [**25-Auto-Token**](https://github.com/Amia-py/25-Auto-Token) | 全后端每日自动签到（含 01:00 的 25 点档） | 「25 点，Token 见」——夜里把额度续上 |
| **Mizuki-Lab** | 研发实验与逆向工具集（**不公开**） | 提供签名 / WASM / 刷新脚本 |

25-Auto-Token 复用本项目的凭据与 `:8899` 端口；它负责签到，本项目负责把签到后的额度真正用起来。它那句「**25 点，Token 见**」和这里这句「**解不开的心结，就系成蝴蝶结吧**」说的是同一件事的两面：夜里替你到 25 点报到，白天把攒下的额度系成一个能用的蝴蝶结。接线细节见 [对接说明](https://github.com/Amia-py/25-Auto-Token/blob/main/INTEGRATION.md)。

```text
25-Auto-Token  01:00 / 09:55
      |  复用凭据、确保 router 在线
      v
Mizuki-Router :8899  <-- Codex / Claude Code
      |
   11 个后端
```

---

> **解不开的心结，就系成蝴蝶结吧。**

*白天把心结系成蝴蝶结；夜里，25 点替你守住额度。*
