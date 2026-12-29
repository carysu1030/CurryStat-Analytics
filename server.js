import express from 'express';
import crypto from 'crypto';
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

app.set('trust proxy', 1); // Render 反向代理下讓 Secure Cookie 正常運作
app.use(express.json());
app.use(express.static(__dirname));

const JWT_SECRET = process.env.JWT_SECRET || 'curry_stat_jwt_secret_s11359044';
const REFRESH_TOKEN_SECRET = process.env.REFRESH_TOKEN_SECRET || JWT_SECRET;
const ACCESS_TOKEN_TTL = process.env.ACCESS_TOKEN_TTL || '15m'; // 15~30 分鐘
const REFRESH_COOKIE_NAME = 'curry_refresh_token';
const REFRESH_TTL_SEC = 7 * 24 * 60 * 60; // 7 天

const EMAIL_MAX_LEN = 255;
const RFC5322_EMAIL_REGEX =
  /^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)+$/;
const PASSWORD_REGEX =
  /^(?=.*[A-Za-z])(?=.*\d)(?=.*[^A-Za-z0-9]).{8,32}$/;
const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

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
// 輔助函式：Cookie、Token 簽發與註冊驗證
// ==========================================
function parseCookies(req) {
  const header = req.headers.cookie || '';
  return header.split(';').reduce((acc, part) => {
    const idx = part.indexOf('=');
    if (idx === -1) return acc;
    const key = part.slice(0, idx).trim();
    const val = decodeURIComponent(part.slice(idx + 1).trim());
    acc[key] = val;
    return acc;
  }, {});
}

function setRefreshCookie(res, token) {
  const isProd = process.env.NODE_ENV === 'production' || Boolean(process.env.RENDER);
  res.cookie(REFRESH_COOKIE_NAME, token, {
    httpOnly: true,
    secure: isProd,
    sameSite: isProd ? 'none' : 'lax',
    path: '/api/auth',
    maxAge: REFRESH_TTL_SEC * 1000
  });
}

function clearRefreshCookie(res) {
  const isProd = process.env.NODE_ENV === 'production' || Boolean(process.env.RENDER);
  res.clearCookie(REFRESH_COOKIE_NAME, {
    httpOnly: true,
    secure: isProd,
    sameSite: isProd ? 'none' : 'lax',
    path: '/api/auth'
  });
}

function signAccessToken(user) {
  return jwt.sign(
    {
      user_id: user.user_id,
      username: user.username,
      role: user.role,
      type: 'access'
    },
    JWT_SECRET,
    { expiresIn: ACCESS_TOKEN_TTL }
  );
}

function signRefreshToken(user) {
  const jti = crypto.randomUUID();
  return jwt.sign(
    {
      user_id: user.user_id,
      role: user.role,
      jti,
      type: 'refresh'
    },
    REFRESH_TOKEN_SECRET,
    { expiresIn: REFRESH_TTL_SEC }
  );
}

function validateRegisterInput({ email, password, username }) {
  const errors = [];
  const normalizedEmail = typeof email === 'string' ? email.trim().toLowerCase() : '';
  const normalizedUsername = typeof username === 'string' ? username.trim() : '';
  const rawPassword = typeof password === 'string' ? password : '';

  if (
    !normalizedEmail ||
    normalizedEmail.length > EMAIL_MAX_LEN ||
    !RFC5322_EMAIL_REGEX.test(normalizedEmail)
  ) {
    errors.push('email 須符合 RFC 5322 格式且長度 <= 255');
  }

  if (!PASSWORD_REGEX.test(rawPassword)) {
    errors.push('password 須為 8~32 字元，且包含英數字與特殊符號');
  }

  if (normalizedUsername.length < 3 || normalizedUsername.length > 50) {
    errors.push('username 長度須為 3~50 字元');
  }

  return {
    valid: errors.length === 0,
    errors,
    email: normalizedEmail,
    password: rawPassword,
    username: normalizedUsername
  };
}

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
    if (err) return res.status(401).json({ error: 'Token 無效或已過期' });
    req.user = user;
    req.token = token;
    next();
  });
}

// ==========================================
// API 路由 1：分析師註冊、登入、換發與登出
// ==========================================
app.post('/api/auth/register', async (req, res) => {
  const check = validateRegisterInput(req.body || {});
  if (!check.valid) {
    return res.status(400).json({
      error: '輸入資料格式不合法',
      details: check.errors
    });
  }

  try {
    const existing = await pool.query(
      'SELECT user_id FROM Users WHERE LOWER(email) = $1 LIMIT 1',
      [check.email]
    );
    if (existing.rowCount > 0) {
      return res.status(409).json({ error: '此 email 已被註冊' });
    }

    const passwordHash = await bcrypt.hash(check.password, 10);

    const inserted = await pool.query(
      `INSERT INTO Users (username, email, password_hash, role, status)
       VALUES ($1, $2, $3, 'ANALYST', 'ACTIVE')
       RETURNING user_id, username, email, role, status`,
      [check.username, check.email, passwordHash]
    );

    const user = inserted.rows[0];
    return res.status(201).json({
      user_id: user.user_id,
      message: `歡迎加入 CurryStat Analytics，${user.username}！`,
      user: {
        user_id: user.user_id,
        username: user.username,
        role: user.role,
        status: user.status
      }
    });
  } catch (err) {
    if (err?.code === '23505') {
      return res.status(409).json({ error: '此 email 已被註冊' });
    }
    console.error('Register error:', err);
    return res.status(500).json({ error: err.message });
  }
});

