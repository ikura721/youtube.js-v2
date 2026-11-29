#!/bin/bash
# Render Docker サービスのエントリーポイント。
# 起動時に WARP へ登録し、wireproxy の SOCKS5 (127.0.0.1:1080) を立てる。
# WARP が使えなくても node index.js は起動する（プロキシ無し＝従来通り）。
# 状態は WARP_STATUS_FILE（既定 /tmp/warp-status.json）に書き、/health が読む。
set -u

export PATH="/app/bin:$PATH"
WARP_DIR=/tmp/warp
STATUS_FILE="${WARP_STATUS_FILE:-/tmp/warp-status.json}"
mkdir -p "$WARP_DIR"

write_status() {
  # $1 enabled(true/false) $2 proxyUp(true/false) $3 exitIp $4 error（短い英字トークン）
  printf '{"enabled":%s,"proxyUp":%s,"exitIp":"%s","error":"%s"}' "$1" "$2" "$3" "$4" > "$STATUS_FILE"
}

if [ "${WARP_ENABLE:-true}" != "true" ]; then
  echo "[warp] disabled (WARP_ENABLE != true)"
  write_status false false "" "disabled"
else
  echo "[warp] registering..."
  cd "$WARP_DIR"
  if timeout 60 wgcf register --accept-tos --config "$WARP_DIR/wgcf-account.toml" >"$WARP_DIR/register.log" 2>&1 \
    && timeout 30 wgcf generate --config "$WARP_DIR/wgcf-account.toml" >"$WARP_DIR/generate.log" 2>&1 \
    && [ -f "$WARP_DIR/wgcf-profile.conf" ]; then
    printf '\n[Socks5]\nBindAddress = 127.0.0.1:1080\n' >> "$WARP_DIR/wgcf-profile.conf"
    nohup wireproxy -c "$WARP_DIR/wgcf-profile.conf" >"$WARP_DIR/wireproxy.log" 2>&1 &
    WIRE_PID=$!
    EXIT_IP=""
    for i in 1 2 3 4 5 6 7 8 9 10; do
      EXIT_IP=$(curl -s -m 5 --socks5-hostname 127.0.0.1:1080 https://api.ipify.org 2>/dev/null || true)
      if [ -n "$EXIT_IP" ]; then break; fi
      sleep 2
    done
    if [ -n "$EXIT_IP" ]; then
      echo "[warp] up, exit IP: $EXIT_IP"
      write_status true true "$EXIT_IP" ""
      export YTDLP_PROXY_URL="socks5h://127.0.0.1:1080"
    else
      echo "[warp] proxy did not come up (see $WARP_DIR/wireproxy.log)"
      kill "$WIRE_PID" 2>/dev/null || true
      write_status true false "" "proxy_start_failed"
    fi
  else
    echo "[warp] register/generate failed (see $WARP_DIR/register.log)"
    tail -5 "$WARP_DIR/register.log" 2>/dev/null || true
    write_status true false "" "register_failed"
  fi
  cd /app
fi

echo "[warp] starting app: $*"
exec "$@"
