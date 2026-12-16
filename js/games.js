import { getAuthState } from './auth.js';
import { getTeamLogoUrl, loadShots } from './shotChart.js';

const PAGE_SIZE = 15;
let currentPage = 1;
let totalPages = 1;

function getGameTypeInfo(dateStr, season) {
  const month = parseInt(dateStr.slice(5, 7), 10);
  const day = parseInt(dateStr.slice(8, 10), 10);

  let isPlayoffs = false;
  if (season === '2020-21') {
    isPlayoffs = (month === 5 && day >= 18) || month === 6 || month === 7;
  } else if (season === '2019-20') {
    isPlayoffs = (month === 8 && day >= 17) || month === 9 || month === 10;
  } else {
    isPlayoffs = (month === 4 && day >= 15) || month === 5 || month === 6;
  }

  return isPlayoffs
    ? { label: '季後賽', cls: 'type-playoffs' }
    : { label: '例行賽', cls: 'type-regular' };
}

export async function addBookmark(gameId) {
  const { token } = getAuthState();
  if (!token) {
    alert('請先登入分析師帳號再收藏比賽！');
    return;
  }
  const notes = prompt('輸入戰術備註（可留白）：', 'Curry 經典表現');
  if (notes === null) return;

  const res = await fetch('/api/bookmarks', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`
    },
    body: JSON.stringify({ game_id: gameId, notes })
  });
  const data = await res.json();
  alert(data.message || data.error);
}

export async function searchGames(page = 1) {
  currentPage = page;
  const season = document.getElementById('seasonInput').value.trim();
  const minPoints = document.getElementById('minPointsInput').value || 0;

  const params = new URLSearchParams({
    season,
    min_points: minPoints,
    page: currentPage,
    page_size: PAGE_SIZE
  });

  const res = await fetch(`/api/games?${params.toString()}`);
  const json = await res.json();

  document.getElementById('dataSourceBadge').textContent =
    `來源: ${json.source.toUpperCase()} (${json.response_time_ms} ms)`;

  const totalCount = Number(json.total_count || 0);
  totalPages = Math.max(1, Math.ceil(totalCount / PAGE_SIZE));
  document.getElementById('pageInfo').textContent =
    `第 ${currentPage} / ${totalPages} 頁（共 ${totalCount} 場）`;

  document.getElementById('prevPageBtn').disabled = currentPage <= 1;
  document.getElementById('nextPageBtn').disabled = currentPage >= totalPages;

  const tbody = document.getElementById('gamesTableBody');
  if (!json.data || json.data.length === 0) {
    tbody.innerHTML = `<tr><td colspan="6" style="text-align:center; color:#94a3b8;">查無符合條件的比賽紀錄</td></tr>`;
    return;
  }

  tbody.innerHTML = json.data.map((g) => {
    const dateStr = g.game_date.slice(0, 10);
    const vsLabel = g.is_home ? `vs ${g.team_code}` : `@ ${g.team_code}`;
    const typeInfo = getGameTypeInfo(dateStr, g.season);
    const fullTitle = `${dateStr} ${vsLabel}（${typeInfo.label}）`;
    const logoUrl = getTeamLogoUrl(g.team_code);

    return `
      <tr>
        <td>${dateStr}</td>
        <td>
          <div>${g.season}</div>
          <span class="type-badge ${typeInfo.cls}">${typeInfo.label}</span>
        </td>
        <td>
          <div class="opp-cell">
            <img class="team-logo" src="${logoUrl}" alt="${g.team_code}" onerror="this.style.display='none'" />
            <span><strong>${g.team_code}</strong> (${g.opponent_name})</span>
          </div>
        </td>
        <td class="pts-highlight">${g.points}</td>
        <td>${g.three_pointers_made} / ${g.three_pointers_attempted}</td>
        <td>
          <button class="btn-sm btn-shot" data-action="shot" data-game-id="${g.game_id}" data-title="${fullTitle}" data-team="${g.team_code}">看熱區</button>
          <button class="btn-sm btn-bookmark" data-action="bookmark" data-game-id="${g.game_id}">收藏</button>
        </td>
      </tr>
    `;
  }).join('');

  tbody.querySelectorAll('button[data-action="shot"]').forEach((btn) => {
    btn.addEventListener('click', () => {
      loadShots(btn.dataset.gameId, btn.dataset.title, true, btn.dataset.team);
    });
  });

  tbody.querySelectorAll('button[data-action="bookmark"]').forEach((btn) => {
    btn.addEventListener('click', () => {
      addBookmark(btn.dataset.gameId);
    });
  });

  const first = json.data[0];
  const firstDate = first.game_date.slice(0, 10);
  const firstType = getGameTypeInfo(firstDate, first.season);
  const firstTitle = `${firstDate} ${first.is_home ? 'vs' : '@'} ${first.team_code}（${firstType.label}）`;
  loadShots(first.game_id, firstTitle, false, first.team_code);
}

export function changePage(delta) {
  const next = currentPage + delta;
  if (next >= 1 && next <= totalPages) searchGames(next);
}