app.post('/api/auth/login', async (req, res) => {
  try {
    const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    const password = typeof req.body?.password === 'string' ? req.body.password : '';

    if (!email || !password) {
      return res.status(401).json({ error: '帳號或密碼錯誤' });
    }

    const result = await pool.query(
      'SELECT * FROM Users WHERE LOWER(email) = $1 LIMIT 1',
      [email]
    );
    const user = result.rows[0];
    if (!user) return res.status(401).json({ error: '帳號或密碼錯誤' });

    const valid = await bcrypt.compare(password, user.password_hash);
    if (!valid) {
      return res.status(401).json({ error: '帳號或密碼錯誤' });
    }

    if (user.status === 'DISABLED') {
      return res.status(403).json({ error: '此帳號已被停權（DISABLED）' });
    }

    const accessToken = signAccessToken(user);
    const refreshToken = signRefreshToken(user);
    setRefreshCookie(res, refreshToken);

    res.status(200).json({
      access_token: accessToken,
      token_type: 'Bearer',
      user: { user_id: user.user_id, username: user.username, role: user.role }
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/auth/refresh', async (req, res) => {
  const cookies = parseCookies(req);
  const refreshToken = cookies[REFRESH_COOKIE_NAME];

  if (!refreshToken) {
    return res.status(401).json({ error: '缺少 Refresh Token' });
  }

  try {
    const payload = jwt.verify(refreshToken, REFRESH_TOKEN_SECRET);
    if (payload.type !== 'refresh' || !payload.jti) {
      return res.status(401).json({ error: '無效的 Refresh Token' });
    }

    const revoked = await redisClient.get(`blacklist:refresh:${payload.jti}`);
    if (revoked) {
      return res.status(401).json({ error: 'Refresh Token 已失效' });
    }

    const remainingSec = Math.max(1, (payload.exp || 0) - Math.floor(Date.now() / 1000));
    await redisClient.set(`blacklist:refresh:${payload.jti}`, '1', { EX: remainingSec });

    const result = await pool.query(
      'SELECT user_id, username, role, status FROM Users WHERE user_id = $1 LIMIT 1',
      [payload.user_id]
    );
    const user = result.rows[0];
    if (!user) return res.status(401).json({ error: '使用者不存在' });
    if (user.status === 'DISABLED') {
      return res.status(403).json({ error: '此帳號已被停權（DISABLED）' });
    }

    const nextAccessToken = signAccessToken(user);
    const nextRefreshToken = signRefreshToken(user);
    setRefreshCookie(res, nextRefreshToken);

    return res.status(200).json({
      access_token: nextAccessToken,
      token_type: 'Bearer',
      user: { user_id: user.user_id, username: user.username, role: user.role }
    });
  } catch {
    clearRefreshCookie(res);
    return res.status(401).json({ error: 'Refresh Token 已過期或無效' });
  }
});

app.post('/api/auth/logout', authenticateToken, async (req, res) => {
  const decoded = jwt.decode(req.token);
  const ttl = decoded?.exp ? Math.max(1, decoded.exp - Math.floor(Date.now() / 1000)) : 900;
  await redisClient.set(`blacklist:${req.token}`, '1', { EX: ttl });

  const cookies = parseCookies(req);
  const refreshToken = cookies[REFRESH_COOKIE_NAME];
  if (refreshToken) {
    try {
      const decodedRefresh = jwt.decode(refreshToken);
      if (decodedRefresh?.jti) {
        const rTtl = decodedRefresh?.exp
          ? Math.max(1, decodedRefresh.exp - Math.floor(Date.now() / 1000))
          : REFRESH_TTL_SEC;
        await redisClient.set(`blacklist:refresh:${decodedRefresh.jti}`, '1', { EX: rTtl });
      }
    } catch {
      // 忽略解碼失敗
    }
  }

  clearRefreshCookie(res);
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

    const countRes = await pool.query(
      `SELECT COUNT(*)::int AS total FROM Games g ${whereClause}`,
      filterParams
    );
    const totalCount = countRes.rows[0].total;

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
// API 路由 4：比賽收藏書籤（新增/查詢/刪除，受 JWT 保護）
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

app.get('/api/bookmarks', authenticateToken, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT b.bookmark_id, b.game_id, b.notes, b.created_at,
              g.game_date, g.season, g.is_home, g.is_win,
              g.points, g.three_pointers_made, g.three_pointers_attempted,
              t.team_code, t.team_name AS opponent_name
       FROM Bookmarks b
       JOIN Games g ON b.game_id = g.game_id
       JOIN Teams t ON g.opponent_team_id = t.team_id
       WHERE b.user_id = $1
       ORDER BY b.created_at DESC`,
      [req.user.user_id]
    );
    res.json({ data: result.rows });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/bookmarks/:gameId', authenticateToken, async (req, res) => {
  try {
    const { gameId } = req.params;
    const deleted = await pool.query(
      `DELETE FROM Bookmarks
       WHERE user_id = $1 AND game_id = $2
       RETURNING bookmark_id, game_id`,
      [req.user.user_id, gameId]
    );
    if (deleted.rowCount === 0) {
      return res.status(404).json({ error: '找不到該筆收藏' });
    }
    res.json({ message: '已取消收藏', deleted: deleted.rows[0] });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ==========================================
// API 路由 5：管理員新增/修正比賽與投籃點位 (符合 3.4 規格，不動原排程)
// ==========================================
app.post('/api/admin/games', authenticateToken, async (req, res) => {
  if (req.user?.role !== 'ADMIN') {
    return res.status(403).json({ error: '僅限管理員（ADMIN）執行此操作' });
  }

  const {
    opponent_team_id,
    game_date,
    season = '2026-27',
    is_home = true,
    is_win = false,
    points = 0,
    three_pointers_made = 0,
    three_pointers_attempted = 0,
    shots = []
  } = req.body || {};

  if (!opponent_team_id || !UUID_REGEX.test(String(opponent_team_id))) {
    return res.status(400).json({ error: 'opponent_team_id 須為合法 UUID' });
  }
  if (!game_date || !/^\d{4}-\d{2}-\d{2}$/.test(String(game_date))) {
    return res.status(400).json({ error: 'game_date 須為 YYYY-MM-DD 格式' });
  }
  if (!Array.isArray(shots)) {
    return res.status(400).json({ error: 'shots 須為陣列' });
  }

  // 1. 驗證投籃座標是否符合球場幾何範圍
  for (let i = 0; i < shots.length; i++) {
    const s = shots[i] || {};
    const cx = Number(s.coord_x);
    const cy = Number(s.coord_y);
    if (
      Number.isNaN(cx) ||
      Number.isNaN(cy) ||
      cx < -25 ||
      cx > 25 ||
      cy < 0 ||
      cy > 47
    ) {
      return res.status(400).json({
        error: `第 ${i + 1} 筆投籃座標超出球場幾何範圍（coord_x: -25~25, coord_y: 0~47）`
      });
    }
  }

  const client = await pool.connect();
  try {
    // 2. 於資料庫 Transaction 內寫入 Games 與 Shot_Logs
    await client.query('BEGIN');

    const gameInsert = await client.query(
      `INSERT INTO Games (
         opponent_team_id, game_date, season, is_home, is_win,
         points, three_pointers_made, three_pointers_attempted
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       RETURNING game_id, season, game_date`,
      [
        opponent_team_id,
        game_date,
        String(season).trim(),
        Boolean(is_home),
        Boolean(is_win),
        Number(points) || 0,
        Number(three_pointers_made) || 0,
        Number(three_pointers_attempted) || 0
      ]
    );

    const gameId = gameInsert.rows[0].game_id;
    const normalizedSeason = gameInsert.rows[0].season;

    if (shots.length > 0) {
      const vals = [];
      const placeholders = shots
        .map((s, idx) => {
          const base = idx * 7;
          vals.push(
            gameId,
            Number(s.coord_x),
            Number(s.coord_y),
            String(s.shot_zone || 'Unknown'),
            Number(s.shot_distance) || 0,
            Boolean(s.is_made),
            Math.max(1, Number(s.period) || 1)
          );
          return `($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}, $${base + 6}, $${base + 7})`;
        })
        .join(', ');

      await client.query(
        `INSERT INTO Shot_Logs (
           game_id, coord_x, coord_y, shot_zone, shot_distance, is_made, period
         ) VALUES ${placeholders}`,
        vals
      );
    }

    await client.query('COMMIT');

    // 3. 快取失效策略（對齊規格前綴 + 既有 games:* 快取）
    const seasonKeys = await redisClient.keys(`cache:games:season:${normalizedSeason}:*`);
    const gameKeys = await redisClient.keys('games:*');
    const keysToDelete = [...new Set([...seasonKeys, ...gameKeys])];
    if (keysToDelete.length > 0) {
      await redisClient.del(keysToDelete);
    }

    return res.status(201).json({
      message: '比賽與投籃點位已同步寫入',
      game_id: gameId,
      shots_inserted: shots.length,
      invalidated_cache_keys: keysToDelete.length
    });
  } catch (err) {
    await client.query('ROLLBACK');
    return res.status(500).json({ error: err.message });
  } finally {
    client.release();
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