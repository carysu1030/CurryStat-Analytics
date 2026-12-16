export function getTeamLogoUrl(teamCode) {
  const code = (teamCode || '').toUpperCase().trim();
  const espnMap = {
    NOP: 'no',
    NOH: 'no',
    NOK: 'no',
    UTA: 'utah',
    NJN: 'bkn',
    SEA: 'okc',
    VAN: 'mem',
    CHO: 'cha',
    CHH: 'cha',
    WSB: 'wsh',
    WAS: 'wsh'
  };
  const slug = espnMap[code] || code.toLowerCase();
  return `https://a.espncdn.com/i/teamlogos/nba/500/${slug}.png`;
}

function toPxX(x) {
  return (25 - Number(x)) * 8;
}

function toPxY(y) {
  return Number(y) * 8;
}

export async function loadShots(gameId, label, shouldScroll = false, teamCode = '') {
  const labelEl = document.getElementById('currentGameLabel');
  if (teamCode) {
    const logoUrl = getTeamLogoUrl(teamCode);
    labelEl.innerHTML = `目前檢視：<img src="${logoUrl}" alt="${teamCode}" style="width:20px; height:20px; object-fit:contain;" onerror="this.style.display='none'" /> <span>${label}</span>`;
  } else {
    labelEl.textContent = `目前檢視：${label}`;
  }

  if (shouldScroll) {
    const section = document.getElementById('shotChartSection');
    section.scrollIntoView({ behavior: 'smooth', block: 'center' });
    section.classList.remove('highlight-focus');
    void section.offsetWidth;
    section.classList.add('highlight-focus');
    setTimeout(() => section.classList.remove('highlight-focus'), 1200);
  }

  const res = await fetch(`/api/games/${gameId}/shots`);
  const json = await res.json();
  const shots = json.data || [];

  const layer = document.getElementById('shotLayer');
  let madeCount = 0;

  layer.innerHTML = shots.map((s) => {
    const cx = toPxX(s.coord_x);
    const cy = toPxY(s.coord_y);
    if (s.is_made) {
      madeCount++;
      return `<circle cx="${cx}" cy="${cy}" r="4.8" stroke="#3b66f5" stroke-width="1.8" fill="none" />`;
    }
    return `<path d="M ${cx - 4.2} ${cy - 4.2} L ${cx + 4.2} ${cy + 4.2} M ${cx + 4.2} ${cy - 4.2} L ${cx - 4.2} ${cy + 4.2}" stroke="#c93b2b" stroke-width="1.8" />`;
  }).join('');

  const total = shots.length;
  const pct = total > 0 ? ((madeCount / total) * 100).toFixed(1) : '0.0';
  document.getElementById('fgSummary').innerHTML = `FG%: <strong>${pct}%</strong> (${madeCount}/${total})`;
}