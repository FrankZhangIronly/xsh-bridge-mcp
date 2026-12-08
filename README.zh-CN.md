# xsh-bridge-mcp（中文）

<p align="center">
  <a href="README.md">English</a> · <a href="README.zh-CN.md"><b>简体中文</b></a>
</p>

**把 Windows 虚拟机里"人已登录"的 Xshell 会话包装成 MCP 工具 —— 让 AI agent 能在远端服务器上执行命令、读取终端输出，而无需新建任何连接。**

在强管控环境里（堡垒机、零信任客户端），自动化 agent 往往无法自己建立 SSH 会话：通往目标机的唯一通道，是**人已经通过 GUI 终端（这里是 Xshell 7，跑在 Windows VM 上）登录好**的那个交互会话。本项目桥接的正是这条通道：

- **写**：以键盘/鼠标注入（SendInput / UI Automation）打进 Xshell 窗口；
- **读**：走 Xshell 自带的「右键 → 到文本编辑器」缓冲区导出，由一个极小的收集器 exe 归一化成 UTF-8 spool 文件 —— 读屏全程**不碰剪贴板**。

整套能力以 stdio JSON-RPC 的 **MCP 服务器**形式暴露给 agent，共六个工具：`run`、`read`、`key`、`status`、`stop`、`dump`。

