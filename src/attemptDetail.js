// attemptDetail.js — public attempt page (Spec §4.2). Time, splits, division,
// date, rep-ledger summary (verified counts when verified). Run-map thumbnail
// ONLY when the owner opted in (static polyline-on-canvas, no map SDK). The
// AI-vs-claimed delta is shown only to the owner. NEVER the video (§9.3).
import * as data from './murphData.js';
import { formatDuration } from './murphData.js';
import { isExtraordinaryUnreviewed } from './plausibility.js';

export async function mountAttemptDetail(container, ctx) {
  const id = ctx.param;
  container.innerHTML = `<section class="view"><div class="muted">Loading attempt…</div></section>`;
  const a = await data.getPublicAttempt(id);
  if (!a) {
    container.innerHTML = `<section class="view"><div class="empty-state"><h3>Not found</h3><p class="muted">This attempt isn’t public or doesn’t exist.</p></div></section>`;
    return () => {};
  }
  const isOwner = ctx.user && ctx.user.id === a.user_id;
  const calisthenics = computeCalisthenics(a);

  const tierChip = a.tier === 'verified' ? '<span class="chip chip-verified">✓ Verified</span>'
    : a.tier === 'verified_pending' ? '<span class="chip chip-pending">Review pending</span>'
    : '<span class="chip chip-honor">Honor</span>';

  container.innerHTML = `
    <section class="view">
      <button class="btn btn-ghost" id="backBtn" type="button">← Board</button>
      <div class="card mt-4">
        <div class="row-between"><h1 class="view-title" style="margin:0">${esc(a.display_name_snapshot || 'Anonymous')}</h1>${tierChip}</div>
        <div class="mono" style="font-size:var(--text-4xl);font-weight:800;margin:var(--space-3) 0">${esc(formatDuration(a.total_time_seconds))}</div>
        <div class="lb-chips">${divisionChips(a)}</div>
        <div class="muted mt-4">${a.finished_at ? new Date(a.finished_at).toLocaleDateString() : ''}</div>
        ${isExtraordinaryUnreviewed(a.tier, a.flags || []) ? '<div class="chip chip-extraordinary mt-4">Unreviewed extraordinary time</div>' : ''}
      </div>

      <div class="card">
        <h3>Splits</h3>
        <div class="row-between"><span class="muted">Run 1</span><span class="mono">${esc(formatDuration(a.mile1_time_seconds))}</span></div>
        <div class="row-between"><span class="muted">Calisthenics</span><span class="mono">${esc(formatDuration(calisthenics))}</span></div>
        <div class="row-between"><span class="muted">Run 2</span><span class="mono">${esc(formatDuration(a.mile2_time_seconds))}</span></div>
        ${a.transition1_seconds != null ? `<div class="row-between"><span class="muted">Transitions</span><span class="mono">${a.transition1_seconds}s / ${a.transition2_seconds ?? '–'}s</span></div>` : ''}
      </div>

      <div class="card">
        <h3>Reps</h3>
        ${repRow('Pull-ups', a, 'pullups', isOwner)}
        ${repRow('Push-ups', a, 'pushups', isOwner)}
        ${repRow('Squats', a, 'squats', isOwner)}
      </div>

      ${a.map_opt_in ? '<div class="card"><h3>Route</h3><canvas id="mapCanvas" width="300" height="180" style="width:100%;max-width:300px;background:var(--bg-surface-2);border-radius:var(--radius-inner)"></canvas></div>' : ''}
      <p class="field-hint text-center">Video is private and never shown here. (§9.3)</p>
      ${ctx.user && !isOwner ? `
      <div class="text-center">
        <button class="link-btn muted" id="reportBtn" type="button" style="background:none;border:none;cursor:pointer;font-size:var(--text-sm)">Report this entry</button>
        <div id="reportForm" class="card" hidden>
          <div class="field"><label class="field-label" for="reportReason">What's wrong with this entry?</label>
            <textarea class="field-input" id="reportReason" rows="2" maxlength="500"></textarea></div>
          <button class="btn btn-primary" id="reportSubmit" type="button">Send report</button>
        </div>
      </div>` : ''}
    </section>`;

  container.querySelector('#backBtn').addEventListener('click', () => ctx.navigate('board'));
  if (a.map_opt_in) drawRouteMap(container, id);
  // Report → entry_reports → admin panel (§8.6).
  container.querySelector('#reportBtn')?.addEventListener('click', () => {
    container.querySelector('#reportForm').hidden = false;
  });
  container.querySelector('#reportSubmit')?.addEventListener('click', async () => {
    const reason = container.querySelector('#reportReason').value.trim();
    if (!reason) return;
    try {
      await data.reportEntry(id, reason);
      container.querySelector('#reportForm').innerHTML = '<p class="muted">Thanks — an admin will take a look.</p>';
    } catch {
      ctx.toast('Report failed — try again.', 'error');
    }
  });
  return () => {};
}

