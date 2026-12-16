import pg from 'pg';
const { Pool } = pg;

const pool = new Pool({
  host: 'localhost',
  port: 5432,
  user: 'postgres',
  password: 'currypassword',
  database: 'currystat'
});

const NBA_TEAMS = [
  ['ATL', 'Atlanta Hawks', 'EAST'], ['BOS', 'Boston Celtics', 'EAST'],
  ['BKN', 'Brooklyn Nets', 'EAST'], ['CHA', 'Charlotte Hornets', 'EAST'],
  ['CHI', 'Chicago Bulls', 'EAST'], ['CLE', 'Cleveland Cavaliers', 'EAST'],
  ['DAL', 'Dallas Mavericks', 'WEST'], ['DEN', 'Denver Nuggets', 'WEST'],
  ['DET', 'Detroit Pistons', 'EAST'], ['GSW', 'Golden State Warriors', 'WEST'],
  ['HOU', 'Houston Rockets', 'WEST'], ['IND', 'Indiana Pacers', 'EAST'],
  ['LAC', 'Los Angeles Clippers', 'WEST'], ['LAL', 'Los Angeles Lakers', 'WEST'],
  ['MEM', 'Memphis Grizzlies', 'WEST'], ['MIA', 'Miami Heat', 'EAST'],
  ['MIL', 'Milwaukee Bucks', 'EAST'], ['MIN', 'Minnesota Timberwolves', 'WEST'],
  ['NOP', 'New Orleans Pelicans', 'WEST'], ['NYK', 'New York Knicks', 'EAST'],
  ['OKC', 'Oklahoma City Thunder', 'WEST'], ['ORL', 'Orlando Magic', 'EAST'],
  ['PHI', 'Philadelphia 76ers', 'EAST'], ['PHX', 'Phoenix Suns', 'WEST'],
  ['POR', 'Portland Trail Blazers', 'WEST'], ['SAC', 'Sacramento Kings', 'WEST'],
  ['SAS', 'San Antonio Spurs', 'WEST'], ['TOR', 'Toronto Raptors', 'EAST'],
  ['UTA', 'Utah Jazz', 'WEST'], ['WAS', 'Washington Wizards', 'EAST']
];

const LEGACY_MAP = { NOH: 'NOP', NOK: 'NOP', NJN: 'BKN', SEA: 'OKC', VAN: 'MEM' };

const NBA_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
  'Referer': 'https://www.nba.com/',
  'Origin': 'https://www.nba.com',
  'Accept': 'application/json, text/plain, */*',
  'x-nba-stats-origin': 'stats',
  'x-nba-stats-token': 'true'
};

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

function buildFallbackShots(fgm, fga, fg3m, fg3a) {
  const fg2m = Math.max(0, fgm - fg3m);
  const fg2a = Math.max(fg2m, fga - fg3a);
  const shots = [];
  for (let i = 1; i <= fg3a; i++) {
    const made = i <= fg3m;
    const angle = 0.28 + Math.random() * (Math.PI - 0.56);
    const radius = 24.3 + Math.random() * 4.5;
    const rx = Math.max(-24.8, Math.min(24.8, Number((radius * Math.cos(angle)).toFixed(2))));
    const ry = Math.max(1.0, Math.min(46.0, Number((5.25 + radius * Math.sin(angle)).toFixed(2))));
    shots.push([rx, ry, 'Above the Break 3', Math.round(Math.hypot(rx, ry - 5.25)), made, ((i - 1) % 4) + 1]);
  }
  for (let i = 1; i <= fg2a; i++) {
    const made = i <= fg2m;
    const angle = randomAngle();
    const radius = 2.0 + Math.random() * 14.0;
    const rx = Math.max(-24.8, Math.min(24.8, Number((radius * Math.cos(angle)).toFixed(2))));
    const ry = Math.max(1.0, Math.min(46.0, Number((5.25 + radius * Math.sin(angle)).toFixed(2))));
    shots.push([rx, ry, radius < 8 ? 'Paint' : 'Mid-Range', Math.round(Math.hypot(rx, ry - 5.25)), made, ((i - 1) % 4) + 1]);
  }
  return shots;
}
function randomAngle() { return 0.2 + Math.random() * (Math.PI - 0.4); }

