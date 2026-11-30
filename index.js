import express from 'express';
import cors from 'cors';
import { execFile } from 'child_process';
import { promisify } from 'util';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { Innertube, UniversalCache, Platform } from 'youtubei.js';

// ============================================================
// ikura-tube API — yt-dlp版 /api/stream 試作
// search / details / channel は youtubei.js 18.3.0 のまま。
// /api/stream だけ yt-dlp に差し替えたもの。
//
// なぜ yt-dlp か:
//   Render の共有IPだと youtubei.js は YouTube から
//   LOGIN_REQUIRED（Sign in to confirm you're not a bot）で
//   streaming_data を空にされる。yt-dlp は POトークン生成
//   (--js-runtimes node) とクッキーでこれを回避できる見込み。
//   2026-11-28 のローカル検証では、yt-dlp + --js-runtimes node で
//   4uPCwfHYAlk の itag 18 が見えた（youtubei.js では見えない）。
//   ただし POトークンだけだと数回でIPが弾かれるため、
//   安定動作にはクッキー (YOUTUBE_COOKIES) が要る。
//
// GAS 側の契約は youtubei.js 版と同じ:
//   成功: { videoId, client: 'YT-DLP', itag: 18,
//           qualityLabel: '360p', mimeType, url }
//   失敗: 404 { error: 'no_progressive_format', ... }
// なので GAS の getStreamUrl は変更なしで使える。
// ただし抽出は1本あたり数秒〜十数秒かかるので、
// GAS 側の待ち時間（現行5秒＋1回リトライ）は伸ばすこと。
//
// 2026-11-28 追加: 成功した URL はインメモリでキャッシュする
//   （同じ動画の2回目以降は yt-dlp を走らせず即返す）。
//   TTL は STREAM_CACHE_TTL_MS（既定1時間）。
//   googlevideo の URL 自体の有効期限は約6時間なので、
//   1時間なら期限切れの心配はほぼ無い。
//   キャッシュはプロセス内メモリのみで、Render が寝ると消える。
//
// 2026-11-28 追加: yt-dlp は player_client=android,web で呼ぶ。
//   android は POトークン不要で速く、ボット判定されたIPでも
//   itag 18 が取れる。android でダメなら web（＋クッキー）に
//   フォールバックする。詳細は README の「Androidクライアント」節。
//
// 2026-11-29 追加: WARP（Cloudflare）経由のプロキシに対応。
//   YTDLP_PROXY_URL が設定されていれば yt-dlp に --proxy を渡す。
//   Docker 版のエントリーポイントが WARP 起動後に設定する。
//   無ければ直結（従来通り）。/health に warp の状態を出す。
// ============================================================
Platform.shim.eval = async (data) => {
  return new Function(data.output)();
};

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors());

// ---------- yt-dlp の在りか ----------
// 優先順位: YT_DLP_PATH 環境変数 → ./bin/yt-dlp → PATH の yt-dlp
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LOCAL_BIN = path.join(__dirname, 'bin', 'yt-dlp');
const YT_DLP = process.env.YT_DLP_PATH
  || (fs.existsSync(LOCAL_BIN) ? LOCAL_BIN : 'yt-dlp');

// ---------- プロキシ（WARP など） ----------
// YTDLP_PROXY_URL: yt-dlp に渡す --proxy の値（例: socks5h://127.0.0.1:1080）。
// Docker 版のエントリーポイントが WARP 起動後に設定する。
// 無ければ直結（従来通り）。認証情報を含む場合はログに出さない。
const YTDLP_PROXY_URL = process.env.YTDLP_PROXY_URL || '';
if (YTDLP_PROXY_URL) {
  console.log('[yt-dlp] proxy:', YTDLP_PROXY_URL.replace(/:\/\/[^@]*@/, '://***@'));
}

// WARP 状態（エントリーポイントが WARP_STATUS_FILE に書く。無ければ既定値）
let warpStatus = { enabled: false, proxyUp: false, exitIp: '', error: '' };
try {
  const warpStatusFile = process.env.WARP_STATUS_FILE || '/tmp/warp-status.json';
  if (fs.existsSync(warpStatusFile)) {
    warpStatus = { ...warpStatus, ...JSON.parse(fs.readFileSync(warpStatusFile, 'utf8')) };
  }
} catch (e) {
  console.warn('[warp] status file unreadable:', e.message);
}

