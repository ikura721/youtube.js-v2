（yl-dlpっす）
# ikura-tube API — yt-dlp版 /api/stream 試作

`/api/stream` だけ yt-dlp に差し替えた版。search / details / channel は
youtubei.js 18.3.0 のまま（Render で動くことが確認済み）。

## なぜ yt-dlp か

Render の共有IPだと youtubei.js は YouTube から `LOGIN_REQUIRED`
（Sign in to confirm you're not a bot）で streaming_data を空にされる。
yt-dlp は POトークン生成（`--js-runtimes node`）とクッキーで
これを回避できる見込みがある。2026-11-28 の検証では、yt-dlp なら
`4uPCwfHYAlk` の itag 18 が見えた（youtubei.js では見えない）。

ただし POトークンだけだと数回でIPが弾かれるため、
安定動作にはクッキー（`YOUTUBE_COOKIES`）が要る。

## ファイル

- `index.js` — サーバー本体（Express）。`/api/stream` が yt-dlp を呼ぶ。
- `package.json` — 依存関係は youtubei.js 版と同じ。
- `render-build.sh` — Render のビルド時に yt-dlp バイナリを `./bin/` に落とす。
- `render.yaml` — Blueprint 経由でデプロイする場合の定義。

## 動かし方（ローカル）

```bash
npm install
# yt-dlp が PATH に無ければ ./bin/ に置くか YT_DLP_PATH を指定
#   例: YT_DLP_PATH=/usr/local/bin/yt-dlp
# クッキーを使う場合（任意）:
#   COOKIES_FILE=/path/to/youtube-cookies.txt
PORT=3000 node index.js
```

確認コマンド：

```bash
curl "http://localhost:3000/health"
curl "http://localhost:3000/api/stream?id=dQw4w9WgXcQ"
curl "http://localhost:3000/api/stream?id=4uPCwfHYAlk&debug=1"
```

## ローカル検証結果（2026-11-28）

- `dQw4w9WgXcQ` → 成功。itag 18・360p・googlevideo の URL が返った。
- `4uPCwfHYAlk` → クッキー無しでは `bot_check`
  （Sign in to confirm you're not a bot）で 404。
  同じIPでも直後のリトライで通ることがあり、クッキー無しは不安定。
- `/api/search` など youtubei.js 側はそのまま動く。
- エラーの種類は `availableFormats.reason` で区別できる：
  `bot_check` / `no_format_18` / `timeout` / `ytdlp_missing` / `ytdlp_error`。

## Androidクライアント（2026-11-28 追加）

`/api/stream` は yt-dlp を `player_client=android,web` で呼ぶ。

- **なぜ android か**：web クライアントは POトークン（正規アプリの証明）が
  要る。yt-dlp は YouTube の JS を Node で実行してトークンを作る
  （`--js-runtimes node`）ため、Render の 0.1 CPU では重く、
  約27秒かかっていた。android は POトークン不要で、その工程を
  スキップできる。yt-dlp のドキュメント上、POトークンを要求されるのは
  web と web_music だけ。
- **フォールバック**：android で取れなければ web（＋クッキー）に
  フォールバックする。YouTube 側の仕様変更で android が使えなくなっても、
  今までの動きに戻るだけ。
- **実測（2026-11-28、ローカル）**：クッキー無し・ボット判定されたIPでも
  dQw4w9WgXcQ・4uPCwfHYAlk・YJbUv8BIZRY の3本とも itag 18 が取れた
  （約4.4〜4.9秒）。web クライアントは同じIPだと itag 18 が出ない。
  取れた URL は HTTP 206・video/mp4 で実際に取得できることを確認。
  `android,web` は 6.3秒。サーバー経由の実測では dQw4w9WgXcQ が 7.3秒、
  4uPCwfHYAlk が 4.6秒で 200 が返った。
- **注意**：`player_skip=webpage,configs` と組み合わせると逆に
  itag 18 が出なくなるので使わない。Render での正確な秒数は
  デプロイ後に実測すること（ローカルより遅い見込み）。
  また yt-dlp のバージョンは `render-build.sh` が latest を落とすため
  固定されていない。挙動が変わる場合はバージョンのピン留めを検討する。

## キャッシュ（2026-11-28 追加）

`/api/stream` の成功結果（itag 18 の URL）を、サーバー内のメモリに
videoId 単位でキャッシュする。同じ動画の2回目以降は yt-dlp を
走らせずに即返す（レスポンスに `cached: true` が付く）。
失敗はキャッシュしない。

- TTL：`STREAM_CACHE_TTL_MS`（既定 3600000 = 1時間）。
  googlevideo の URL の有効期限は約6時間なので1時間なら安全。
- 上限：`STREAM_CACHE_MAX`（既定 200件）。超えたら一番古いのから捨てる。
- `/health` に `cache: { entries, hits, misses, ttlMs }` が出る。
- Render の無料枠は15分放置で寝るので、寝るとキャッシュは消える。
  温まっている間のリピート再生に効く。
- GAS 側の変更は不要（契約は同じ。`cached` は無視される）。

