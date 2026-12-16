import express from 'express';
import pg from 'pg';
import { createClient } from 'redis';
import path from 'path';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json());
app.use(express.static(__dirname));

// 1. PostgreSQL 連線設定（優先讀取雲端 Neon DATABASE_URL，否則使用本機設定）
const { Pool } = pg;
const pool = new Pool(
  process.env.DATABASE_URL
    ? {
        connectionString: process.env.DATABASE_URL,
        ssl: { rejectUnauthorized: false }
      }
    : {
        host: 'localhost',
        port: 5432,
        user: 'postgres',
        password: 'currypassword',
        database: 'currystat'
      }
);

pool.on('error', (err) => {
  console.error('PostgreSQL 連線池發生未預期錯誤:', err);
});

// 2. Redis 連線設定（優先讀取雲端 Upstash REDIS_URL，支援 rediss:// TLS）
const redisUrl = process.env.REDIS_URL || 'redis://localhost:6379';
const redisClient = createClient({
  url: redisUrl,
  socket: redisUrl.startsWith('rediss://')
    ? { tls: true, rejectUnauthorized: false }
    : undefined
});

redisClient.on('error', (err) => {
  console.error('Redis 連線錯誤:', err);
});

await redisClient.connect();
console.log('✅ 已成功連線至 Redis:', process.env.REDIS_URL ? 'Upstash Cloud' : 'Localhost');

// 3. API：取得賽季列表與對手列表（供前端下拉選單使用）
app.get('/api/filters', async (req, res) => {
  try {
    const cacheKey = 'currystat:filters';
    const cached = await redisClient.get(cacheKey);
    if (cached) {
      return res.json(JSON.parse(cached));
    }

    const seasonsResult = await pool.query(`
      SELECT DISTINCT season
      FROM games
      WHERE season IS NOT NULL
      ORDER BY season DESC
    `);

    const opponentsResult = await pool.query(`
      SELECT DISTINCT t.team_abbreviation AS abbr, t.team_name AS name
      FROM games g
      JOIN teams t ON g.opponent_team_id = t.team_id
      ORDER BY t.team_abbreviation ASC
    `);

    const payload = {
      seasons: seasonsResult.rows.map((r) => r.season),
      opponents: opponentsResult.rows
    };

    await redisClient.setEx(cacheKey, 3600, JSON.stringify(payload));
    res.json(payload);
  } catch (err) {
    console.error('取得篩選條件失敗:', err);
    res.status(500).json({ error: '無法取得篩選條件' });
  }
});

