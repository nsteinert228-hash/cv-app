// Murph app shell — hash router, auth state, and view mounting.
// Vanilla ES6, no framework. Each view module exports `mount(container, ctx)`
// and optionally returns a cleanup function. Views are dynamically imported so
// the board home stays light and modules can land incrementally.
import { BRAND, TAGLINE } from './brand.js';
import { getSupabaseClient, isSupabaseConfigured } from './supabase.js';
import { onAuthStateChange, signIn, signUp, signOut, getUser } from './auth.js';

// Route → { module, export }. A failed import renders a friendly placeholder,
// so partially-built routes never break the shell.
const ROUTES = {
  board:   { path: './leaderboard2.js',  fn: 'mountBoard',        title: 'Leaderboard' },
  record:  { path: './sessionUI.js',     fn: 'mountRecord',       title: 'Record Murph', auth: true },
  log:     { path: './quickLog.js',      fn: 'mountQuickLog',     title: 'Log a time',   auth: true },
  attempts:{ path: './myAttempts.js',    fn: 'mountMyAttempts',   title: 'My Attempts',  auth: true },
  profile: { path: './profileView.js',   fn: 'mountProfile',      title: 'Profile',      auth: true },
  attempt: { path: './attemptDetail.js', fn: 'mountAttemptDetail',title: 'Attempt' },
};

let _currentUser = null;
let _cleanup = null;
let _booted = false;

const root = () => document.getElementById('appRoot');

// ── Toast ──────────────────────────────────────────────
let _toastTimer = null;
export function toast(message, type = '') {
  let el = document.getElementById('appToast');
  if (!el) {
    el = document.createElement('div');
    el.id = 'appToast';
    document.body.appendChild(el);
  }
  el.className = `toast ${type ? 'toast-' + type : ''}`;
  el.textContent = message;
  el.hidden = false;
  clearTimeout(_toastTimer);
  _toastTimer = setTimeout(() => { el.hidden = true; }, 3600);
}

