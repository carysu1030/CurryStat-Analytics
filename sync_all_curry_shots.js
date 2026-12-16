import pg from 'pg';
const { Pool } = pg;

const pool = new Pool({
  host: 'localhost',
  port: 5432,
  user: 'postgres',
  password: 'currypassword',
  database: 'currystat'
});

const NBA_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'Referer': 'https://www.nba.com/',
  'Origin': 'https://www.nba.com',
  'Accept': 'application/json'
};

const LEGACY_MAP = { NOH: 'NOP', NOK: 'NOP', NJN: 'BKN', SEA: 'OKC', VAN: 'MEM' };

async function run() {
  const client = await pool.connect();
  try {
    // 1. 讀取資料庫 2026-27 賽季所有比賽
    const gamesRes = await client.query(`
      SELECT g.game_id, TO_CHAR(g.game_date, 'YYYY-MM-DD') AS g_date, t.team_code
      FROM Games g
      JOIN Teams t ON g.opponent_team_id = t.team_id
      WHERE g.season = '2026-27'
    `);
    console.log(`資料庫中 2026-27 賽季共有 ${gamesRes.rows.length} 場比賽：`, gamesRes.rows.slice(0, 5));

    const gameLookup = new Map();
    for (const row of gamesRes.rows) {
      gameLookup.set(`${row.g_date}_${row.team_code}`, row.game_id);
    }

    // 2. 抓取 NBA 官方賽程表
    const schedRes = await fetch('https://cdn.nba.com/static/json/staticData/scheduleLeagueV2.json', {
      headers: NBA_HEADERS
    });
    console.log('賽程表 API 回應狀態：', schedRes.status);
    if (!schedRes.ok) return;

    const schedJson = await schedRes.json();
    let gswFinishedCount = 0;
    let updatedCount = 0;

    for (const gd of schedJson.leagueSchedule.gameDates) {
      for (const g of gd.games) {
        const isGSW = g.homeTeam.teamTricode === 'GSW' || g.awayTeam.teamTricode === 'GSW';
        if (!isGSW || g.gameStatus !== 3 || !g.gameId.startsWith('002')) continue;
        gswFinishedCount++;

        const pbpUrl = `https://cdn.nba.com/static/json/liveData/playbyplay/playbyplay_${g.gameId}.json`;
        const pbpRes = await fetch(pbpUrl, { headers: NBA_HEADERS });
        if (!pbpRes.ok) {
          console.log(`略過 ${g.gameId}，HTTP 狀態：${pbpRes.status}`);
          continue;
        }

        const pbp = await pbpRes.json();
        const actions = pbp?.game?.actions || [];

        const rawOpp = g.homeTeam.teamTricode === 'GSW' ? g.awayTeam.teamTricode : g.homeTeam.teamTricode;
        const oppCode = LEGACY_MAP[rawOpp] || rawOpp;
        const rawDate = g.gameDateEst.slice(0, 10);

        const dObj = new Date(rawDate);
        const prevDate = new Date(dObj.getTime() - 86400000).toISOString().slice(0, 10);
        const nextDate = new Date(dObj.getTime() + 86400000).toISOString().slice(0, 10);

        const dbGameId = gameLookup.get(`${rawDate}_${oppCode}`)
          || gameLookup.get(`${prevDate}_${oppCode}`)
          || gameLookup.get(`${nextDate}_${oppCode}`);

        if (!dbGameId) {
          console.log(`找不到對應資料庫場次：${rawDate} vs ${oppCode} (gameId: ${g.gameId})`);
          continue;
        }

        const shots = [];
        for (const a of actions) {
          if (a.personId === 201939 && a.isFieldGoal === 1 && a.x !== undefined && a.y !== undefined) {
            const isLeft = a.x <= 50;
            const halfX = isLeft ? a.x : (100 - a.x);
            const cy = Math.max(0, Math.min(47, Number(((halfX / 100) * 94).toFixed(2))));
            const normY = isLeft ? a.y : (100 - a.y);
            const cx = Math.max(-25, Math.min(25, Number((((normY - 50) / 100) * 50).toFixed(2))));
            const dist = Math.max(0, Math.round(Math.hypot(cx, cy - 5.25)));
            const zone = (a.actionType === '3pt' || dist >= 22) ? 'Above the Break 3' : (dist <= 8 ? 'Paint' : 'Mid-Range');
            shots.push([cx, cy, zone, dist, a.shotResult === 'Made', Math.max(1, Number(a.period))]);
          }
        }

        if (shots.length > 0) {
          await client.query('DELETE FROM Shot_Logs WHERE game_id = $1', [dbGameId]);
          const vals = [];
          const ph = shots.map((s, k) => {
            const b = k * 7;
            vals.push(dbGameId, ...s);
            return `($${b + 1}, $${b + 2}, $${b + 3}, $${b + 4}, $${b + 5}, $${b + 6}, $${b + 7})`;
          }).join(', ');
          await client.query(
            `INSERT INTO Shot_Logs (game_id, coord_x, coord_y, shot_zone, shot_distance, is_made, period) VALUES ${ph}`,
            vals
          );
          updatedCount++;
          console.log(`✅ 成功更新 ${rawDate} vs ${oppCode}（寫入 ${shots.length} 顆真實投籃座標）`);
        }
      }
    }

    console.log(`\n掃描完畢：官方賽程共找到 ${gswFinishedCount} 場已完賽勇士例行賽，成功寫入 ${updatedCount} 場！`);
  } finally {
    client.release();
    await pool.end();
  }
}

run().catch(console.error);