> ⚠️ 这是对共享交互会话的 UI 自动化，天然比正规 SSH 通道脆弱（焦点被抢、输入法状态、窗口标题变化）。只用在确实无法直连的地方，并且要审查 agent 要发什么 —— 见下文[安全模型](#安全模型)。

## 架构

```
Agent 宿主（DSH / 任意 MCP 客户端）
   │  ssh -T <SSH_ALIAS>（stdio，JSON-RPC）
   ▼
Windows VM
 ├─ mcp/xsh-mcp.ts            MCP 服务器（Node ≥ 23.6）
 │      │  TCP 127.0.0.1:19527，一条命令一条连接
 │      ▼
 ├─ bridge/xsh_bridge.ps1     跑在 GUI 会话里，驱动 Xshell 窗口
 │      │  SendInput / UIAutomation（type / paste / Enter / 热键）
 │      ▼
 │   Xshell 窗口 ──(已登录的 SSH 会话)──► 目标服务器
 │      │  右键 →「到文本编辑器」（当前屏幕 / 全部）
 │      ▼
 └─ bridge/XshellDump.cs      导出收集器 exe：归一化成 UTF-8 spool
        写 <UserProfile>\xsh_dump\latest.{txt,raw,meta.json} ◄── 由 xsh-mcp.ts 读回
```

所有连接都**从 VM 向外发起**：agent 经 SSH 够到 MCP 服务器，桥走本机回环 TCP，Xshell 保持它自己那条已认证的会话。本仓库不存任何凭据，也不会自动登录任何东西。

## 目录结构

```
mcp/
  xsh-mcp.ts                 MCP 服务器（单文件，除 Node 外零依赖）
bridge/
  xsh_bridge.ps1             把输入注入 Xshell 窗口的 TCP 桥
  XshellDump.cs              「到文本编辑器」导出收集器（编译成 .exe）
  xsh_bridge_launch.vbs      隐藏重启器（配合登录计划任务用）
  xsh_bridge_restart.ps1     清掉旧桥实例、拉起新实例
  check_bridge.ps1           桥脚本的 PowerShell 语法检查
  xsh_probe.js               最小探针：给桥发一条命令并打印回复
test/
  fake_bridge.js             实现桥线协议的迷你终端仿真
  replay_run.js              离线回放：把 JSON-RPC fixture 喂给真 MCP 服务器
  test_idle.js               空闲保活逻辑的离线测试
  idle_probe.sh              真机探测：记录 Xshell 空闲多久会被断开
plugin/
  marketplace.json           插件市场清单
  xsh-run-confirm/           PreToolUse 钩子：每次 run 前强制弹确认框
docs/
  architecture.md            设计笔记：协议、安全模型、保活、dump 管线
```

## MCP 工具

| 工具 | 作用 |
|---|---|
| `run` | 在 Xshell 会话里执行一条 shell 命令（或在已打开的 REPL 里执行 Python 代码）；输出以 shell 提示符定界。支持多行脚本（发送前压成一条 `( eval $'…' )`）。 |
| `read` | 读当前可视屏幕（走「到文本编辑器」导出；不碰剪贴板）。 |
| `key` | 发单个按键：`enter`、`ctrl-c`、`esc`、`tab`、方向键、`home`、`end` 等。 |
| `status` | 桥/会话/屏幕状态（在线？已登出？停在什么提示符？队列深度？）。 |
| `stop` | 中止所有排队中与在途的 MCP 调用。**不发任何按键** —— 远端正在跑的程序不会停；要中断它请用 `key ctrl-c`。 |
| `dump` | 分页读**全量滚动缓冲**导出（`tail`/`offset`/`limit`/`grep`/`meta`），可先触发一次新导出。 |

## 安全模型

这个桥能往活会话里打任意字符，所以 MCP 服务器默认把每一次写都当攻击对待：

1. **唯一出口，全域围栏。** 所有发往终端的行都必须经过唯一函数（`sendLine`），出口处对**全文**跑危险指令围栏，与来源无关 —— 没有任何内部豁免路径。围栏拦两类：不可恢复操作（`rm`、`mkfs`、`dd`、分区、`reboot`、`DROP TABLE`、`git reset --hard` …），以及被审计系统标记为高危的"自动化登录探测"（`whoami`、`hostname`、`uname`、读 `/etc/passwd` …）。
2. **一个终端，一条队列。** 所有碰终端的调用在同一条串行队列里，绝不会交错。`stop` 只清队列、不碰终端。
3. **剪贴板只写不读。** 只用于把长命令粘贴进命令行（快、不会打到一半焦点被抢）；读屏一律不走剪贴板 —— 剪贴板是双向污染的。
4. **会话存活门。** 每次写之前检查 Xshell 窗口标题里还有没有 `user@host:` 段。会话已登出时终端停在**本地**提示符，任何按键都会被本地执行 —— 所以此时拒绝写入，提示人工重连。
5. **不自动登录、不自动重连。** 工具绝不输密码、绝不重建会话；重连永远由人在 Xshell 窗口里完成。
6. **空闲保活（可调参退出）。** 目标 shell 若设了 `TMOUT`（空闲自动登出），一次调用结束后会起一个随机 110~130s 的一次性定时器，且仅在终端停在干净提示符时补发一条 `top`。
7. **可选确认门。** `plugin/xsh-run-confirm` 是为 **DeepSeek Harness（DSH）** 设计的插件：PreToolUse 钩子，每次 `run` 前强制弹审批框并展示将执行的完整指令，不受客户端权限模式影响；解析失败也照问（fail closed）。

## 运行要求

- Windows 10/11，装有 **Xshell 7**，且已由**人**登录到目标机（GUI 会话）。
- **PowerShell 5**（Windows 自带）跑桥；.NET Framework `csc.exe`（Windows 自带，`C:\Windows\Microsoft.NET\Framework64\v4.0.30319\`）编译 `XshellDump.cs`。
- **Node.js ≥ 23.6** 直接运行 `xsh-mcp.ts`（≥ 22.6 加 `--experimental-strip-types` 亦可）。
- 能拉起子进程的 MCP 客户端（比如经 `ssh -T`）。

## 部署步骤

### 1. 准备 VM

把 `bridge/` 拷到 VM（任意目录，示例按桌面算）。编译收集器：

```powershell
C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe /target:winexe /out:XshellDump.exe XshellDump.cs
```

spool 默认写 `%USERPROFILE%\xsh_dump`（读端可用 `XSH_DUMP_DIR` 覆盖）。

### 2. 配置 Xshell

Xshell → 选项 → 高级 → **文本编辑器**：

- 编辑器路径：`%USERPROFILE%\xsh_dump\XshellDump.exe`
- 命令行选项：`%FILEPATH`
- 取消勾选「将记事本用作文本编辑器」

然后**人工**登录目标机（走你所在环境要求的堡垒机/零信任路径）。

### 3. 启动桥

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File xsh_bridge.ps1        # 默认端口 19527
```

要长期稳定就注册成登录计划任务；`xsh_bridge_launch.vbs` → `xsh_bridge_restart.ps1` 提供"隐藏窗口 + 先清旧实例"的重启方式（两个文件与 `xsh_bridge.ps1` 放同一目录）。

### 4. 注册 MCP 服务器

agent 宿主经 SSH 够到 VM 的例子：

```json
{
  "mcpServers": {
    "xsh": {
      "command": "ssh",
      "args": ["-T", "<SSH_ALIAS>", "node", "C:/Users/<VM_USER>/Desktop/mcp/xsh-mcp.ts"]
    }
  }
}
```

（客户端能直接在 VM 上拉进程的话，也可以在 VM 本地跑 `node xsh-mcp.ts`。）

### 5. 可选：确认门

该插件为 **DeepSeek Harness（DSH）** 设计；通过 DSH 的插件/市场机制安装 `plugin/xsh-run-confirm`，每次 `run` 前强制弹确认框。

## 环境变量

| 变量 | 默认值 | 含义 |
|---|---|---|
| `XSH_BRIDGE_HOST` / `XSH_BRIDGE_PORT` | `127.0.0.1` / `19527` | 桥的 TCP 端点 |
| `XSH_DUMP_DIR` | `%USERPROFILE%/xsh_dump` | XshellDump.exe 写 spool 的目录 |
| `XSH_MCP_LOG` | `%USERPROFILE%/xsh-mcp.log` | MCP 服务器日志 |
| `XSH_SESSION_RE` | `[^\s@]+@[^\s:]+:` | 窗口标题须匹配的正则（判定会话存活） |
| `XSH_PASTE_MIN` | `40` | 达到该长度的命令改走剪贴板粘贴而非逐字键入 |
| `XSH_IDLE_MIN_MS` / `XSH_IDLE_MAX_MS` | `110000` / `130000` | 空闲保活定时器范围（`test_idle.js` 用它把间隔缩到秒级） |

## 测试（离线，无需 VM）

`test/fake_bridge.js` 仿真桥的线协议和一个假 shell，让**真的** `xsh-mcp.ts` 对着它跑：

```bash
node test/test_idle.js                  # 空闲保活逻辑，几秒跑完
node test/replay_run.js <fixture.jsonl> # 把 JSON-RPC fixture 回放进真服务器
node test/replay_run.js                 # 不给 fixture 时打印用法
```

`test/idle_probe.sh` 是另一端：真机探针，轮询活桥并记录 Xshell 空闲**多久**被断开（用 `TITLE_MARK` 指定窗口标题里必须出现的子串，比如你的跳板机地址）。

## 占位符说明

本仓库为公开发布做过脱敏。使用前请替换：`<SSH_ALIAS>`、`<VM_USER>`、`jump.example.com`、`alice@`、`tester@`、`myproj` 等注释/夹具里的占位符为你环境的真实值。

## 许可

[MIT](LICENSE)