// ---------- クッキー ----------
// YOUTUBE_COOKIES: Netscape 形式のクッキー全文を環境変数に入れる
//   （Render のダッシュボードで Secret として設定する）
// COOKIES_FILE: クッキーファイルのパス（ローカル用）
// どちらも無ければクッキー無しで動く（POトークンのみ）。
const COOKIES_PATH = path.join(__dirname, 'youtube-cookies.txt');
let cookiesFile = null;
if (process.env.YOUTUBE_COOKIES) {
  fs.writeFileSync(COOKIES_PATH, process.env.YOUTUBE_COOKIES, 'utf8');
  cookiesFile = COOKIES_PATH;
  console.log('[yt-dlp] cookies from YOUTUBE_COOKIES env var');
} else if (process.env.COOKIES_FILE && fs.existsSync(process.env.COOKIES_FILE)) {
  cookiesFile = process.env.COOKIES_FILE;
  console.log('[yt-dlp] cookies from COOKIES_FILE:', cookiesFile);
} else if (fs.existsSync(COOKIES_PATH)) {
  cookiesFile = COOKIES_PATH;
  console.log('[yt-dlp] cookies from ./youtube-cookies.txt');
} else {
  console.log('[yt-dlp] no cookies configured (PO token only)');
}

// 起動時に yt-dlp のバージョンを確認（無ければ警告だけ出す）
const execFileAsync = promisify(execFile);
execFileAsync(YT_DLP, ['--version']).then(
  ({ stdout }) => console.log('[yt-dlp] version:', stdout.trim()),
  (e) => console.warn('[yt-dlp] not available at startup:', YT_DLP, e.code || e.message)
);

// ---------- youtubei.js（search / details / channel 用） ----------
let yt;
async function initYouTube() {
  yt = await Innertube.create({ cache: new UniversalCache(false) });
  console.log('youtube.js 初期化完了！');
}
initYouTube();

function textOf(x) {
  if (!x) return '';
  if (typeof x === 'string') return x;
  if (typeof x.text === 'string') return x.text;
  return '';
}

// "1.8B" / "2.5M" / "1.49K subscribers" / "165,094 views" / "161"
// のような表示を数値に直す（K=千、M=百万、B=十億）。読めなければ 0。
// フロントは parseInt で読むので、数値で返すと "2回" のような
// 表示ズレ（"2.5B"→2）が無くなる。登録者数も同じ。
function parseCount(str) {
  if (typeof str === 'number') return str;
  const m = String(str || '').replace(/,/g, '').match(/([\d.]+)\s*([KMB])?/i);
  if (!m) return 0;
  const n = parseFloat(m[1]);
  if (isNaN(n)) return 0;
  const mult = { K: 1e3, M: 1e6, B: 1e9 }[(m[2] || '').toUpperCase()] || 1;
  return Math.round(n * mult);
}

// LockupView のメタデータ行を読む。行の形は場所・レスポンスで変わる。
//   検索: 1行 [チャンネル名, 再生回数, 日付]
//   関連動画: 2行 [チャンネル名] / [再生回数, 日付]
//   チャンネル動画: 1行 [再生回数, 日付]（チャンネル名なし）
// さらに Render の IP だとレスポンスが劣化し、行の区切りが変わったり
// チャンネルへのリンク（browseId）が無くなったりする。そのため行の
// 位置で決め打ちせず、全パートを走査して中身で分類する。
//   日付: "17y ago" / "1y ago" / "2024"（4桁の年）/ "Streamed 2mo ago"
//   再生回数: "1.8B" / "100K" / "165,094 views" / "161"
//   チャンネル名: 上のどちらでもない最初のパート
// チャンネル名の部分にリンクが付いていれば authorId も取る。
// （リンクが無い時は名前だけ表示され、クリックはできない）
function lockupMeta(item) {
  const rows = item.metadata?.metadata?.metadata_rows || [];
  const t = (p) => textOf(p?.text);
  const browseIdOf = (p) =>
    p?.text?.endpoint?.payload?.browseId ||
    p?.text?.runs?.[0]?.endpoint?.payload?.browseId || '';
  const isDate = (s) =>
    /ago|年前|か月前|ヶ月前|週間前|日前|時間前|分前|秒前|Streamed|Premiered|^\d{4}$/.test(s || '');
  const isViews = (s) =>
    /^[\d,.]+ ?[KMB]? ?(views?)?$/i.test(s || '');
  let author = '', authorId = '', viewCount = 0, publishedText = '';
  rows.forEach((r) => {
    (r.metadata_parts || []).forEach((p) => {
      const s = t(p);
      if (!s) return;
      if (!publishedText && isDate(s)) {
        publishedText = s;
      } else if (!viewCount && isViews(s)) {
        viewCount = parseCount(s);
      } else if (!author && !isDate(s) && !isViews(s)) {
        author = s;
        authorId = browseIdOf(p);
      }
    });
  });
  return { author, authorId, viewCount, publishedText };
}

