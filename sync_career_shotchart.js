import pg from 'pg';
const { Pool } = pg;

const pool = new Pool({
  host: 'localhost',
  port: 5432,
  user: 'postgres',
  password: 'currypassword',
  database: 'currystat'
});

const STATS_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'Referer': 'https://www.nba.com/',
  'Origin': 'https://www.nba.com',
  'Accept': 'application/json, text/plain, */*',
  'x-nba-stats-origin': 'stats',
  'x-nba-stats-token': 'true'
};

const LEGACY_MAP = { NOH: 'NOP', NOK: 'NOP', NJN: 'BKN', SEA: 'OKC', VAN: 'MEM' };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// 依照官方指定賽季與類型 (Regular Season / Playoffs) 一次抓回整季所有真實投籃座標
async function fetchSeasonShots(season, seasonType) {
  const url = `https://stats.nba.com/stats/shotchartdetail?AheadBehind=&ClutchTime=&ContextFilter=&ContextMeasure=FGA&DateFrom=&DateTo=&EndPeriod=&EndRange=&GameID=&GameSegment=&LastNGames=0&LeagueID=00&Location=&Month=0&OpponentTeamID=0&Outcome=&Period=0&PlayerID=201939&PlayerPosition=&PointDiff=&Position=&RangeType=&RookieYear=&Season=${season}&SeasonSegment=&SeasonType=${encodeURIComponent(seasonType)}&StartPeriod=&StartRange=&TeamID=0&VsConference=&VsDivision=`;

  const res = await fetch(url, { headers: STATS_HEADERS });
  if (!res.ok) {
    console.warn(`⚠️ ${season} (${seasonType}) 請求失敗，HTTP ${res.status}`);
    return [];
  }

  const json = await res.json();
  const rs = json?.resultSets?.[0];
  if (!rs || !rs.headers || !rs.rowSet) return [];

  const idx = Object.fromEntries(rs.headers.map((h, i) => [h, i]));
  return rs.rowSet.map(row => ({
    gameDateRaw: String(row[idx.GAME_DATE]), // 格式: YYYYMMDD
    htm: row[idx.HTM],
    vtm: row[idx.VTM],
    // stats.nba.com 的 LOC_X 單位為 0.1 英尺 [-250, 250]；LOC_Y 以籃框中心(5.25ft)為原點
    locX: Number(row[idx.LOC_X]),
    locY: Number(row[idx.LOC_Y]),
    shotZone: row[idx.SHOT_ZONE_BASIC] || 'Mid-Range',
    shotDistance: Number(row[idx.SHOT_DISTANCE] || 0),
    isMade: Number(row[idx.SHOT_MADE_FLAG]) === 1,
    period: Number(row[idx.PERIOD] || 1)
  }));
}

async function run() {
  const client = await pool.connect();
  try {
    // 1. 讀取資料庫中全部比賽建立查詢索引 (日期_對手代碼 -> game_id)
    const gamesRes = await client.query(`
      SELECT g.game_id, TO_CHAR(g.game_date, 'YYYY-MM-DD') AS g_date, g.season, t.team_code
      FROM Games g
      JOIN Teams t ON g.opponent_team_id = t.team_id
    `);
    const gameLookup = new Map();
    for (const row of gamesRes.rows) {
      gameLookup.set(`${row.g_date}_${row.team_code}`, row.game_id);
    }
    console.log(`資料庫共有 ${gamesRes.rows.length} 場比賽紀錄。`);

    // 2. 取得資料庫內所有歷史賽季清單 (排除已用 liveData 同步的 2026-27，或一併校準)
    const seasons = [...new Set(gamesRes.rows.map(r => r.season))]
      .filter(s => s && s !== '2026-27')
      .sort()
      .reverse(); // 從 2025-26 往回抓到 2009-10

    let totalUpdatedGames = 0;
    let totalInsertedShots = 0;

    for (const season of seasons) {
      console.log(`\n正在抓取 ${season} 賽季官方真實投籃座標 (例行賽＋季後賽)...`);
      const regShots = await fetchSeasonShots(season, 'Regular Season');
      await sleep(800);
      const poShots = await fetchSeasonShots(season, 'Playoffs');
      await sleep(800);

      const allSeasonShots = [...regShots, ...poShots];
      if (allSeasonShots.length === 0) {
        console.log(`   ${season} 無回傳資料，略過。`);
        continue;
      }

      // 依場次分組
      const byGame = new Map();
      for (const s of allSeasonShots) {
        const y = s.gameDateRaw.slice(0, 4);
        const m = s.gameDateRaw.slice(4, 6);
        const d = s.gameDateRaw.slice(6, 8);
        const dateStr = `${y}-${m}-${d}`;

        const oppRaw = s.htm === 'GSW' ? s.vtm : s.htm;
        const oppCode = LEGACY_MAP[oppRaw] || oppRaw;

        const dObj = new Date(dateStr);
        const prevDate = new Date(dObj.getTime() - 86400000).toISOString().slice(0, 10);
        const nextDate = new Date(dObj.getTime() + 86400000).toISOString().slice(0, 10);

        const dbGameId = gameLookup.get(`${dateStr}_${oppCode}`)
          || gameLookup.get(`${prevDate}_${oppCode}`)
          || gameLookup.get(`${nextDate}_${oppCode}`);

        if (!dbGameId) continue;

        // 座標轉換：stats.nba.com 方向與本專案相反，需取負號對齊，Y 加上籃框距底線 5.25 英尺
        const cx = Math.max(-25.00, Math.min(25.00, Number((-s.locX / 10).toFixed(2))));
        const cy = Math.max(0.00, Math.min(47.00, Number(((s.locY / 10) + 5.25).toFixed(2))));

        if (!byGame.has(dbGameId)) byGame.set(dbGameId, []);
        byGame.get(dbGameId).push([cx, cy, s.shotZone, s.shotDistance, s.isMade, Math.max(1, s.period)]);
      }

      // 寫入 PostgreSQL 覆蓋該賽季的模擬點位
      for (const [dbGameId, shots] of byGame.entries()) {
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
        totalUpdatedGames++;
        totalInsertedShots += shots.length;
      }

      console.log(`✅ ${season} 完成：更新 ${byGame.size} 場比賽（共 ${allSeasonShots.length} 顆官方真實出手座標）`);
    }

    console.log(`\n全部歷史賽季同步完成！累計更新 ${totalUpdatedGames} 場比賽、寫入 ${totalInsertedShots} 顆官方真實座標。`);
  } finally {
    client.release();
    await pool.end();
  }
}

run().catch(console.error);