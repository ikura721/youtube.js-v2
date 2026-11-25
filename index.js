const express = require('express');
const cors = require('cors');
const { Innertube, UniversalCache } = require('youtubei.js');

const app = express();
// Railwayが自動で割り当てるポートを使う設定
const PORT = process.env.PORT || 3000;

// GASからの通信を許可する
app.use(cors());

let yt;

// youtube.jsの初期化
async function initYouTube() {
  yt = await Innertube.create({ cache: new UniversalCache(false) });
  console.log('youtube.js 初期化完了！');
}
initYouTube();

// ① 検索 API
app.get('/api/search', async (req, res) => {
  try {
    const query = req.query.q;
    if (!query) return res.status(400).json({ error: '検索語がありません' });

    const search = await yt.search(query);
    const videos = search.videos.map(v => ({
      videoId: v.id,
      title: v.title.text,
      author: v.author.name,
      authorId: v.author.channel_id,
      viewCount: v.view_count?.text || '0',
      publishedText: v.published?.text || '',
      thumbnail: v.thumbnails[0]?.url || `https://i.ytimg.com/vi/${v.id}/hqdefault.jpg`
    }));

    res.json(videos);
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: '検索エラー' });
  }
});

// ② 動画詳細＆関連動画 API
app.get('/api/details', async (req, res) => {
  try {
    const id = req.query.id;
    if (!id) return res.status(400).json({ error: '動画IDがありません' });

    const info = await yt.getBasicInfo(id);
    // 関連動画（簡易取得）
    const nextInfo = await yt.getRelated(id);
    
    const recommended = nextInfo.map(v => ({
      videoId: v.id,
      title: v.title?.text || 'タイトル不明',
      author: v.author?.name || '不明',
      authorId: v.author?.channel_id || '',
      viewCount: v.view_count?.text || '0',
      publishedText: v.published?.text || '',
      thumbnail: v.thumbnails?.[0]?.url || `https://i.ytimg.com/vi/${v.id}/hqdefault.jpg`
    }));

    res.json({
      author: info.basic_info.author,
      authorId: info.basic_info.channel_id,
      recommendedVideos: recommended
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: '詳細取得エラー' });
  }
});

// ③ チャンネル情報＆動画一覧 API
app.get('/api/channel', async (req, res) => {
  try {
    const id = req.query.id;
    if (!id) return res.status(400).json({ error: 'チャンネルIDがありません' });

    const channel = await yt.getChannel(id);
    
    const latestVideos = channel.videos.map(v => ({
      videoId: v.id,
      title: v.title?.text || 'タイトル不明',
      author: channel.metadata.title,
      authorId: id,
      viewCount: v.view_count?.text || '0',
      publishedText: v.published?.text || '',
      thumbnail: v.thumbnails?.[0]?.url || `https://i.ytimg.com/vi/${v.id}/hqdefault.jpg`
    }));

    res.json({
      author: channel.metadata.title,
      subCount: channel.metadata.subscriber_count,
      avatarUrl: channel.metadata.avatar?.[0]?.url || '',
      bannerUrl: channel.metadata.banner?.[0]?.url || '',
      latestVideos: latestVideos
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'チャンネル取得エラー' });
  }
});

// サーバー起動
app.listen(PORT, () => {
  console.log(`サーバーがポート ${PORT} で起動しました！`);
});