function lockupVideo(item, authorFallback) {
  const meta = lockupMeta(item);
  return {
    videoId: item.content_id || item.id || item.video_id || '',
    title: textOf(item.metadata?.title) || 'タイトル不明',
    author: meta.author || authorFallback || '不明',
    authorId: meta.authorId || '',
    viewCount: meta.viewCount,
    publishedText: meta.publishedText,
    thumbnail: item.content_image?.image?.[0]?.url || ''
  };
}

// 検索結果1件を GAS へ返す形に変換する。変換できないものは null。
//   Video / GridVideo: id・title を直接持つ
//   LockupView: content_id・metadata.title に持つ（lockupVideo() を使う）
//   ShortsLockupView など: id が表に出ていないので捨てる
// （2026-11-30 実測: "Rick Astley" の初回73件のうち、Video 28＋GridVideo 10
//  が直接読め、LockupView 10件は content_id 経由で読めた。Shorts 25件は捨てる）
function mapSearchVideo(v) {
  if (v.type === 'LockupView') {
    if (!v.content_id) return null;
    return lockupVideo(v, '');
  }
  const id = v.id || v.video_id;
  if (!id) return null;
  return {
    videoId: id,
    title: textOf(v.title),
    author: v.author?.name || '不明',
    authorId: v.author?.id || v.author?.channel_id || '',
    viewCount: parseCount(textOf(v.view_count) || textOf(v.short_view_count)),
    publishedText: textOf(v.published) || '',
    thumbnail: v.thumbnails?.[0]?.url || `https://i.ytimg.com/vi/${id}/hqdefault.jpg`
  };
}

function findSubscribers(node, depth = 0) {
  if (depth > 20 || !node || typeof node !== 'object') return '';
  if (Array.isArray(node)) {
    for (const v of node) {
      const r = findSubscribers(v, depth + 1);
      if (r) return r;
    }
    return '';
  }
  for (const v of Object.values(node)) {
    if (typeof v === 'string' && v.includes('subscribers')) return v;
    if (v && typeof v === 'object') {
      const r = findSubscribers(v, depth + 1);
      if (r) return r;
    }
  }
  return '';
}

// ① 検索 API（youtubei.js 版と同じ）
//   ?q=検索語&page=1..5（既定1）。page が2以上なら getContinuation() で
//   続きのページを取る。ステートレスにするため毎回検索からやり直して
//   必要な回数だけ続きを辿る（Render が寝ても壊れない。代わりに page が
//   増えるほど 1.4秒＋0.8秒×(page-1) かかる）。
//   返す形: { videos: [...], page, hasMore }（2026-11-30 変更。以前は配列だけ）
//   空枠（id の無いもの）は返さない。同じ videoId は1回だけ返す。
app.get('/api/search', async (req, res) => {
  try {
    const query = req.query.q;
    if (!query) return res.status(400).json({ error: '検索語がありません' });
    if (!yt) return res.status(503).json({ error: '初期化中です' });
    const page = Math.min(Math.max(parseInt(req.query.page, 10) || 1, 1), 5);

    let search = await yt.search(query);
    for (let i = 1; i < page; i++) {
      if (!search.has_continuation) {
        return res.json({ videos: [], page, hasMore: false });
      }
      search = await search.getContinuation();
    }

    const seen = new Set();
    const videos = [];
    for (const v of search.videos) {
      const item = mapSearchVideo(v);
      if (!item || seen.has(item.videoId)) continue;
      seen.add(item.videoId);
      videos.push(item);
    }

    res.json({ videos, page, hasMore: !!search.has_continuation });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: '検索エラー' });
  }
});

