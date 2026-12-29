const TOKEN_KEY = 'curry_jwt';
const USER_KEY = 'curry_user';

function safeParseUser(raw) {
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function escapeHtml(str = '') {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

let authToken = localStorage.getItem(TOKEN_KEY) || '';
let currentUser = safeParseUser(localStorage.getItem(USER_KEY));

export function getAuthState() {
  return { token: authToken, user: currentUser };
}

export function focusEmailInput() {
  const emailEl = document.getElementById('emailInput');
  if (emailEl) emailEl.focus();
}

export function renderHeaderAuthBox(onLogout) {
  const box = document.getElementById('authBox');
  if (!box) return;

  if (authToken && currentUser) {
    const safeName = escapeHtml(currentUser.username || currentUser.email || 'Analyst');
    const roleTag = currentUser.role ? ` (${escapeHtml(currentUser.role)})` : '';
    box.innerHTML = `
      <span style="color:#34d399; font-weight:600; font-size:0.9rem;">已登入：${safeName}${roleTag}</span>
      <button class="btn-danger" id="logoutBtn" type="button">登出</button>
    `;
    document.getElementById('logoutBtn')?.addEventListener('click', onLogout);
  } else {
    box.innerHTML = '';
  }
}

export async function registerRequest({ email, password, username }) {
  const res = await fetch('/api/auth/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password, username })
  });
  const data = await res.json().catch(() => ({}));

  if (!res.ok) {
    const detailText = Array.isArray(data.details) && data.details.length
      ? `（${data.details.join('；')}）`
      : '';
    const err = new Error((data.error || data.message || '註冊失敗') + detailText);
    err.status = res.status;
    throw err;
  }
  return data;
}

export async function loginRequest(email, password, rememberMe) {
  const res = await fetch('/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'include',
    body: JSON.stringify({ email, password })
  });
  const data = await res.json().catch(() => ({}));

  if (!res.ok || !data.access_token) {
    const fallback =
      res.status === 403
        ? '此帳號已被停權（DISABLED），請聯繫管理員'
        : '登入失敗，請檢查帳號與密碼';
    const err = new Error(data.error || fallback);
    err.status = res.status;
    throw err;
  }

  authToken = data.access_token;
  currentUser = data.user || null;

  if (rememberMe) {
    localStorage.setItem(TOKEN_KEY, authToken);
    if (currentUser) {
      localStorage.setItem(USER_KEY, JSON.stringify(currentUser));
    }
  } else {
    localStorage.removeItem(TOKEN_KEY);
    localStorage.removeItem(USER_KEY);
  }

  return { token: authToken, user: currentUser };
}

export async function logoutRequest() {
  if (authToken) {
    await fetch('/api/auth/logout', {
      method: 'POST',
      credentials: 'include',
      headers: { Authorization: `Bearer ${authToken}` }
    }).catch(() => {});
  }
  authToken = '';
  currentUser = null;
  localStorage.removeItem(TOKEN_KEY);
  localStorage.removeItem(USER_KEY);
}