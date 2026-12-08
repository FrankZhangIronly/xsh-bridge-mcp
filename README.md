# xsh-bridge-mcp

[![简体中文 · 阅读中文文档](https://img.shields.io/badge/%E7%AE%80%E4%BD%93%E4%B8%AD%E6%96%87-%E9%98%85%E8%AF%BB%E4%B8%AD%E6%96%87%E6%96%87%E6%A1%A3-1f6feb?style=for-the-badge)](README_zh.md)

**Drive a logged-in Xshell session on a Windows VM as MCP tools — so an AI agent can run commands on a remote server and read the terminal output, without opening any new connection.**

In locked-down environments (bastion hosts, zero-trust clients, 4A-style portals), an automation agent often cannot open its own SSH sessions: the only path to the target is an interactive terminal session that a **human already logged in** through a GUI terminal emulator (here: [Xshell](https://www.xshell.com/) 7 on a Windows VM). This project bridges exactly that gap:

- **writes** go in as keyboard/mouse injection into the Xshell window (SendInput / UI Automation),
- **reads** come back through Xshell's own "Send to text editor" buffer export, normalized to a UTF-8 spool file by a tiny collector exe — the clipboard is never used for reading.

The whole thing is exposed to the agent as a stdio JSON-RPC **MCP server** with six tools: `run`, `read`, `key`, `status`, `stop`, `dump`.

> ⚠️ This is UI automation on a shared interactive session. It is inherently more fragile than a proper SSH channel (focus stealing, IME state, window title changes). Use it where a direct connection is impossible, and review what the agent sends — see [Safety model](#safety-model).

## Architecture

```
Agent host (DSH / any MCP client)
   │  ssh -T <SSH_ALIAS>   (stdio, JSON-RPC)
   ▼
Windows VM
 ├─ mcp/xsh-mcp.ts            MCP server (Node ≥ 23.6)
 │      │  TCP 127.0.0.1:19527, one request per connection
 │      ▼
 ├─ bridge/xsh_bridge.ps1     runs in the GUI session, drives the Xshell window
 │      │  SendInput / UIAutomation (type / paste / Enter / hotkeys)
 │      ▼
 │   Xshell window ──(existing SSH session)──► target server
 │      │  right-click → "Send to text editor" (current screen / all)
 │      ▼
 └─ bridge/XshellDump.cs      collector exe: normalizes the export to a UTF-8 spool
        writes <UserProfile>\xsh_dump\latest.{txt,raw,meta.json}  ◄── read back by xsh-mcp.ts
```

Everything connects **outward from the VM**: the agent reaches the MCP server over SSH, the bridge talks to the MCP server over loopback TCP, and Xshell keeps its own already-authenticated session to the target. No credentials are stored anywhere in this repo, and nothing here logs in automatically.

## Repository layout

```
mcp/
  xsh-mcp.ts                 the MCP server (single file, no dependencies beyond Node)
bridge/
  xsh_bridge.ps1             TCP bridge that injects input into the Xshell window
  XshellDump.cs              "text editor" export collector (compile to .exe)
  xsh_bridge_launch.vbs      hidden relauncher (for logon/scheduled-task use)
  xsh_bridge_restart.ps1     kill stale bridge instances, start a fresh one
  check_bridge.ps1           PowerShell syntax checker for the bridge script
  xsh_probe.js               minimal probe: send one command to the bridge, print the reply
test/
  fake_bridge.js             mini terminal simulator implementing the bridge wire protocol
  replay_run.js              offline replay runner: feeds JSON-RPC fixtures through the real MCP server
  test_idle.js               offline test of the idle keep-alive logic
  idle_probe.sh              real-machine probe that records when Xshell idle-disconnects
plugin/
  marketplace.json           plugin marketplace manifest
  xsh-run-confirm/           PreToolUse hook: force a user confirmation dialog before every run
docs/
  architecture.md            design notes: protocols, safety model, keep-alive, dump pipeline
```

## MCP tools

| Tool | What it does |
|---|---|
| `run` | Execute one shell command (or Python code in an open REPL) in the Xshell session; returns the output delimited by the shell prompt. Supports multi-line scripts (compressed to a single `( eval $'…' )` line before sending). |
| `read` | Read the current visible screen (via Xshell's "text editor" export; no clipboard). |
| `key` | Send a single key: `enter`, `ctrl-c`, `esc`, `tab`, arrows, `home`, `end`, … |
| `status` | Bridge / session / screen state (online? logged out? which prompt? queue depth?). |
| `stop` | Abort all queued and in-flight MCP calls. **Sends no keys** — a program running on the remote side keeps running; use `key ctrl-c` to interrupt it. |
| `dump` | Page through the **full scrollback** export (`tail`/`offset`/`limit`/`grep`/`meta`), optionally triggering a fresh export first. |

## Safety model

The bridge can type anything into a live session, so the MCP server treats every write as hostile by default:

1. **Single egress, universal fence.** Every line sent to the terminal passes through one function (`sendLine`) that runs a dangerous-command fence over the **full text**, regardless of where it came from — there are no exempt internal paths. The fence blocks unrecoverable operations (`rm`, `mkfs`, `dd`, partition ops, `reboot`, `DROP TABLE`, `git reset --hard`, …) and automated-login identity probes (`whoami`, `hostname`, `uname`, reading `/etc/passwd`, …) that audit systems flag as high-risk.
2. **One terminal, one queue.** All terminal-touching calls run in a single serial queue, so two never interleave. `stop` empties the queue without touching the terminal.
3. **Clipboard is write-only.** It is used solely to paste long commands into the command line (fast, no focus loss mid-typing). Reading the screen never goes through the clipboard, because the clipboard is polluted in both directions.
4. **Session liveness gate.** Before writing, the server checks the Xshell window title still contains a `user@host:` segment. If the session logged out, the terminal is sitting on a *local* prompt where any keystroke would be executed locally — so writes are refused and you are asked to reconnect manually.
5. **No auto-login, no auto-reconnect.** The tool never types credentials and never re-establishes sessions; a human does that in the Xshell window.
6. **Idle keep-alive (opt-out by tuning).** If the target shell has `TMOUT` (auto-logout when idle), a one-shot random timer (default 110–130 s) sends a single `top` keystroke when the terminal has been idle — and only when it is parked on a clean prompt.
7. **Optional confirmation gate.** `plugin/xsh-run-confirm` is a PreToolUse hook that forces an approval dialog showing the exact command before every `run`, regardless of the client's permission mode. Fail-closed: if the hook cannot parse its input, it still asks.

## Requirements

- Windows 10/11 with **Xshell 7**, logged in (by a human) to the target host, in a GUI session.
- **PowerShell 5** (built into Windows) for the bridge; .NET Framework `csc.exe` (built into Windows, `C:\Windows\Microsoft.NET\Framework64\v4.0.30319\`) to compile `XshellDump.cs`.
- **Node.js ≥ 23.6** to execute `xsh-mcp.ts` directly (Node ≥ 22.6 also works with `--experimental-strip-types`).
- An MCP client that can spawn the server — e.g. over `ssh -T`.

## Setup

### 1. Prepare the VM

Copy `bridge/` to the VM (any folder; the examples assume the user's Desktop). Compile the collector:

```powershell
C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe /target:winexe /out:XshellDump.exe XshellDump.cs
```

It writes its spool to `%USERPROFILE%\xsh_dump` (override the reader side with `XSH_DUMP_DIR`).

### 2. Configure Xshell

Xshell → Options → Advanced → **Text editor**:

- Editor path: `%USERPROFILE%\xsh_dump\XshellDump.exe`
- Command-line option: `%FILEPATH`
- Uncheck "Use Notepad as text editor"

Then log in to your target host manually (through whatever bastion/zero-trust path your environment requires).

### 3. Start the bridge

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File xsh_bridge.ps1        # default port 19527
```

For durability, register it as a logon scheduled task; `xsh_bridge_launch.vbs` → `xsh_bridge_restart.ps1` gives you a hidden, stale-instance-proof relaunch (put both next to `xsh_bridge.ps1`).

### 4. Register the MCP server

Example for an agent host that reaches the VM over SSH:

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

(Or run `node xsh-mcp.ts` directly on the VM if the client can spawn processes there.)

### 5. Optional: confirmation gate

Install `plugin/xsh-run-confirm` through your client's plugin/marketplace mechanism to force an approval dialog before every `run`.

## Environment variables

| Variable | Default | Meaning |
|---|---|---|
| `XSH_BRIDGE_HOST` / `XSH_BRIDGE_PORT` | `127.0.0.1` / `19527` | Bridge TCP endpoint |
| `XSH_DUMP_DIR` | `%USERPROFILE%/xsh_dump` | Spool directory written by XshellDump.exe |
| `XSH_MCP_LOG` | `%USERPROFILE%/xsh-mcp.log` | MCP server log file |
| `XSH_SESSION_RE` | `[^\s@]+@[^\s:]+:` | Regex the window title must match for the session to count as alive |
| `XSH_PASTE_MIN` | `40` | Commands at least this long are pasted via clipboard instead of typed |
| `XSH_IDLE_MIN_MS` / `XSH_IDLE_MAX_MS` | `110000` / `130000` | Idle keep-alive timer range (used by `test_idle.js` to shrink it) |

## Testing (offline, no VM needed)

`test/fake_bridge.js` simulates the bridge wire protocol and a fake shell; the real `xsh-mcp.ts` runs against it:

```bash
node test/test_idle.js                  # idle keep-alive logic, finishes in seconds
node test/replay_run.js <fixture.jsonl> # replay a JSON-RPC fixture through the real server
node test/replay_run.js                 # prints usage when no fixture is given
```

`test/idle_probe.sh` is the opposite end: a real-machine probe that polls the live bridge and records *when* an idle Xshell session gets disconnected (set `TITLE_MARK` to a substring of your window title, e.g. your bastion address).

## Placeholders

This repository is sanitized for public release. Replace before use: `<SSH_ALIAS>`, `<VM_USER>`, `jump.example.com`, `alice@`, `tester@`, `myproj`, and similar placeholders in comments/fixtures with the values of your environment.

## License

[MIT](LICENSE)