function computeCalisthenics(a) {
  if (a.total_time_seconds == null) return null;
  const legs = (a.mile1_time_seconds || 0) + (a.mile2_time_seconds || 0);
  const trans = (a.transition1_seconds || 0) + (a.transition2_seconds || 0);
  const c = a.total_time_seconds - legs - trans;
  return c > 0 && legs > 0 ? c : null;
}

function repRow(label, a, key, isOwner) {
  const verified = a[`verified_${key}`];
  const claimed = a[`claimed_${key}`];
  const ai = a[`ai_${key}`];
  const shown = verified ?? claimed ?? null;
  // AI-vs-claimed delta is owner-only (Spec §4.2).
  const delta = isOwner && ai != null && claimed != null && ai !== claimed
    ? ` <span class="chip chip-pending" title="AI counted ${ai}">Δ vs AI ${claimed - ai > 0 ? '+' : ''}${claimed - ai}</span>` : '';
  return `<div class="row-between"><span class="muted">${label}</span><span class="mono">${shown == null ? '—' : shown}${delta}</span></div>`;
}

function divisionChips(a) {
  const chips = [];
  if (a.division_vest) chips.push(`<span class="chip chip-vest">Vest ${a.vest_weight_lb ? Math.round(a.vest_weight_lb) + 'lb' : ''}</span>`);
  else chips.push('<span class="chip">No vest</span>');
  chips.push(`<span class="chip">${a.division_partition === 'unbroken' ? 'Unbroken' : 'Partitioned'}</span>`);
  if (a.age_bracket) chips.push(`<span class="chip">${esc(a.age_bracket)}</span>`);
  if (a.country) chips.push(`<span class="chip">${esc(a.country)}</span>`);
  return chips.join(' ');
}

// Static polyline-on-canvas (no map SDK). Samples come from the get_attempt_map
// RPC, which returns them only for an opted-in public attempt (or owner/reviewer).
async function drawRouteMap(container, attemptId) {
  const canvas = container.querySelector('#mapCanvas');
  if (!canvas) return;
  const samples = await data.getAttemptMap(attemptId, 1);
  if (!samples || !samples.length) { canvas.parentElement.querySelector('h3').insertAdjacentHTML('afterend', '<p class="field-hint">Route not shared.</p>'); return; }
  const lats = samples.map((s) => s[1]); const lngs = samples.map((s) => s[2]);
  const minLat = Math.min(...lats), maxLat = Math.max(...lats), minLng = Math.min(...lngs), maxLng = Math.max(...lngs);
  const pad = 12, w = canvas.width - pad * 2, h = canvas.height - pad * 2;
  const sx = (lng) => pad + (maxLng === minLng ? w / 2 : ((lng - minLng) / (maxLng - minLng)) * w);
  const sy = (lat) => pad + (maxLat === minLat ? h / 2 : (1 - (lat - minLat) / (maxLat - minLat)) * h);
  const ctx = canvas.getContext('2d');
  ctx.strokeStyle = '#C8FF00'; ctx.lineWidth = 2; ctx.beginPath();
  samples.forEach((s, i) => { const x = sx(s[2]), y = sy(s[1]); i ? ctx.lineTo(x, y) : ctx.moveTo(x, y); });
  ctx.stroke();
}

function esc(s) { const d = document.createElement('div'); d.textContent = s == null ? '' : String(s); return d.innerHTML; }