// ② 動画詳細＆関連動画 API（youtubei.js 版と同じ）
app.get('/api/details', async (req, res) => {
  try {
    const id = req.query.id;
    if (!id) return res.status(400).json({ error: '動画IDがありません' });
    if (!yt) return res.status(503).json({ error: '初期化中です' });

    const info = await yt.getBasicInfo(id);
    const full = await yt.getInfo(id);

    const recommended = (full.watch_next_feed || [])
      .filter((v) => v.type === 'LockupView' && v.content_id)
      .map((v) => lockupVideo(v, info.basic_info?.author));

    res.json({
      author: info.basic_info?.author,
      authorId: info.basic_info?.channel_id,
      recommendedVideos: recommended
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: '詳細取得エラー' });
  }
});

// ③ チャンネル情報＆動画一覧 API（youtubei.js 版と同じ）
app.get('/api/channel', async (req, res) => {
  try {
    const id = req.query.id;
    if (!id) return res.status(400).json({ error: 'チャンネルIDがありません' });
    if (!yt) return res.status(503).json({ error: '初期化中です' });

    const channel = await yt.getChannel(id);
    const title = channel.metadata?.title || '';

    const latestVideos = (channel.videos || [])
      .filter((v) => v.type === 'LockupView' && v.content_id)
      .map((v) => {
        const item = lockupVideo(v, title);
        return { ...item, author: title, authorId: id };
      });

    // 登録者数：Render の IP だと getChannel の応答が劣化し、
    // ヘッダーの登録者数テキストが無いことがある。その時は
    // 最新動画の詳細（secondary_info.owner）から取る。
    let subCount = parseCount(findSubscribers(channel));
    if (!subCount && latestVideos.length > 0) {
      try {
        const info = await yt.getInfo(latestVideos[0].videoId);
        subCount = parseCount(info.secondary_info?.owner?.subscriber_count?.text);
      } catch (e) {
        // 取れなければ 0 のまま（フロントは "--- 人" と出す）
      }
    }

    res.json({
      author: title,
      subCount,
      avatarUrl: channel.metadata?.avatar?.[0]?.url || '',
      bannerUrl: channel.metadata?.banner?.[0]?.url || '',
      latestVideos
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'チャンネル取得エラー' });
  }
});

// ============================================================
// トレンド取得 API（Invidious経由）
//    GET /api/trending
//    成功: { videos: [{ videoId, title, author, authorId,
//            viewCount, publishedText, thumbnail, duration }],
//            cached: true/false, source: 'invidious' }
//    失敗: 502 { error: 'トレンド取得エラー' }
//
// なぜ Invidious か:
//   youtubei.js の FEtrending は Render の IP だと 400、
//   getHomeFeed はほぼ空、yt-dlp の trending ページ取得も
//   接続拒否される。Invidious（choco）の /api/v1/trending
//   だけが通る。region=JP で日本の急上昇を取る。
//   ただし viewCount・publishedText は Invidious 側で
//   0 や「0 秒前」になることが多いので、published（UNIX秒）
//   から日付を自前で計算し、viewCount は 0 のまま返す
//   （フロントは 0 の時は視聴回数を表示しない）。
//   結果は 30 分キャッシュする（トレンドは変わりにくい）。
// ============================================================
const TRENDING_URL = 'https://yt.chocolatemoo53.com/api/v1/trending?region=JP';
const TRENDING_CACHE_TTL_MS = 30 * 60 * 1000;
let trendingCache = { at: 0, data: null };

function relativeJa(unixSec) {
  if (!unixSec) return '';
  const diff = Date.now() / 1000 - unixSec;
  if (diff < 0) return '';
  if (diff < 3600) return Math.max(1, Math.floor(diff / 60)) + '分前';
  if (diff < 86400) return Math.floor(diff / 3600) + '時間前';
  const d = Math.floor(diff / 86400);
  if (d < 30) return d + '日前';
  const mo = Math.floor(d / 30);
  if (mo < 12) return mo + 'か月前';
  return Math.floor(mo / 12) + '年前';
}

function formatDuration(sec) {
  sec = Math.floor(Number(sec) || 0);
  if (!sec) return '';
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  const mm = String(m).padStart(2, '0'), ss = String(s).padStart(2, '0');
  return h > 0 ? h + ':' + mm + ':' + ss : m + ':' + ss;
}

