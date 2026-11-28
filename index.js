import express from 'express';
import cors from 'cors';
import { Innertube, UniversalCache, Platform } from 'youtubei.js';

// ============================================================
// 360p試作 — v18版
// 元コード（youtubei.js 9.3.0）のままでは復号できないため、
// youtubei.js を 18.3.0 に上げ、公式ドキュメント通りの
// カスタムJS評価シムを入れてある。
// https://ytjs.dev/guide/getting-started.html
// ============================================================
Platform.shim.eval = async (data) => {
  return new Function(data.output)();
};

const app = express();
// Railway / Render が自動で割り当てるポートを使う設定
const PORT = process.env.PORT || 3000;

// GASからの通信を許可する
app.use(cors());

let yt;

// youtube.jsの初期化（元コードと同じ考え方）
async function initYouTube() {
  yt = await Innertube.create({ cache: new UniversalCache(false) });
  console.log('youtube.js 初期化完了！');
}

initYouTube();

// v18ではフィールド名が変わっているので、両対応の取り出しヘルパー
function textOf(x) {
  if (!x) return '';
  if (typeof x === 'string') return x;
  if (typeof x.text === 'string') return x.text;
  return '';
}

// LockupView の metadata_rows から author / views / published を取る
// rows[0] = チャンネル名、rows[1] = [再生回数, 公開日時]
function lockupMeta(item) {
  const rows = item.metadata?.metadata?.metadata_rows || [];
  const parts = (i) => rows[i]?.metadata_parts || [];
  const t = (p) => textOf(p?.text);
  return {
    author: t(parts(0)[0]) || '',
    viewCount: t(parts(1)[0]) || '0',
    publishedText: t(parts(1)[1]) || ''
  };
}

function lockupVideo(item, authorFallback) {
  const meta = lockupMeta(item);
  return {
    videoId: item.content_id || item.id || item.video_id || '',
    title: textOf(item.metadata?.title) || 'タイトル不明',
    author: meta.author || authorFallback || '不明',
    authorId: '',
    viewCount: meta.viewCount,
    publishedText: meta.publishedText,
    thumbnail: item.content_image?.image?.[0]?.url || ''
  };
}

// チャンネル全体から "4.56M subscribers" のような文字列を探す
function findSubscribers(node, depth = 0) {
  if (depth > 12 || !node || typeof node !== 'object') return '';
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

// ① 検索 API（元コードの挙動を維持、v18のフィールド名に対応）
app.get('/api/search', async (req, res) => {
  try {
    const query = req.query.q;
    if (!query) return res.status(400).json({ error: '検索語がありません' });
    if (!yt) return res.status(503).json({ error: '初期化中です' });

    const search = await yt.search(query);
    const videos = search.videos.map((v) => ({
      videoId: v.id || v.video_id || '',
      title: textOf(v.title),
      author: v.author?.name || '不明',
      authorId: v.author?.id || v.author?.channel_id || '',
      viewCount: textOf(v.view_count) || textOf(v.short_view_count) || '0',
      publishedText: textOf(v.published) || '',
      thumbnail: v.thumbnails?.[0]?.url || `https://i.ytimg.com/vi/${v.id || v.video_id}/hqdefault.jpg`
    }));

    res.json(videos);
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: '検索エラー' });
  }
});

// ② 動画詳細＆関連動画 API
// v18では yt.getRelated が無いため、yt.getInfo の watch_next_feed を使う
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

