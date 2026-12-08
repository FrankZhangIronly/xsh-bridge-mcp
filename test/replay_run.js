// replay_run.js -- 离线回放夹具运行器: 起 fake_bridge.js(迷你终端仿真) + node xsh-mcp.ts(真代码),
// 把 fixture(.jsonl, 每行一条 JSON-RPC)喂给 MCP 的 stdin, 打印每条响应 + 假桥实际收到的命令。
// 用法: node replay_run.js <fixture.jsonl> [FAKE_HEIGHT]
const net = require("net");
const fs = require("fs");
const path = require("path");
const os = require("os");
const { spawn } = require("child_process");

const fixture = process.argv[2];
if (!fixture) { console.error("用法: node replay_run.js <fixture.jsonl> [FAKE_HEIGHT]"); process.exit(2); }
const PORT = Number(process.env.FAKE_PORT || 19699);
const HEIGHT = process.argv[3] || process.env.FAKE_HEIGHT || "";
const flog = path.join(os.tmpdir(), "fake_bridge_" + PORT + ".log");
const mlog = path.join(os.tmpdir(), "xsh_mcp_" + PORT + ".log");
for (const f of [flog, mlog]) { try { fs.unlinkSync(f); } catch (e) {} }

function waitPort(timeoutMs) {
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    const tick = () => {
      const s = net.connect(PORT, "127.0.0.1");
      s.on("connect", () => { s.destroy(); resolve(); });
      s.on("error", () => {
        s.destroy();
        if (Date.now() - t0 > timeoutMs) reject(new Error("fake bridge 未起来"));
        else setTimeout(tick, 150);
      });
    };
    tick();
  });
}

// fixture 每行一条 JSON-RPC; 行里带 {"$delayMs": N} 表示"先等 N 毫秒再写下一条"
// (用来构造真实时序: 命令已经在跑, 然后才发 stop —— 不然 stop 会先于 run 到达, 测不到中止)
const reqs = fs.readFileSync(fixture, "utf8").split(/\r?\n/).filter((l) => l.trim() !== "").map((l) => JSON.parse(l));
const calls = reqs.filter((m) => m.id !== undefined && m.method === "tools/call").length;
const total = calls + 1;   // + initialize

(async () => {
  const fake = spawn(process.execPath, ["fake_bridge.js"], {
    cwd: __dirname,
    env: Object.assign({}, process.env, { FAKE_PORT: String(PORT), FAKE_LOG: flog, FAKE_HEIGHT: HEIGHT || "12" })
  });
  fake.stderr.on("data", (d) => process.stderr.write("[fake] " + d));
  await waitPort(5000);

  const T0 = Date.now();
  const mcp = spawn(process.execPath, [path.join(__dirname, "..", "mcp", "xsh-mcp.ts")], {
    cwd: __dirname,
    env: Object.assign({}, process.env, { XSH_BRIDGE_PORT: String(PORT), XSH_MCP_LOG: mlog })
  });
  mcp.stderr.on("data", () => {});
  let out = "";
  const seen = [];
  const done = new Promise((resolve) => {
    mcp.stdout.on("data", (d) => {
      out += d.toString("utf8");
      let i;
      while ((i = out.indexOf("\n")) >= 0) {
        const line = out.slice(0, i); out = out.slice(i + 1);
        if (!line.trim()) continue;
        const msg = JSON.parse(line);
        if (msg.id === undefined) continue;
        seen.push(msg);
        const r = (msg.result && msg.result.content && msg.result.content[0] && msg.result.content[0].text) || JSON.stringify(msg.error);
        console.log("=== id=" + msg.id + " isError=" + !!(msg.result && msg.result.isError) + " (+" + (Date.now() - T0) + "ms) ===");
        console.log(r);
        if (seen.length >= total) resolve();
      }
    });
  });
  for (const m of reqs) {
    if (m.$delayMs) { await new Promise((r) => setTimeout(r, Number(m.$delayMs))); continue; }
    mcp.stdin.write(JSON.stringify(m) + "\n");
  }
  const timer = new Promise((r) => setTimeout(() => r("timeout"), 120000));
  const how = await Promise.race([done, timer]);
  if (how === "timeout") console.log("!!! 等响应超时, 已收到 " + seen.length + "/" + total);
  mcp.kill();
  fake.kill();
  console.log("--- 假桥实际收到的命令 ---");
  let cmds = "";
  try { cmds = fs.readFileSync(flog, "utf8"); } catch (e) {}
  console.log(cmds.split(/\r?\n/).filter((l) => l.startsWith("CMD ")).join("\n"));
  process.exit(0);
})().catch((e) => { console.error("runner 失败: " + e.message); process.exit(1); });