app.get('/api/trending', async (req, res) => {
  try {
    if (trendingCache.data && Date.now() - trendingCache.at < TRENDING_CACHE_TTL_MS) {
      return res.json({ ...trendingCache.data, cached: true });
    }
    const r = await fetch(TRENDING_URL, { signal: AbortSignal.timeout(10000) });
    if (!r.ok) throw new Error('invidious status ' + r.status);
    const items = await r.json();
    const videos = (Array.isArray(items) ? items : [])
      .filter((v) => v && v.videoId && v.title)
      .map((v) => ({
        videoId: v.videoId,
        title: v.title,
        author: v.author || '',
        authorId: v.authorId || '',
        viewCount: Number(v.viewCount) || 0,
        publishedText: relativeJa(v.published),
        thumbnail: 'https://i.ytimg.com/vi/' + v.videoId + '/hqdefault.jpg',
        duration: formatDuration(v.lengthSeconds)
      }));
    const body = { videos, cached: false, source: 'invidious' };
    trendingCache = { at: Date.now(), data: body };
    res.json(body);
  } catch (error) {
    console.error(error);
    res.status(502).json({ error: 'トレンド取得エラー' });
  }
});

// ============================================================
// ④ 360pストリーム取得 API（yt-dlp版）
//    GET /api/stream?id=dQw4w9WgXcQ
//    成功: { videoId, client: 'YT-DLP', itag: 18,
//            qualityLabel: '360p', mimeType, url }
//    失敗: 404 { error: 'no_progressive_format',
//                videoId, triedClients: ['YT-DLP'],
//                availableFormats: { reason, ... } }
//    debug=1 で attempts（stderr 末尾など）を出す。
// ============================================================

const YT_DLP_TIMEOUT_MS = Number(process.env.YT_DLP_TIMEOUT_MS || 60000);
// Render Free は 512MB / 1CPU なので同時実行を絞る
const MAX_CONCURRENT = Number(process.env.YT_DLP_MAX_CONCURRENT || 2);
let inFlight = 0;

// ---------- ストリームURLのキャッシュ ----------
// 成功した URL だけを videoId 単位で保持する。
// 失敗はキャッシュしない（再試行できるように）。
// Map は挿入順を保つので、上限を超えたら一番古いのを捨てる。
const STREAM_CACHE_TTL_MS = Number(process.env.STREAM_CACHE_TTL_MS || 3600000); // 既定1時間
const STREAM_CACHE_MAX = Number(process.env.STREAM_CACHE_MAX || 200);
const streamCache = new Map(); // videoId -> { body, expiresAt }
let cacheHits = 0;
let cacheMisses = 0;

function cacheGet(videoId) {
  const entry = streamCache.get(videoId);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    streamCache.delete(videoId);
    return null;
  }
  return entry.body;
}

function cacheSet(videoId, body) {
  streamCache.set(videoId, { body, expiresAt: Date.now() + STREAM_CACHE_TTL_MS });
  // 上限を超えたら一番古いものから捨てる
  while (streamCache.size > STREAM_CACHE_MAX) {
    const oldest = streamCache.keys().next().value;
    streamCache.delete(oldest);
  }
}

// 動画IDは11文字の英数・-・_のみ（コマンド注入対策も兼ねる）
const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;

function tailLines(text, maxChars = 500) {
  if (!text) return '';
  const t = String(text);
  return t.length > maxChars ? '...' + t.slice(-maxChars) : t;
}

