(() => {
  // 1. 攔截 auth 回應，自動同步 access_token（保留原本登入邏輯）
  const origFetch = window.fetch.bind(window);
  window.fetch = async (...args) => {
    const res = await origFetch(...args);
    try {
      const url = typeof args[0] === 'string' ? args[0] : args[0]?.url || '';
      if (url.includes('/api/auth/login') || url.includes('/api/auth/refresh')) {
        const clone = res.clone();
        const data = await clone.json().catch(() => null);
        if (data?.access_token) {
          window.__accessToken = data.access_token;
          try {
            localStorage.setItem('curry_jwt', data.access_token);
          } catch {
            // 忽略 storage 限制
          }
          scheduleLoadBookmarks();
        }
      } else if (url.includes('/api/auth/logout') && res.ok) {
        window.__accessToken = '';
        try {
          localStorage.removeItem('curry_jwt');
        } catch {
          // 忽略 storage 限制
        }
        state.map.clear();
        renderDrawer();
        scheduleDecorate();
      }
    } catch {
      // 忽略非 JSON 回應
    }
    return res;
  };

  const getToken = () =>
    window.__accessToken || localStorage.getItem('curry_jwt') || window.__oldToken || '';

  const state = {
    map: new Map(), // game_id -> bookmark record
    syncTimer: null,
    loadTimer: null,
    decorating: false
  };

  // 2. 注入輕量樣式
  const style = document.createElement('style');
  style.textContent = `
    #bm-fab {
      position: fixed; right: 20px; bottom: 20px; z-index: 9990;
      background: #1d4ed8; color: #fff; border: 0; border-radius: 999px;
      padding: 10px 16px; font-weight: 600; cursor: pointer;
      box-shadow: 0 8px 24px rgba(0,0,0,.22);
    }
    .bm-star-btn {
      margin-left: 6px; padding: 2px 8px; border-radius: 6px;
      border: 1px solid #cbd5e1; background: #fff; color: #334155;
      cursor: pointer; font-size: 12px;
    }
    .bm-star-btn.is-saved {
      background: #fef3c7; border-color: #f59e0b; color: #92400e; font-weight: 600;
    }
    #bm-drawer {
      position: fixed; top: 0; right: -420px; width: 390px; max-width: 92vw;
      height: 100vh; background: #0f172a; color: #f8fafc; z-index: 9999;
      transition: right .22s ease; padding: 18px; box-sizing: border-box;
      display: flex; flex-direction: column; gap: 12px;
      box-shadow: -10px 0 30px rgba(0,0,0,.35);
    }
    #bm-drawer.open { right: 0; }
    #bm-list { overflow-y: auto; display: flex; flex-direction: column; gap: 10px; flex: 1; }
    .bm-card {
      background: #1e293b; border: 1px solid #334155; border-radius: 10px; padding: 12px;
    }
    .bm-card-head { display: flex; justify-content: space-between; gap: 8px; font-size: 14px; font-weight: 600; }
    .bm-notes {
      width: 100%; margin-top: 8px; background: #0f172a; color: #e2e8f0;
      border: 1px solid #475569; border-radius: 6px; padding: 6px 8px; font-size: 12px;
      box-sizing: border-box; resize: vertical;
    }
    .bm-actions { display: flex; gap: 8px; margin-top: 8px; justify-content: flex-end; }
    .bm-btn { padding: 4px 10px; border-radius: 6px; border: 0; cursor: pointer; font-size: 12px; }
    .bm-save { background: #2563eb; color: #fff; }
    .bm-del { background: #dc2626; color: #fff; }
  `;
  document.head.appendChild(style);

  // 3. 浮動按鈕與右側抽屜
  const fab = document.createElement('button');
  fab.id = 'bm-fab';
  fab.type = 'button';
  fab.textContent = '★ 我的收藏 (0)';

  const drawer = document.createElement('aside');
  drawer.id = 'bm-drawer';
  drawer.innerHTML = `
    <div style="display:flex;justify-content:space-between;align-items:center;">
      <strong>已收藏比賽戰術</strong>
      <button id="bm-close" type="button" class="bm-btn" style="background:#334155;color:#fff;">關閉</button>
    </div>
    <div id="bm-list"></div>
  `;

  document.body.append(fab, drawer);

  const listEl = drawer.querySelector('#bm-list');
  drawer.querySelector('#bm-close').addEventListener('click', () => drawer.classList.remove('open'));
  fab.addEventListener('click', async () => {
    drawer.classList.toggle('open');
    if (drawer.classList.contains('open')) await loadBookmarks();
  });

  // 4. API 呼叫
  async function api(url, options = {}) {
    const token = getToken();
    const res = await origFetch(url, {
      ...options,
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(options.headers || {})
      }
    });
    if (res.status === 401) {
      throw new Error('登入狀態已失效或已登出，請重新登入');
    }
    return res;
  }

  async function loadBookmarks() {
    if (!getToken()) {
      state.map.clear();
      renderDrawer();
      scheduleDecorate();
      return;
    }
    try {
      const res = await api('/api/bookmarks');
      if (!res.ok) return;
      const { data = [] } = await res.json();
      state.map = new Map(data.map((item) => [item.game_id, item]));
      renderDrawer();
      scheduleDecorate();
    } catch {
      // 未登入或 Token 失效時靜默保留原畫面
    }
  }

  function scheduleLoadBookmarks() {
    clearTimeout(state.loadTimer);
    state.loadTimer = setTimeout(loadBookmarks, 150);
  }

  async function saveBookmark(gameId, notes = '') {
    const res = await api('/api/bookmarks', {
      method: 'POST',
      body: JSON.stringify({ game_id: gameId, notes })
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      alert(err.error || '收藏失敗');
      return;
    }
    await loadBookmarks();
  }

  async function removeBookmark(gameId) {
    const res = await api(`/api/bookmarks/${encodeURIComponent(gameId)}`, {
      method: 'DELETE'
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      alert(err.error || '取消收藏失敗');
      return;
    }
    await loadBookmarks();
  }

  // 5. 渲染抽屜
  function renderDrawer() {
    fab.textContent = `★ 我的收藏 (${state.map.size})`;
    if (!getToken()) {
      listEl.innerHTML = `<p style="color:#94a3b8;font-size:13px;">登入後即可查看與管理收藏。</p>`;
      return;
    }
    if (state.map.size === 0) {
      listEl.innerHTML = `<p style="color:#94a3b8;font-size:13px;">目前還沒有收藏的比賽。</p>`;
      return;
    }

    listEl.innerHTML = '';
    for (const item of state.map.values()) {
      const card = document.createElement('div');
      card.className = 'bm-card';
      const dateStr = String(item.game_date || '').slice(0, 10);
      card.innerHTML = `
        <div class="bm-card-head">
          <span>${dateStr} vs ${item.opponent_name || item.team_code || ''}</span>
          <span>${item.points ?? ''} PTS</span>
        </div>
        <textarea class="bm-notes" rows="2" placeholder="輸入戰術筆記...">${item.notes || ''}</textarea>
        <div class="bm-actions">
          <button type="button" class="bm-btn bm-save">儲存筆記</button>
          <button type="button" class="bm-btn bm-del">移除</button>
        </div>
      `;
      const textarea = card.querySelector('.bm-notes');
      card.querySelector('.bm-save').addEventListener('click', () => saveBookmark(item.game_id, textarea.value));
      card.querySelector('.bm-del').addEventListener('click', () => removeBookmark(item.game_id));
      listEl.appendChild(card);
    }
  }

  // 6. 防重入的表格列裝飾（只監聽 #gamesTableBody，修改 DOM 前先 disconnect）
  const uuidRe = /[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/i;

  function decorateGameRows() {
    if (state.decorating) return;
    state.decorating = true;
    observer.disconnect();

    try {
      const tbody = document.getElementById('gamesTableBody');
      const candidates = tbody
        ? tbody.querySelectorAll('tr')
        : document.querySelectorAll('tr, [data-game-id], .game-row, .game-card');

      candidates.forEach((el) => {
        if (el.closest('#bm-drawer')) return;
        const gameId =
          el.dataset.gameId ||
          el.getAttribute('data-game-id') ||
          el.textContent.match(uuidRe)?.[0];
        if (!gameId) return;

        let btn = el.querySelector('.bm-star-btn');
        if (!btn) {
          btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'bm-star-btn';
          btn.addEventListener('click', async (ev) => {
            ev.stopPropagation();
            if (!getToken()) {
              alert('請先登入再使用收藏功能');
              return;
            }
            if (state.map.has(gameId)) {
              await removeBookmark(gameId);
            } else {
              const notes = prompt('新增戰術筆記（可留白）：', '') ?? '';
              await saveBookmark(gameId, notes);
            }
          });
          const target = el.lastElementChild || el;
          target.appendChild(btn);
        }

        const saved = state.map.has(gameId);
        const nextText = saved ? '★ 已收藏' : '☆ 收藏';
        if (btn.textContent !== nextText) btn.textContent = nextText;
        btn.classList.toggle('is-saved', saved);
      });
    } finally {
      state.decorating = false;
      startObserver();
    }
  }

  function scheduleDecorate() {
    clearTimeout(state.syncTimer);
    state.syncTimer = setTimeout(decorateGameRows, 150);
  }

  const observer = new MutationObserver((mutations) => {
    const meaningful = mutations.some((m) =>
      [...m.addedNodes].some(
        (n) => n.nodeType === 1 && !n.classList?.contains('bm-star-btn')
      )
    );
    if (meaningful) scheduleDecorate();
  });

  function startObserver() {
    const target = document.getElementById('gamesTableBody') || document.body;
    observer.observe(target, { childList: true, subtree: true });
  }

  loadBookmarks();
  startObserver();
  window.addEventListener('storage', scheduleLoadBookmarks);
})();