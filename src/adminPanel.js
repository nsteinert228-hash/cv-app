// adminPanel.js — role-gated admin surface (Spec §4.8, §8.6; plan 2.3).
// Tabs: Reports · Users · Reviewers · Config · Events.
// Table reads/writes use the is_admin() RLS policies directly; hide/ban/
// strike-reset go through the admin-action edge function (service role).
import * as data from './murphData.js';
import { formatDuration } from './murphData.js';

export async function mountAdminPanel(container, ctx) {
  const role = await data.getMyReviewerRole();
  if (role !== 'admin') {
    container.innerHTML = `
      <section class="view">
        <h1 class="view-title">Admin</h1>
        <div class="card empty-state"><h3>Admins only</h3><p class="muted">This panel needs the admin role.</p></div>
      </section>`;
    return () => {};
  }

  const TABS = { reports: 'Reports', users: 'Users', reviewers: 'Reviewers', config: 'Config', events: 'Events' };
  let tab = 'reports';

  container.innerHTML = `
    <section class="view">
      <h1 class="view-title">Admin</h1>
      <div class="lb-chips" id="admTabs">
        ${Object.entries(TABS).map(([k, label]) => `<button class="chip admin-tab" data-tab="${k}" type="button">${label}</button>`).join('')}
      </div>
      <div id="admBody" class="mt-4"></div>
    </section>`;

  const body = () => container.querySelector('#admBody');
  const $ = (sel) => container.querySelector(sel);

  function setTab(next) {
    tab = next;
    container.querySelectorAll('.admin-tab').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
    ({ reports: renderReports, users: renderUsers, reviewers: renderReviewers, config: renderConfig, events: renderEvents })[tab]();
  }
  container.querySelectorAll('.admin-tab').forEach((b) => b.addEventListener('click', () => setTab(b.dataset.tab)));

  // ── Reports (§8.6) ──────────────────────────────────────────────────
  async function renderReports() {
    body().innerHTML = '<div class="muted">Loading reports…</div>';
    const reports = await data.getReports();
    const open = reports.filter((r) => !r.resolution);
    const closed = reports.filter((r) => r.resolution);
    if (!reports.length) {
      body().innerHTML = '<div class="card empty-state"><h3>No reports</h3><p class="muted">Nothing reported yet.</p></div>';
      return;
    }
    const row = (r) => {
      const a = r.murph_attempts;
      const hidden = a && Array.isArray(a.flags) && a.flags.some((f) => f && f.code === 'ADMIN_HIDDEN');
      return `
      <div class="card">
        <div class="row-between">
          <div>
            <div class="lb-name">${esc(a?.display_name_snapshot || 'Anonymous')}
              <span class="mono muted" style="margin-left:var(--space-2)">${esc(formatDuration(a?.total_time_seconds))}</span>
              ${hidden ? '<span class="chip chip-rejected">Hidden</span>' : ''}</div>
            <div class="muted" style="font-size:var(--text-sm)">Reported ${new Date(r.created_at).toLocaleString()}: “${esc(r.reason)}”</div>
            ${r.resolution ? `<div class="muted" style="font-size:var(--text-sm)">Resolved: ${esc(r.resolution)}</div>` : ''}
          </div>
          ${a ? `<button class="btn btn-ghost" data-view="${esc(a.id)}" type="button">View</button>` : ''}
        </div>
        ${!r.resolution && a ? `
        <div class="cta-row mt-4">
          <button class="btn ${hidden ? 'btn-ghost' : 'btn-danger'}" data-hide="${esc(a.id)}" data-report="${esc(r.id)}" type="button">${hidden ? 'Unhide' : 'Hide entry'}</button>
          <button class="btn btn-danger" data-ban="${esc(a.user_id)}" data-report="${esc(r.id)}" type="button">Ban user</button>
          <button class="btn btn-ghost" data-dismiss="${esc(r.id)}" type="button">Dismiss</button>
        </div>` : ''}
      </div>`;
    };
    body().innerHTML = `
      <h3>Open (${open.length})</h3>${open.map(row).join('') || '<p class="muted">Queue clear.</p>'}
      ${closed.length ? `<h3 class="mt-4">Resolved (${closed.length})</h3>${closed.slice(-10).map(row).join('')}` : ''}`;

    body().querySelectorAll('[data-view]').forEach((b) => b.addEventListener('click', () => ctx.navigate(`attempt/${b.dataset.view}`)));
    body().querySelectorAll('[data-hide]').forEach((b) => b.addEventListener('click', async () => {
      const hidden = b.textContent.trim() === 'Unhide';
      const reason = hidden ? null : prompt('Reason for hiding (athlete-invisible, audit only):');
      if (!hidden && !reason) return;
      await guard(async () => {
        await data.adminAction(hidden ? { action: 'unhide', attempt_id: b.dataset.hide } : { action: 'hide', attempt_id: b.dataset.hide, reason });
        await data.resolveReport(b.dataset.report, hidden ? 'unhidden' : `hidden: ${reason}`);
        ctx.toast(hidden ? 'Entry restored.' : 'Entry hidden.', 'success');
        renderReports();
      });
    }));
    body().querySelectorAll('[data-ban]').forEach((b) => b.addEventListener('click', async () => {
      const reason = prompt('Ban reason (this hides all their entries):');
      if (!reason) return;
      await guard(async () => {
        await data.adminAction({ action: 'ban', user_id: b.dataset.ban, reason });
        await data.resolveReport(b.dataset.report, `banned: ${reason}`);
        ctx.toast('User banned; entries hidden.', 'success');
        renderReports();
      });
    }));
    body().querySelectorAll('[data-dismiss]').forEach((b) => b.addEventListener('click', async () => {
      await guard(async () => {
        await data.resolveReport(b.dataset.dismiss, 'dismissed');
        renderReports();
      });
    }));
  }

  // ── Users (moderation by search; §8.5 strikes) ──────────────────────
  async function renderUsers() {
    body().innerHTML = `
      <div class="card">
        <div class="field"><label class="field-label" for="admUserQ">Search display names</label>
          <input class="field-input" id="admUserQ" type="search" placeholder="e.g. Nick"></div>
        <div id="admUserResults"></div>
      </div>`;
    const input = $('#admUserQ');
    let t = null;
    input.addEventListener('input', () => { clearTimeout(t); t = setTimeout(search, 300); });
    async function search() {
      const q = input.value.trim();
      const el = $('#admUserResults');
      if (!q) { el.innerHTML = ''; return; }
      const profiles = await data.searchProfiles(q);
      el.innerHTML = profiles.length ? profiles.map((p) => `
        <div class="row-between" style="padding:var(--space-2) 0;border-bottom:1px solid var(--border-subtle)">
          <div>
            <span>${esc(p.display_name)}</span>
            ${p.integrity_strikes ? `<span class="chip chip-rejected">${p.integrity_strikes} strike${p.integrity_strikes > 1 ? 's' : ''}</span>` : ''}
          </div>
          <div class="cta-row">
            <button class="btn btn-ghost" data-mkjudge="${esc(p.user_id)}" type="button">Make judge</button>
            ${p.integrity_strikes ? `<button class="btn btn-ghost" data-strikes="${esc(p.user_id)}" type="button">Reset strikes</button>` : ''}
            <button class="btn btn-danger" data-banuser="${esc(p.user_id)}" type="button">Ban</button>
            <button class="btn btn-ghost" data-unban="${esc(p.user_id)}" type="button">Unban</button>
          </div>
        </div>`).join('') : '<p class="muted mt-4">No matches.</p>';

      el.querySelectorAll('[data-mkjudge]').forEach((b) => b.addEventListener('click', () =>
        guard(async () => { await data.upsertReviewer(b.dataset.mkjudge, 'judge'); ctx.toast('Judge added.', 'success'); })));
      el.querySelectorAll('[data-strikes]').forEach((b) => b.addEventListener('click', () =>
        guard(async () => { await data.adminAction({ action: 'reset_strikes', user_id: b.dataset.strikes }); ctx.toast('Strikes reset.', 'success'); search(); })));
      el.querySelectorAll('[data-banuser]').forEach((b) => b.addEventListener('click', () => {
        const reason = prompt('Ban reason:');
        if (!reason) return;
        guard(async () => { await data.adminAction({ action: 'ban', user_id: b.dataset.banuser, reason }); ctx.toast('User banned.', 'success'); });
      }));
      el.querySelectorAll('[data-unban]').forEach((b) => b.addEventListener('click', () =>
        guard(async () => { await data.adminAction({ action: 'unban', user_id: b.dataset.unban }); ctx.toast('Ban lifted.', 'success'); })));
    }
  }

  // ── Reviewers ───────────────────────────────────────────────────────
  async function renderReviewers() {
    body().innerHTML = '<div class="muted">Loading reviewers…</div>';
    const reviewers = await data.listReviewers();
    body().innerHTML = `
      <div class="card">
        <h3>Review team (${reviewers.length})</h3>
        ${reviewers.map((r) => `
          <div class="row-between" style="padding:var(--space-2) 0;border-bottom:1px solid var(--border-subtle)">
            <div>${esc(r.display_name || r.user_id)} <span class="chip ${r.role === 'admin' ? 'chip-verified' : ''}">${esc(r.role)}</span></div>
            <div class="cta-row">
              <button class="btn btn-ghost" data-role="${esc(r.user_id)}" data-to="${r.role === 'admin' ? 'judge' : 'admin'}" type="button">Make ${r.role === 'admin' ? 'judge' : 'admin'}</button>
              <button class="btn btn-danger" data-remove="${esc(r.user_id)}" type="button">Remove</button>
            </div>
          </div>`).join('') || '<p class="muted">No reviewers yet.</p>'}
        <p class="field-hint">Add judges from the Users tab (search by display name).</p>
      </div>`;
    body().querySelectorAll('[data-role]').forEach((b) => b.addEventListener('click', () =>
      guard(async () => { await data.upsertReviewer(b.dataset.role, b.dataset.to); renderReviewers(); })));
    body().querySelectorAll('[data-remove]').forEach((b) => b.addEventListener('click', () =>
      guard(async () => { await data.removeReviewer(b.dataset.remove); renderReviewers(); })));
  }

  // ── Config (§6.3 thresholds; audit via updated_at trigger) ──────────
  async function renderConfig() {
    body().innerHTML = '<div class="muted">Loading config…</div>';
    const rows = await data.getAppConfig();
    body().innerHTML = `
      <div class="card">
        <h3>Plausibility thresholds</h3>
        <p class="field-hint">Values are JSON. finalize-submission reads these live; the client mirrors defaults for preview only.</p>
        ${rows.map((r) => `
          <div class="field admin-config-row">
            <label class="field-label">${esc(r.key)}
              <span class="muted" style="text-transform:none;letter-spacing:0"> · updated ${new Date(r.updated_at).toLocaleString()}</span></label>
            <div class="field-row" style="align-items:stretch">
              <input class="field-input mono" data-key="${esc(r.key)}" value="${esc(JSON.stringify(r.value))}">
              <button class="btn btn-ghost" data-save="${esc(r.key)}" type="button">Save</button>
            </div>
          </div>`).join('')}
      </div>`;
    body().querySelectorAll('[data-save]').forEach((b) => b.addEventListener('click', () => {
      const input = body().querySelector(`input[data-key="${b.dataset.save}"]`);
      let value;
      try { value = JSON.parse(input.value); } catch { ctx.toast('Not valid JSON.', 'error'); return; }
      guard(async () => { await data.setAppConfig(b.dataset.save, value); ctx.toast(`${b.dataset.save} saved.`, 'success'); renderConfig(); });
    }));
  }

  // ── Events (§8.2) ───────────────────────────────────────────────────
  async function renderEvents() {
    body().innerHTML = '<div class="muted">Loading events…</div>';
    const events = await data.getEvents();
    const rowInputs = (e = {}) => `
      <div class="field-row">
        <div class="field"><label class="field-label">Slug</label><input class="field-input" data-f="slug" value="${esc(e.slug || '')}" ${e.slug ? 'readonly' : ''}></div>
        <div class="field"><label class="field-label">Name</label><input class="field-input" data-f="name" value="${esc(e.name || '')}"></div>
      </div>
      <div class="field-row">
        <div class="field"><label class="field-label">Starts (UTC)</label><input class="field-input" data-f="starts_at" type="datetime-local" value="${toLocalInput(e.starts_at)}"></div>
        <div class="field"><label class="field-label">Ends (UTC)</label><input class="field-input" data-f="ends_at" type="datetime-local" value="${toLocalInput(e.ends_at)}"></div>
      </div>`;
    body().innerHTML = `
      ${events.map((e) => `
        <div class="card admin-event" data-id="${esc(e.id)}">
          ${rowInputs(e)}
          <button class="btn btn-ghost" data-saveevent="${esc(e.slug)}" type="button">Save</button>
        </div>`).join('')}
      <div class="card admin-event" id="admNewEvent">
        <h3>New event</h3>
        ${rowInputs()}
        <button class="btn btn-primary" data-saveevent="" type="button">Create</button>
      </div>`;
    body().querySelectorAll('[data-saveevent]').forEach((b) => b.addEventListener('click', () => {
      const card = b.closest('.admin-event');
      const get = (f) => card.querySelector(`[data-f="${f}"]`).value.trim();
      const fields = { slug: get('slug'), name: get('name'), starts_at: fromLocalInput(get('starts_at')), ends_at: fromLocalInput(get('ends_at')) };
      if (!fields.slug || !fields.name || !fields.starts_at || !fields.ends_at) { ctx.toast('All fields required.', 'error'); return; }
      guard(async () => { await data.upsertEvent(fields); ctx.toast(`Event ${fields.slug} saved.`, 'success'); renderEvents(); });
    }));
  }

  async function guard(fn) {
    try { await fn(); } catch (err) { ctx.toast(err.message || 'Action failed.', 'error'); }
  }

  setTab('reports');
  return () => {};
}

function toLocalInput(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
function fromLocalInput(v) { return v ? new Date(v).toISOString() : null; }

function esc(s) { const d = document.createElement('div'); d.textContent = s == null ? '' : String(s); return d.innerHTML; }