ローカル検証（ダミーの yt-dlp で 2秒かかる設定）：
1回目 2.02秒 → 2回目 0.0015秒・`cached: true`。
`/health` の cache は entries: 2, hits: 1, misses: 2 になった。

## WARP版（Docker）（2026-11-29 追加）

Render の共有IPが YouTube にボット判定される問題を、Cloudflare WARP
（無料・カード不要）の出口IPで回避する版。`Dockerfile` +
`render-entrypoint.sh` を追加し、既存の Node サービスとは**別サービス**
として動かす。

- **仕組み**：コンテナ起動時に `wgcf register --accept-tos` で WARP に
  登録し、`wireproxy` の SOCKS5 プロキシ（`127.0.0.1:1080`）を立てる。
  `/api/stream` は `YTDLP_PROXY_URL` が設定されていれば yt-dlp に
  `--proxy socks5h://127.0.0.1:1080` を渡す。
  WARP が使えない場合もアプリは起動する（プロキシ無し＝従来通り）。
- **実測（2026-09、第三者）**：VPS 直結 0/12 → WARP 経由 11/12。
  ただし Render の Docker で動くかは未検証で、デプロイ自体がテストになる。
  起動ごとに再登録するので、出口IPはデプロイのたびに変わる可能性がある。
- **確認**：`/health` に `warp: { enabled, proxyUp, exitIp, error }` が出る。
  `proxyUp: true` なら WARP 経由で動いている。
- **デプロイ**：既存の yldlp サービスはそのまま残す。WARP 版は
  Render ダッシュボードから手動で作る（下の方法Cを参照）。
  `YOUTUBE_COOKIES` は yldlp と同じ値を入れる。
- **ローカルでの検証は不可**：このVMは egress プロキシ経由で、
  `wgcf register` の独自 TLS ハンドシェイクが通らない。
  そのため WARP の動作確認は Render 上でのみできる。

## Render へのデプロイ

### 方法A：Blueprint（render.yaml）

1. この内容をリポジトリに push する。
2. Render ダッシュボード → New → Blueprint → リポジトリを選ぶ。
3. `YOUTUBE_COOKIES` の値を聞かれるので入れる（無ければ空でも動くが不安定）。

### 方法B：手動（既存サービスを作り直す場合）

- Build Command: `npm install && bash render-build.sh`
- Start Command: `node index.js`
- 環境変数：
  - `YT_DLP_PATH` = `./bin/yt-dlp`
  - `YOUTUBE_COOKIES` = クッキー全文（Secret。任意だが推奨）

### 方法C：WARP 版（Docker、手動）

1. PR をマージしてフォークを同期し、main に `Dockerfile` が入った状態にする。
2. Render ダッシュボード → New → Web Service → Docker を選ぶ。
3. 同じリポジトリ（フォーク）の main ブランチを選ぶ。
   Dockerfile のパスは `./Dockerfile`、Plan は Free。
4. 環境変数：`YOUTUBE_COOKIES`（yldlp と同じ値）、`WARP_ENABLE=true`。
   `YT_DLP_PATH` は Dockerfile 内で `/app/bin/yt-dlp` に固定済み。
5. デプロイ後、`/health` の `warp.proxyUp` が `true` か確認する。
6. `/api/stream?id=4uPCwfHYAlk&debug=1` で 200 が返るか確認する。
   （`availableFormats.proxy` が `true` なら WARP 経由）

## クッキーの用意の仕方

1. できれば YouTube 用のサブアカウントを用意する（メインアカの
   クッキーをサーバーに置くのは避けたいため）。
2. ブラウザ拡張「Get cookies.txt LOCALLY」などで、ログイン済みの
   YouTube（youtube.com）のクッキーを Netscape 形式でエクスポートする。
3. 中身の全文を Render の環境変数 `YOUTUBE_COOKIES` に貼る。
   （ファイルで渡したい場合は `COOKIES_FILE` にパスを指定）
4. クッキーは期限切れになるので、動かなくなったら取り直す。

## GAS 側の注意

エンドポイントの契約（成功・失敗時の JSON の形）は youtubei.js 版と
同じなので、GAS の `getStreamUrl` は変更なしで使える。
ただし抽出は1本あたり数秒〜十数秒かかるので、現行の
「5秒待って1回リトライ」では足りない。待ち時間を 30秒程度に
伸ばすこと（`gas-and-frontend.js` の getStreamUrl を参照）。

## 既知の制限

- 遅い。1本あたり数秒〜十数秒。Render Free のコールドスタートも別途かかる。
- クッキー無しだとボット判定で弾かれることがある（不安定）。
- クッキーは期限切れになる（取り直しが必要）。
- 同時実行は最大2本まで（`YT_DLP_MAX_CONCURRENT`）。超えたら 503 `busy`。
- タイムアウトは 60秒（`YT_DLP_TIMEOUT_MS`）。
- itag 18 が無い動画は 404 `no_format_18` になる。
  その場合は Invidious 経由（`gas-invidious/`）がフォールバック候補。
- WARP 版は Render の Docker で UDP egress が通るか未検証。
  `/health` の `warp.proxyUp` で確認すること。
