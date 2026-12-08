/**
 * PreToolUse 钩子：mcp__xsh__run 每次调用都必须先经用户确认。
 *
 * 钩子回一个 permissionDecision: "ask"，ZCode 核心在执行工具前会把钩子的决定与权限模式算出的
 * 结果合并（core.tool.executor 的 _oo）：模式给出 allow、钩子要 ask 时，结果被改写成
 * { allowed:false, decision:"ask" }，于是照常走审批弹窗。这条路径不看模式，所以 yolo /
 * full access 也拦得住 —— 这正是本插件存在的理由。
 *
 * 失败时一律 fail closed：payload 读不到、解析不了、或 runner 迟迟不关 stdin，都照样回 ask。
 * 宁可多问一次，也不能因为读不到参数就静默放行。
 */
const STDIN_WAIT_MS = 2000;

let done = false;
let timer = null;

function emit(decision) {
  if (done) return;
  done = true;
  clearTimeout(timer);
  try { process.stdin.pause(); } catch { /* ignore */ }
  // 带回调再退出，保证管道里的 JSON 已经刷出去。
  process.stdout.write(JSON.stringify(decision) + "\n", () => process.exit(0));
}

function buildAsk(payload) {
  const raw = payload && typeof payload.toolInput === "object" && payload.toolInput !== null
    ? payload.toolInput
    : {};
  const details = [];
  if (typeof raw.command === "string" && raw.command.trim() !== "") {
    details.push("命令:\n" + raw.command);
  }
  if (typeof raw.python === "string" && raw.python.trim() !== "") {
    details.push("Python 代码:\n" + raw.python);
  }
  if (typeof raw.timeoutMs === "number") {
    details.push("超时: " + raw.timeoutMs + " ms");
  }
  if (details.length === 0) {
    details.push("参数: " + JSON.stringify(raw));
  }
  return {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "ask",
      permissionDecisionReason:
        "mcp__xsh__run 将在远端目标机上执行，请确认要发送的指令：\n\n" + details.join("\n\n"),
    },
  };
}

const askUnknown = () => emit(buildAsk(null));

let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  try {
    emit(buildAsk(JSON.parse(buf)));
  } catch {
    // 还没收全，继续等。
  }
});
process.stdin.on("end", () => {
  let parsed = null;
  try { parsed = JSON.parse(buf); } catch { /* 用空 payload 兜底，仍然 ask */ }
  emit(buildAsk(parsed));
});
process.stdin.on("error", askUnknown);
timer = setTimeout(askUnknown, STDIN_WAIT_MS);
