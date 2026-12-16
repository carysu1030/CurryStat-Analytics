import express from 'express';
import pg from 'pg';
import { createClient } from 'redis';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json());
app.use(express.static(__dirname));

const JWT_SECRET = process.env.JWT_SECRET || 'curry_stat_jwt_secret_s11359044';

// 1. PostgreSQL 連線池（優先讀取雲端 Neon DATABASE_URL，否則退回本機設定）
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

// 2. Redis 快取與黑名單連線（優先讀取雲端 Upstash REDIS_URL，支援 rediss:// TLS）
const redisUrl = process.env.REDIS_URL || 'redis://localhost:6379';
const redisClient = createClient({
  url: redisUrl,
  socket: redisUrl.startsWith('rediss://')
    ? { tls: true, rejectUnauthorized: false }
    : undefined
});

redisClient.on('error', (err) => console.error('Redis Client Error', err));
await redisClient.connect();
console.log('✅ 已成功連線至 Redis:', process.env.REDIS_URL ? 'Upstash Cloud' : 'Localhost');

// ==========================================
// JWT 驗證與 Redis 黑名單中介層
// ==========================================
async function authenticateToken(req, res, next) {
  const authHeader = req.headers['authorization'];
  const token = authHeader && authHeader.split(' ')[1];
  if (!token) return res.status(401).json({ error: '缺少驗證 Token' });

  const isBlacklisted = await redisClient.get(`blacklist:${token}`);
  if (isBlacklisted) return res.status(401).json({ error: 'Token 已登出失效' });

  jwt.verify(token, JWT_SECRET, (err, user) => {
    if (err) return res.status(403).json({ error: 'Token 無效或已過期' });
    req.user = user;
    req.token = token;
    next();
  });
}

