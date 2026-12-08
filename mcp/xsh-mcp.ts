/**
 * xsh-mcp.ts - 把 VM 会话1 的 Xshell 桥(xsh_bridge.ps1, 127.0.0.1:19527)
 * 包装成 MCP 服务器，通过 stdio JSON-RPC 暴露给 DSH。
 *
 * 由 MCP 客户端拉起(经 ssh 到 Windows VM 的示例): ssh -T <SSH_ALIAS> node C:/Users/<VM_USER>/Desktop/xsh-mcp.ts
 *
 * 读写分两条完全不同的路:
 *   - **写**(往命令行发东西) → 桥的 type/paste + ent。剪贴板只在这一条路上用(粘贴长命令)。
 *   - **读**(看屏幕 / 取输出) → Xshell 自己的「右键 → 到文本编辑器 → 当前屏幕(C) / 全部(A)」导出,
 *     它把缓冲区写成文件, 由 XshellDump.exe 归一化到 spool, 这边读文件。**全程不碰剪贴板** ——
 *     剪贴板是双向污染的(我们写进去的会妨碍别人, 别人写进去的会污染我们的读屏, 实测踩过)。
 *
 * 多行指令(v3.2.0): run 的 command 允许直接给多行脚本。终端里"多行"会被 shell 当成多条独立命令
 *   (第一条跑完提示符就回来, 取结果会当场收工、丢掉后面的输出), 所以多行在**发送前**被压成一条单行命令
 *   `( eval $'…' )`(见 shellScriptLine)。单行指令在这条路上一个字节都不改。
 *
 * 安全模型:
 *   - 唯一出口 sendLine(): 所有发往终端的命令行都必须经过它, 出口处对**全文**跑危险指令围栏,
 *     与来源无关 —— 内部路径无法静默绕过; 已无任何豁免。
 *   - 全程串行: 所有碰终端的调用走同一条队列(dump 不带 refresh 只读磁盘, 故意绕过队列)。
 *   - stop 只清空本进程的队列(在跑的中止、排队的直接失败), **不向终端发送任何按键**;
 *     要中断远端程序得显式用 key 发 ctrl-c。
 *   - 会话存活: 每次写终端前先查会话存活; 发现已登出就返回"请用户手工重连 Xshell"。
 *   - 空闲保活(v3.1.0, 用户指定): 一次调用**结束**后起一个随机 110~130s 的**一次性**定时器,
 *     到期仍无新指令、且终端停在空闲 shell 提示符, 就往终端发一条 `top`。只发这一条, 不做周期心跳。
 */
import net from "node:net";
import readline from "node:readline";
import { execFile } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";

const BRIDGE_HOST = process.env.XSH_BRIDGE_HOST || "127.0.0.1";
const BRIDGE_PORT = Number(process.env.XSH_BRIDGE_PORT || 19527);
const BRIDGE_TASK = process.env.XSH_BRIDGE_TASK || "XshBridge";
const SERVER_NAME = "xsh-bridge";
const SERVER_VERSION = "3.2.0";
const MAX_LINES = 400;
/**
 * 长命令改用剪贴板粘贴而非按键注入: 桥的 UniType 是每字符 Sleep(18ms)
 * (500 字符≈9s), 而粘贴只是一个动作, 也避免"打到一半焦点被抢"。
 * 剪贴板**只**用于这件事(把命令送进命令行); 读屏幕一律走"到文本编辑器"导出, 不再碰剪贴板。
 */
const PASTE_MIN_CHARS = Number(process.env.XSH_PASTE_MIN || 40);
/**
 * 目标机的 bash 设了 TMOUT=300(实测: 停在提示符 300s 无输入即
 * "timed out waiting for input: auto-logout", 命令跑着不计时)。空闲保活的间隔因此取
 * 110~130s —— 留足余量给"读屏/发命令"本身, 又明显短于 300s。会话掉了就让工具如实返回。
 */
const LOGFILE = process.env.XSH_MCP_LOG || homedir() + "/xsh-mcp.log";
function log(...a: unknown[]): void {
  const line = new Date().toISOString() + " [xsh-mcp] " + a.map(String).join(" ") + "\n";
  process.stderr.write(line);
  try { appendFileSync(LOGFILE, line); } catch { /* ignore */ }
}
function sleep(ms: number): Promise<void> { return new Promise((r) => setTimeout(r, ms)); }

// ---------------- 危险指令围栏 ----------------
interface Guard { re: RegExp; why: string; }
/**
 * 命令位置前缀: 行首, 或 shell 分隔符(含左花括号与反引号)之后 —— 这样 grep -n id file
 * 这类把同名当参数用的不会被误伤。**必须含左花括号**: 长输出走的分页包装形态是 { <cmd> ; } > /tmp/...,
 * 少了它就会从那条路径绕过围栏。
 */
const POS = "(^|[;&|(){}" + String.fromCharCode(96) + "]\\s*)(sudo\\s+)?([\\w./-]*\\/)?";
const END = "(\\s|$|[;&|(){}`<>])";
/** 连接成功探测类指令: 自动化登录后最常见的"确认自己在哪台机器上"的命令 */
const PROBE: Array<[string, string]> = [
  ["whoami", "whoami"],
  ["id", "id"],
  ["(w|who|users|groups|logname|finger|last|lastlog)", "w|who|last 等"],
  ["(hostname|hostnamectl|uname|arch)", "hostname|uname 等"],
  ["(pwd|tty|uptime|env|printenv)", "pwd|tty|uptime|env 等"],
  ["getent\\s+(passwd|shadow|group)", "getent 枚举账号"]
];
const GUARDS: Guard[] = [
  { re: /(^|[\s;&|()`])(sudo\s+)?([\w./-]*\/)?rm(\s|$|[;&|(){}`<>])/, why: "rm 删除文件/目录" },
  { re: /(^|[\s;&|()`])(sudo\s+)?([\w./-]*\/)?rmdir(\s|$|[;&|(){}`<>])/, why: "rmdir 删除目录" },
  { re: /\bshred\b/, why: "shred 不可恢复擦除" },
  { re: /\bmkfs(\.[a-z0-9]+)?\b/, why: "mkfs 格式化文件系统" },
  { re: /\bdd\b[^;&|]*\bof\s*=/, why: "dd 写设备/文件" },
  { re: /\b(fdisk|sfdisk|parted|wipefs|mkswap)\b/, why: "分区/磁盘结构操作" },
  { re: /\btruncate\s+-s\s*0\b/, why: "truncate 清空文件" },
  { re: />\s*\/dev\/(sd|nvme|vd|hd|mapper|disk)/, why: "覆写块设备" },
  { re: /\bmv\b[^;&|]*\s\/dev\/null(\s|$)/, why: "移入 /dev/null" },
  { re: /\bgit\s+reset\s+--hard\b/, why: "git reset --hard 丢弃改动" },
  { re: /\bgit\s+clean\s+-[a-z]*[fdx]/, why: "git clean 删除未跟踪文件" },
  { re: /(^|[\s;&|()`])(sudo\s+)?([\w./-]*\/)?(reboot|shutdown|poweroff|halt)(\s|$|[;&|(){}`<>])/, why: "关机/重启主机(会切断本会话)" },
  { re: /\binit\s+[06]\b/, why: "切换运行级" },
  { re: /\bkill\s+-9\s+1\b|\bkillall5\b/, why: "杀 init" },
  { re: /:\(\)\s*\{.*\};:/, why: "fork 炸弹" },
  { re: /\bchmod\s+-R\s+0{3,4}\b/, why: "递归清除权限" },
  { re: /\bdrop\s+(table|database|schema)\b/i, why: "DROP 表/库" },
  { re: /\btruncate\s+table\b/i, why: "TRUNCATE 表" },
  { re: /\bformat\s+[a-z]:/i, why: "格式化盘符" },
  // ---- 连接成功探测类: 审计侧视其为高危(自动化登录探测的典型特征), 一律拦下交给用户手工执行 ----
  ...PROBE.map(([pat, label]) => ({
    re: new RegExp(POS + pat + END),
    why: "连接成功探测类: " + label + " (审计侧高危)"
  })),
  { re: /\/etc\/(passwd|shadow|shadow-|gshadow|sudoers|os-release|redhat-release|issue|hostname)\b/, why: "读取系统/账号身份文件" },
  { re: /echo\s+\$(USER|UID|EUID|HOSTNAME|HOME|SHELL|PWD|LOGNAME|GROUPS)\b/, why: "回显身份环境变量" },
  { re: /\/proc\/version\b/, why: "读取内核版本文件" }
];
function checkDanger(text: string): Guard | null {
  for (const g of GUARDS) if (g.re.test(text)) return g;
  return null;
}
class GuardBlock extends Error {
  readonly guard: Guard;
  constructor(g: Guard) { super("blocked by guard: " + g.why); this.guard = g; }
}
// ---------------- 桥客户端 ----------------
function bridgeCall(cmd: string, arg?: string, timeoutMs = 30000): Promise<string> {
  return new Promise((resolve, reject) => {
    const sock = net.connect({ host: BRIDGE_HOST, port: BRIDGE_PORT });
    let buf = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) { settled = true; sock.destroy(); reject(new Error("bridge timeout: " + cmd)); }
    }, timeoutMs);
    sock.setEncoding("utf8");
    sock.on("connect", () => { sock.write(arg === undefined ? cmd + "\n" : cmd + " " + arg + "\n"); });
    sock.on("data", (d: string) => { buf += d; });
    sock.on("error", (e: Error) => { if (!settled) { settled = true; clearTimeout(timer); reject(e); } });
    sock.on("close", () => { if (!settled) { settled = true; clearTimeout(timer); resolve(buf); } });
  });
}

let chain: Promise<unknown> = Promise.resolve();
function serial<T>(fn: () => Promise<T>): Promise<T> {
  const p = chain.then(fn, fn);
  chain = p.catch(() => undefined);
  return p;
}

// ---------------- 中止(stop): 清空队列, 不碰终端 ----------------
/**
 * 为什么必须有这一层: 终端只有一个, 所有工具调用都排在 serial() 队列里 —— 队首那次
 * captureRun 一旦卡住(等不到提示符), 后面排队的 read/status **全都只能干等**, 界面上
 * 看起来就是"上一个指令一直在执行, read 也执行不了"(2026-09-18 实测: 命令被粘进用户手工
 * 开的 Python REPL, capture 等满 60s, 期间 read 毫无反应)。
 * 所以 stop 必须**绕过队列**直接处理: 见 rl.on("line") 里 tools/call 的单独分支。
 *
 * 语义(2026-09-18 用户指定): stop **只做本进程内的事** —— 把 abortEpoch +1, 于是
 *   1) 正在执行的那个调用**下一步就放弃**(captureRun 的轮询循环, 以及所有工具统一的收尾检查);
 *   2) **所有还在排队、尚未开始的调用, 轮到自己时直接失败**, 一个都不执行;
 *   3) **一个按键都不往终端发**。
 * 它**不会**中断远端正在跑的程序 —— Ctrl+C 会改变远端状态, 不该藏在"停止"这种语义里;
 * 需要中断请显式用 key 工具发 ctrl-c。这样 stop 变成纯粹的"清空我这边的队列"。
 */
