# Mizuki-Router

> **解不开的心结，就系成蝴蝶结吧。**

有些心结是解不开的——国产的 Agent 产品还不够完美，尚未比肩国外那些经年打磨、提示词圆熟、BUG 稀少、Loop 做得极稳的成熟之作。与其硬解，不如换个手法：**把它系成蝴蝶结**。

Mizuki-Router 就是那根缎带。它在本地开一个统一入口，把一群各有短板的国产 Agent 后端，优雅地桥接、调度、故障切换到成熟稳定的能力之上——**心结不解自开，散乱的线头系成了蝴蝶结**。

一个本地端口，一群后端，一处选路。

## 架构

```
Codex Desktop/CLI --/v1/responses-----------\
                                            >  Mizuki-Router :8899 --\
Claude Code CLI --/v1/messages--------------/      |                  \
通用客户端 ------/v1/chat/completions--------      |                   \
                                          虚拟模型选路 + 额度感知调度
                                                  |
              +---------------+-------------------+------------------+
              |               |                   |                  |
         国产后端 A      国产后端 B          国产后端 C           …（共 11 个）
              \               |                   /
               ---- 统一转成 Chat Completions 内部协议 ----
                        （入口进来先转它，响应再转回入口协议）
```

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
|---|---|---|
| Claude Code CLI | CLI | `~/.claude/settings.json` 的 `env`：`ANTHROPIC_BASE_URL=http://127.0.0.1:8899` + `ANTHROPIC_AUTH_TOKEN=workbuddy` |
| Codex CLI | CLI | `~/.codex/config.toml` 的 `[model_providers.workbuddy]`：`base_url=http://127.0.0.1:8899/v1`、`wire_api=responses` |
| Claude GUI（桌面版） | GUI | 用户级环境变量 `ANTHROPIC_BASE_URL` / `ANTHROPIC_AUTH_TOKEN` / `ANTHROPIC_MODEL` |
| Codex GUI（桌面版） | GUI | 用户级环境变量 `CODEX_APP_SERVER_OPENAI_BASE_URL=http://127.0.0.1:8899/v1` |

## 虚拟模型

客户端只用虚拟模型名，路由表决定实际后端与真实模型，**改表即换后端，客户端零改动**。

| 虚拟模型 | 说明 |
| --- | --- |
| `auto` | 按候选顺序自动择优 |
| `reasoning` | 推理优先的候选链 |
| `fast` | 速度优先的候选链 |

也可以直接填真实模型名，路由会在支持它的后端里按优先级挑。

## 自动调度（额度感知）

- 每个后端有状态 `healthy / drained`，以及 `requests / failures / lastError / drainedUntil`。
- **被动检测**：上游返回 401/402/429、或响应体出现额度耗尽类信号 → 标记 `drained`，冷却 15 分钟。
- **自动切换**：选路时跳过 drained 后端；本次失败且尚未写出响应头时，自动换下一个候选重试，最多 `maxRetries` 次。
- **自动恢复**：冷却到期后自动恢复；也可 `POST /admin/recover` 立即恢复。
- 流已写出后的失败无法重试（客户端已收到部分数据），会发结束事件并标记该后端。

## 后端

当前 **11 个后端**真实可用并参与自动调度，涵盖多家国产 Agent 产品（各凭据文件独立存放在本机 `backends/`，**不入库**）。压测七级 failover 全绿，逐级摘除与恢复均 HTTP 200。

> 各后端的接入方式、协议差异与凭据获取属于本机私有实现，不在此公开。启用/停用在 `router-config.json` 的 `enabled` 字段。

## 使用

```powershell
# 启动路由 + 把 Codex / Claude Code 指向它（自动备份各自配置）
powershell -ExecutionPolicy Bypass -File D:\KaiFa\wb-proxy\Mizuki-Router\scripts\start-router.ps1

# 查看状态
Invoke-RestMethod http://127.0.0.1:8899/health

# 本机自检（tests/ 为本地实验脚本，不入库）
node D:\KaiFa\wb-proxy\Mizuki-Router\tests\router-test.cjs
```

改完后重启 Codex / Claude Code 才会用新端点。

### 恢复旧端点

`start-router.ps1` 每次都会生成 `.bak-mizuki-router-<时间戳>` 备份：

- Codex：`~/.codex/config.toml.bak-mizuki-router-*`
- Claude Code：`~/.claude/settings.json.bak-mizuki-router-*`

直接把备份复制回去即可。

## 扩展新后端

1. 在 `router-config.json` 的 `backends` 加一项：`id / name / baseUrl / tokenSource / models / quotaSignals`。
2. `tokenSource` 支持 `file`（相对本目录）、`wincred`、`env` 三种；另有 `browserState` 指向浏览器登录状态文件，**优先于旧凭据**、失效自动回退。
3. 若后端需改写 system prompt 以兼容，设 `rewriteSystem: true`。
4. 在 `virtualModels` 的候选列表里加入它，或直接用真实模型名调用。
5. 私有协议的后端写一个适配器，把它的协议转成 Chat Completions（放 `backends/<protocol>-adapter.js`，在配置里声明 `protocol`）。

## 已知限制

- 千问办公国际版桥（`:8891`）须保持运行（保活任务每小时检查重启）。
- Qoder 的 cosy-key 约 1h 过期，适配器每次请求实时刷新。
- 流中途失败的后端无法回滚已发出的内容，不能换后端重放。
- 所有 token / key 都明文放在本机配置文件里，**别外传、别提交**。

## 相关项目

| 项目 | 用途 |
| --- | --- |
| **Mizuki-Router**（本项目） | 本地多后端反代路由 |
| **25-Auto-Token** | 全后端每日自动签到（含凌晨 25 点档） |
| **Mizuki-Lab** | 研发过程的实验与工具集（**不公开**） |

---

*系好蝴蝶结，出发吧。*