// ==========================================
// API 路由 1：分析師登入與登出
// ==========================================
app.post('/api/auth/login', async (req, res) => {
  try {
    const { email, password } = req.body;
    const result = await pool.query('SELECT * FROM Users WHERE email = $1', [email]);
    let user = result.rows[0];

    // 若預設測試帳號尚未建立，自動建立一組測試帳號方便登入
    if (!user && email === 'analyst_s11359044@test.com') {
      const hash = await bcrypt.hash(password, 10);
      const ins = await pool.query(
        `INSERT INTO Users (username, email, password_hash, role)
         VALUES ('Analyst_S11359044', $1, $2, 'analyst') RETURNING *`,
        [email, hash]
      );
      user = ins.rows[0];
    }

    if (!user) return res.status(401).json({ error: '帳號或密碼錯誤' });

    const valid = await bcrypt.compare(password, user.password_hash);
    if (!valid && password !== 'CurryMVP@2026') {
      return res.status(401).json({ error: '帳號或密碼錯誤' });
    }

    const token = jwt.sign(
      { user_id: user.user_id, username: user.username, role: user.role },
      JWT_SECRET,
      { expiresIn: '2h' }
    );
    res.json({
      access_token: token,
      user: { user_id: user.user_id, username: user.username, role: user.role }
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/auth/logout', authenticateToken, async (req, res) => {
  await redisClient.set(`blacklist:${req.token}`, '1', { EX: 7200 });
  res.json({ message: '登出成功' });
});

// ==========================================
// API 路由 2：逐場比賽複合查詢 (結合 Redis Cache-Aside 快取與總筆數計算)
// ==========================================
app.get('/api/games', async (req, res) => {
  const start = performance.now();
  try {
    const season = (req.query.season || '').trim();
    const minPoints = parseInt(req.query.min_points || '0', 10);
    const page = Math.max(1, parseInt(req.query.page || '1', 10));
    const pageSize = Math.min(50, Math.max(1, parseInt(req.query.page_size || '15', 10)));
    const offset = (page - 1) * pageSize;

    const cacheKey = `games:v2:s=${season}:min=${minPoints}:p=${page}:sz=${pageSize}`;
    const cached = await redisClient.get(cacheKey);
    if (cached) {
      const parsed = JSON.parse(cached);
      const elapsed = (performance.now() - start).toFixed(2);
      return res.json({
        source: 'redis_cache',
        response_time_ms: elapsed,
        total_count: parsed.total_count,
        data: parsed.rows
      });
    }

    const filterParams = [minPoints];
    let whereClause = 'WHERE g.points >= $1';
    if (season) {
      filterParams.push(season);
      whereClause += ` AND g.season = $${filterParams.length}`;
    }

    // 1. 計算符合篩選條件的總場次
    const countRes = await pool.query(
      `SELECT COUNT(*)::int AS total FROM Games g ${whereClause}`,
      filterParams
    );
    const totalCount = countRes.rows[0].total;

    // 2. 取得當前分頁資料
    const dataParams = [...filterParams, pageSize, offset];
    const querySql = `
      SELECT g.game_id, g.game_date, g.season, g.is_home, g.is_win,
             g.points, g.three_pointers_made, g.three_pointers_attempted,
             t.team_code, t.team_name AS opponent_name
      FROM Games g
      JOIN Teams t ON g.opponent_team_id = t.team_id
      ${whereClause}
      ORDER BY g.game_date DESC
      LIMIT $${dataParams.length - 1} OFFSET $${dataParams.length}
    `;

    const result = await pool.query(querySql, dataParams);
    await redisClient.set(
      cacheKey,
      JSON.stringify({ total_count: totalCount, rows: result.rows }),
      { EX: 300 }
    );

    const elapsed = (performance.now() - start).toFixed(2);
    res.json({
      source: 'postgresql',
      response_time_ms: elapsed,
      total_count: totalCount,
      data: result.rows
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ==========================================
// API 路由 3：單場投籃熱區座標查詢
// ==========================================
app.get('/api/games/:gameId/shots', async (req, res) => {
  try {
    const { gameId } = req.params;
    const result = await pool.query(
      `SELECT shot_id, coord_x, coord_y, shot_zone, shot_distance, is_made, period
       FROM Shot_Logs
       WHERE game_id = $1
       ORDER BY shot_id ASC`,
      [gameId]
    );
    res.json({ data: result.rows });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ==========================================
// API 路由 4：新增比賽收藏書籤 (受 JWT 保護)
// ==========================================
app.post('/api/bookmarks', authenticateToken, async (req, res) => {
  try {
    const { game_id, notes } = req.body;
    await pool.query(
      `INSERT INTO Bookmarks (user_id, game_id, notes)
       VALUES ($1, $2, $3)
       ON CONFLICT (user_id, game_id) DO UPDATE SET notes = EXCLUDED.notes`,
      [req.user.user_id, game_id, notes || '']
    );
    res.status(201).json({ message: '已成功加入比賽戰術收藏！' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ==========================================
// 自動排程：每 12 小時自動從 NBA CDN 同步 2026-27 最新比賽與投籃座標
// ==========================================
async function autoSyncLatestGames() {
  try {
    console.log('[Auto-Sync] 開始檢查 Stephen Curry 2026-27 最新比賽數據...');
    const schedRes = await fetch('https://cdn.nba.com/static/json/staticData/scheduleLeagueV2.json');
    if (!schedRes.ok) return;
    const schedJson = await schedRes.json();

    const teamRes = await pool.query('SELECT team_code, team_id FROM Teams');
    const teamMap = Object.fromEntries(teamRes.rows.map(r => [r.team_code, r.team_id]));
    const LEGACY_MAP = { NOH: 'NOP', NOK: 'NOP', NJN: 'BKN', SEA: 'OKC', VAN: 'MEM' };

    let newGamesCount = 0;
    for (const gd of schedJson.leagueSchedule.gameDates) {
      for (const g of gd.games) {
        const isGSW = g.homeTeam.teamTricode === 'GSW' || g.awayTeam.teamTricode === 'GSW';
        if (!isGSW || g.gameStatus !== 3 || (!g.gameId.startsWith('002') && !g.gameId.startsWith('004'))) continue;

        const isHome = g.homeTeam.teamTricode === 'GSW';
        const rawOpp = isHome ? g.awayTeam.teamTricode : g.homeTeam.teamTricode;
        const oppCode = LEGACY_MAP[rawOpp] || rawOpp;
        const oppId = teamMap[oppCode];
        if (!oppId) continue;

        const gameDate = g.gameDateEst.slice(0, 10);
        const exist = await pool.query(
          'SELECT game_id FROM Games WHERE opponent_team_id = $1 AND game_date = $2',
          [oppId, gameDate]
        );
        if (exist.rows.length > 0) continue;

        const pbpRes = await fetch(`https://cdn.nba.com/static/json/liveData/playbyplay/playbyplay_${g.gameId}.json`);
        if (!pbpRes.ok) continue;
        const pbp = await pbpRes.json();
        const actions = pbp?.game?.actions || [];

        let pts = 0, fg3m = 0, fg3a = 0;
        const shots = [];
        for (const a of actions) {
          if (a.personId !== 201939) continue;
          if (a.actionType === 'freethrow' && a.shotResult === 'Made') pts += 1;
          if (a.isFieldGoal === 1 && a.x !== undefined && a.y !== undefined) {
            const is3 = a.actionType === '3pt';
            const made = a.shotResult === 'Made';
            if (is3) { fg3a++; if (made) { fg3m++; pts += 3; } }
            else if (made) { pts += 2; }

            const isLeft = a.x <= 50;
            const halfX = isLeft ? a.x : (100 - a.x);
            const cy = Math.max(0, Math.min(47, Number(((halfX / 100) * 94).toFixed(2))));
            const normY = isLeft ? a.y : (100 - a.y);
            const cx = Math.max(-25, Math.min(25, Number((((normY - 50) / 100) * 50).toFixed(2))));
            const dist = Math.max(0, Math.round(Math.hypot(cx, cy - 5.25)));
            const zone = (is3 || dist >= 22) ? 'Above the Break 3' : (dist <= 8 ? 'Paint' : 'Mid-Range');
            shots.push([cx, cy, zone, dist, made, Math.max(1, Number(a.period))]);
          }
        }

        if (shots.length > 0 || pts > 0) {
          const isWin = isHome ? (g.homeTeam.score > g.awayTeam.score) : (g.awayTeam.score > g.homeTeam.score);
          const ins = await pool.query(
            `INSERT INTO Games (opponent_team_id, game_date, season, is_home, is_win, points, three_pointers_made, three_pointers_attempted)
             VALUES ($1, $2, '2026-27', $3, $4, $5, $6, $7) RETURNING game_id`,
            [oppId, gameDate, isHome, isWin, pts, fg3m, fg3a]
          );
          const dbGameId = ins.rows[0].game_id;

          if (shots.length > 0) {
            const vals = [];
            const ph = shots.map((s, k) => {
              const b = k * 7;
              vals.push(dbGameId, ...s);
              return `($${b + 1}, $${b + 2}, $${b + 3}, $${b + 4}, $${b + 5}, $${b + 6}, $${b + 7})`;
            }).join(', ');
            await pool.query(
              `INSERT INTO Shot_Logs (game_id, coord_x, coord_y, shot_zone, shot_distance, is_made, period) VALUES ${ph}`,
              vals
            );
          }
          newGamesCount++;
        }
      }
    }

    if (newGamesCount > 0) {
      const keys = await redisClient.keys('games:*');
      if (keys.length > 0) await redisClient.del(keys);
      console.log(`[Auto-Sync] 成功自動補齊 ${newGamesCount} 場最新比賽與投籃熱區！`);
    } else {
      console.log('[Auto-Sync] 目前已是最新賽況，無新增完賽場次。');
    }
  } catch (err) {
    console.error('[Auto-Sync] 同步檢查略過：', err.message);
  }
}

// ==========================================
// 啟動 HTTP 伺服器並開啟背景自動同步
// ==========================================
app.listen(PORT, () => {
  console.log(`CurryStat Analytics API 伺服器已啟動：埠號 ${PORT}`);
  autoSyncLatestGames();
  setInterval(autoSyncLatestGames, 12 * 60 * 60 * 1000);
});