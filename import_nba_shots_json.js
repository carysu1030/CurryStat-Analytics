import fs from 'fs';
import path from 'path';
import pg from 'pg';
const { Pool } = pg;

const pool = new Pool({
  host: 'localhost',
  port: 5432,
  user: 'postgres',
  password: 'currypassword',
  database: 'currystat'
});

const LEGACY_MAP = { NOH: 'NOP', NOK: 'NOP', NJN: 'BKN', SEA: 'OKC', VAN: 'MEM' };

async function run() {
  const client = await pool.connect();
  try {
    // 1. 讀取資料庫現有所有比賽，建立 "YYYY-MM-DD_TEAMCODE" -> game_id 對照表
    const gamesRes = await client.query(`
      SELECT g.game_id, TO_CHAR(g.game_date, 'YYYY-MM-DD') AS g_date, t.team_code
      FROM Games g
      JOIN Teams t ON g.opponent_team_id = t.team_id
    `);
    const gameLookup = new Map();
    for (const row of gamesRes.rows) {
      gameLookup.set(`${row.g_date}_${row.team_code}`, row.game_id);
    }

    // 2. 掃描根目錄下所有 shots_*.json 檔案
    const files = fs.readdirSync('.').filter(f => f.startsWith('shots_') && f.endsWith('.json'));
    if (files.length === 0) {
      console.log('找不到任何 shots_*.json 檔案！請確認已將瀏覽器下載的 JSON 存放在專案根目錄。');
      return;
    }

    let totalImported = 0;

    for (const file of files) {
      console.log(`正在解析並匯入真實座標檔：${file} ...`);
      const raw = JSON.parse(fs.readFileSync(path.resolve(file), 'utf8'));
      const resultSet = raw.resultSets[0];
      const headers = resultSet.headers;
      const rows = resultSet.rowSet;
      const idx = Object.fromEntries(headers.map((h, i) => [h, i]));

      // 依比賽分組整理點位
      const shotsByGameId = new Map();

      for (const r of rows) {
        // GAME_DATE 在 shotchartdetail 中格式通常為 '20261213'
        const rawDate = String(r[idx.GAME_DATE]);
        const formattedDate = rawDate.includes('-')
          ? rawDate
          : `${rawDate.slice(0, 4)}-${rawDate.slice(4, 6)}-${rawDate.slice(6, 8)}`;

        // 判斷對手球隊代碼 (HTM 為對戰主隊, VTM 為客隊)
        const htm = r[idx.HTM];
        const vtm = r[idx.VTM];
        const rawOpp = (htm === 'GSW') ? vtm : htm;
        const oppCode = LEGACY_MAP[rawOpp] || rawOpp;

        const dbGameId = gameLookup.get(`${formattedDate}_${oppCode}`);
        if (!dbGameId) continue;

        // 轉換 NBA API 座標 (0.1 英尺 -> 英尺，並加上籃框距底線 5.25ft)
        // 嚴格遵守規格書表 4.2.4 CHECK 約束: coord_x [-25, 25], coord_y [0, 47]
        const rawX = Number((r[idx.LOC_X] / 10).toFixed(2));
        const rawY = Number(((r[idx.LOC_Y] / 10) + 5.25).toFixed(2));
        const cx = Math.max(-25.00, Math.min(25.00, rawX));
        const cy = Math.max(0.00, Math.min(47.00, rawY));

        const shotItem = [
          dbGameId,
          cx,
          cy,
          String(r[idx.SHOT_ZONE_BASIC]).slice(0, 30),
          Math.max(0, Number(r[idx.SHOT_DISTANCE])),
          Number(r[idx.SHOT_MADE_FLAG]) === 1,
          Math.max(1, Number(r[idx.PERIOD]))
        ];

        if (!shotsByGameId.has(dbGameId)) {
          shotsByGameId.set(dbGameId, []);
        }
        shotsByGameId.get(dbGameId).push(shotItem);
      }

      // 3. 針對有抓到真實座標的比賽，先刪除舊模擬點位再寫入官方真實座標
      for (const [dbGameId, shotList] of shotsByGameId.entries()) {
        await client.query('DELETE FROM Shot_Logs WHERE game_id = $1', [dbGameId]);

        const values = [];
        const placeholders = shotList.map((s, k) => {
          const b = k * 7;
          values.push(...s);
          return `($${b + 1}, $${b + 2}, $${b + 3}, $${b + 4}, $${b + 5}, $${b + 6}, $${b + 7})`;
        }).join(', ');

       await client.query(
          `INSERT INTO Shot_Logs (game_id, coord_x, coord_y, shot_zone, shot_distance, is_made, period) VALUES ${placeholders}`,
          values
        );
        totalImported += shotList.length;
      }
      console.log(`  -> 已成功替換 ${shotsByGameId.size} 場比賽（共 ${totalImported} 顆官方真實投籃點位）！`);
    }
  } finally {
    client.release();
    await pool.end();
  }
}

run().catch(console.error);