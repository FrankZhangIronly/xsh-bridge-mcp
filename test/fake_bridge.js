// fake_bridge.js -- 迷你"终端仿真"假桥: 实现桥的线协议 + 一个假 shell。
// 支持: 提示符/回显/屏幕高度(FAKE_HEIGHT)、残留输入播种(FAKE_RESIDUE)、Ctrl+C 清行。
const net = require("net");
const fs = require("fs");
const NL = String.fromCharCode(10);
const CR = String.fromCharCode(13);
const LOG = process.env.FAKE_LOG || "";
const PORT = Number(process.env.FAKE_PORT || 19599);
const H = Number(process.env.FAKE_HEIGHT || 12);
const TITLE = "jump.example.com:22022 - tester@FAKEHOST:~ - Xshell 7";
// 提示符随 cd 变化(真机实测: cd 之后提示符的 cwd 段从 ~ 变成项目目录名)。
// 用来回归"命令自己改了提示符"这一类 bug —— 判据若把学到的提示符整串拿去匹配就永远等不到结束。
let cwd = "~";
// python REPL 态: 提示符变成 ">>> ", 输入被当 python 代码(只回显, 不真跑) —— 给 run 的 python 模式用例
let repl = !!process.env.FAKE_REPL;
// top 运行态: 屏幕被 top 全屏占满(首行是 top 标题、末行是进程行, 都不是提示符) —— 给"发送前按 q 退出 top"用例
let top = !!process.env.FAKE_TOP;
const shellPrompt = () => "(python312) [tester@FAKEHOST " + cwd + "]$ ";
const prompt = () => (repl ? ">>> " : shellPrompt());
// procps top 的真实首行形态(真机核对过: `top - 15:30:12 up ...`)
function topScreen() {
  return [
    "top - 15:30:12 up 3 days,  2:10,  2 users,  load average: 0.00, 0.01, 0.05",
    "Tasks: 120 total,   1 running, 119 sleeping,   0 stopped,   0 zombie",
    "%Cpu(s):  0.3 us,  0.3 sy,  0.0 ni, 99.3 id,  0.0 wa,  0.0 hi,  0.0 si,  0.0 st",
    "MiB Mem :  15884.0 total,   9216.5 free,   3021.2 used,   3646.3 buff/cache",
    "  PID USER      PR  NI    VIRT    RES    SHR S  %CPU  %MEM     TIME+ COMMAND",
    " 1234 tester    20   0  123456  23456   7890 S   0.3   1.2   0:12.34 node",
    " 2345 root      20   0   98765  12345   6789 S   0.0   0.5   0:03.21 sshd"
  ];
}
let lines = top
  ? topScreen()
  : repl
    ? [shellPrompt() + "python", "Python 3.12.12 | packaged by conda-forge", ">>> "]
    : [prompt() + (process.env.FAKE_RESIDUE || "")];
