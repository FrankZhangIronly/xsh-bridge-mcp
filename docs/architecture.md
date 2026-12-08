# Architecture & design notes

This document explains *why* the pieces look the way they do. For setup and usage see [README.md](../README.md) (English) / [README.zh-CN.md](../README.zh-CN.md) (中文).

## 1. Problem & constraints

The target server is only reachable through an interactive Xshell session that a human logged in on a Windows VM (bastion / zero-trust in front of it). The agent:

- cannot open its own connection (no credentials, no route, and audit systems flag automated logins),
- must not disturb a session a human may be watching,
- must be safe by construction, because the bridge can type arbitrary text into a live shell.

Design decisions that follow from this:

| Decision | Reason |
|---|---|
| Drive the GUI session, don't replace it | The authenticated session already exists; reuse it. |
| Reads via Xshell's "text editor" export, never the clipboard | The clipboard is polluted in both directions in practice: text we write interferes with the user, text the user copies can silently corrupt what we think we read (hit this in testing). |
| One serial queue for all terminal calls | A terminal is a single sequential device; concurrent calls interleave and produce garbage. |
| Everything connects outward from the VM | NAT/firewall/zero-trust need zero changes. |

## 2. The two data paths

### Write path (agent → target)

```
MCP call → sendLine() [fence] → bridge TCP → xsh_bridge.ps1
        → SetForegroundWindow(Xshell) → SendInput/keybd_event → Xshell → remote shell
```

- Short commands are typed character-by-character; commands ≥ `XSH_PASTE_MIN` (default 40) chars are **pasted via clipboard + Shift+Insert** instead, because per-character injection sleeps ~18 ms/char and loses focus mid-typing on long lines.
- Multi-line scripts are compressed **before sending** into a single line `( eval $'…' )` (newlines → `\n`, backslashes doubled, single quotes escaped). Sending them "as typed" would make the remote shell treat them as separate commands: the first one returns to the prompt and result capture would finish early, dropping the rest of the output.
- The fence runs at the single egress on the **full text**, so no code path can bypass it. It blocks unrecoverable operations and identity/connection probes (see README §Safety model).

### Read path (target → agent)

```
Xshell right-click → "Send to text editor" (current screen | all)
   → Xshell writes a temp file, invokes XshellDump.exe with %FILEPATH
   → XshellDump.exe normalizes (encoding detect, CRLF→LF) and writes atomically:
        <UserProfile>\xsh_dump\latest.txt / latest.raw / latest.meta.json
   → xsh-mcp.ts reads the spool and pages it back to the agent
```

- The collector must grab the temp file **before Xshell deletes it** — hence it is registered as Xshell's text editor and does nothing but copy + normalize.
- Atomic write (temp file + `File.Replace`) so readers never see a half-written file.
- `latest.meta.json` carries a high-resolution `seq` (DateTime ticks): Windows mtime granularity (~15 ms) is too coarse to tell two consecutive exports apart.
- Encoding detection order: BOM → strict UTF-8 → ANSI code page (`Encoding.Default`). Xshell writes exports in the machine ANSI code page.
- `xsh_bridge.ps1` also exposes a `read` command (current-screen export via hotkey) and a `shot` command (window screenshot to `%USERPROFILE%\xsh_shot.png`) for probing/debugging.

## 3. Bridge wire protocol

The bridge (`xsh_bridge.ps1`) listens on TCP `127.0.0.1:19527` (`-Port` to change). Protocol is deliberately dumb:

- One connection per request. Client connects, writes `cmd [arg]\n`, reads until the bridge closes the connection. The whole response is whatever was written before close.
- Commands: `ping` (window handle + title), `type <text>`, `paste <text>` (clipboard + Shift+Insert), `ent` (Enter), `ctrl <key>` (e.g. `ctrl c`), `release` (release held modifiers), `read` (current screen export), `clip` (read clipboard), `shot` (screenshot), `exec <base64(powershell)>` (run a script block locally), `ime` (IME state).
- The bridge runs in the **GUI session** (session 1). An SSH login lands in session 0 and cannot see the Xshell window — which is exactly why the MCP server is spawned over `ssh -T` but talks to the bridge over loopback TCP from inside the VM.

