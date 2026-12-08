// test_idle.js -- 离线验证"空闲保活"(v3.1.0): 一次调用结束后随机 110~130s 无新指令 -> 发一条 top。
// 用 XSH_IDLE_MIN_MS/XSH_IDLE_MAX_MS 把间隔缩到 ~1.2s, 这样两个用例几秒内跑完。
//   用例 A: 终端停在干净提示符 -> 到期应发 type top + ent;
//   用例 B: 提示符后有人留了半行(FAKE_RESIDUE) -> 必须跳过, 一个字节都不发。
const net = require("net");
const fs = require("fs");
const path = require("path");
const os = require("os");
const { spawn } = require("child_process");

function waitPort(port, timeoutMs) {
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    const tick = () => {
      const s = net.connect(port, "127.0.0.1");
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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function runCase(name, port, extraEnv, wantTop) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "xshidle-"));
  const flog = path.join(dir, "fake.log");
  const mlog = path.join(dir, "mcp.log");
  const dump = path.join(dir, "dump");
  const fake = spawn(process.execPath, ["fake_bridge.js"], {
    cwd: __dirname,
    env: Object.assign({}, process.env, { FAKE_PORT: String(port), FAKE_LOG: flog, XSH_DUMP_DIR: dump }, extraEnv)
  });
  await waitPort(port, 5000);
  const mcp = spawn(process.execPath, [path.join(__dirname, "..", "mcp", "xsh-mcp.ts")], {
    cwd: __dirname,
    env: Object.assign({}, process.env, {
      XSH_BRIDGE_PORT: String(port), XSH_MCP_LOG: mlog, XSH_DUMP_DIR: dump,
      XSH_IDLE_MIN_MS: "1200", XSH_IDLE_MAX_MS: "1200"
    })
  });
  mcp.stderr.on("data", () => {});
  let out = "";
  const gotFirst = new Promise((resolve) => {
    mcp.stdout.on("data", (d) => {
      out += d.toString("utf8");
      let i;
      while ((i = out.indexOf("\n")) >= 0) {
        const line = out.slice(0, i); out = out.slice(i + 1);
        if (!line.trim()) continue;
        const msg = JSON.parse(line);
        if (msg.id === 1) resolve();
      }
    });
  });
  mcp.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 0, method: "initialize", params: {} }) + "\n");
  mcp.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "read", arguments: {} } }) + "\n");
  await gotFirst;
  await sleep(2600);          // 定时器 1.2s, 留足余量让 type/ent 真的发出去
  const f = fs.existsSync(flog) ? fs.readFileSync(flog, "utf8") : "";
  const m = fs.existsSync(mlog) ? fs.readFileSync(mlog, "utf8") : "";
  const typed = /CMD "type top"/.test(f);
  const idleLog = m.split(/\r?\n/).filter((l) => l.includes("idle:")).join("\n");
  mcp.kill(); fake.kill();
  const ok = typed === wantTop;
  console.log((ok ? "PASS " : "FAIL ") + name + "  (期望发 top=" + wantTop + ", 实际=" + typed + ")");
  console.log("  mcp 日志: " + (idleLog.split("\n").map((s) => s.replace(/^.*\[xsh-mcp\] /, "")).join(" | ") || "(无)"));
  return ok;
}

(async () => {
  const a = await runCase("A 干净提示符 -> 发 top", 19701, {}, true);
  const b = await runCase("B 提示符后有残留 -> 跳过", 19702, { FAKE_RESIDUE: "abc" }, false);
  console.log(a && b ? "全部通过" : "有用例失败");
  process.exit(a && b ? 0 : 1);
})().catch((e) => { console.error("runner 失败: " + e.message); process.exit(1); });