const files = {};
function w(s) { if (!LOG) return; try { fs.appendFileSync(LOG, s + NL); } catch (e) {} }
// ---- 模拟 Xshell「右键 → 到文本编辑器 → 当前屏幕(C)/全部(A)」这条读屏通道 ----
// 真机上它是: Xshell 把缓冲区写成临时文件 → 以 %FILEPATH 调 XshellDump.exe → exe 归一化后落到 spool。
// 这里假桥直接替 exe 把 spool 写出来(行尾用 LF, 与 exe 归一化后的产物一致)。
// screen = 当前一屏(末 H 行), all = 整个缓冲区。XSH_DUMP_DIR 没设就什么也不做(退回老行为)。
const DUMP_DIR = process.env.XSH_DUMP_DIR || "";
let seq = Date.now() * 1000;
function doExport(kind) {
  if (!DUMP_DIR) return false;
  const body = (kind === "screen" ? lines.slice(-H) : lines).join(NL);
  try { fs.mkdirSync(DUMP_DIR, { recursive: true }); } catch (e) {}
  fs.writeFileSync(DUMP_DIR + "/latest.txt", body + NL, "utf8");
  fs.writeFileSync(DUMP_DIR + "/latest.meta.json", JSON.stringify({
    ts: new Date().toISOString(), seq: (seq += 1), src: "fake-bridge-export",
    srcBytes: body.length, encoding: "utf8", chars: body.length,
    lines: (kind === "screen" ? Math.min(H, lines.length) : lines.length)
  }), "utf8");
  w("EXPORT " + kind + " lines=" + (kind === "screen" ? Math.min(H, lines.length) : lines.length));
  return true;
}
function outOf(cmd) {
  let m;
  if ((m = /^echo (.*)$/.exec(cmd))) return [m[1]];
  if ((m = /^seq (\d+)$/.exec(cmd))) { const n = Number(m[1]); const o = []; for (let i = 1; i <= n; i++) o.push(String(i)); return o; }
  if (cmd === "cat prompt.txt") return ["(python312) [tester@FAKEHOST ~]$", "hello-from-prompt.txt"];
  if (cmd === "nonl") return ["no-newline-last-line"];
  if (cmd === "true" || cmd === "") return [];
  if (cmd === "date") return ["Wed Sep 16 15:00:00 CST 2026"];
  if (cmd === "multi") return ["line1", "line2", "line3"];
  return [];
}
// 多行脚本被压成的单行形态: ( eval $'…' ), 换行写成两个字符(反斜杠 + n), 反斜杠写作双写,
// 单引号写作 \'. 这里按同样的三条规则还原, 再逐行"执行"(与真 shell 的 eval 语义一致)。
function ansiCUnquote(s) {
  return s.replace(/\\([\\'n])/g, (all, c) => (c === "n" ? NL : c));
}
function runCmd(cmd) {
  let m;
  if ((m = /^\( eval \$'(.*)' \)$/.exec(cmd))) {   // 整段脚本: 顺序执行, 只在结尾返回一次输出
    const saved = cwd;                               // 真 shell 里它跑在 subshell, cd 不外泄
    const out = [];
    for (const ln of ansiCUnquote(m[1]).split(NL)) out.push(...runCmd(ln));
    cwd = saved;
    return out;
  }
  if ((m = /^cd\s+(\S+)$/.exec(cmd))) {   // cd 改 cwd -> 提示符跟着变
    cwd = (m[1] === ".." || m[1] === "-") ? "~" : (m[1].split("/").filter(Boolean).pop() || "/");
    return [];
  }
  if ((m = /^\{ (.*) ; \} > (\S+) 2>&1$/.exec(cmd))) { files[m[2]] = outOf(m[1]).join(NL); return []; }
  if ((m = /^sed -n '(\d+),(\d+)p' (\S+)$/.exec(cmd))) {
    if (!(m[3] in files)) return [];
    return files[m[3]].split(NL).slice(Number(m[1]) - 1, Number(m[2]));
  }
  if ((m = /^rm -f -- (\S+)$/.exec(cmd))) { delete files[m[1]]; return []; }
  return outOf(cmd);
}
net.createServer((sock) => {
  let buf = "";
  sock.on("data", (d) => {
    buf += d.toString("utf8");
    const i = buf.indexOf(NL);
    if (i < 0) return;
    const line = buf.slice(0, i).split(CR).join("");
    w("CMD " + JSON.stringify(line));
    let resp = "OK";
    if (line === "ping") resp = "OK pid=1 hwnd=1 ime=0x0000 title=" + TITLE;
    else if (line === "read") resp = lines.slice(-H).join(NL);
    else if (line === "ctrl") { lines[lines.length - 1] += "^C"; lines.push(prompt()); }
    else if (line.indexOf("type ") === 0) {
      const t = line.slice(5);
      // top 态: 按键进的是 top, 不是 shell —— q 让 top 退出(不需要回车), top 的画面留在上方, 提示符另起一行
      if (top) { if (t.indexOf("q") >= 0) { top = false; lines.push(prompt()); } }
      else lines[lines.length - 1] += t;
    }
    else if (line.indexOf("paste ") === 0) lines[lines.length - 1] += line.slice(6);   // 粘贴到当前行(与 type 等效)
    else if (line.indexOf("exec ") === 0) {   // 导出动作: 认出 PS 里的标记, 把缓冲区写进 spool
      let ps = "";
      try { ps = Buffer.from(line.slice(5), "base64").toString("utf8"); } catch (e) {}
      const m = /xsh-export kind=(screen|all)/.exec(ps);
      if (m) { doExport(m[1]); resp = "OK 已按 右键 → X → " + (m[1] === "screen" ? "C(当前屏幕)" : "A(全部)"); }
    }
    else if (line === "ent") {
      const P = prompt();                     // 命令执行前的提示符(cd 只改执行之后的)
      const last = lines[lines.length - 1];
      const k = last.lastIndexOf(P);
      const cmd = k >= 0 ? last.slice(k + P.length) : last;
      if (repl) {                                  // REPL 态: 代码进"解释器", 结束还是 >>> 提示符
        if (cmd.trim() !== "") lines.push("[py] " + cmd);
        lines.push(">>> ");
        sock.end(resp + NL);
        return;
      }
      const outl = runCmd(cmd);
      for (const l of outl) lines.push(l);
      if (cmd === "hang") lines.push("... (命令没结束, 不返回提示符)");        // 模拟卡死的命令(给 stop 用例)
      else if (cmd === "repl") { repl = true; lines.push("Python 3.12.12 | packaged by conda-forge"); lines.push(">>> "); }   // 模拟手工进入交互式解释器
      else if (cmd === "nonl" && outl.length) lines[lines.length - 1] += prompt();   // 模拟末行无换行符: 提示符粘在同一行
      else lines.push(prompt());
    }
    sock.end(resp + NL);
  });
  sock.on("error", () => {});
}).listen(PORT, "127.0.0.1", () => w("listening " + PORT + " H=" + H + " residue=" + JSON.stringify(process.env.FAKE_RESIDUE || "")));