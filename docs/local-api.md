# 1pass · 本机 HTTP API / Local HTTP API

适用版本 / Version: **dsh-vault 1.13.0**。固定地址 `http://127.0.0.1:17831`。不需要任何 Agent 框架、模型账号或 MCP 服务。

## 1. 开启（任选一种） / Start one service

- **在 DSH 内**：安装本版本后，解锁要使用的库，进入 **设置 → 密码管理(1pass) → 设置 → 本机 HTTP API**，填写「开放时长（小时）」，点击「开启」。使用已解锁的同一个库，修改即时可见。点击立即停止、锁库、切库或卸载插件会撤销会话。
- **直接启动**：在解包目录运行 `node lib/cli.js serve`，或全局安装后运行 `dsh-vault serve`。已有默认库为 `$DSH_HOME/vault/default.json`，可用 `--vault work` 或 `--path <file>` 指定一个现存库。主密码仅在本机前台输入一次，也可由调用进程通过 `--password-stdin` 输入。没有主密码时不能直接继承另一个进程的解锁状态。Windows 独立包的 `Start-1pass.cmd` 会询问开放小时数。按 `Ctrl+C` 结束。独立服务不随 GUI 锁库或切库而停止；源文件变化或消失后，需使用有效的源文件重启服务。
- The GUI shares its live unlocked vault. `serve` opens an independent, read-only snapshot in the foreground. **Locking the GUI does not stop a separate CLI server.** The CLI checks the encrypted source before data reads; a change or disappearance invalidates the snapshot (409, restart required). It never creates a missing vault, takes over writer locks or rewrites the GUI audit file.
- 两种模式不能同时占用同一端口。服务默认关闭，重启不会自动恢复会话。独立模式不保存 GUI 审计记录，不应与落盘的访问历史混为一谈。

### 开放时长 / Duration

GUI 和 `serve` 均以小时为单位，默认 `1` 小时，不是上限。填 `0` 后状态显示「不限时」，表示永久开放（仅限本次进程），并非开机自启。手动停止或服务进程退出都会结束会话；GUI 启动的会话还会在锁库、切库或卸载插件时撤销。

| 示例 / Example | 开放时长 / Duration |
|---|---|
| `dsh-vault serve` | 默认 1 小时 / 1 hour by default |
| `dsh-vault serve --hours 0.5` | 30 分钟 / 30 minutes |
| `dsh-vault serve --hours 2` | 2 小时 / 2 hours |
| `dsh-vault serve --hours 0` | 不限时 / No time limit |

请输入非负有限数，可用小数。正时长至少为 1 毫秒，且到期时间必须在 JavaScript `Date` 可表示的范围内，否则无法启动。会话元数据中，`expiresAt = 0` 表示不限时，其他值为到期时间的 Unix 毫秒时间戳。

In **Local HTTP API**, set **Duration (hours)** and select **Start**. The Windows launcher also prompts for hours. Use a finite, nonnegative number. Fractions are allowed; a positive duration must be at least 1 ms and produce a valid JavaScript `Date`. A session with `expiresAt = 0` has no timed expiry. Stopping the service or exiting its process ends it. Locking or switching vaults also revokes a GUI session.

## 2. 从同一账户调用 / Use from a second process

服务端和客户端使用同一个绝对 `DSH_HOME`（不是 `vault` 目录），未设置时默认 `~/.dsh`。若使用独立安装的 DSH，请显式指定它的数据目录。以下命令在解包目录运行，已安装 CLI 时可将 `node lib/cli.js` 换成 `dsh-vault`。

```sh
curl --noproxy "*" http://127.0.0.1:17831/health
node lib/cli.js local health
node lib/cli.js local search demo-server --limit 5
node lib/cli.js local get "<id>" --fields host,username,port
node lib/cli.js local get "<id>" --field password
node lib/cli.js local totp "<id>"
```