let abortEpoch = 0;   // 每次 stop +1。captureRun 与"收尾检查"都拿它当凭据
let running = 0;      // 队列里"正在执行"的调用数
let currentCallId: unknown = null;   // 正在执行的那个调用的 JSON-RPC id(取消通知必须按 id 对上才动手)

/** 队列里"还没轮到自己"的调用数(pending 含 stop 自己, running 是正在执行的那个)。 */
function queueDepth(): number {
  return Math.max(0, pending - 1 - (running > 0 ? 1 : 0));
}

/** 被 stop 中止时, 正在执行的那个调用返回的话。 */
const CANCELLED_MIDWAY_MSG =
  "⛔ 本次调用已被 stop 中止(不再返回结果)。\n" +
  "注意: stop 只清空本进程的队列, **没有向终端发送任何按键** —— 远端正在跑的进程不会因此停下来。\n" +
  "要中断它请用 key 工具发 ctrl-c; 想看当前屏幕用 read。";
/** 被 stop 中止时, 还没轮到执行就被清掉的调用返回的话。 */
const CANCELLED_QUEUED_MSG =
  "⛔ 本次调用还没开始执行就被 stop 从队列里中止了, **没有产生任何副作用**(没发命令、没读屏、没写文件)。";

/**
 * 清空队列: 让"在跑的"和"排队中的"调用全部以被 stop 中止告终。
 * **不向终端发送任何按键** —— 这是与旧版 stop(会补发 Ctrl+C)最本质的区别。
 */
function abortAll(reason: string): string {
  const epoch = (abortEpoch += 1);
  const q = queueDepth();
  log("stop(" + reason + "): epoch=" + epoch + " running=" + running + " 排队=" + q + " (不发送任何按键)");
  return "⛔ 已中止所有 xsh 调用(第 " + epoch + " 次 stop)。\n" +
    "  - 正在执行的那个会立刻放弃等待, 以失败返回;\n" +
    "  - 排队中的 " + q + " 个调用会在轮到自己时直接失败, 不再执行;\n" +
    "  - **没有向终端发送任何按键**。\n" +
    "远端那条命令若还在跑, 不会因为这次 stop 而停下 —— 需要中断它请用 key 工具发 ctrl-c。";
}


async function ensureBridge(): Promise<string> {
  try { return await bridgeCall("ping", undefined, 4000); }
  catch {
    log("bridge 未响应, 尝试 schtasks /run /tn " + BRIDGE_TASK);
    await new Promise<void>((resolve) => { execFile("schtasks", ["/run", "/tn", BRIDGE_TASK], () => resolve()); });
    await sleep(4000);
    return await bridgeCall("ping", undefined, 8000);
  }
}
function requireXshell(ping: string): void {
  if (ping.startsWith("OK ")) return;
  throw new Error("Xshell 窗口不可见: " + ping.trim() + " (请确认 Xshell 已打开)");
}

/**
 * 会话存活判据: Xshell 窗口标题里必须还有 user@host:… 段。
 *   在线: "jump.example.com:22022 - alice@TARGET-HOST:~ - Xshell 7"
 *   掉线: "jump.example.com:22022 - Xshell 7"   <- user@host 段被摘掉
 * 注意: 不能用"标题里还有那个 IP"判断 —— 掉线后 IP 依然在标题里(实测踩过这个坑),
 * 那样会把死会话判成活的, 保活就会一直往 Xshell 本地提示符里打命令。
 */
const SESSION_RE_DEFAULT = /[^\s@]+@[^\s:]+:/;
const SESSION_RE = process.env.XSH_SESSION_RE ? new RegExp(process.env.XSH_SESSION_RE) : SESSION_RE_DEFAULT;
function titleIsLive(title: string): boolean { return SESSION_RE.test(title); }
async function sessionTitle(): Promise<string> {
  const p = (await bridgeCall("ping", undefined, 5000)).trim();
  const m = /title=(.*)$/m.exec(p);
  return m ? m[1].trim() : "";
}
/**
 * 发现会话已登出时统一返回这段话 —— 请求用户手工重连。
 * 本模块不会自动重连, 也不会自动向终端补打字(见文件头"无保活")。
 */
const SESSION_LOST_MSG =
  "⚠️ Xshell 会话已断开, 无法继续操作。\n" +
  "请用户在 VM 的 Xshell 窗口里手工重连到目标机 (走堡垒机), 连接建立后重试。\n" +
  "本工具不会自动重连, 也不会自动向终端补打字。";
/**
 * 写终端前的硬检查。会话已登出时 Xshell 停在本地提示符 [C:\~]$, 此时任何键盘输入都会
 * 被 Xshell 自己执行(而不是发给远端), 所以必须拒绝, 让人去手工重登。
 */
async function assertLiveSession(): Promise<string> {
  const title = await sessionTitle();
  if (!titleIsLive(title)) {
    throw new Error(SESSION_LOST_MSG + " (title=\"" + title + "\")");
  }
  return title;
}

// ---------------- 空闲保活: 随机 110~130s 无新指令 -> 发一条 top ----------------
/**
 * 为什么是 top: 目标机的 TMOUT=300 只在**停在提示符等输入**时计时(命令跑着不计时), 让终端里挂着
 * 一条 top 就能把会话撑住; 而 top 的识别与退出(按 q)在 ensureIdlePrompt() 里本来就有, 不会卡住
 * 下一次 run。发出去的只是 `top` 这一条普通业务命令, 不是随机串/身份探测 —— 自动心跳式的探测类
 * 命令有审计风险, 这条没有。
 *
 * 语义(2026-10-23 用户指定): **一次调用结束**后起一个随机 110~130s 的**一次性**定时器;
 * 到期时仍然没有新指令才发。它不是周期心跳: 发过就不再发, 期间来了新指令则改由那次调用的结束重新起表。
 */
const IDLE_MIN_MS = Number(process.env.XSH_IDLE_MIN_MS || 110_000);   // 环境变量只为离线夹具缩短用
const IDLE_MAX_MS = Number(process.env.XSH_IDLE_MAX_MS || 130_000);
const IDLE_CMD = "top";
let idleTimer: ReturnType<typeof setTimeout> | null = null;
/** 每次工具调用**到达**就 +1; 保活只在自己记下的那一代仍是最新时才动手(期间来了新指令就跳过)。 */
let activity = 0;

function cancelIdleTimer(): void {
  if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
}
/** 一次调用**结束**时调: 重新起一个随机 110~130s 的一次性定时器。 */
function armIdleTimer(): void {
  cancelIdleTimer();
  const at = activity;
  const ms = IDLE_MIN_MS + Math.floor(Math.random() * (IDLE_MAX_MS - IDLE_MIN_MS + 1));
  idleTimer = setTimeout(() => { idleTimer = null; void idleKeepalive(at); }, ms);
  log("idle: 起一次性定时器 " + (ms / 1000).toFixed(1) + "s");
}
/**
 * 定时器到期: 走串行队列(不和新调用抢终端); 只有"没新指令 + 停在空闲 shell 提示符"才发 top。
 * 不在空提示符(命令在跑 / top 已在跑 / 停在解释器或 vi / 用户留了半行)一律跳过 ——
 * 绝不往正在跑的程序里打字。
 */
async function idleKeepalive(at: number): Promise<void> {
  try {
    await serial(async () => {
      if (at !== activity) { log("idle: 期间收到新指令, 跳过"); return; }
      const st = promptState(await readScreen());
      if (st.kind !== "shell") { log("idle: 不在空闲 shell 提示符, 跳过 (" + describePromptState(st) + ")"); return; }
      await sendLine(IDLE_CMD, "internal");
      log("idle: 已发送 " + IDLE_CMD);
    });
  } catch (e) { log("idle: 保活失败(忽略): " + (e as Error).message); }
}
// ---------------- 读 Xshell 缓冲区: 走「到文本编辑器」导出, 不碰剪贴板 ----------------
// 为什么不再用拖选 + Ctrl+Insert + 剪贴板(桥的 read 命令): 剪贴板是**双向污染**的通道 ——
// 我们写进去的(粘贴长命令)会妨碍别人, 别人写进去的(用户刚复制的东西)会让那次读屏读到脏内容。
// 实测踩到过: Set-Clipboard 放了个路径, 紧接着的 read/status 就把那个路径当成"屏幕末行"了。
//
// 改成 Xshell 自己的导出功能(它本来就是"把缓冲区写成文件", 全程不经过剪贴板):
//   右键 → 到文本编辑器(X) → 当前屏幕(C) / 全部(A)
// Xshell 用 %FILEPATH 调用 XshellDump.exe, 由它把临时文件归一化成 UTF-8 落到 spool, 这边读文件。
//   screen = 当前可视屏幕(约一屏, ~14KB) —— read/status/run 的执行前检查与"跑完没有"的轮询;
//   all    = 整个滚动缓冲区(上限 200000 行) —— run 取结果、dump 取全文。
const DUMP_DIR = process.env.XSH_DUMP_DIR || homedir() + "/xsh_dump";
const DUMP_TXT = DUMP_DIR + "/latest.txt";
const DUMP_META = DUMP_DIR + "/latest.meta.json";
const DUMP_MAX_LINES = 2000;

interface DumpMeta {
  ts?: string; seq?: number; src?: string; srcBytes?: number; encoding?: string;
  chars?: number; lines?: number; firstLine?: string; lastLine?: string;
}

type ExportKind = "screen" | "all";

/**
 * "这次导出落盘了没有"的判据。优先用 meta 里 exe 写的高精度 seq(100ns ticks) ——
 * Windows 的文件 mtime 精度只有 ~15ms, 连续两次导出可能撞在同一个值上; 没有 meta 时退回 mtime。
 * meta 是 exe 最后写的一份, 所以 seq 变了就意味着 txt 也已经写完了。
 */
function spoolStamp(): number {
  try {
    const m = JSON.parse(readFileSync(DUMP_META, "utf8")) as DumpMeta;
    if (typeof m.seq === "number" && m.seq > 0) return m.seq;
  } catch { /* 没有 meta */ }
  try { return statSync(DUMP_TXT).mtimeMs; } catch { return 0; }
}
/** 读最新一次导出。导出文件会把每行右侧补空格补到终端宽度, 一律 rstrip。 */
function readSpoolLines(): string[] {
  const lines = readFileSync(DUMP_TXT, "utf8").split("\n").map((l) => l.replace(/[ \t]+$/, ""));
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}
function loadDump(): { meta: DumpMeta; lines: string[] } {
  if (!existsSync(DUMP_TXT)) {
    throw new Error("还没有任何导出。请先在 Xshell 里做一次「右键 → 到文本编辑器(X) → 全部(A)」, " +
      "或对本工具用 refresh:true 自动触发一次。若已做过, 检查 Xshell 选项→高级→文本编辑器 的「编辑器路径」" +
      "是否指向 " + DUMP_DIR + "/XshellDump.exe 且已取消勾选「将记事本用作文本编辑器」。");
  }
  let meta: DumpMeta = {};
  try { meta = JSON.parse(readFileSync(DUMP_META, "utf8")) as DumpMeta; } catch { /* meta 缺失不影响正文 */ }
  return { meta, lines: readSpoolLines() };
}

