# ikura-tube API — WARP 版 Docker イメージ
# Render の Docker サービス用。Node アプリ + yt-dlp + wgcf + wireproxy を同梱し、
# 起動時に WARP へ登録して SOCKS5 プロキシ (127.0.0.1:1080) を立て、
# yt-dlp の抽出を WARP 経由で行う。
# WARP が使えない場合もアプリは起動する（プロキシ無しで直結）。
FROM node:22-slim

WORKDIR /app

# yt-dlp は Python 製（zipapp）のため python3 が要る。
# node:22-slim には入っていないのでここで入れる。
RUN apt-get update \
  && apt-get install -y --no-install-recommends curl ca-certificates python3 \
  && rm -rf /var/lib/apt/lists/*

# バイナリはバージョン固定で落とす（latest は挙動が変わるため）
RUN mkdir -p /app/bin \
  && curl -L --retry 3 -o /app/bin/yt-dlp https://github.com/yt-dlp/yt-dlp/releases/download/2026.11.23/yt-dlp \
  && chmod +x /app/bin/yt-dlp \
  && curl -L --retry 3 -o /app/bin/wgcf https://github.com/ViRb3/wgcf/releases/download/v2.3.1/wgcf_2.3.1_linux_amd64 \
  && chmod +x /app/bin/wgcf \
  && curl -L --retry 3 -o /tmp/wireproxy.tar.gz https://github.com/windtf/wireproxy/releases/download/v1.1.3/wireproxy_linux_amd64.tar.gz \
  && tar --no-same-owner -xzf /tmp/wireproxy.tar.gz -C /app/bin/ wireproxy \
  && chmod +x /app/bin/wireproxy \
  && rm /tmp/wireproxy.tar.gz \
  && /app/bin/yt-dlp --version \
  && test -x /app/bin/wgcf && test -x /app/bin/wireproxy && echo "binaries ok"

COPY package.json ./
RUN npm install --omit=dev

COPY index.js render-entrypoint.sh ./
RUN chmod +x render-entrypoint.sh

ENV NODE_ENV=production \
    YT_DLP_PATH=/app/bin/yt-dlp \
    WARP_ENABLE=true \
    WARP_STATUS_FILE=/tmp/warp-status.json

EXPOSE 3000
ENTRYPOINT ["/app/render-entrypoint.sh"]
CMD ["node", "index.js"]