成功时标准输出是 JSON；退出码 2 表示参数问题，1 表示连接、会话或请求失败。`local` 不读原始密码库，也不触发主密码提示。`get` 与 `local get` 是两种不同的命令。

## 3. HTTP / JSON

服务仅绑定 IPv4 回环，使用精确的 `Host: 127.0.0.1:17831`。不跟随代理或重定向。只支持非浏览器程序直接访问，不支持跨域页面。`GET /health` 返回 `{"ok":true,"service":"dsh-1pass","version":1}`，不提供库名或任何条目。

Data endpoints require `Content-Type: application/json` and `Authorization: Bearer <session-token>`. All actions are read-only. Request bodies are capped at 8 KiB; up to 30 authenticated data calls per second, shared across clients.

| 方法与路径 / Route | JSON request | 结果 / Result |
|---|---|---|
| `POST /v1/search` | `{"query":"demo-server","limit":5}` | `{results:[…],total}`; nonempty query (1–256 characters), limit 1–20. Total counts returned matches. |
| `POST /v1/get` | `{"id":"<id>","fields":["host","username"]}` | `{entry:{…}}`; one ID, explicit nonempty field list. Missing fields are omitted. |
| `POST /v1/totp` | `{"id":"<id>"}` | `{code,secondsRemaining}`; no seed or custom counter. |

搜索按 ID、标题、主机、IP、用户名、邮箱和标签匹配，不查备注或自定义字段。`get` 允许：`id title kind username email phone password host ip port sshAuth privateKey certificate keyPassphrase apiKey secret accessToken refreshToken expiresAt url`。不提供高敏条目、回收站、写入、导出、解锁、历史、附件或 TOTP 种子。

### Node.js 直接调用 / Direct HTTP example (Node 20+)

从解包目录以 `.mjs` 运行，先设置绝对 `DSH_HOME`。作为 npm 依赖时可改用 `import { readSession } from "dsh-vault/local-session"`。其他语言可使用上面的 `local` 子命令并解析 JSON。

```js
import { readSession } from './lib/local-api-session.js'
const { token } = await readSession(process.env.DSH_HOME)
const response = await fetch('http://127.0.0.1:17831/v1/search', {
  method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000),
  headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
  body: JSON.stringify({ query: 'demo-server', limit: 5 }),
})
const data = await response.json()
if (!response.ok) throw new Error(data.error)
console.log(data.total)
```

## 4. 会话边界与排错 / Scope and errors

开启即允许相同系统账户下可读取本机会话的应用访问当前库普通条目，不区分 Agent，不会逐次弹窗。其他系统用户、浏览器与匿名请求不属于该授权。会话文件在 `$DSH_HOME/local-api/session.json`，Windows 使用 DPAPI CurrentUser，POSIX 使用当前用户私有目录和文件。不要上传或复制会话文件。

The API is an explicit grant to local applications under your OS account, not per-agent approval. Do not expose or reverse-proxy this port. On Windows it uses the operating system’s DPAPI through Windows PowerShell. A restarted listener invalidates previous sessions.

| 错误 / Error | 检查 / Action |
|---|---|
| `LOCAL_API_PORT_IN_USE` | Another listener owns 17831. Stop it yourself or use the existing service. |
| `SESSION_UNAVAILABLE` / `401` | Check OS user, DSH_HOME and expiry. Restart the session at its original source. |
| `403` | Check the Host, Origin and proxy settings. Use a local, non-browser client. |
| `400` / `413` / `415` | Check fields, limits, request size and JSON media type. |
| `404` / `422` | Unknown entry/route, high-sensitivity/trashed entry, or missing/invalid TOTP. |
| `409` / `423` | Snapshot changed or vault locked. Reopen the correct vault and start a fresh session. |
| `429` / `503` | Reduce request frequency or check whether the service stopped. |

集成验证：构建后运行 `node tests/e2e/local-api.mjs`。它在临时目录创建合成库并独占 17831，测试期间请勿开启真实服务。
