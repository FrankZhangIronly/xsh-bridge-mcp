// xsh_probe.js -- 直接给 VM 里的 Xshell 桥(127.0.0.1:19527)发一条命令并打印回复。
// 从 session 0(ssh) 用 loopback 访问, 用来单独验证桥的行为(type/ent/exec/ping...)。
const net = require("net");
const line = process.argv.slice(2).join(" ");
const s = net.connect(19527, "127.0.0.1");
let buf = "";
s.on("connect", () => s.write(line + "\n"));
s.on("data", (d) => { buf += d.toString("utf8"); });
s.on("close", () => { process.stdout.write(buf.trim() + "\n"); });
s.on("error", (e) => { process.stdout.write("ERR " + e.message + "\n"); });