// ③ チャンネル情報＆動画一覧 API
// v18では subscriber_count / banner が metadata に無いため、
// 登録者数はチャンネル全体から探し、バナーは無ければ空文字にする。
// 動画一覧は長編（LockupView）のみに絞る（Shortsは別扱い）。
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

    res.json({
      author: title,
      subCount: findSubscribers(channel) || '',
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
// ④ 360pストリーム取得 API（今回の試作で追加）
//    Zernio(360p) の代わり。itag 18 = 360p MP4（音声付き）。
//    720pは捨てる方針なので、itag 22 は探さない。
//    GET /api/stream?id=dQw4w9WgXcQ
//    成功: { videoId, client, itag, qualityLabel, mimeType, url }
//    失敗: 404 { error: 'no_progressive_format', availableFormats: [...] }
//    v18では decipher が非同期なので await する。
// ============================================================

async function pick360pUrl(info) {
  const formats = info.streaming_data?.formats || [];
  // itag 18 を最優先。無ければ音声付きMP4のプログレッシブ形式を探す
  const format =
    formats.find((f) => f.itag === 18) ||
    formats.find((f) => f.has_audio && f.has_video && (f.mime_type || '').includes('video/mp4'));

  if (!format) return { format: null, url: null };

  if (format.url) return { format, url: format.url };

  try {
    const url = await format.decipher(yt.session.player);
    return { format, url: url || null };
  } catch (e) {
    console.error('decipher failed:', e);
    return { format, url: null };
  }
}

function summarizeFormats(info) {
  const formats = info.streaming_data?.formats || [];
  const adaptive = info.streaming_data?.adaptive_formats || [];
  const ps = info.playability_status || {};
  return {
    // YouTubeがこの動画を再生可能と判断したかどうか。
    // "OK" なのに formats が空なら、POトークン／SABR制限などで
    // 再生データ自体を渡してもらえていない可能性が高い。
    playabilityStatus: ps.status || null,
    playabilityReason: ps.reason || null,
    progressive: formats.map((f) => ({
      itag: f.itag,
      qualityLabel: f.quality_label,
      mimeType: f.mime_type,
      hasAudio: !!f.has_audio,
      hasVideo: !!f.has_video,
      hasUrl: !!f.url
    })),
    adaptiveCount: adaptive.length
  };
}

app.get('/api/stream', async (req, res) => {
  try {
    const id = req.query.id;
    if (!id) return res.status(400).json({ error: '動画IDがありません' });
    if (!yt) return res.status(503).json({ error: '初期化中です' });

    // クライアントを順に試す。WEB → IOS → TV_EMBEDDED
    // データセンターIPだとWEBはPOトークン / SABRで弾かれやすいため、
    // 1つでダメでも次を試す。指定があればそれだけ試す。
    // 例: /api/stream?id=xxx&client=IOS
    const requestedClient = req.query.client ? String(req.query.client).toUpperCase() : null;
    const clients = requestedClient ? [requestedClient] : ['WEB', 'IOS', 'TV_EMBEDDED'];

    let lastSummary = null;
    let lastError = null;
    // debug=1 の時に各クライアントの結果を出す（原因切り分け用）
    const attempts = [];

    for (const client of clients) {
      try {
        const info = await yt.getBasicInfo(id, client);
        const { format, url } = await pick360pUrl(info);
        lastSummary = summarizeFormats(info);
        attempts.push({ client, ok: true, ...lastSummary });

        if (format && url) {
          const body = {
            videoId: id,
            client,
            itag: format.itag,
            qualityLabel: format.quality_label || '360p',
            mimeType: format.mime_type,
            url
          };
          if (req.query.debug === '1') body.availableFormats = lastSummary;
          return res.json(body);
        }
        console.log(`[stream] ${client}: no 360p url for ${id}`);
      } catch (e) {
        lastError = e;
        attempts.push({ client, ok: false, error: String(e.message || e) });
        console.error(`[stream] ${client} failed for ${id}:`, e.message || e);
      }
    }

    const body404 = {
      error: 'no_progressive_format',
      videoId: id,
      triedClients: clients,
      availableFormats: lastSummary,
      detail: lastError ? String(lastError.message || lastError) : undefined
    };
    if (req.query.debug === '1') body404.attempts = attempts;
    return res.status(404).json(body404);
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'ストリーム取得エラー' });
  }
});

// 起きてるか確認用（Renderのコールドスタート確認にも使える）
app.get('/health', (req, res) => {
  res.json({ ok: true, ready: !!yt });
});

// サーバー起動
app.listen(PORT, () => {
  console.log(`サーバーがポート ${PORT} で起動しました！`);
});
