const TOKEN_KEY = 'curry_jwt';
const USER_KEY = 'curry_user';

let authToken = localStorage.getItem(TOKEN_KEY) || '';
let currentUser = JSON.parse(localStorage.getItem(USER_KEY) || 'null');

export function getAuthState() {
  return { token: authToken, user: currentUser };
}

export function fillDemoCredentials() {
  document.getElementById('emailInput').value = 'analyst_s11359044@test.com';
  document.getElementById('passwordInput').value = 'CurryMVP@2026';
  document.getElementById('loginError').textContent = '';
}

export function focusEmailInput() {
  document.getElementById('emailInput').focus();
}

export function renderHeaderAuthBox(onLogout) {
  const box = document.getElementById('authBox');
  if (!box) return;
  if (authToken && currentUser) {
    box.innerHTML = `
      <span style="color:#34d399; font-weight:600; font-size:0.9rem;">已登入：${currentUser.username}</span>
      <button class="btn-danger" id="logoutBtn">登出</button>
    `;
    document.getElementById('logoutBtn').addEventListener('click', onLogout);
  } else {
    box.innerHTML = '';
  }
}

export async function loginRequest(email, password, rememberMe) {
  const res = await fetch('/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password })
  });
  const data = await res.json();
  if (!res.ok || !data.access_token) {
    throw new Error(data.error || '登入失敗，請檢查帳號與密碼');
  }

  authToken = data.access_token;
  currentUser = data.user;
  if (rememberMe) {
    localStorage.setItem(TOKEN_KEY, authToken);
    localStorage.setItem(USER_KEY, JSON.stringify(currentUser));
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
      headers: { Authorization: `Bearer ${authToken}` }
    }).catch(() => {});
  }
  authToken = '';
  currentUser = null;
  localStorage.removeItem(TOKEN_KEY);
  localStorage.removeItem(USER_KEY);
}