async function getFormat18Url(videoId) {
  const url = `https://www.youtube.com/watch?v=${videoId}`;
  const args = [
    '--no-warnings',
    '--no-playlist',
    '--js-runtimes', 'node', // POトークン生成に Node を使う（web クライアント用）
    '--extractor-args', 'youtube:player_client=android,web',
    // android を先に試す：POトークン不要で速く、ボット判定されたIPでも
    // itag 18 が取れる（2026-11-28 ローカル実測で約4.4〜4.9秒）。
    // android で取れなければ web（＋クッキー）にフォールバックする。
    // player_skip との併用は itag 18 が出なくなるので使わない。
    '--retries', '2',
    '--socket-timeout', '15',
    ...(YTDLP_PROXY_URL ? ['--proxy', YTDLP_PROXY_URL] : []),
    '-f', '18',
    '--get-url',
    url
  ];
  if (cookiesFile) args.unshift('--cookies', cookiesFile);

  try {
    const { stdout, stderr } = await execFileAsync(YT_DLP, args, {
      timeout: YT_DLP_TIMEOUT_MS,
      killSignal: 'SIGKILL',
      maxBuffer: 1024 * 1024
    });
    const line = String(stdout).split('\n').find((l) => l.startsWith('https://'));
    if (line && (line.includes('googlevideo.com') || line.includes('youtube.com'))) {
      return { ok: true, url: line.trim(), stderr: tailLines(stderr) };
    }
    return { ok: false, kind: 'no_format_18', stderr: tailLines(stderr) };
  } catch (e) {
    const stderr = tailLines(e.stderr || '');
    const msg = String(e.message || e);
    if (e.code === 'ENOENT') {
      return { ok: false, kind: 'ytdlp_missing', stderr: `yt-dlp not found: ${YT_DLP}` };
    }
    if (e.killed || msg.includes('ETIMEDOUT') || msg.includes('timed out')) {
      return { ok: false, kind: 'timeout', stderr };
    }
    if (stderr.includes("Sign in to confirm you’re not a bot") ||
        stderr.includes('Sign in to confirm you are not a bot')) {
      return { ok: false, kind: 'bot_check', stderr };
    }
    if (stderr.includes('Requested format is not available') ||
        stderr.includes('format is not available')) {
      return { ok: false, kind: 'no_format_18', stderr };
    }
    return { ok: false, kind: 'ytdlp_error', stderr: stderr || msg };
  }
}

app.get('/api/stream', async (req, res) => {
  const id = req.query.id;
  if (!id) return res.status(400).json({ error: '動画IDがありません' });
  if (!VIDEO_ID_RE.test(String(id))) {
    return res.status(400).json({ error: '動画IDの形式が正しくありません' });
  }

  // キャッシュがあれば yt-dlp を走らせずに即返す。
  // 混雑時（503）でもキャッシュ済みの動画は返せるよう、
  // busy 判定より先に見る。
  const cachedBody = cacheGet(String(id));
  if (cachedBody) {
    cacheHits++;
    return res.json({ ...cachedBody, cached: true });
  }
  cacheMisses++;

  if (inFlight >= MAX_CONCURRENT) {
    return res.status(503).json({ error: 'busy', detail: 'yt-dlp 実行中です。少し待ってから試してください。' });
  }

  inFlight++;
  const started = Date.now();
  try {
    const result = await getFormat18Url(String(id));
    const elapsedMs = Date.now() - started;

    if (result.ok) {
      const body = {
        videoId: id,
        client: 'YT-DLP',
        itag: 18,
        qualityLabel: '360p',
        mimeType: 'video/mp4; codecs="avc1.42001E, mp4a.40.2"',
        url: result.url
      };
      // 成功だけキャッシュする。debug 出しはキャッシュに入れないよう、
      // 先にコピーを保存してから debug 情報を足す。
      cacheSet(String(id), { ...body });
      if (req.query.debug === '1') {
        body.availableFormats = { backend: 'yt-dlp', elapsedMs, cookies: !!cookiesFile };
      }
      return res.json(body);
    }

    const body404 = {
      error: 'no_progressive_format',
      videoId: id,
      triedClients: ['YT-DLP'],
      availableFormats: {
        backend: 'yt-dlp',
        reason: result.kind,
        elapsedMs,
        cookies: !!cookiesFile,
        proxy: !!YTDLP_PROXY_URL,
        detail: result.stderr
      }
    };
    if (req.query.debug === '1') {
      body404.attempts = [{ client: 'YT-DLP', ok: false, kind: result.kind, stderr: result.stderr }];
    }
    return res.status(404).json(body404);
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'ストリーム取得エラー' });
  } finally {
    inFlight--;
  }
});

// 起きてるか確認用（Renderのコールドスタート確認にも使える）
app.get('/health', (req, res) => {
  res.json({
    ok: true, ready: !!yt, ytdlp: YT_DLP, cookies: !!cookiesFile, inFlight,
    proxy: !!YTDLP_PROXY_URL, warp: warpStatus,
    cache: { entries: streamCache.size, hits: cacheHits, misses: cacheMisses, ttlMs: STREAM_CACHE_TTL_MS }
  });
});

// サーバー起動
app.listen(PORT, () => {
  console.log(`サーバーがポート ${PORT} で起動しました！`);
});