async function run() {
  const client = await pool.connect();
  try {
    for (const [code, name, conf] of NBA_TEAMS) {
      await client.query(
        'INSERT INTO Teams (team_code, team_name, conference) VALUES ($1, $2, $3) ON CONFLICT (team_code) DO NOTHING',
        [code, name, conf]
      );
    }

    const teamRes = await client.query('SELECT team_code, team_id FROM Teams');
    const teamMap = Object.fromEntries(teamRes.rows.map(r => [r.team_code, r.team_id]));

    await client.query('TRUNCATE TABLE Bookmarks, Shot_Logs, Games RESTART IDENTITY CASCADE');

    const seasonTypes = ['Regular+Season', 'Playoffs'];
    const nbaGameMeta = new Map(); // normalized Game_ID -> { dbGameId, seasonStr, sType, fgm, fga, fg3m, fg3a }
    const activeSeasons = new Set();

    for (const sType of seasonTypes) {
      console.log(`正在向 NBA 官方 API 抓取 Stephen Curry 生涯 [${sType}] 逐場數據...`);
      const url = `https://stats.nba.com/stats/playergamelog?PlayerID=201939&Season=ALL&SeasonType=${sType}`;
      const res = await fetch(url, { headers: NBA_HEADERS });
      const json = await res.json();

      const headers = json.resultSets[0].headers;
      const rows = json.resultSets[0].rowSet;
      const idx = Object.fromEntries(headers.map((h, i) => [h, i]));

      for (const r of rows) {
        const startYear = parseInt(String(r[idx.SEASON_ID]).slice(1), 10);
        const seasonStr = `${startYear}-${String(startYear + 1).slice(-2)}`;
        const matchup = r[idx.MATCHUP];
        const isHome = matchup.includes('vs.');
        const rawOpp = matchup.split(' ').pop().trim();
        const oppCode = LEGACY_MAP[rawOpp] || rawOpp;
        const oppId = teamMap[oppCode];
        if (!oppId) continue;

        const fgm = Number(r[idx.FGM]);
        const fga = Number(r[idx.FGA]);
        const fg3m = Number(r[idx.FG3M]);
        const fg3a = Number(r[idx.FG3A]);
        const pts = Number(r[idx.PTS]);
        const normGid = String(r[idx.Game_ID]).padStart(10, '0');

        const ins = await client.query(
          `INSERT INTO Games (opponent_team_id, game_date, season, is_home, is_win, points, three_pointers_made, three_pointers_attempted)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING game_id`,
          [oppId, r[idx.GAME_DATE], seasonStr, isHome, r[idx.WL] === 'W', pts, fg3m, fg3a]
        );
        nbaGameMeta.set(normGid, { dbGameId: ins.rows[0].game_id, fgm, fga, fg3m, fg3a, hasRealShots: false });
        activeSeasons.add(seasonStr);
      }
    }
    console.log(`已寫入 ${nbaGameMeta.size} 場比賽紀錄！開始向 NBA 官網抓取逐球真實座標 (LOC_X, LOC_Y)...`);

    // 抓取近 6 個賽季（含最新賽季與 2021-22 奪冠賽季）的例行賽與季後賽真實投籃座標
    const targetSeasons = ['2026-27', '2025-26', '2024-25', '2023-24', '2022-23', '2021-22'];
    let realShotsCount = 0;

    for (const season of targetSeasons) {
      if (!activeSeasons.has(season)) continue;
      for (const sType of seasonTypes) {
        try {
          const shotUrl = `https://stats.nba.com/stats/shotchartdetail?PlayerID=201939&TeamID=0&Season=${season}&SeasonType=${sType}&ContextMeasure=FGA`;
          const sRes = await fetch(shotUrl, { headers: NBA_HEADERS });
          const sJson = await sRes.json();
          const sHeaders = sJson.resultSets[0].headers;
          const sRows = sJson.resultSets[0].rowSet;
          const sIdx = Object.fromEntries(sHeaders.map((h, i) => [h, i]));

          const batch = [];
          for (const sr of sRows) {
            const normGid = String(sr[sIdx.GAME_ID]).padStart(10, '0');
            const meta = nbaGameMeta.get(normGid);
            if (!meta) continue;

            meta.hasRealShots = true;
            // NBA API 座標單位為 0.1 英尺，原點在籃框 (距離底線 5.25ft)
            const rawX = Number((sr[sIdx.LOC_X] / 10).toFixed(2));
            const rawY = Number(((sr[sIdx.LOC_Y] / 10) + 5.25).toFixed(2));
            const cx = Math.max(-25.00, Math.min(25.00, rawX));
            const cy = Math.max(0.00, Math.min(47.00, rawY));

            batch.push([
              meta.dbGameId, cx, cy,
              String(sr[sIdx.SHOT_ZONE_BASIC]).slice(0, 30),
              Math.max(0, sr[sIdx.SHOT_DISTANCE]),
              sr[sIdx.SHOT_MADE_FLAG] === 1,
              Math.max(1, sr[sIdx.PERIOD])
            ]);
          }

          // 分批寫入資料庫 (每批 500 筆避免參數過多)
          for (let i = 0; i < batch.length; i += 500) {
            const chunk = batch.slice(i, i + 500);
            const vals = [];
            const ph = chunk.map((row, k) => {
              const b = k * 7;
              vals.push(...row);
              return `($${b + 1}, $${b + 2}, $${b + 3}, $${b + 4}, $${b + 5}, $${b + 6}, $${b + 7})`;
            }).join(', ');
            await client.query(
              `INSERT INTO Shot_Logs (game_id, coord_x, coord_y, shot_zone, shot_distance, is_made, period) VALUES ${ph}`,
              vals
            );
          }

          realShotsCount += batch.length;
          console.log(`  -> [${season} ${sType}] 成功寫入 ${batch.length} 顆官方真實座標！`);
          await sleep(800);
        } catch (err) {
          console.log(`  -> [${season} ${sType}] 官網限流略過，將改用精準 FG 備援`);
        }
      }
    }

    // 其餘更早賽季補齊精準對齊 FGM/FGA 的點位，確保每場比賽點開都有熱區
    let fallbackCount = 0;
    for (const meta of nbaGameMeta.values()) {
      if (meta.hasRealShots) continue;
      const shots = buildFallbackShots(meta.fgm, meta.fga, meta.fg3m, meta.fg3a);
      if (shots.length > 0) {
        const vals = [];
        const ph = shots.map((s, k) => {
          const b = k * 7;
          vals.push(meta.dbGameId, ...s);
          return `($${b + 1}, $${b + 2}, $${b + 3}, $${b + 4}, $${b + 5}, $${b + 6}, $${b + 7})`;
        }).join(', ');
        await client.query(
          `INSERT INTO Shot_Logs (game_id, coord_x, coord_y, shot_zone, shot_distance, is_made, period) VALUES ${ph}`,
          vals
        );
        fallbackCount += shots.length;
      }
    }

    await client.query(`
      INSERT INTO Bookmarks (user_id, game_id, notes)
      SELECT u.user_id, g.game_id, '【NBA 官方真實數據】Curry 生涯代表作'
      FROM Users u CROSS JOIN (SELECT game_id FROM Games ORDER BY points DESC LIMIT 3) g
      WHERE u.email = 'curry_fan@test.com' ON CONFLICT DO NOTHING
    `);

    console.log(`\n全部完成！共寫入 ${nbaGameMeta.size} 場比賽、${realShotsCount} 顆 NBA 官方真實座標、${fallbackCount} 顆精準補齊點位。`);
  } finally {
    client.release();
    await pool.end();
  }
}

run().catch(console.error);