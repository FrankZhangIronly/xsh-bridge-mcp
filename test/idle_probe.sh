#!/usr/bin/env bash
# idle_probe.sh v2 -- Xshell 空闲断连探测
# whoami -> 每 10s read 一次窗口 -> 发现断连时把时间写进 VM 桌面 txt
set -u
BRIDGE=127.0.0.1
PORT=19527
INTERVAL=10
MAXTICKS=270
OUT_TXT="$HOME/Desktop/xsh_idle_probe.txt"
# 窗口标题里必须出现的子串(例如你的跳板机地址); 按实际环境用环境变量覆盖: TITLE_MARK=xxx ./idle_probe.sh
TITLE_MARK="${TITLE_MARK:-jump.example.com}"
PROMPT_RE='\]\$[[:space:]]*$'

bcmd() {
  local out
  exec 3<>/dev/tcp/$BRIDGE/$PORT 2>/dev/null || { echo "__BRIDGE_DOWN__"; return 1; }
  printf '%s\n' "$1" >&3
  if command -v timeout >/dev/null 2>&1; then out=$(timeout 25 cat <&3); else out=$(cat <&3); fi
  exec 3<&-
  printf '%s\n' "$out"
}

# 每行都转成 CRLF, 便于记事本直接打开; 内容全 ASCII, 避免编码问题
writetxt() {
  { printf '%s\n' "$@"; } | sed 's/$/\r/' > "$OUT_TXT" 2>/dev/null || true
}

STARTW=$(date '+%Y-%m-%d %H:%M:%S')
writetxt "Xshell idle-disconnect probe" \
         "start      : $STARTW" \
         "last input : whoami" \
         "interval   : ${INTERVAL}s" \
         "status     : RUNNING"

echo "=== idle_probe v2 start $STARTW ==="
echo "bridge: $(bcmd ping)"
echo "--- 最后一次交互: whoami ---"
bcmd "type whoami" >/dev/null
bcmd "ent" >/dev/null
sleep 3
echo "--- whoami 后基线屏幕 ---"
bcmd read

START=$(date +%s)
tick=0
prev_el=0
sleep_for=$INTERVAL
while [ "$tick" -lt "$MAXTICKS" ]; do
  sleep "$sleep_for"
  t0=$(date +%s)
  tick=$((tick+1))
  el=$((t0-START))
  ti=$(bcmd ping | sed -n 's/.*title=//p')
  screen=$(bcmd read)
  if printf '%s' "$screen" | grep -q '__BRIDGE_DOWN__'; then
    echo "[t=${el}s tick=$tick] 桥不可达, 跳过"
    t1=$(date +%s); sleep_for=$((INTERVAL-(t1-t0))); [ "$sleep_for" -lt 2 ] && sleep_for=2
    continue
  fi
  last=$(printf '%s\n' "$screen" | grep -v '^[[:space:]]*$' | tail -1 | tr -d '\r' | sed 's/[[:space:]]*$//')
  alive=NO
  printf '%s\n' "$last" | grep -qE "$PROMPT_RE" && alive=YES
  tiname=OK
  printf '%s' "$ti" | grep -q "$TITLE_MARK" || tiname=BAD
  hint=$(printf '%s\n' "$screen" | grep -ioE 'connection closed|closed by[a-z ]*|socket error|disconnected|timed out|reconnect|session (closed|ended)' | head -1)
  if [ "$alive" = "NO" ] || [ "$tiname" = "BAD" ] || [ -n "$hint" ]; then
    NOWW=$(date '+%Y-%m-%d %H:%M:%S')
    writetxt "Xshell idle-disconnect probe" \
      "result     : DISCONNECTED" \
      "start      : $STARTW" \
      "detected   : $NOWW" \
      "tick       : $tick  (tick x ${INTERVAL}s)" \
      "elapsed    : ${el} s" \
      "idle_range : between ${prev_el} s and ${el} s" \
      "title      : $ti" \
      "last line  : $last" \
      "signal     : alive=$alive title=$tiname hint=${hint:-none}" \
      "" \
      "--- screen tail ---" \
      "$(printf '%s\n' "$screen" | tail -20)"
    echo "[t=${el}s tick=$tick] 断开! alive=$alive title=$tiname hint=${hint:-none}"
    echo "--- 断连时刻完整屏幕 ---"
    printf '%s\n' "$screen"
    echo "=== 判定: 第 $tick 个 10s (实测 ${el}s, 空闲区间 ${prev_el}~${el}s) ==="
    exit 0
  fi
  prev_el=$el
  echo "[t=${el}s tick=$tick] alive=YES | last: $(printf '%s' "$last" | cut -c1-80)"
  if [ $((tick % 12)) -eq 0 ]; then
    writetxt "Xshell idle-disconnect probe" \
      "status     : RUNNING (still connected)" \
      "start      : $STARTW" \
      "elapsed    : ${el} s / tick $tick" \
      "last line  : $last"
  fi
  t1=$(date +%s)
  sleep_for=$((INTERVAL-(t1-t0)))
  [ "$sleep_for" -lt 2 ] && sleep_for=2
done
writetxt "Xshell idle-disconnect probe" \
  "result     : NO DISCONNECT within $((MAXTICKS*INTERVAL/60)) min" \
  "start      : $STARTW" \
  "end        : $(date '+%Y-%m-%d %H:%M:%S')" \
  "ticks      : $tick"
echo "=== 上限 $((MAXTICKS*INTERVAL/60)) 分钟未断开 ==="