// ── Router ─────────────────────────────────────────────
function parseHash() {
  const raw = (location.hash || '#/board').replace(/^#\/?/, '');
  const [route, ...rest] = raw.split('/');
  return { route: route || 'board', param: rest.join('/') || null };
}

export function navigate(route) {
  location.hash = `#/${route}`;
}

const ctx = {
  get user() { return _currentUser; },
  get supabase() { return getSupabaseClient(); },
  navigate,
  toast,
  openAuth: () => openAuthModal(),
  requireAuth() {
    if (!_currentUser) { openAuthModal(); return false; }
    return true;
  },
};

function setActiveNav(route) {
  document.querySelectorAll('.nav-link').forEach((a) => {
    a.classList.toggle('active', a.dataset.route === route);
  });
}

function renderPlaceholder(title, note) {
  root().innerHTML = `
    <section class="view">
      <h1 class="view-title">${escapeHtml(title)}</h1>
      <div class="card empty-state">
        <h3>Coming together</h3>
        <p class="muted">${escapeHtml(note || 'This screen is being built.')}</p>
      </div>
    </section>`;
}

async function renderRoute() {
  const { route, param } = parseHash();
  const def = ROUTES[route] || ROUTES.board;

  // Run any previous view's cleanup.
  if (typeof _cleanup === 'function') { try { _cleanup(); } catch {} _cleanup = null; }
  setActiveNav(route);
  root().focus({ preventScroll: true });

  if (def.auth && !_currentUser) {
    renderAuthGate(def.title);
    return;
  }

  try {
    const mod = await import(def.path);
    const mount = mod[def.fn];
    if (typeof mount !== 'function') throw new Error(`${def.path} missing ${def.fn}`);
    _cleanup = await mount(root(), { ...ctx, param });
  } catch (err) {
    console.warn(`Route "${route}" not ready:`, err);
    if (route === 'board') renderHomeFallback();
    else renderPlaceholder(def.title, 'This screen isn’t available yet in this build.');
  }
}

// Built-in home shown until leaderboard2.js (1.5) is present. Seeds the two
// core CTAs and the honor-logging empty state (Spec §4.1).
function renderHomeFallback() {
  root().innerHTML = `
    <section class="view">
      <div class="hero">
        <h1 class="hero-title">${escapeHtml(BRAND)}</h1>
        <p class="hero-sub">${escapeHtml(TAGLINE)}</p>
        <div class="cta-row">
          <button class="btn btn-primary btn-lg" id="ctaRecord" type="button">Record Murph</button>
          <button class="btn btn-ghost btn-lg" id="ctaLog" type="button">Log a time</button>
        </div>
      </div>
      <div class="card empty-state">
        <h3>No entries yet</h3>
        <p class="muted">Be the first on the board — log a time in 60 seconds, or record a verified attempt.</p>
      </div>
    </section>`;
  document.getElementById('ctaRecord')?.addEventListener('click', () => navigate('record'));
  document.getElementById('ctaLog')?.addEventListener('click', () => navigate('log'));
}

function renderAuthGate(title) {
  root().innerHTML = `
    <section class="view">
      <h1 class="view-title">${escapeHtml(title)}</h1>
      <div class="card text-center">
        <p class="muted">Sign in to continue.</p>
        <button class="btn btn-primary mt-4" id="gateSignIn" type="button">Sign in / Create account</button>
      </div>
    </section>`;
  document.getElementById('gateSignIn')?.addEventListener('click', openAuthModal);
}

// ── Auth modal ─────────────────────────────────────────
function openAuthModal() {
  if (!isSupabaseConfigured()) { toast('Auth is not configured in this build.', 'error'); return; }
  const mountEl = document.getElementById('authModalRoot');
  mountEl.innerHTML = `
    <div class="modal-backdrop" id="authBackdrop">
      <div class="modal" role="dialog" aria-modal="true" aria-labelledby="authTitle">
        <h2 class="modal-title" id="authTitle">Sign in</h2>
        <form id="authForm">
          <div class="field">
            <label class="field-label" for="authEmail">Email</label>
            <input class="field-input" type="email" id="authEmail" required autocomplete="email">
          </div>
          <div class="field">
            <label class="field-label" for="authPassword">Password</label>
            <input class="field-input" type="password" id="authPassword" required minlength="6" autocomplete="current-password">
          </div>
          <div class="field-error" id="authError" hidden></div>
          <button class="btn btn-primary btn-block" type="submit" id="authSubmit">Sign in</button>
          <p class="text-center mt-4 muted" style="font-size:var(--text-sm)">
            <button type="button" class="link-btn" id="authToggle" style="background:none;border:none;color:var(--accent);cursor:pointer">
              Need an account? Create one
            </button>
          </p>
        </form>
        <button class="btn btn-ghost btn-block mt-4" type="button" id="authCancel">Cancel</button>
      </div>
    </div>`;

  let mode = 'signin';
  const form = document.getElementById('authForm');
  const errEl = document.getElementById('authError');
  const submitBtn = document.getElementById('authSubmit');
  const title = document.getElementById('authTitle');
  const toggle = document.getElementById('authToggle');

  const close = () => { mountEl.innerHTML = ''; };
  document.getElementById('authCancel').addEventListener('click', close);
  document.getElementById('authBackdrop').addEventListener('click', (e) => {
    if (e.target.id === 'authBackdrop') close();
  });
  toggle.addEventListener('click', () => {
    mode = mode === 'signin' ? 'signup' : 'signin';
    title.textContent = mode === 'signin' ? 'Sign in' : 'Create account';
    submitBtn.textContent = mode === 'signin' ? 'Sign in' : 'Create account';
    toggle.textContent = mode === 'signin' ? 'Need an account? Create one' : 'Have an account? Sign in';
    // SPEC-GAP §9.1: 18+ age gate at signup is added with the profile/DOB
    // work in 1.5; basic email/password here keeps the shell usable.
  });

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    errEl.hidden = true;
    submitBtn.disabled = true;
    const email = document.getElementById('authEmail').value.trim();
    const password = document.getElementById('authPassword').value;
    try {
      if (mode === 'signin') await signIn(email, password);
      else { await signUp(email, password); toast('Check your email to confirm your account.', 'success'); }
      close();
    } catch (err) {
      errEl.textContent = err.message || 'Authentication failed.';
      errEl.hidden = false;
    } finally {
      submitBtn.disabled = false;
    }
  });
}

// ── Auth state wiring ──────────────────────────────────
function applyAuthState(user) {
  _currentUser = user;
  document.querySelectorAll('.auth-only').forEach((el) => { el.hidden = !user; });
  const authBtn = document.getElementById('authBtn');
  if (authBtn) {
    authBtn.textContent = user ? 'Sign out' : 'Sign in';
    authBtn.onclick = user
      ? async () => { await signOut(); navigate('board'); }
      : openAuthModal;
  }
}

// ── Boot ───────────────────────────────────────────────
function setBrand() {
  document.querySelectorAll('.brand-mark, .boot-wordmark').forEach((el) => { el.textContent = BRAND.toUpperCase(); });
  document.title = `${BRAND} — ${TAGLINE}`;
}

async function boot() {
  if (_booted) return;
  _booted = true;
  setBrand();

  // Seed auth state, then keep it live.
  try { applyAuthState(await getUser()); } catch { applyAuthState(null); }
  onAuthStateChange((user) => {
    const wasAuthed = !!_currentUser;
    applyAuthState(user);
    // Re-render if auth status changed an auth-gated view.
    if (wasAuthed !== !!user) renderRoute();
  });

  window.addEventListener('hashchange', renderRoute);
  if (!location.hash) location.hash = '#/board';
  await renderRoute();

  if (window.dismissLoadingScreen) window.dismissLoadingScreen();
}

export function escapeHtml(str) {
  const div = document.createElement('div');
  div.textContent = str == null ? '' : String(str);
  return div.innerHTML;
}

boot();
