# Mizuki-Router Lite

> **解不开的心结，就系成蝴蝶结吧。**

Go 重写的轻量版路由核心。相比 Node 原版，**单文件 6.29 MB**，无需安装 Node 依赖即可跑起路由、转换、调度与静态后端；需要签名或 WASM 的协议后端通过内置 Node 桥接复用原适配器。

同一个蝴蝶结，只是缎带换成了更轻的材质：核心用 Go 重新编成一根，需要签名和 WASM 的那几根仍借 Node 的旧缎带，系法不变。

## 它和原版的关系

- **路由核心（Go）**：`router-lite.exe` 负责入口协议转换（Responses / Messages / Chat Completions）、虚拟模型选路、额度感知调度、静态 bearer 后端直连。
- **协议桥接（Node）**：`codearts` / `trae` / `qoder` / `autoclaw` 四类后端需要实时凭据、签名或 WASM，由 `bridge.cjs` 调用上级目录 `backends/` 里的原适配器完成，Go 侧只消费其流式输出。
- **配置与凭据就地复用**：不复制密钥，凭据、浏览器登录态、签名脚本一律读项目原有位置。

## 体积对比

| 项目 | 主程序 | 运行依赖 |
| --- | --- | --- |
| 原版（Node） | `router.cjs` + 适配器 | Node 18+ |
| Lite（Go） | `router-lite.exe` 6.29 MB | 静态后端零依赖；协议后端需 Node |

## 运行

**推荐布局**：把整个 `dist-lite/` 目录放在 `Mizuki-Router/` 项目根目录下，与 `backends/`、`router-config.json` 同级相邻。凭据回退依赖这个相对位置。

```powershell
cd D:\KaiFa\wb-proxy\Mizuki-Router\dist-lite
.\router-lite.exe
```

启动后监听 `http://127.0.0.1:8899`（端口取自 `router-config.json`，可用环境变量 `UNI_ROUTER_PORT` 覆盖）。验证：

```powershell
Invoke-RestMethod http://127.0.0.1:8899/health
```

### 换机器部署

1. 准备 `router-config.json`（可复用项目根目录那份）。
2. 按配置准备好各后端凭据；静态后端的凭据文件放在配置里 `tokenSource.file` 指定的相对路径。
3. 协议后端若要启用，保留上级目录的 `backends/` 适配器与 `Mizuki-Lab/` 签名资源，并确保 PATH 里有 `node`（或在 `D:\nodejs\node.exe` 放一份）。
4. 只跑静态后端、不需要协议后端时，`node` 可完全不装。

## 配置查找顺序

`router-lite.exe` 依次尝试：exe 同目录 → exe 上一级 → 当前工作目录 → 工作目录上一级，找到第一个 `router-config.json`。也可用 `-config <路径>` 显式指定。

凭据路径解析：先按配置相对 `router-config.json` 所在目录读取；读不到时回退到该目录的上一级。这就是 `dist-lite/` 能复用项目根 `backends/` 凭据的机制。

## 与客户端对接

入口路径和协议与原版完全一致，Codex / Claude Code / 通用客户端无需改动：

- `POST /v1/responses`、`POST /v1/messages`、`POST /v1/chat/completions`
- `GET /v1/models`、`GET /health`
- `POST /admin/drain`、`POST /admin/recover`

把客户端的 `base_url` 指向 `http://127.0.0.1:8899/v1` 即可。

## 已知差异

- 协议后端（4 类）每次请求会拉起一个 Node 子进程做桥接，单请求延迟略高于原版内嵌调用；静态后端无此开销。
- 流中途失败的后端无法回滚已发出内容，与原版一致。
- 千问办公国际版仍依赖 `:8891` 的 Python 桥，需保持运行。

## 构建

```powershell
$env:GOPATH='D:\KaiFa\toolchain\gopath'
$env:GOCACHE='D:\KaiFa\toolchain\gocache'
$env:CGO_ENABLED='0'
Set-Location D:\KaiFa\wb-proxy\Mizuki-Router\lite
& D:\KaiFa\toolchain\go\bin\go.exe build -trimpath -ldflags="-s -w" -o router-lite.exe .
```

---

> **解不开的心结，就系成蝴蝶结吧。**

*心结系成蝴蝶结，路由也能轻装上阵。*