/** 假桥/离线夹具靠这个标记认出"这是一次导出动作"(真机上它只是 PS 里的一行注释, 无副作用)。 */
const EXPORT_MARK = "xsh-export kind=";
/**
 * 生成"按一次 右键 → X → C/A"的 PowerShell。菜单走键盘快捷键, 但每一步都必须先确认
 * 菜单窗口(#32768 顶层弹出菜单)真的出现了才继续:
 *   - 按 X 之后必须等到**子菜单**出现(菜单窗口数 ≥ 2)才按 C/A。父菜单里 C=复制、A=全选,
 *     子菜单没起来就按键会误触这两项 —— 只看"存在一个菜单窗口"是不够的(实测踩过这个坑);
 *   - 任何一步没等到就按 ESC 放弃, **绝不把字母打进终端**(在 vi 里那就是编辑命令, 在 top 里是切换显示)。
 * 菜单窗口是**枚举**出来的, 不能靠"前台窗口变了没有": 实测菜单弹出时 GetForegroundWindow() 根本不变。
 */
function buildMenuPs(kind: ExportKind): string {
  const vk = kind === "screen" ? "0x43" : "0x41";   // C / A
  const label = kind === "screen" ? "C(当前屏幕)" : "A(全部)";
  return [
    "# " + EXPORT_MARK + kind,
    "try { Add-Type -MemberDefinition '[DllImport(\"user32.dll\", CharSet=CharSet.Auto)] public static extern IntPtr FindWindow(string c, string n); [DllImport(\"user32.dll\", CharSet=CharSet.Auto)] public static extern IntPtr FindWindowEx(IntPtr p, IntPtr a, string c, string n);' -Name DumpMenu -Namespace XBExt -ErrorAction Stop } catch {}",
    "function MenuCount { $n = 0; $h = [IntPtr]::Zero; while ($n -lt 20) { $h = [XBExt.DumpMenu]::FindWindowEx([IntPtr]::Zero, $h, '#32768', $null); if ($h -eq [IntPtr]::Zero) { break }; $n++ }; return $n }",
    "$p = Get-Process Xshell -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1",
    "if (-not $p) { 'ERR 没找到 Xshell 窗口'; return }",
    "$mh = [IntPtr]$p.MainWindowHandle",
    "$ok = ([XB]::GetForegroundWindow() -eq $mh)",
    "for ($i = 0; $i -lt 3 -and -not $ok; $i++) {",
    "  [void][XB]::ShowWindow($mh, 9)",
    "  [void][XB]::SetForegroundWindow($mh)",
    "  Start-Sleep -Milliseconds 300",
    "  $ok = ([XB]::GetForegroundWindow() -eq $mh)",
    "  if (-not $ok) { try { [void](New-Object -ComObject WScript.Shell).AppActivate($p.Id) } catch {}; Start-Sleep -Milliseconds 300; $ok = ([XB]::GetForegroundWindow() -eq $mh) }",
    "}",
    "if (-not $ok) { 'ERR Xshell 没拿到前台焦点(右键会点到别的窗口上), 已放弃'; return }",
    "$cond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ClassNameProperty, 'Xshell7::CoreApp')",
    "$c = [System.Windows.Automation.AutomationElement]::FromHandle($mh).FindFirst([System.Windows.Automation.TreeScope]::Descendants, $cond)",
    "if (-not $c) { 'ERR 没找到 Xshell 终端控件'; return }",
    "$ch = [IntPtr]$c.Current.NativeWindowHandle",
    "$r = New-Object XB+RECT",
    "[void][XB]::GetClientRect($ch, [ref]$r)",
    "$pt = New-Object XB+POINT",
    "$pt.X = [int]($r.Right * 0.5); $pt.Y = [int]($r.Bottom * 0.5)",
    "[void][XB]::ClientToScreen($ch, [ref]$pt)",
    "[void][XB]::SetCursorPos($pt.X, $pt.Y)",
    "Start-Sleep -Milliseconds 40",
    "[void][XB]::mouse_event(0x0008, 0, 0, 0, [UIntPtr]::Zero)",
    "Start-Sleep -Milliseconds 60",
    "[void][XB]::mouse_event(0x0010, 0, 0, 0, [UIntPtr]::Zero)",
    "$sw = [Diagnostics.Stopwatch]::StartNew()",
    "while ($sw.ElapsedMilliseconds -lt 3000 -and (MenuCount) -lt 1) { Start-Sleep -Milliseconds 40 }",
    "if ((MenuCount) -lt 1) { [void][XB]::Press(0x1B); 'ERR 右键菜单没弹出, 已按 ESC 放弃(没有往终端打任何字)'; return }",
    "[void][XB]::Press(0x58)",
    "$sw.Restart()",
    "while ($sw.ElapsedMilliseconds -lt 3000 -and (MenuCount) -lt 2) { Start-Sleep -Milliseconds 30 }",
    "if ((MenuCount) -lt 2) { [void][XB]::Press(0x1B); 'ERR 到文本编辑器的子菜单没弹出来, 已按 ESC 放弃(父菜单里 C=复制/A=全选, 不能瞎按)'; return }",
    "[void][XB]::Press(" + vk + ")",
    "'OK 已按 右键 → X → " + label + "'",
  ].join("\n");
}

/**
 * 快捷键方案(首选): 用户已在 Xshell「工具(T) → 键映射(K)...」里绑好
 *   Ctrl+Shift+F11 = 菜单「到文本编辑器 → 当前屏幕」
 *   Ctrl+Shift+F12 = 菜单「到文本编辑器 → 全部」
 * (动作 ID 分别是 ID_EDIT_TO_NOTEPAD_SCREEN / ID_EDIT_TO_NOTEPAD_ALL —— Xshell 内部管这功能叫 TO_NOTEPAD。)
 * 好处: **不弹右键菜单** —— 读屏不再"闪", 还省掉菜单那两三百毫秒。
 * 没绑 / 没生效时自动回退到菜单方式(见 triggerExport), 所以绑不绑都不会坏。
 */
const HOTKEY_ON = process.env.XSH_EXPORT_HOTKEY !== "0";
const HOTKEY_VK: Record<ExportKind, number> = { screen: 0x7a, all: 0x7b };   // VK_F11 / VK_F12
const HOTKEY_NAME: Record<ExportKind, string> = { screen: "Ctrl+Shift+F11", all: "Ctrl+Shift+F12" };
function buildHotkeyPs(kind: ExportKind): string {
  return [
    "# " + EXPORT_MARK + kind,
    "$p = Get-Process Xshell -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1",
    "if (-not $p) { 'ERR 没找到 Xshell 窗口'; return }",
    "$mh = [IntPtr]$p.MainWindowHandle",
    // 已经是前台就**不**白等 —— 实测每次导出都为此付 250~500ms
    "$ok = ([XB]::GetForegroundWindow() -eq $mh)",
    "for ($i = 0; $i -lt 3 -and -not $ok; $i++) {",
    "  [void][XB]::ShowWindow($mh, 9)",
    "  [void][XB]::SetForegroundWindow($mh)",
    "  Start-Sleep -Milliseconds 250",
    "  $ok = ([XB]::GetForegroundWindow() -eq $mh)",
    "  if (-not $ok) { try { [void](New-Object -ComObject WScript.Shell).AppActivate($p.Id) } catch {}; Start-Sleep -Milliseconds 250; $ok = ([XB]::GetForegroundWindow() -eq $mh) }",
    "}",
    "if (-not $ok) { 'ERR Xshell 没拿到前台焦点(快捷键会打到别的窗口上), 已放弃'; return }",
    "[void][XB]::ReleaseMods()",
    "[XB]::keybd_event(0x11, 0, 0, [UIntPtr]::Zero)",
    "[XB]::keybd_event(0x10, 0, 0, [UIntPtr]::Zero)",
    "Start-Sleep -Milliseconds 60",
    "[void][XB]::Press(" + HOTKEY_VK[kind] + ")",
    "Start-Sleep -Milliseconds 60",
    "[XB]::keybd_event(0x10, 0, 2, [UIntPtr]::Zero)",
    "[XB]::keybd_event(0x11, 0, 2, [UIntPtr]::Zero)",
    "'OK 已按 " + HOTKEY_NAME[kind] + "'",
  ].join("\n");
}

/** 等 spool 落盘(靠 meta 里的 seq)。返回 false = 超时。 */
async function waitSpool(before: number, ms: number): Promise<boolean> {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (spoolStamp() > before) return true;
    await sleep(40);
  }
  return false;
}

/**
 * 触发一次导出。先走快捷键(不弹菜单), 没落盘就自动回退到「右键 → X → C/A」的菜单方式。
 * 两条路的产物完全一样 —— 都由 XshellDump.exe 归一化到 spool, 所以回退是透明的。
 */
async function triggerExport(kind: ExportKind): Promise<void> {
  const before = spoolStamp();
  const label = kind === "screen" ? "当前屏幕" : "全部";
  if (HOTKEY_ON) {
    const out = (await bridgeCall("exec", Buffer.from(buildHotkeyPs(kind), "utf8").toString("base64"), 25000)).trim();
    if (!/^\s*ERR/m.test(out) && (await waitSpool(before, 2500))) return;
    log("triggerExport: 快捷键(" + HOTKEY_NAME[kind] + ")没能落盘, 回退到右键菜单方式; out=" +
      out.replace(/\s+/g, " ").slice(0, 120));
  }
  const out2 = (await bridgeCall("exec", Buffer.from(buildMenuPs(kind), "utf8").toString("base64"), 40000)).trim();
  if (/^\s*ERR/m.test(out2)) throw new Error("读 Xshell 缓冲区失败: " + out2);
  if (!(await waitSpool(before, 8000))) {
    throw new Error("已按「" + label + "」导出, 但 spool 在 8s 内没有更新(" + DUMP_TXT + ")。" +
      "检查 Xshell 选项→高级→文本编辑器 的「编辑器路径」是否指向 " + DUMP_DIR + "/XshellDump.exe, 且已取消勾选「将记事本用作文本编辑器」。");
  }
}
/** 当前可视屏幕(替代原来的 拖选 + Ctrl+Insert + 剪贴板)。 */
async function readScreen(): Promise<string[]> {
  await triggerExport("screen");
  return readSpoolLines();
}
/** 整个滚动缓冲区。 */
async function readAll(): Promise<string[]> {
  await triggerExport("all");
  return readSpoolLines();
}

