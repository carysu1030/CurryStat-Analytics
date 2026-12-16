import {
  getAuthState,
  fillDemoCredentials,
  focusEmailInput,
  renderHeaderAuthBox,
  loginRequest,
  logoutRequest
} from './auth.js';
import { searchGames, changePage } from './games.js';

let hasLoadedDashboard = false;

async function handleLogout() {
  await logoutRequest();
  document.getElementById('loginError').textContent = '';
  syncViewByAuthState();
}

export function syncViewByAuthState() {
  const { token, user } = getAuthState();
  const loginGate = document.getElementById('loginGate');
  const dashboardApp = document.getElementById('dashboardApp');

  if (token && user) {
    loginGate.style.display = 'none';
    dashboardApp.style.display = 'block';
    renderHeaderAuthBox(handleLogout);
    if (!hasLoadedDashboard) {
      hasLoadedDashboard = true;
      searchGames(1);
    }
  } else {
    loginGate.style.display = 'grid';
    dashboardApp.style.display = 'none';
    hasLoadedDashboard = false;
  }
}

document.getElementById('loginForm').addEventListener('submit', async (event) => {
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

document.getElementById('useDemoBtn').addEventListener('click', fillDemoCredentials);
document.getElementById('portalFocusBtn').addEventListener('click', focusEmailInput);
document.getElementById('searchGamesBtn').addEventListener('click', () => searchGames(1));
document.getElementById('prevPageBtn').addEventListener('click', () => changePage(-1));
document.getElementById('nextPageBtn').addEventListener('click', () => changePage(1));

syncViewByAuthState();