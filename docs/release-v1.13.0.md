# v1.13.0 — 密码管理(1pass)：本机只读 API 与独立命令行服务

本机脚本和工具现在可以通过 `http://127.0.0.1:17831` 查询凭据。服务默认关闭。开放时长默认 **1 小时**，可填小数或更长时间，填 `0` 则不限时。停止服务或退出服务进程后，会话失效，不会自动恢复。可直接使用已解锁的 DSH 密码库，也可在终端独立启动，无需模型账号或额外的 Agent 框架。

## 本机 HTTP API

两种方式任选其一，不能同时占用同一端口：

- **DSH 工作台**：解锁目标库，进入 **设置 → 密码管理(1pass) → 设置 → 本机 HTTP API**，填写「开放时长（小时）」（如 `0.5` 为 30 分钟），点击「开启」。填 `0` 后状态显示「不限时」，仅限本次进程。服务读取当前库，修改即时可见。点击「立即停止」、锁库或切库会撤销本次授权。
- **独立服务**：运行 `dsh-vault serve` 默认开放 1 小时，或用 `dsh-vault serve --hours 0` 不限时开放。可用 `--vault <name>` 选择已有库，也可用 `--password-stdin` 从标准输入接收主密码。解锁一次后，服务在前台提供只读快照。**独立服务不继承 GUI 解锁状态，也不会随 GUI 锁库或切库而停止**；按 `Ctrl+C` 可停止服务。源文件变化或消失后会拒绝读取，需重新启动。

在同一系统账户的另一个终端，将 `DSH_HOME` 指向服务所用的 DSH 数据根目录（不是 `vault` 子目录）。用搜索结果中的条目 ID 替换 `<id>`：

```sh
dsh-vault local health
dsh-vault local search demo-server
dsh-vault local get "<id>" --fields host,username
dsh-vault local totp "<id>"
```

`local` 命令自动使用当前会话，不会再次打开库文件。`curl --noproxy "*" http://127.0.0.1:17831/health` 只能检查服务是否在线，不能证明有权读取凭据。

## 自 v1.11.0 以来的其他改进

- **凭据编辑**：按登录、SSH、API Key 等类型展示字段。SSH 区分密码与私钥／证书；可单独添加 TOTP 验证器，模板不保存秘密值。
- **快速导入**：批量粘贴登录或 SSH 密码条目，先看不含密码的逐行预览，再勾选有效行并确认写入。错误行和重复项不会覆盖旧密码。
- **加密快照同步**：Git、WebDAV、S3 兼容存储、Gist 可分别配置同步密码和自动同步。条目快照独立加密，支持推拉预览、三方合并与冲突处理。旧版单向云备份仅用于迁移。修复了默认库识别错误导致同步不可用的问题。
- **`/1pass` 技能**：支持原生工具或本机会话，先用摘要确认目标，再按 ID 读取必要字段。插件升级不会自动更新用户已导入的技能。

## 安装与升级

- **DSH Desktop 插件**：下载 `dsh-vault-1.13.0.tgz`。升级前先做本地加密备份，保留原有 `DSH_HOME`、密码库和配置，不需要删除旧库或重新导入。使用与 Desktop 对应的 DSH CLI，将以下示例路径替换成下载文件的**绝对路径**：

  ```sh
  dsh plugin --profile desktop add /absolute/path/to/dsh-vault-1.13.0.tgz
  ```

  安装后完全退出并重新打开 DSH Desktop，确认插件已启用，在「密码管理(1pass) → 关于」核对版本，用原主密码打开已有库。`web` 和 `desktop` 是不同的 profile。
- **Windows 独立工具**：下载 `1pass-local-1.13.0-windows.zip`，解压后进入 `1pass-local-1.13.0` 子目录。双击 `Start-1pass.cmd`，按提示输入开放小时数后启动前台服务，在另一终端用 `1pass-local.cmd` 调用客户端。此通用包**不捆绑 Node.js 运行时**，请先安装 **Node.js 20 或更高版本**。无需使用独立服务的 Desktop 用户只需下载插件包。

## 注意

- **只读不等于只返回摘要。** 能读取本机会话的同一系统账户下的程序，可以请求普通条目的密码、私钥等支持字段和当前验证码，不会按应用逐次询问。仅在可信环境中开启，用完即停。
- 搜索最多返回 20 条；按 ID 读取必须指定字段。不提供高敏条目、回收站、TOTP 种子、批量导出或写入。请勿转发端口、复制会话文件，或把凭据和验证码写入日志。
- 云同步与本机服务相互独立。请妥善保管同步密码；快照载荷加密，但库名和设备名等元数据可见。

[本机 API 使用说明](https://github.com/copypasteltd/dsh-1pass/blob/v1.13.0/docs/local-api.md) · [中文操作指南](https://github.com/copypasteltd/dsh-1pass/blob/v1.13.0/docs/gui-guide-zh.md) · [/1pass 技能](https://github.com/copypasteltd/dsh-1pass/blob/v1.13.0/skills/1pass/SKILL.md)

## English

v1.13.0 adds an opt-in, read-only API at `http://127.0.0.1:17831`. In **Local HTTP API**, set **Duration (hours)** and select **Start**. The Windows launcher also prompts for hours. The default is one hour, not a maximum. Use `0.5` for 30 minutes or `0` for no timed expiry (`dsh-vault serve --hours 0`). Sessions end when the service stops or the process exits. Apps that can access the session under your OS account can search standard entries, read selected fields (including secrets), and request current TOTP codes. Locking or switching vaults revokes the GUI session. **A separate `dsh-vault serve` process is independent of the GUI**: stop it with `Ctrl+C` and restart it if the encrypted source changes.

Use `dsh-vault-1.13.0.tgz` for the Desktop plugin. Keep your existing data directory and restart Desktop after upgrading. The standalone `1pass-local-1.13.0-windows.zip` requires Node.js 20+ and does not bundle the runtime.