/**
 * 在全量缓冲区里切出"刚才那条命令的输出":
 *   起点 = **倒数第二条命令行标记** —— 那条"提示符 + 我们刚发出去的命令"的回显;
 *   终点 = **最后一条命令行标记** —— 命令跑完后最靠下的那条干净提示符。
 * 标记形态由 promptRe() 动态放宽, 收尾是 $ / # / % / > 的都认, 不写死主机名和路径。
 * 长命令在终端里会折行, 回显不止一行 —— 所以接着把续行吃掉, 否则命令行本身会被当成输出的前几行。
 * 吃多少: 按**去掉空白后的字符数**(累计 ≥ 整条命令去空白后的长度)。不按原始长度累计是因为
 * 行尾空格被 rstrip、宽字符、折行点落在空格上, 都会让原始长度差几个字符 —— 差一点点就会**多吃一行输出**。
 * 返回 null = 没找到回显锚点(例如回显已被缓冲区挤掉), 由调用方退回屏幕快照。
 */
function sliceLastRun(lines: string[], P: string, needle: string, cmdText: string): { out: string[]; complete: boolean } | null {
  if (!P || !needle) return null;
  const pre = promptRe(P);
  let startIdx = -1, startAt = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    for (const h of promptHits(pre, lines[i])) {
      if (h.after.indexOf(needle) >= 0) { startIdx = i; startAt = h.at + h.len; break; }
    }
    if (startIdx >= 0) break;
  }
  if (startIdx < 0) return null;
  const solid = (s: string) => s.replace(/[ \t]+/g, "").length;   // 只去空格/制表符: 换行本来就不在行内
  const want = solid(cmdText);
  let consumed = solid(lines[startIdx].slice(startAt));
  let skip = 0;
  while (consumed < want && startIdx + 1 + skip < lines.length && skip < 200) {
    skip += 1;
    consumed += solid(lines[startIdx + skip]);
  }
  const from = startIdx + skip + 1;
  let endIdx = lines.length, endAt = -1;
  for (let i = lines.length - 1; i >= from; i--) {
    for (const h of promptHits(pre, lines[i])) {
      if (h.after.trim() === "") { endIdx = i; endAt = h.at; break; }
    }
    if (endIdx !== lines.length) break;
  }
  const out = lines.slice(from, endIdx);
  if (endIdx < lines.length && endAt > 0) out.push(lines[endIdx].slice(0, endAt));   // 末行无换行: 内容与提示符粘在同一行
  return { out, complete: endIdx < lines.length };
}

/**
 * 唯一终端出口。分三层:
 *   origin=user      -> 用户/模型提的命令, 必查围栏
 *   origin=wrapped   -> 用户命令被哨兵/重定向包裹后的整行, 同样必查(等同复查)
 *   origin=internal  -> 模块自建命令(现在只剩清行用的 Ctrl+C), 同样必须过围栏
 */
type Origin = "user" | "wrapped" | "internal";
async function sendLine(text: string, origin: Origin): Promise<void> {
  if (text.indexOf("\n") >= 0 || text.indexOf("\r") >= 0) throw new Error("sendLine 拒绝多行命令");
  const hit = checkDanger(text);
  if (hit) {
    log("GUARD blocked (" + origin + "): " + text);
    throw new GuardBlock(hit);
  }
  await assertLiveSession();   // 死会话不写键盘: Xshell 本地提示符会执行输入
  const usePaste = text.length >= PASTE_MIN_CHARS;
  const verb = usePaste ? "paste" : "type";
  if (usePaste) log("sendLine: 走剪贴板粘贴通道 (" + text.length + " 字符)");
  const r = await bridgeCall(verb, text, 60000);
  if (!r.startsWith("OK")) throw new Error(verb + " 失败: " + r.trim());
  const e = await bridgeCall("ent", undefined, 20000);
  if (!e.startsWith("OK")) throw new Error("enter 失败: " + e.trim());
}

const VK: Record<string, number> = { esc: 0x1b, tab: 0x09, up: 0x26, down: 0x28, left: 0x25, right: 0x27, backspace: 0x08, delete: 0x2e, home: 0x24, end: 0x23 };
async function pressVk(name: string): Promise<void> {
  const vk = VK[name];
  if (vk === undefined) throw new Error("未知按键: " + name);
  const ps =
    'Add-Type @"\n' +
    "using System;\n" +
    "using System.Runtime.InteropServices;\n" +
    "public class XSHK { [DllImport(\"user32.dll\")] public static extern void keybd_event(byte vk, byte sc, uint f, UIntPtr e); }\n" +
    '\"@\n' +
    "[XSHK]::keybd_event(" + vk + ",0,0,[UIntPtr]::Zero); Start-Sleep -Milliseconds 25; [XSHK]::keybd_event(" + vk + ",0,2,[UIntPtr]::Zero)\n";
  await bridgeCall("exec", Buffer.from(ps, "utf8").toString("base64"), 40000);
}

/**
 * 定界只用 shell 自己的提示符, **不打任何哨兵标记** —— 会话日志里只有用户自己的命令。
 *   起点 = 屏幕上最靠下的那条"提示符 + 我们刚发的那行命令"(终端回显);
 *   终点 = 回显之后最靠下的一条干净提示符(命令已结束, shell 又在等输入)。
 * 代价: 提示符里没有 $?, 所以**退出码不可得**(结果里显示 exit=?)。
 *
 * 提示符形态**不写死**: 实测会话切进容器后提示符变成 `root@27addd763767:/frank#`, 原先写死
 * `]$` 的判据当场失效(把空闲终端判成"忙"而拒发)。现在改成发送前从屏幕末行**学习**当前提示符,
 * 之后用它做前后匹配 —— bash/zsh/root/容器内一律通用。学到的提示符再用 promptRe() 放宽成**形态正则**
 * (见那里的注释: 命令自己改了提示符, 例如 `cd`)。
 */
/**
 * 行尾是 **shell** 提示符标记: $ / zsh: % / root: #。
 * **故意不含 `>`**: `>>>`(Python REPL)、`... `(续行)、`mysql>`/`irb>` 也都以 `>` 收尾,
 * 一旦当成 shell 提示符就会把命令**打进解释器当代码执行**(2026-09-18 实测: 用户手工起了 `python`,
 * 命令被粘进 REPL, 报 SyntaxError, 那一轮 capture 也一直等不到结束)。这类提示符现在直接拒绝发送。
 */
const PROMPT_MARK_RE = /[$#%]\s*$/;
/** `>>>` / `...` 这类"交互式解释器提示符" */
const REPL_PROMPT_RE = /^[>.]{2,}$/;
/**
 * top 的标题行(全屏重绘时它一定在屏幕**最开头**): procps top 的首行是 `top - 15:30:12 up ...`。
 * 只认这种形态, 不写成 `^top`——免得把恰好以 top 开头的普通输出行当成 top 在跑(那会往正在跑的
 * 命令里打一个 q)。
 */
const TOP_HEADER_RE = /^top\s+-\s/;

/**
 * 由学到的提示符 P 生成"提示符形态"正则 —— 修 **命令自己改了提示符** 这类"永远等不到结束"的 bug:
 * P 是发命令**之前**从屏幕学来的(例如 `(python312) [alice@host ~]$`), 而 `cd myproj` 执行完
 * 提示符就成了 `(python312) [alice@host myproj]$`; 旧代码拿 P 整串去 indexOf, 末尾对不上 →
 * echo 与 idle 都匹配不到 → 一直轮询到超时(表现为"没结束", 结果里是屏幕快照而不是命令输出)。
 * 做法: 只放宽 P 里**会变的那一段**, 其余按原样锚定, 免得把普通输出行当成提示符:
 *   - 方括号里的内容(user@host 之后的 cwd / git 分支等): `[~]` -> `[^\[\]]*`
 *   - 圆括号的环境名前缀(conda activate/deactivate 会加或去它): `(python312) ` 允许缺省
 *   - 无方括号的提示符(容器/自定义 PS1, 如 `root@27addd:/frank#`): 放宽末尾那段路径
 * 形态正则**包含 P 本身**(不放宽时逐字匹配), 所以不是换判据, 只是同一判据的放宽版。
 */
function promptRe(P: string): RegExp {
  // BS 用来"拼正则源码", 免得在 JS 字符串里数转义(踩过: 多写一层反斜杠 -> 正则要求终端里真出现反斜杠)
  const BS = "\\";
  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, BS + "$&");
  const mark = esc(P.slice(-1));            // 末尾标记: $ / # / % / >(zsh 是 %)
  const body = P.slice(0, -1);
  const br = /\[[^\[\]]*\]$/.exec(body);   // 在**原始**文本上找末尾方括号段(别在转义后的文本上找)
  let pat: string;
  if (br) {
    let head = esc(body.slice(0, br.index));
    // conda activate/deactivate 会让 `(python312) ` 这类前缀出现或消失 -> 允许它缺省
    if (head.endsWith(BS + ") ")) head = head.replace(/\\\([^()]*\\\) $/, "(?:" + BS + "([^()]*" + BS + ")" + BS + "s*)?");
    pat = head + BS + "[" + "[^" + BS + "[" + BS + "]]*" + BS + "]";   // \\[[^\\[\\]]*\\]
  } else {
    // 无方括号的提示符(容器/自定义 PS1, 如 root@27addd:/frank#): 只放宽末尾那段路径
    pat = esc(body).replace(/([:/])[^\s:/]*$/, "$1" + BS + "S*");
  }
  return new RegExp(pat + mark);
}

/**
 * 从"末行"里取出**提示符片段** —— 不能把整行当提示符: 上一条命令的输出最后一行**没有换行符**时,
 * shell 会把新提示符粘在它后面(`no-newline-last-line(python312) [alice@host ~]$`), 整行学下来就
 * 再也匹配不上, 紧接着的**下一条命令必然超时**(replay_term3 用例覆盖)。
 *   带方括号: 取末尾 `[...]<标记>`(前面有 `(env) ` 前缀就一起取)
 *   不带方括号(容器/自定义 PS1, 如 `root@27addd:/frank#`): 取最后一个空白之后的片段
 */