`test/fake_bridge.js` implements the same protocol with a fake shell, so the real MCP server can be tested offline.

## 4. MCP server internals (`mcp/xsh-mcp.ts`)

- **Serial queue.** Every terminal-touching call is chained through one promise chain. `dump` without `refresh` deliberately bypasses the queue (it only reads the spool file on disk).
- **Completion detection.** After sending a command, the server polls the screen until the *learned prompt* reappears, then slices output between the command echo and the prompt. Prompts change (conda activate, `cd`, no-newline last line…), so the learned prompt is compiled into a **shape regex** that relaxes only the volatile parts (cwd inside `[...]`, optional `(env)` prefix) while anchoring the rest — strict enough not to mistake output lines for prompts, loose enough that a command which changes its own prompt still terminates.
- **Session liveness.** Before any write: `ping` → window title must still match `XSH_SESSION_RE` (default `[^\s@]+@[^\s:]+:`, i.e. a `user@host:` segment). When logged out, Xshell drops the segment and the terminal sits on a *local* prompt where every keystroke executes locally — so writes are refused with a "please reconnect manually" message. Matching on "the IP is still in the title" is explicitly **not** used: the address survives disconnection in the title (measured), which would classify a dead session as alive.
- **stop semantics.** `stop` bumps an abort epoch: the in-flight call gives up at its next step, queued calls fail when their turn comes, and **no key is ever sent**. Interrupting a remote program is an explicit `key ctrl-c` — changing remote state must not hide inside a "stop" verb.
- **Idle keep-alive.** Targets often set `TMOUT` (auto-logout after N idle seconds; a running command does not count). After a call *ends*, a one-shot random timer (110–130 s, chosen well below a typical `TMOUT=300` and randomized to avoid resonance) fires; if the terminal is *still* idle and parked on a clean prompt, it sends a single `top`. No periodic heartbeat, no typing over a half-finished line.
- **Python REPL mode.** If the screen shows a `>>>` prompt, `run` accepts Python code and sends it to the REPL instead of the shell.

## 5. XshellDump collector (`bridge/XshellDump.cs`)

Single-purpose winexe (no console window flashing): pick the first existing path from argv (Xshell may split a path containing spaces into several args — rejoin and retry), read it fully, detect encoding, normalize CRLF→LF, write `latest.txt` + `latest.raw` + `latest.meta.json` atomically, append to `log.txt`. Every exception is swallowed and logged: it must never pop up a dialog or block Xshell.

## 6. Optional confirmation gate (`plugin/xsh-run-confirm`)

A PreToolUse hook that answers `permissionDecision: "ask"` with the exact command (and Python code / timeout) rendered into the reason. Client cores merge the hook decision with the permission mode, so even full-access/yolo modes still show the dialog. Fail-closed: unreadable or unparseable payload → still ask.

## 7. Offline test harness

- `test/fake_bridge.js`: terminal simulator (prompt that follows `cd`, residue seeding, Ctrl+C line clearing, `top` fullscreen state, python REPL state, and the text-editor export writing straight into the spool dir).
- `test/replay_run.js`: starts fake bridge + **real** MCP server, feeds a JSON-RPC fixture (`.jsonl`, one request per line) into the server's stdin, prints responses and the commands the fake bridge actually received.
- `test/test_idle.js`: shrinks the keep-alive interval via `XSH_IDLE_MIN_MS`/`XSH_IDLE_MAX_MS` to ~1.2 s and asserts: clean prompt → `top` is sent; half-typed residue present → nothing is sent.
- `test/idle_probe.sh`: real-machine counterpart — polls the live bridge every 10 s and records the idle window in which Xshell disconnects.

## 8. Known limitations

- UI automation is focus-sensitive: a modal dialog or another foreground window can break an injection round (the bridge re-foregrounds Xshell and verifies window state, but this is best-effort).
- One session at a time; the design assumes a single Xshell window logged into a single target.
- Output is whatever the terminal shows — no exit codes, no structured stderr. Long-running output scrolls past the "current screen" export; use `dump` (full scrollback) for that.
- `TMOUT` keep-alive keeps the *shell* alive; the underlying network session (bastion, zero-trust client) may still drop independently — the probe script exists to measure exactly that.