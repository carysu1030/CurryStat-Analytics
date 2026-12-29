import {
  getAuthState,
  focusEmailInput,
  renderHeaderAuthBox,
  registerRequest,
  loginRequest,
  logoutRequest
} from './auth.js';
import { searchGames, changePage } from './games.js';

let hasLoadedDashboard = false;

const tabLoginBtn = document.getElementById('tabLoginBtn');
const tabRegisterBtn = document.getElementById('tabRegisterBtn');
const loginForm = document.getElementById('loginForm');
const registerForm = document.getElementById('registerForm');

function switchAuthTab(mode) {
  const isRegister = mode === 'register';
  if (loginForm) loginForm.style.display = isRegister ? 'none' : 'block';
  if (registerForm) registerForm.style.display = isRegister ? 'block' : 'none';

  if (tabLoginBtn && tabRegisterBtn) {
    if (isRegister) {
      tabRegisterBtn.className = 'btn-signin-blue';
      tabRegisterBtn.style.marginTop = '0';
      tabRegisterBtn.style.padding = '8px 12px';
      tabRegisterBtn.style.fontSize = '0.9rem';

      tabLoginBtn.className = 'btn-outline-pill';
      tabLoginBtn.style.marginTop = '0';
      tabLoginBtn.style.padding = '8px 12px';
      tabLoginBtn.style.fontSize = '0.9rem';
    } else {
      tabLoginBtn.className = 'btn-signin-blue';
      tabLoginBtn.style.marginTop = '0';
      tabLoginBtn.style.padding = '8px 12px';
      tabLoginBtn.style.fontSize = '0.9rem';

      tabRegisterBtn.className = 'btn-outline-pill';
      tabRegisterBtn.style.marginTop = '0';
      tabRegisterBtn.style.padding = '8px 12px';
      tabRegisterBtn.style.fontSize = '0.9rem';
    }
  }
}

async function handleLogout() {
  await logoutRequest();
  const errorEl = document.getElementById('loginError');
  if (errorEl) errorEl.textContent = '';
  switchAuthTab('login');
  syncViewByAuthState();
}

export function syncViewByAuthState() {
  const { token, user } = getAuthState();
  const loginGate = document.getElementById('loginGate');
  const dashboardApp = document.getElementById('dashboardApp');

  if (token && user) {
    if (loginGate) loginGate.style.display = 'none';
    if (dashboardApp) dashboardApp.style.display = 'block';
    renderHeaderAuthBox(handleLogout);
    if (!hasLoadedDashboard) {
      hasLoadedDashboard = true;
      searchGames(1);
    }
  } else {
    if (loginGate) loginGate.style.display = 'grid';
    if (dashboardApp) dashboardApp.style.display = 'none';
    hasLoadedDashboard = false;
  }
}

tabLoginBtn?.addEventListener('click', () => switchAuthTab('login'));
tabRegisterBtn?.addEventListener('click', () => switchAuthTab('register'));

loginForm?.addEventListener('submit', async (event) => {
  event.preventDefault();
  const email = document.getElementById('emailInput').value.trim();
  const password = document.getElementById('passwordInput').value;
  const rememberMe = document.getElementById('rememberMeInput').checked;
  const errorEl = document.getElementById('loginError');
  const loginBtn = document.getElementById('loginBtn');

  errorEl.textContent = '';
  loginBtn.disabled = true;
  loginBtn.textContent = 'Signing in...';

  try {
    await loginRequest(email, password, rememberMe);
    syncViewByAuthState();
  } catch (err) {
    errorEl.textContent = err.message;
  } finally {
    loginBtn.disabled = false;
    loginBtn.textContent = 'Sign in';
  }
});

registerForm?.addEventListener('submit', async (event) => {
  event.preventDefault();
  const feedbackEl = document.getElementById('registerFeedback');
  const registerBtn = document.getElementById('registerBtn');
  const username = document.getElementById('regUsernameInput').value.trim();
  const email = document.getElementById('regEmailInput').value.trim();
  const password = document.getElementById('regPasswordInput').value;

  feedbackEl.style.color = '#dc2626';
  feedbackEl.textContent = '';
  registerBtn.disabled = true;
  registerBtn.textContent = '註冊中...';

  try {
    const res = await registerRequest({ username, email, password });
    feedbackEl.style.color = '#15803d';
    feedbackEl.textContent = res.message || '註冊成功，請切換至登入頁';
    registerForm.reset();

    const emailInput = document.getElementById('emailInput');
    if (emailInput) emailInput.value = email;
  } catch (err) {
    feedbackEl.textContent = err.message || '註冊失敗';
  } finally {
    registerBtn.disabled = false;
    registerBtn.textContent = '確認註冊';
  }
});

const portalFocusBtn = document.getElementById('portalFocusBtn');
portalFocusBtn?.addEventListener('click', () => {
  switchAuthTab('login');
  focusEmailInput();
});

document.getElementById('searchGamesBtn')?.addEventListener('click', () => searchGames(1));
document.getElementById('prevPageBtn')?.addEventListener('click', () => changePage(-1));
document.getElementById('nextPageBtn')?.addEventListener('click', () => changePage(1));

switchAuthTab('login');
syncViewByAuthState();