// 4. API：查詢比賽列表（支援賽季、對手篩選、分頁與 Redis 快取）
app.get('/api/games', async (req, res) => {
  const startTime = performance.now();
  const { season = 'ALL', opponent = 'ALL', page = 1, limit = 15 } = req.query;
  const pageNum = Math.max(1, parseInt(page, 10) || 1);
  const limitNum = Math.max(1, Math.min(100, parseInt(limit, 10) || 15));
  const offset = (pageNum - 1) * limitNum;

  const cacheKey = `currystat:games:${season}:${opponent}:p${pageNum}:l${limitNum}`;

  try {
    // 優先檢查 Redis 快取
    const cachedData = await redisClient.get(cacheKey);
    if (cachedData) {
      const parsed = JSON.parse(cachedData);
      const elapsed = (performance.now() - startTime).toFixed(2);
      return res.json({
        ...parsed,
        source: 'REDIS_CACHE',
        query_time_ms: Number(elapsed)
      });
    }

    // 組合動態 SQL 查詢條件
    const conditions = [];
    const params = [];

    if (season !== 'ALL') {
      params.push(season);
      conditions.push(`g.season = $${params.length}`);
    }

    if (opponent !== 'ALL') {
      params.push(opponent);
      conditions.push(`t.team_abbreviation = $${params.length}`);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    // 查詢符合條件的總筆數與生涯聚合統計
    const summaryQuery = `
      SELECT
        COUNT(*)::int AS total_games,
        COALESCE(ROUND(AVG(ps.pts), 1), 0) AS avg_pts,
        COALESCE(ROUND(AVG(ps.reb), 1), 0) AS avg_reb,
        COALESCE(ROUND(AVG(ps.ast), 1), 0) AS avg_ast,
        COALESCE(SUM(ps.fg3m), 0)::int AS total_3pm
      FROM games g
      JOIN player_game_stats ps ON g.game_id = ps.game_id
      LEFT JOIN teams t ON g.opponent_team_id = t.team_id
      ${whereClause}
    `;
    const summaryResult = await pool.query(summaryQuery, params);
    const summary = summaryResult.rows[0];

    // 查詢當前分頁比賽明細
    const dataParams = [...params, limitNum, offset];
    const dataQuery = `
      SELECT
        g.game_id,
        TO_CHAR(g.game_date, 'YYYY-MM-DD') AS game_date,
        g.season,
        g.matchup,
        g.wl,
        t.team_abbreviation AS opponent_abbr,
        t.team_name AS opponent_name,
        ps.min,
        ps.pts,
        ps.reb,
        ps.ast,
        ps.stl,
        ps.blk,
        ps.fgm,
        ps.fga,
        ps.fg3m,
        ps.fg3a,
        ps.ftm,
        ps.fta,
        ps.plus_minus
      FROM games g
      JOIN player_game_stats ps ON g.game_id = ps.game_id
      LEFT JOIN teams t ON g.opponent_team_id = t.team_id
      ${whereClause}
      ORDER BY g.game_date DESC
      LIMIT $${dataParams.length - 1} OFFSET $${dataParams.length}
    `;
    const dataResult = await pool.query(dataQuery, dataParams);

    const responsePayload = {
      games: dataResult.rows,
      summary,
      pagination: {
        page: pageNum,
        limit: limitNum,
        total: summary.total_games,
        totalPages: Math.ceil(summary.total_games / limitNum)
      }
    };

    // 寫入 Redis 快取（設定 10 分鐘過期）
    await redisClient.setEx(cacheKey, 600, JSON.stringify(responsePayload));

    const elapsed = (performance.now() - startTime).toFixed(2);
    res.json({
      ...responsePayload,
      source: 'POSTGRESQL_DB',
      query_time_ms: Number(elapsed)
    });
  } catch (err) {
    console.error('查詢比賽列表失敗:', err);
    res.status(500).json({ error: '資料庫查詢發生錯誤' });
  }
});

// 5. API：查詢單場投籃熱區座標（供半場投籃圖視覺化使用）
app.get('/api/shots/:gameId', async (req, res) => {
  const startTime = performance.now();
  const { gameId } = req.params;
  const cacheKey = `currystat:shots:${gameId}`;

  try {
    const cachedShots = await redisClient.get(cacheKey);
    if (cachedShots) {
      const elapsed = (performance.now() - startTime).toFixed(2);
      return res.json({
        shots: JSON.parse(cachedShots),
        source: 'REDIS_CACHE',
        query_time_ms: Number(elapsed)
      });
    }

    const shotsQuery = `
      SELECT
        shot_id,
        period,
        minutes_remaining,
        seconds_remaining,
        action_type,
        shot_type,
        shot_zone_basic,
        shot_zone_area,
        shot_distance,
        loc_x,
        loc_y,
        shot_made_flag
      FROM shot_chart_detail
      WHERE game_id = $1
      ORDER BY period ASC, minutes_remaining DESC, seconds_remaining DESC
    `;
    const result = await pool.query(shotsQuery, [gameId]);

    await redisClient.setEx(cacheKey, 3600, JSON.stringify(result.rows));

    const elapsed = (performance.now() - startTime).toFixed(2);
    res.json({
      shots: result.rows,
      source: 'POSTGRESQL_DB',
      query_time_ms: Number(elapsed)
    });
  } catch (err) {
    console.error(`查詢比賽 ${gameId} 投籃資料失敗:`, err);
    res.status(500).json({ error: '無法取得投籃熱區資料' });
  }
});

// 首頁路由
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

app.listen(PORT, () => {
  console.log(`🚀 CurryStat Analytics 伺服器已啟動於埠號 ${PORT}`);
});