function promptTail(line: string): string {
  const t = line.replace(/\s+$/, "");
  const br = /(?:\([^()]*\)\s*)?\[[^\[\]]*\][$#%>]$/.exec(t);
  if (br) return br[0];
  const sp = Math.max(t.lastIndexOf(" "), t.lastIndexOf("\t"));
  return sp >= 0 ? t.slice(sp + 1) : t;
}

interface PromptHit { at: number; len: number; after: string; }
/** 一行里所有"提示符形态"的位置(可能不止一处: 输出最后一行没换行时, 内容与提示符粘在同一行) */
function promptHits(re: RegExp, line: string): PromptHit[] {
  const g = new RegExp(re.source, "g");
  const hits: PromptHit[] = [];
  let m: RegExpExecArray | null;
  while ((m = g.exec(line)) !== null) {
    hits.push({ at: m.index, len: m[0].length, after: line.slice(m.index + m[0].length) });
    if (m[0].length === 0) g.lastIndex++;
  }
  return hits;
}

function lastNonEmpty(lines: string[]): string {
  for (let i = lines.length - 1; i >= 0; i--) if (lines[i].trim() !== "") return lines[i];
  return "";
}
function firstNonEmpty(lines: string[]): string {
  for (let i = 0; i < lines.length; i++) if (lines[i].trim() !== "") return lines[i];
  return "";
}

interface Capture { out: string[]; done: boolean; scrolled: boolean; aborted: boolean; screen: string[]; prompt: string; needle: string; }

// ---------------- 终端现在停在什么提示符上 ----------------
type PromptKind = "shell" | "python-repl" | "other-repl" | "top" | "unknown";
interface PromptState { kind: PromptKind; line: string; }
/**
 * 只依据屏幕末行判断(工具不打任何标记):
 *   shell 提示符                     -> run 走 shell 命令
 *   >>> + 屏幕上有 Python 版本横幅   -> python REPL, run 的 python 参数可用
 *   >>> / ...                        -> 别的交互式解释器(如 mysql>), 一律不碰
 *   屏幕开头是 top 标题行            -> top 正在跑(全屏刷新, 末行永远是进程列表)
 *   都不是                           -> 命令在跑 / 停在 vi|less / 位置未知
 */
function promptState(lines: string[]): PromptState {
  const line = lastNonEmpty(lines).replace(/\s+$/, "");
  if (!line) return { kind: "unknown", line: "" };
  if (PROMPT_MARK_RE.test(line)) return { kind: "shell", line };
  if (REPL_PROMPT_RE.test(line)) {
    const isPython = /Python \d+\.\d+/.test(lines.join("\n"));
    return { kind: isPython ? "python-repl" : "other-repl", line };
  }
  // 末行不是提示符时, **再看一眼屏幕第一行**: top 全屏刷新时末行永远是进程列表, 但它的标题行
  // (`top - 15:30:12 up ...`) 固定占屏幕最开头 —— 认出这一条, "未知(命令在跑)" 才能说成
  // "top 正在跑", status 也才答得清用户在问什么。
  if (TOP_HEADER_RE.test(firstNonEmpty(lines))) return { kind: "top", line };
  return { kind: "unknown", line };
}
function describePromptState(st: PromptState): string {
  const tail = st.line ? " 末行=" + JSON.stringify(st.line.slice(-60)) : "";
  if (st.kind === "shell") return "shell 提示符" + tail + " (run 走 shell 命令)";
  if (st.kind === "python-repl") return "python REPL(>>>)" + tail + " —— run 的 python 参数可往里发 python 代码; command 会被拒绝; 想回 shell 要用户 exit()/Ctrl+D";
  if (st.kind === "other-repl") return "其它交互式解释器" + tail + " —— 只认 python REPL, 其它解释器一律拒绝发送";
  if (st.kind === "top") return "top 正在运行(全屏刷新, 末行是进程列表)" + tail + " —— 发命令前会先按 q 退出它";
  return "未知(命令在跑 / 停在 vi|less?)" + tail;
}

/**
 * 发命令前的"终端就绪"检查 —— 真实事故暴露的必要保护:
 * 用户/输入法在提示符后留了半行(实测把拼音 "zhixing" 打进了终端), 直接输入会把命令拼在那半行
 * 后面, 实际执行的就不再是我们要发的命令(实测执行成了 "zhixing cat prompt.txt")。
 *   - 行尾就是提示符标记 → 干净提示符, 放行(并把该行的**提示符片段** promptTail() 当作本次的 P);
 *   - 停在解释器提示符(`>>>` / `...`) → **拒绝发送 shell 命令**; 但 mode="python" 时 `>>>` 正是目标状态;
 *   - 行内有提示符标记但行尾不是 → 提示符后有残留输入, 先 Ctrl+C 清行再放行;
 *   - 屏幕开头是 top 标题行且末行不是提示符 → top 正在跑, 先按 q 退出它, 再重新判断;
 *   - 两者都不是(命令在跑 / 停在 vi|less) → 拒绝发送, 免得更糟。
 * @param mode shell=要的是 shell 提示符; python=要的是 python REPL 的裸 `>>>`
 * @returns 屏幕行 + 学到的提示符 P(顺带当作 captureRun 的基线, 省一次读屏)
 */
async function ensureIdlePrompt(mode: "shell" | "python" = "shell"): Promise<{ lines: string[]; prompt: string }> {
  for (let i = 0; i < 6; i++) {
    const lines = await readScreen();
    const last = lastNonEmpty(lines);
    if (!last) { await sleep(400); continue; }
    const trimmed = last.replace(/\s+$/, "");
    const st = promptState(lines);
    // top 全屏重绘, 末行永远不是提示符(被判成 unknown) —— 老逻辑只会空转到超时/报"不在空闲提示符"。
    // 屏幕开头是 top 标题行 → top 正在跑, 先按 q 退出它(不需要回车, top 认 q 就退), 再看一眼屏幕。
    // **必须**限定 st.kind === "unknown": top 退出后它的画面还留在上方, 首行仍是 top 标题,
    // 此时末行已经是干净的 shell 提示符, 会走下面的 return —— 否则就会把 q 打进 shell 命令行。
    if (st.kind === "top") {
      const r = await bridgeCall("type", "q", 20000);
      log("发送前检查: 屏幕开头是 top 标题(正在跑 top), 已按 q 退出 (" + r.trim() + ")");
      await sleep(600);
      continue;
    }
    if (mode === "python") {
      if (st.kind === "python-repl" && /^\s*>>>$/.test(trimmed)) return { lines, prompt: promptTail(trimmed) };
      if (st.kind !== "python-repl") {
        throw new Error("当前不在 python REPL 的 \">>>\" 提示符上(" + describePromptState(st) +
          "), 已拒绝发送 python 代码。想跑 python 请先在 shell 里启动解释器(如 \`python\`), 再用 run 的 python 参数。");
      }
      throw new Error("python REPL 停在续行提示符 " + JSON.stringify(trimmed) + " 上(上一个代码块没写完), 已拒绝发送。" +
        "请先用 key 工具发 ctrl-c 中断, 或让用户把那个块写完。");
    }
    if (st.kind === "shell") return { lines, prompt: promptTail(trimmed) };
    if (st.kind === "python-repl" || st.kind === "other-repl") {
      throw new Error("终端当前停在交互式解释器的提示符上(" + describePromptState(st) +
        "), 已拒绝发送 shell 命令 —— 打进去只会被解释器当代码执行。若是 python REPL, 可以用 run 的 python 参数发 python 代码; " +
        "想回 shell 请用户在 Xshell 窗口里 exit() 或按 Ctrl+D。");
    }
    if (/[$#%>]/.test(trimmed)) {
      log("发送前检查: 提示符后有残留输入(" + trimmed.slice(-40) + "), 先 Ctrl+C 清行");
      await bridgeCall("ctrl");
      await sleep(500);
      continue;
    }
    await sleep(400);
  }
  const lines = await readScreen();
  throw new Error("终端当前不在空闲提示符, 已拒绝发送以免污染正在运行的程序。末行: " +
    lastNonEmpty(lines).slice(0, 120) +
    " (若用户正停在 vi/less/docker exec/python 等交互界面里, 请让用户先回到 shell 提示符; 也可以用 key 工具发 ctrl-c)");
}

/** 第一次检测前的等待(毫秒): 短命令占绝大多数, 先探一枪, 免得"不管多快都要等满一整个周期"。 */
const FIRST_POLL_MS = 400;
/** 第一枪之后, 检测"命令跑完没有"的周期(毫秒)。 */
const POLL_MS = 2000;
/**
 * 睡到"距上次检测满 periodMs"为止; 返回 false 表示这期间被 stop 了。
 * **分段睡**(每 100ms 醒一次看一眼 abortEpoch): 否则周期一调大, stop 就得等满一整个周期才生效,
 * 而 stop 存在的意义恰恰是"立刻收手"。
 */
async function waitNextPoll(lastAt: number, periodMs: number, epoch: number): Promise<boolean> {
  for (;;) {
    const rest = periodMs - (Date.now() - lastAt);
    if (rest <= 0) return epoch === abortEpoch;
    if (epoch !== abortEpoch) return false;
    await sleep(Math.min(100, rest));
  }
}

/**
 * 发一行, 然后**只负责等它跑完**(回到干净提示符)。
 * 每次"看屏幕"都是一次「当前屏幕(C)」导出 —— 比旧的拖选+剪贴板稳(剪贴板会被双向污染), 也更快
 * (实测一次导出约 0.5s; 旧做法要拖选 12 步 + Ctrl+Insert + 读剪贴板)。
 * 留一份屏幕基线: 屏幕与基线完全一致说明连回显都没渲染出来, 不能当成"已完成"
 * (否则连续执行同一条命令时, 会把上一次的输出误当成本次结果)。
 * 真正的结果不在这里取 —— 见 sliceFromBuffer(): 从「全部」导出里按最后两条命令行标记切。
 */
async function captureRun(line: string, timeoutMs: number, origin: Origin = "wrapped", checkIdle = true,
                          mode: "shell" | "python" = "shell"): Promise<Capture> {
  const needle = line.trim().slice(0, 60);
  const epoch = abortEpoch;   // 本次等待期间只要 stop 过, 就立刻放弃(不再等超时)
  let base = "";
  let P = "";
  if (checkIdle) {
    const ok = await ensureIdlePrompt(mode);
    base = ok.lines.join("\n");
    P = ok.prompt;
  } else {
    const l = await readScreen();
    base = l.join("\n");
    P = promptTail(lastNonEmpty(l));
  }
  await sendLine(line, origin);
  const t0 = Date.now();
  // 第一次检测也从"发完命令"那一刻起算
  let lastPollAt = t0;
  let nextWait = FIRST_POLL_MS;   // 第一枪只等 400ms, 之后才是 POLL_MS
  let lines: string[] = [];
  let echo = -1;   // 提到循环外, 只为了超时日志能说清"卡在哪一步"
  let idle = -1;
  while (true) {
    if (!(await waitNextPoll(lastPollAt, nextWait, epoch))) {
      log("capture: 被 stop 中止(在两次检测的间隙里)");
      return { out: [], done: false, scrolled: false, aborted: true, screen: lines, prompt: P, needle };
    }
    lastPollAt = Date.now();
    nextWait = POLL_MS;   // 第一枪之后恢复正常周期
    if (epoch !== abortEpoch) {
      log("capture: 被 stop 中止(epoch " + epoch + " -> " + abortEpoch + ")");
      return { out: [], done: false, scrolled: false, aborted: true, screen: lines, prompt: P, needle };
    }
    lines = await readScreen();
    if (P && lines.join("\n") !== base) {
      const pre = promptRe(P);   // 关键词: P 是发送前学的, cd 之后提示符会变 -> 按形态匹配而不是整串 indexOf
      echo = -1;
      idle = -1;
      let idleAt = -1;
      for (let i = lines.length - 1; i >= 0; i--) {
        for (const h of promptHits(pre, lines[i])) {
          if (echo < 0 && h.after.indexOf(needle) >= 0) echo = i;
          if (idle < 0 && h.after.trim() === "") { idle = i; idleAt = h.at; }
        }
        if (echo >= 0 && idle >= 0) break;
      }
      if (echo >= 0 && idle > echo) {
        const out = lines.slice(echo + 1, idle);
        if (idleAt > 0) out.push(lines[idle].slice(0, idleAt));   // 末行无换行 → 内容与提示符粘在一行
        return { out, done: true, scrolled: false, aborted: false, screen: lines, prompt: P, needle };
      }
      if (idle >= 0 && echo < 0) return { out: [], done: true, scrolled: true, aborted: false, screen: lines, prompt: P, needle };
    }
    if (Date.now() - t0 >= timeoutMs) {
      // 超时日志: 说清是"回声没找到"还是"没等到干净提示符", 并附当时学到的 P —— 这类卡死以前查不出原因
      log("capture: 超时未回到提示符 P=" + JSON.stringify(P) + " echo=" + echo + " idle=" + idle +
        " 末行=" + JSON.stringify(lastNonEmpty(lines).slice(-90)));
      return { out: [], done: false, scrolled: false, aborted: false, screen: lines, prompt: P, needle };
    }
  }
}

interface RunResult { text: string; exit: number | null; truncated: boolean; aborted?: boolean; }

/**
 * 取结果的**统一路径**: 按一次「全部(A)」把整个滚动缓冲区导出来, 再从里面切"刚才那条命令"的输出。
 * 比旧做法(输出一旦超过一屏就改走远端落盘 + sed 分页, 每页一个来回)又快又完整:
 * 20w 行缓冲区一次拿到, 没有"读到第 400 行就断"的限制, 也不再往目标机写临时文件。
 * 导出失败 / 切不出回显锚点时返回 null, 由调用方退回屏幕快照。
 */
async function sliceFromBuffer(cap: Capture, cmdText: string, tag: string): Promise<RunResult | null> {
  let lines: string[];
  try { lines = await readAll(); }
  catch (e) {
    log(tag + ": 全量导出失败(" + (e as Error).message + "), 退回屏幕快照");
    return null;
  }
  const s = sliceLastRun(lines, cap.prompt, cap.needle, cmdText);
  if (!s) {
    log(tag + ": 缓冲区(" + lines.length + " 行)里没切到回显锚点, 退回屏幕快照");
    return null;
  }
  if (!s.complete) {
    log(tag + ": 命令还没回到提示符, 给出缓冲区里现有的 " + s.out.length + " 行");
    return { text: s.out.join("\n") + "\n…(还没回到提示符, 以上是缓冲区里现有的部分输出)", exit: null, truncated: true };
  }
  if (s.out.length > MAX_LINES) {
    log(tag + ": 结果 " + s.out.length + " 行, 截断到 " + MAX_LINES);
    return { text: s.out.slice(0, MAX_LINES).join("\n") +
      "\n…(共 " + s.out.length + " 行, 已截断; 完整内容用 mcp__xsh__dump 翻页看)", exit: null, truncated: true };
  }
  return { text: s.out.join("\n"), exit: null, truncated: false };
}

/**
 * 多行 shell 指令 -> **一条**单行命令: `( eval $'…' )`。
 *
 * 为什么必须压成一行(而不是把多行原样粘进终端):
 *   多行粘进去 = shell 把每一行当独立命令, 第一条跑完提示符就回来了; 而取结果靠的是"回显之后
 *   最靠下的那条干净提示符", 于是第一次返回就被当成"整条命令跑完了", 后面的输出全丢, 而且中途
 *   某行卡住也没人负责。压成一行后回显只有一行, 读屏/取结果的既有路径完全复用。
 *
 * 为什么用 eval 而不是 bash -c: eval 在**当前交互 shell 的派生 subshell** 里跑, 所以 conda/alias
 * 这类只在 .bashrc 里定义的函数仍然可用(非交互 bash 不读 .bashrc, 直接把 conda activate 弄丢);
 * 外面再套一层 `( )` 让 cd/env 的改动不外泄到用户会话, 也让脚本里的 exit/exec 只影响这个
 * subshell —— 不会把用户的 Xshell 会话踢掉(会话断了只能人工重连, 代价很高)。
 *
 * 转义只处理三样: \ -> \\, ' -> \', 换行 -> \n($'…' 里这三者语义确定, 其余字符含中文原样通过),
 * **不做 base64 / 变量拼接** —— 会话日志里看到的仍是原样的命令文本。
 * 也正因为 $'…' 把换行写成了两个字符(反斜杠 + n), 出口层(单行)的围栏看不出行首, 所以这里对**原文**再查一次围栏。
 */
function shellScriptLine(text: string): string {
  const src = text.replace(/\r\n?/g, "\n").replace(/\n+$/, "");
  if (!src.includes("\n")) return src;                     // 单行: 一个字节都不改
  if (src.trim() === "") throw new Error("command 不能是空白");
  // **逐行**过围栏: 探测类规则的前缀是"行首或 shell 分隔符之后"(`POS` 里不含空白, 否则
  // grep -n id file 这种把同名当参数的会被误伤), 所以整段文本里 `\nwhoami` 是查不出来的 ——
  // 必须按行检查, 并且先 trim 掉行首缩进(否则"缩进 + whoami"也绕过 ^)。
  for (const ln of src.split("\n")) {
    const hit = checkDanger(ln.trim());
    if (hit) { log("GUARD blocked (multiline): " + ln); throw new GuardBlock(hit); }
  }
  const quoted = "$'" + src.replace(/\\/g, "\\\\").replace(/'/g, "\\'").replace(/\n/g, "\\n") + "'";
  return "( eval " + quoted + " )";
}

/** 直接执行: 不打标记; 结果从「全部」导出里按最后两条命令行标记切出来。退出码不可得。 */
async function runCommand(command: string, timeoutMs: number): Promise<RunResult> {
  const line = shellScriptLine(command);   // 多行 -> 一条单行命令; 单行原样
  if (!line) throw new Error("command 不能是空白");
  const cap = await captureRun(line, timeoutMs);
  if (cap.aborted) {
    log("direct: 被 stop 中止");
    return { text: CANCELLED_MIDWAY_MSG, exit: null, truncated: false, aborted: true };
  }
  const got = await sliceFromBuffer(cap, line, "direct");
  if (got) return got;
  if (!cap.done) {
    log("direct: 超时未回到提示符, 且全量导出切不出结果, 只给屏幕尾部");
    return { text: cap.screen.slice(-40).join("\n"), exit: null, truncated: true };
  }
  return { text: cap.out.join("\n"), exit: null, truncated: false };
}

/**
 * 把一段 python 代码变成 REPL 能**一次吃完**的一行。
 * 为什么多行要走 exec("…"): REPL 里粘多行会让它停在续行提示符 `... ` 上, 状态就乱了;
 * exec 里用 \n 连接则是一次性执行。单行表达式**原样发**, 好让 REPL 自动把返回值打印出来。
 */
function toSingleLinePython(code: string): { text: string; wrapped: boolean } {
  const src = code.replace(/\r\n?/g, "\n").replace(/\n+$/, "");
  const compound = /^\s*(for|while|if|elif|else|try|except|finally|with|def|class|async|match|case|@)\b/;
  if (!src.includes("\n") && !compound.test(src) && !src.trimEnd().endsWith(":")) return { text: src, wrapped: false };
  // JSON 字面量的转义(\n \t \" \\ \uXXXX)在 Python 里语义相同, 直接复用
  return { text: "exec(" + JSON.stringify(src) + ")", wrapped: true };
}

/** 在**已打开的 python REPL** 里执行一段 python 代码; 结果同样从「全部」导出里切。 */
async function runPython(code: string, timeoutMs: number): Promise<RunResult> {
  const one = toSingleLinePython(code);
  if (one.wrapped) log("python: 多行代码压成一行 exec(...) 发送");
  const cap = await captureRun(one.text, timeoutMs, "wrapped", true, "python");
  if (cap.aborted) {
    log("python: 被 stop 中止");
    return { text: CANCELLED_MIDWAY_MSG, exit: null, truncated: false, aborted: true };
  }
  const got = await sliceFromBuffer(cap, one.text, "python");
  if (got) return got;
  log("python: 全量导出切不出结果, 只返回屏幕尾部");
  return { text: cap.screen.slice(-40).join("\n"), exit: null, truncated: true };
}

// ---------------- 会话存活 ----------------
// 已移除保活(自动心跳): 终端掉线不再由后台定时器兜底, 而是每次工具调用先查会话存活。
// assertLiveSession() 命中"已登出"时抛 SESSION_LOST_MSG;
// read 工具直接返回同一段话; status 报告 session: 已登出。

// ---------------- MCP ----------------
const TOOLS = [
  {
    name: "run",
    description:
      "在远端目标机上执行一条 shell 命令并返回其输出文本。通过已登录的官方 Xshell 会话执行(不新建登录)。" +
      " 输出靠 shell 提示符定界 —— **不打任何哨兵标记**, 会话日志里只会出现你自己的命令: 从最靠下的那条命令回显之后, 取到提示符为止。" +
      " 【结果怎么来的】命令跑完后会按一次快捷键 Ctrl+Shift+F12(等价于菜单「到文本编辑器 → 全部」), 把**整个滚动缓冲区**导出来, " +
      "再按最后两条命令行标记(倒数第二条 = 我们那条命令的回显, 最后一条 = 跑完后的干净提示符)切出中间的内容 —— " +
      "所以输出超过一屏也不会丢, 不再有远端落盘+分页那一套, 也不往目标机写任何临时文件。" +
      "单次最多回 " + MAX_LINES + " 行, 被截断时结果里会写明, 完整内容用 dump 工具翻页看。" +
      " 退出码不可得(结果里显示 exit=?); 超时只是停止等待, 命令仍在目标机上继续跑(不会替你按 Ctrl+C —— 要中断它请用 key 发 ctrl-c)。默认超时 60s。" +
      " 被 stop 中止时本调用以失败返回(注意 stop 只清空队列, 不碰终端)。" +
      "\n\n【多行指令】command 可以直接写成**多行**(用换行分行), 例如第一行 cd /path、第二行 ls -l: " +
      "发送前它会被压成**一条**单行命令 `( eval $'…' )`(换行在 $'…' 里写成 \\n), 于是整段脚本只跑一次、只在结尾回到提示符 —— " +
      "结果判定(有没有回显、有没有回到提示符)跟单行完全一样; 会话日志里看到的也是这条压平后的命令, 不做 base64 / 变量拼接。" +
      "脚本在**当前交互 shell 的派生 subshell** 里顺序执行: conda/alias 等函数照常可用, 但 cd / 环境变量的改动**不会**留到下一次调用" +
      "(要跨调用保留目录, 就单独发一次单行的 cd)。多行脚本同样**逐行**过危险指令围栏。" +
      "别把交互式程序(read/vi/less/python REPL/top)写进多行脚本 —— 它们会等输入, 整条脚本会卡到超时; 这类请用 python 参数或让用户手工操作。" +
      " 发送前会检查终端是否停在干净提示符: 有残留半行先 Ctrl+C 清掉; 若屏幕开头是 top(正在跑 top), 先按 q 退出 top 再继续; 若终端正在跑命令或停在 vi/less 等交互程序里, 直接拒绝并回报末行内容。" +
      "\n\n【python 参数】若终端停在**用户手工打开的 python REPL**(\">>>\" 提示符, 可用 status 确认), 用 python 参数发 python 代码: " +
      "多行代码会被压成一行 exec(\"…\") 发送, 单行表达式原样发(好让 REPL 打印返回值); 输出同样靠下一个 \">>>\" 定界。" +
      "此时 command(shell)会被拒绝 —— 别用 command 往里塞 python。注意 python 代码**不经 shell 围栏**, 只有人工审批框把门。" +
      "\n\n【调用前会弹人工审批框】只有用户点“允许”才会真正执行; 被拒绝会返回“用户未批准 …”, 这是预期行为, 不要反复重试。" +
      "\n\n【被围栏拦截的指令 —— 不要用】命中即不执行, 返回 “⛔ 已拦截…”:" +
      "\n1) 不可恢复类: rm / rmdir / shred / mkfs / dd / 分区操作 / 覆写块设备 / git reset --hard / git clean -fdx / reboot / shutdown / init 0|6 / kill -9 1 / DROP TABLE / TRUNCATE TABLE。" +
      "\n2) 连接成功探测类(审计侧按“自动化登录探测特征”标记高危, whoami 已被点名): whoami, id, w, who, users, groups, logname, finger, last, lastlog, hostname, hostnamectl, uname, arch, pwd, tty, uptime, env, printenv, getent passwd|shadow|group; 读 /etc/{passwd,shadow,sudoers,os-release,redhat-release,issue,hostname} 与 /proc/version; echo $USER|$UID|$HOSTNAME 等回显身份变量。" +
      "\n   想确认“是否连上了 / 这是什么环境”时不要敲这些 —— 用一条业务命令验证(例如 echo <标记>), 或请用户自己在 Xshell 窗口里看。" +
      "\n   也不要用变量拼接、base64、引号拆字等方式绕开围栏: 围栏是安全网, 绕过即违规。" +
      "\n\n【本服务不做保活】不会自动向终端打字。目标机 TMOUT 实测 300s, 空闲即掉线; 掉线后本工具返回“⚠️ Xshell 会话已断开…请用户手工重连” (read 也返回同一段话)。此时不要再尝试执行或猜测, 把“请重连”转告用户即可。",
    inputSchema: {
      type: "object",
      properties: {
        command: { type: "string", description: "要执行的 shell 命令; **支持多行**(用换行分行, 会被压成一条 `( eval $'…' )` 执行, 整段只跑一次)。终端必须在 shell 提示符上" },
        python: { type: "string", description: "要在**已打开的 python REPL(>>> 提示符)** 里执行的 python 代码, 可以多行(会自动压成 exec(\"…\") 一行)。与 command 二选一" },
        timeoutMs: { type: "number", description: "等待输出的超时(毫秒), 默认 60000" }
      },
      required: []
    }
  },
  {
    name: "read",
    description: "只读取远端终端**当前可视屏幕**的文本(不执行任何命令)。" +
      "读法: 自动按一次快捷键 Ctrl+Shift+F11(等价于菜单「到文本编辑器 → 当前屏幕」), 由 Xshell 把这一屏写成文件再读回来 —— " +
      "**不经过剪贴板、不用鼠标拖选**(剪贴板只用于把命令粘进命令行), 也**不弹出右键菜单**(不闪屏)。" +
      " 快捷键万一没生效会自动回退到菜单方式, 那种情况下右键菜单会闪一下。" +
      " 若发现会话已登出, 直接以 isError 返回“请用户手工重连”(附当前屏幕仅供参考)。本服务不做保活, 掉线只能由用户手工重连。",
    inputSchema: { type: "object", properties: {} }
  },
  {
    name: "key",
    description: "向终端发送一个按键: enter / ctrl-c / esc / tab / up / down / left / right / backspace / delete / home / end。只发按键, 不发命令文本。" +
      "注意: enter 会执行终端里已存在的半行输入, 所以同样会先弹人工审批框; 会话已登出时直接拒绝并返回请重连。" +
      "\n【要中断远端正在跑的程序, 就用这里的 ctrl-c】stop 工具不碰终端, 唯一能往终端送中断信号的就是本工具: " +
      "远端命令卡住/跑太久时发 ctrl-c 才能真的停下它。Ctrl+C 只在远端真有命令在跑时才起作用 —— " +
      "停在干净提示符上只会留下一个 ^C; 停在 python/mysql 这类解释器里只会回到它自己的提示符, 想回 shell 需用户在 Xshell 里 exit() 或按 Ctrl+D。",
    inputSchema: { type: "object", properties: { key: { type: "string", description: "按键名" } }, required: ["key"] }
  },
  {
    name: "status",
    description: "查看桥与 Xshell 会话状态(只读, 不执行命令, 不写终端)。返回这几行:" +
      " bridge(bridge 是否存活 + Xshell 的 pid/句柄/输入法态/窗口标题);" +
      " session(在线 / 已登出 / Xshell 窗口不存在);" +
      " screen(终端现在停在什么提示符上: shell / python REPL / 其它解释器 / 未知 —— 它决定 run 该用 command 还是 python);" +
      " read(读屏走的是快捷键还是菜单回退); queue(队列里还有几个调用在排队, 用 stop 可清空);" +
      " guard(围栏规则数)。怀疑掉线、或想确认现在能不能发命令时先用它; 掉线了就请用户手工重连。",
    inputSchema: { type: "object", properties: {} }
  },
  {
    name: "stop",
    description: "【清空队列 / 中止一切 xsh 调用】把本服务里**所有正在排队与正在执行的 xsh 调用**立刻中止, 它们**全部以错误返回**:" +
      " 正在执行的那个马上放弃等待(captureRun 下一步就停), 排队中还没开始的那些轮到自己时直接失败、一个都不执行。" +
      "\n【它不碰终端】**本工具不向终端发送任何按键** —— 它只清空我这边的队列, 远端正在跑的进程不会因此停下;" +
      " 要真的中断远端程序, 请用 key 工具发 ctrl-c(Ctrl+C 会改变远端状态, 不该藏在'停止'这种语义里)。" +
      "\n**本工具绕过串行队列、不弹审批框、同步立刻返回** —— run 卡住、read/status 排队等不出来时它照样可用(这正是它存在的理由)。" +
      "\n什么时候用: 某个调用把队列堵住导致后续全无响应; 一次提交了太多任务想全部撤销; 想让在跑的调用尽快收手。" +
      " 注意它不管远端临时文件, 也不改变终端状态。",
    inputSchema: { type: "object", properties: {} }
  },
  {
    name: "dump",
    description:
      "读取 Xshell **全量滚动缓冲区**的文本导出: 不经过剪贴板、不用鼠标拖选、不受「一屏」限制。" +
      "\n数据来源: Xshell「右键 → 到文本编辑器(X) → 全部(A)」把整个 scrollback(本机上限 200000 行)写成临时文件, " +
      "VM 上的 XshellDump.exe 立刻把它读走、归一化成 UTF-8 落到 " + DUMP_DIR + "/latest.txt, 本工具分页读取。" +
      "\n【重要】导出的是**整个缓冲区**, 含 Xshell 本地 shell 启动横幅、连接信息、以及你之前跑过的所有命令与输出 —— " +
      "不止本次命令, 也可能包含其它会话的历史。定位时优先用 grep, 别整份拉。" +
      "\n\n【参数】tail=取末尾 N 行(默认 200); offset=起始行号(1 基); limit=行数(默认 200, 上限 2000); " +
      "grep=只返回匹配该正则的行(不区分大小写); meta=true 只返回元信息(总行数/导出时间/编码/首末行)。" +
      "每行带 '行号| ' 前缀, 便于接着翻页。" +
      "\n\n【refresh】refresh=true 会先触发一次「全部」导出(默认按快捷键 Ctrl+Shift+F12, 不弹菜单)再读, 于是可以随时拿到最新全量输出。" +
      "快捷键没生效时自动回退到菜单方式; 回退时每一步都先确认右键菜单窗口真的出现才继续, 菜单没起来就按 ESC 放弃 —— **不会把字母打进终端**。" +
      "refresh 需要终端在线且 Xshell 在前台; 不传 refresh 时本工具只读磁盘, 与终端状态无关, " +
      "而且**在串行队列之外**(队首卡住的 run 不会挡住它)。" +
      "\n\n【注意】缓冲区可能有几十万行/几十 MB, 不要一次拉全量: 先用 meta 看规模, 再用 grep 定位、用 offset/limit/tail 翻页。" +
      "\n【spool 只有一份】一次 read(读当前屏)会把 spool 覆盖成一屏, 之后不带 refresh 的 dump 读到的就是那一屏(看返回头部的「共 N 行」即可判断)。" +
      " 被 stop 中止时本调用以失败返回; 不带 refresh 的 dump 只读磁盘, 一般来不及被中止。",
    inputSchema: {
      type: "object",
      properties: {
        refresh: { type: "boolean", description: "先自动触发一次「全部」导出(默认按快捷键 Ctrl+Shift+F12, 不弹菜单)再读, 默认 false" },
        tail: { type: "number", description: "取末尾 N 行" },
        offset: { type: "number", description: "起始行号(1 基)" },
        limit: { type: "number", description: "返回行数, 默认 200, 上限 2000" },
        grep: { type: "string", description: "只返回匹配该正则的行(不区分大小写)" },
        meta: { type: "boolean", description: "只返回元信息, 不返回正文" }
      }
    }
  }
];

function textResult(text: string, isError = false): unknown {
  return { content: [{ type: "text", text }], isError };
}
const GUARD_MSG =
  "⛔ 已拦截，未执行。\n命中危险指令围栏: %WHY%\n%ORIGIN%\n命令: %CMD%\n\n" +
  "本工具不代为执行这类命令（不可恢复的操作、或被审计侧标为高危的指令）。" +
  "请让用户在 Xshell 窗口中亲自操作；" +
  "用户完成后再用 read 工具读取屏幕结果。";

async function callTool(name: string, args: Record<string, unknown>): Promise<unknown> {
  if (name === "stop") {   // 正常路径在 rl.on("line") 里已经拦下并绕过队列; 这里只是兜底
    return textResult(abortAll("tool(queued)"), false);
  }
  if (name === "status") {
    let ping = "";
    try { ping = (await bridgeCall("ping", undefined, 5000)).trim(); }
    catch (e) { ping = "ERR bridge 不可达: " + (e as Error).message; }
    const tm = /title=(.*)$/m.exec(ping);
    const ti = tm ? tm[1].trim() : "";
    // 屏幕上"现在停在什么提示符上": shell / python REPL / 别的解释器 / 未知 —— 决定 run 该走 command 还是 python
    let st: PromptState = { kind: "unknown", line: "" };
    try { st = promptState(await readScreen()); } catch (e) { st = { kind: "unknown", line: "读屏失败: " + (e as Error).message }; }
    return textResult([
      "bridge: " + ping,
      "session: " + (ti
        ? (titleIsLive(ti) ? "在线" : "已登出 —— 需在 VM 里手工重连 Xshell 到目标机")
        : (ping.indexOf("ERR no xshell window") >= 0
            ? "Xshell 窗口不存在 —— 请用户打开 Xshell 并登录目标机"
            : "未知(桥不可达)")),
      "screen: " + describePromptState(st),
      "keepalive: 调用结束后随机 " + (IDLE_MIN_MS / 1000) + "~" + (IDLE_MAX_MS / 1000) + "s 无新指令 → 发一条 " +
        IDLE_CMD + " (仅当停在空闲 shell 提示符; 一次性, 非周期心跳) | 定时器: " + (idleTimer ? "已挂起" : "未挂起"),
      "queue: 排队中=" + Math.max(0, pending - running) + " 个, 正在执行=" + Math.max(0, running - 1) + " 个" +
        " (用 stop 可把排队中和在跑的全部作废, 且不碰终端)",
      "read: 经快捷键导出当前屏幕(等价于「到文本编辑器 → 当前屏幕」), 不弹菜单、不经过剪贴板",
      "guard: " + GUARDS.length + " 条规则, 唯一出口 sendLine 强制检查, 无任何豁免"
    ].join("\n"));
  }
  if (name === "read") {
    const screen = (await readScreen()).join("\n");
    try { await assertLiveSession(); }
    catch (e) { return textResult(SESSION_LOST_MSG + "\n\n--- 当前屏幕(已登出, 仅供参考) ---\n" + screen, true); }
    return textResult(screen);
  }
  if (name === "key") {
    const k = String(args.key || "").toLowerCase();
    await assertLiveSession();   // Enter 会把本地提示符上已输入的内容执行掉
    if (k === "enter") { await bridgeCall("ent"); return textResult("OK enter"); }
    if (k === "ctrl-c" || k === "ctrl+c") { await bridgeCall("ctrl"); return textResult("OK ctrl-c"); }
    await pressVk(k);
    return textResult("OK " + k);
  }
  if (name === "run") {
    const command = String(args.command || "");
    const py = typeof args.python === "string" ? args.python : "";
    if (!command && !py) throw new Error("command 与 python 至少要给一个");
    if (command && py) throw new Error("command 与 python 只能给一个");
    const timeoutMs = Number(args.timeoutMs || 60000);
    await ensureBridge();
    const ping = (await bridgeCall("ping", undefined, 5000)).trim();
    requireXshell(ping);
    try {
      const r = py ? await runPython(py, timeoutMs) : await runCommand(command, timeoutMs);
      if (r.aborted) return textResult(r.text, true);
      const head = "exit=" + (r.exit === null ? "? (无标记定界, 不再返回退出码)" : r.exit) + (r.truncated ? " (输出被截断)" : "");
      return textResult(head + "\n" + r.text, r.exit !== null && r.exit !== 0);
    } catch (e) {
      if (e instanceof GuardBlock) {
        return textResult(GUARD_MSG.replace("%WHY%", e.guard.why).replace("%ORIGIN%", "(出口层拦截)").replace("%CMD%", command || py), false);
      }
      throw e;
    }
  }
  if (name === "dump") {
    let trigger = "";
    if (args.refresh) {
      await ensureBridge();
      await triggerExport("all");   // 内部会一直等到 spool 真的落盘; 失败时抛出的错误里带排查指引
      trigger = "本次已触发一次「全部」导出";
    }
    const { meta, lines } = loadDump();
    const srcName = meta.src ? String(meta.src).split(/[\\/]/).pop() : "?";
    const head = "[导出] 共 " + lines.length + " 行 / " + (meta.chars === undefined ? "?" : meta.chars) +
      " 字符 | 导出时间 " + (meta.ts || "?") + " | 源 " + srcName + " | 编码 " + (meta.encoding || "?");
    if (args.meta) {
      return textResult(head + "\n[首行] " + (meta.firstLine || "") + "\n[末行] " + (meta.lastLine || "") +
        (trigger ? "\n[本次] " + trigger : ""));
    }
    const limit = Math.max(1, Math.min(DUMP_MAX_LINES, Number(args.limit) || 200));
    const picked: number[] = [];
    let hint = "";
    if (typeof args.grep === "string" && args.grep.length > 0) {
      let re: RegExp;
      try { re = new RegExp(args.grep, "i"); } catch (e) { throw new Error("grep 不是合法正则: " + (e as Error).message); }
      let total = 0;
      for (let i = 0; i < lines.length; i++) {
        if (!re.test(lines[i])) continue;
        total += 1;
        if (picked.length < limit) picked.push(i);
      }
      if (total > picked.length) hint = "[提示] 命中 " + total + " 行, 本页只回了前 " + picked.length + " 行, 把 grep 写得更具体一些";
    } else if (args.offset !== undefined) {
      const off = Math.max(1, Number(args.offset) || 1);
      for (let i = off - 1; i < lines.length && picked.length < limit; i++) picked.push(i);
    } else {
      const n = Math.max(1, Math.min(DUMP_MAX_LINES, Number(args.tail) || limit));
      for (let i = Math.max(0, lines.length - n); i < lines.length; i++) picked.push(i);
    }
    const first = picked.length ? picked[0] + 1 : 0;
    const last = picked.length ? picked[picked.length - 1] + 1 : 0;
    const body = picked.map((i) => (i + 1) + "| " + lines[i]).join("\n");
    const out = [head, "[本页] 第 " + first + "-" + last + " 行" + (trigger ? " | " + trigger : "")];
    if (last < lines.length) out.push("[继续] 本页之后还有 " + (lines.length - last) + " 行, 用 offset=" + (last + 1) + " 接着读");
    if (first > 1) out.push("[继续] 本页之前还有 " + (first - 1) + " 行, 用 offset=<更小的行号> 往回读");
    if (hint) out.push(hint);
    return textResult(out.join("\n") + "\n" + (body || "(没有匹配的行)"));
  }
  throw new Error("未知工具: " + name);
}

function send(obj: unknown): void { process.stdout.write(JSON.stringify(obj) + "\n"); }

let pending = 0;
let stdinClosed = false;
function maybeExit(): void { if (stdinClosed && pending === 0) setTimeout(() => process.exit(0), 50); }

const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line: string) => {
  const s = line.trim();
  if (!s) return;
  let msg: any;
  try { msg = JSON.parse(s); } catch { log("非 JSON 输入, 忽略"); return; }
  const id = msg.id;
  const method = msg.method;
  if (method === "initialize") {
    send({ jsonrpc: "2.0", id, result: {
      protocolVersion: (msg.params && msg.params.protocolVersion) || "2024-11-05",
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: SERVER_NAME, version: SERVER_VERSION }
    } });
    return;
  }
  if (method === "notifications/initialized") return;
  if (method === "notifications/cancelled") {
    // DSH 侧取消(用户在界面上点了中止) —— 把在跑的调用放掉, 否则队列一直堵着。
    // **必须按 requestId 对上正在执行的那个调用**: 实测 DSH 在调用正常结束后也会补发取消通知,
    // 若只看 running 就会把"另一个正在跑的调用"(比如用户的长任务)误 Ctrl+C 掉。
    const rid = msg.params && msg.params.requestId;
    const hit = running > 0 && currentCallId !== null && String(rid) === String(currentCallId);
    log("收到取消通知 requestId=" + rid + ", running=" + running + ", 命中在跑调用=" + hit);
    if (hit) { try { abortAll("cancelled"); } catch { /* ignore */ } }
    return;
  }
  if (method === "ping") { send({ jsonrpc: "2.0", id, result: {} }); return; }
  if (method === "tools/list") { send({ jsonrpc: "2.0", id, result: { tools: TOOLS } }); return; }
  if (method === "tools/call") {
    const nm = msg.params && msg.params.name;
    const ar = ((msg.params && msg.params.arguments) || {}) as Record<string, unknown>;
    pending += 1;
    activity += 1;        // 有新指令: 作废在等的那次空闲保活, 并由这次调用的结束重新起表
    cancelIdleTimer();
    // dump 不带 refresh 时只读磁盘、根本不碰终端 —— 放进串行队列只会被队首卡住的 run 连累,
    // 而"run 卡住了想捞全量输出"正是要用它的时刻。所以这条路径绕过队列(和 stop 一样)。
    // 带 refresh 的 dump 要走 GUI 自动化, 那必须排队, 免得和正在跑的 run 抢终端。
    if (String(nm) === "dump" && !ar.refresh) {
      const g0 = abortEpoch;
      Promise.resolve()
        .then(() => callTool("dump", ar))
        .then((res) => send({ jsonrpc: "2.0", id, result: g0 === abortEpoch ? res : textResult(CANCELLED_MIDWAY_MSG, true) }))
        .catch((e) => send({ jsonrpc: "2.0", id, result: textResult("dump 失败: " + (e as Error).message, true) }))
        .finally(() => { pending -= 1; armIdleTimer(); maybeExit(); });
      return;
    }
    if (String(nm) === "stop") {
      // 走**队列之外**: 要清空队列时, 卡住的正是队列里那一个调用, 排队等它毫无意义。
      // 同步执行、不碰终端, 所以它永远能立刻返回。
      send({ jsonrpc: "2.0", id, result: textResult(abortAll("tool")) });
      pending -= 1;
      armIdleTimer();
      maybeExit();
      return;
    }
    // 提交时记下代数: 轮到自己时若已经变了, 说明排队期间有人按过 stop —— 直接失败, 不执行。
    const g0 = abortEpoch;
    serial(async () => {
      if (g0 !== abortEpoch) {
        log("调用 " + String(nm) + " 在排队期间被 stop 清掉, 未执行");
        send({ jsonrpc: "2.0", id, result: textResult(CANCELLED_QUEUED_MSG, true) });
        pending -= 1; armIdleTimer(); maybeExit();
        return;
      }
      running += 1;
      currentCallId = id;
      try {
        const res = await callTool(String(nm), ar);
        // 执行途中被 stop: 结果丢弃, 一律以失败返回(用户要的是"所有调用都返回错误")
        if (g0 !== abortEpoch) {
          log("调用 " + String(nm) + " 执行途中被 stop 中止, 结果作废");
          send({ jsonrpc: "2.0", id, result: textResult(CANCELLED_MIDWAY_MSG, true) });
        } else {
          send({ jsonrpc: "2.0", id, result: res });
        }
      }
      catch (e) { send({ jsonrpc: "2.0", id, result: textResult("错误: " + (e as Error).message, true) }); }
      finally { running -= 1; currentCallId = null; pending -= 1; armIdleTimer(); maybeExit(); }
    });
    return;
  }
  if (id !== undefined) send({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found: " + method } });
});
rl.on("close", () => { stdinClosed = true; maybeExit(); });
process.on("SIGPIPE", () => process.exit(0));
log("started v" + SERVER_VERSION + ", bridge=" + BRIDGE_HOST + ":" + BRIDGE_PORT + " guards=" + GUARDS.length + " dump=" + DUMP_DIR +
  " read=export(screen/all) trigger=" + (HOTKEY_ON ? "hotkey" : "menu") + " clip=paste-only keepalive=idle-top(" +
  (IDLE_MIN_MS / 1000) + "-" + (IDLE_MAX_MS / 1000) + "s)");
