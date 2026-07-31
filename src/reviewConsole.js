// reviewConsole.js — the judge's console (Spec §7, execution plan 2.1).
// Two screens behind one route:
//   #/review          → queue (oldest-first, flag chips, claim locks)
//   #/review/<id>     → workspace (player + enforced watch protocol + decision)
//
// Protocol maths is imported from reviewLogic.js — the SAME module the
// review-action edge function loads — so what the checklist shows and what
// the server will accept cannot drift. The console tracks watched intervals
// locally (WatchTracker below), gates the decision buttons on local coverage,
// and the server re-validates the submitted intervals on decide.
import * as data from './murphData.js';
import { formatDuration } from './murphData.js';
import {
  assembleWatchList, validateCoverage, activeClaim, claimIsActive,
  repShortfallPct, CLAIM_EXPIRY_MS, REJECT_TAXONOMY, MURPH_TARGETS,
} from './reviewLogic.js';
import { FLAGS } from './plausibility.js';

// ── WatchTracker — pure, exported for tests ──────────────────────────
// Accumulates [{part, start_ms, end_ms}] from player timeupdate ticks.
// A tick extends the open interval only if the media advanced by roughly
// wall-clock × playback-rate (plus slack for sparse timeupdate events);
// anything else — seeks, part switches, backward jumps — closes it and
// opens a new one. Pauses/seeks should call break_() explicitly too.
export const TICK_SLACK_MS = 1500;

export class WatchTracker {
  constructor() {
    this.closed = [];
    this.open = null;      // {part, start_ms, end_ms, wall_ms}
  }
  tick(part, mediaMs, wallMs, rate = 1) {
    const o = this.open;
    if (o && o.part === part) {
      const mediaDelta = mediaMs - o.end_ms;
      const wallDelta = Math.max(0, wallMs - o.wall_ms);
      const continuous = mediaDelta >= 0 && mediaDelta <= wallDelta * rate + TICK_SLACK_MS;
      if (continuous) { o.end_ms = mediaMs; o.wall_ms = wallMs; return; }
    }
    this.break_();
    this.open = { part, start_ms: mediaMs, end_ms: mediaMs, wall_ms: wallMs };
  }
  break_() {
    if (this.open && this.open.end_ms > this.open.start_ms) {
      this.closed.push({ part: this.open.part, start_ms: this.open.start_ms, end_ms: this.open.end_ms });
    }
    this.open = null;
  }
  intervals() {
    const all = this.closed.slice();
    if (this.open && this.open.end_ms > this.open.start_ms) {
      all.push({ part: this.open.part, start_ms: this.open.start_ms, end_ms: this.open.end_ms });
    }
    return all;
  }
}

// ── Small pure helpers (exported for tests) ──────────────────────────
// Queue claim state for one attempt, from the reviewer's point of view.
export function claimState(attempt, reviews, myId, nowMs) {
  const holder = activeClaim(reviews || [], nowMs);
  const isAppeal = attempt.tier === 'rejected';
  if (holder && holder.reviewer_id === myId) return { state: 'mine', isAppeal, holder };
  if (holder) return { state: 'locked', isAppeal, holder };
  return { state: 'open', isAppeal, holder: null };
}

// The adjusted payload for a verify decision: null when nothing differs
// from the athlete's claim/declared division. noteRequired mirrors (and is
// stricter than) the server's adjustments_require_note rule.
export function buildAdjusted(attempt, inputs) {
  const adjusted = {};
  for (const ex of ['pullups', 'pushups', 'squats']) {
    const v = inputs[`verified_${ex}`];
    if (v != null && v !== attempt[`claimed_${ex}`]) adjusted[`verified_${ex}`] = v;
  }
  if (inputs.division_vest != null && inputs.division_vest !== attempt.division_vest) adjusted.division_vest = inputs.division_vest;
  if (inputs.vest_weight_lb != null && Number(inputs.vest_weight_lb) !== Number(attempt.vest_weight_lb || 0)) adjusted.vest_weight_lb = Number(inputs.vest_weight_lb);
  if (inputs.division_partition && inputs.division_partition !== attempt.division_partition) adjusted.division_partition = inputs.division_partition;
  const any = Object.keys(adjusted).length > 0;
  return { adjusted: any ? adjusted : null, noteRequired: any };
}

// Rep judgments wire shape: export-labels reads review.adjusted.rep_judgments
// as [{idx, verdict}] — keep this the single place that builds it.
export function judgmentsArray(judgments) {
  return Object.entries(judgments || {}).map(([idx, verdict]) => ({ idx: Number(idx), verdict }));
}

export function fmtMs(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

const REJECT_LABELS = {
  missing_work: 'Missing work (rep shortfall > allowed)',
  standards: 'Standards (systematic ROM failure)',
  discontinuity: 'Discontinuity (video/timeline breaks)',
  wrong_division: 'Wrong division',
  unreadable: 'Unreadable (cannot judge from video)',
  integrity: 'Integrity (deliberate misrepresentation)',
};

const KIND_LABELS = {
  session_start: 'Start', segment_head: 'Segment', norep: 'No-rep',
  gap_boundary: 'Gap', random: 'Spot-check', final: 'Finish',
};

// ── Route entry ───────────────────────────────────────────────────────
export async function mountReviewConsole(container, ctx) {
  const role = await data.getMyReviewerRole();
  if (!role) {
    container.innerHTML = `
      <section class="view">
        <h1 class="view-title">Review</h1>
        <div class="card empty-state">
          <h3>Judges only</h3>
          <p class="muted">This console is for the review team. If you should have access, ask an admin to add you.</p>
        </div>
      </section>`;
    return () => {};
  }
  return ctx.param
    ? mountWorkspace(container, ctx, role)
    : mountQueue(container, ctx, role);
}

// ── Queue (§7.2) ──────────────────────────────────────────────────────
async function mountQueue(container, ctx) {
  container.innerHTML = `<section class="view"><h1 class="view-title">Review queue</h1><div class="muted">Loading queue…</div></section>`;
  const [queue, session] = await Promise.all([
    data.getReviewQueue(),
    ctx.supabase.auth.getSession().then((r) => r.data.session),
  ]);
  const myId = session?.user?.id;
  const nowMs = Date.now();

  if (!queue.length) {
    container.innerHTML = `
      <section class="view">
        <h1 class="view-title">Review queue</h1>
        <div class="card empty-state"><h3>Queue clear</h3><p class="muted">No attempts waiting for review.</p></div>
      </section>`;
    return () => {};
  }

  const rows = queue.map((a) => {
    const cs = claimState(a, a.reviews, myId, nowMs);
    const own = a.user_id === myId;
    const flags = (Array.isArray(a.flags) ? a.flags : [])
      .map((f) => flagChip(f)).join(' ');
    const badges = [
      cs.isAppeal ? '<span class="chip chip-rejected">Appeal</span>' : '',
      a.needs_info_response ? '<span class="chip chip-pending">Athlete replied</span>' : '',
      cs.state === 'locked' ? `<span class="chip">🔒 Claimed</span>` : '',
      cs.state === 'mine' ? '<span class="chip chip-verified">Your claim</span>' : '',
      own ? '<span class="chip">Your attempt</span>' : '',
    ].filter(Boolean).join(' ');
    const when = a.server_finished_at || a.created_at;
    const disabled = own || cs.state === 'locked';
    return `
      <div class="card review-queue-row" data-id="${esc(a.id)}">
        <div class="row-between">
          <div>
            <div class="lb-name">${esc(a.display_name_snapshot || 'Anonymous')}
              <span class="mono muted" style="margin-left:var(--space-2)">${esc(formatDuration(a.total_time_seconds))}</span></div>
            <div class="muted" style="font-size:var(--text-sm)">Submitted ${when ? new Date(when).toLocaleString() : '—'}</div>
          </div>
          <button class="btn ${disabled ? 'btn-ghost' : 'btn-primary'}" data-open="${esc(a.id)}" ${disabled ? 'disabled' : ''} type="button">
            ${cs.state === 'mine' ? 'Resume' : own ? 'Own attempt' : cs.state === 'locked' ? 'Locked' : 'Review'}
          </button>
        </div>
        <div class="lb-chips mt-4">${badges} ${flags}</div>
      </div>`;
  }).join('');

  container.innerHTML = `
    <section class="view">
      <h1 class="view-title">Review queue</h1>
      <p class="muted">Oldest first. Flags annotate — they don't prioritize. (§7.2)</p>
      ${rows}
    </section>`;

  container.querySelectorAll('[data-open]').forEach((btn) => {
    btn.addEventListener('click', () => ctx.navigate(`review/${btn.dataset.open}`));
  });
  return () => {};
}

function flagChip(f) {
  if (!f || !f.code) return '';
  const def = FLAGS[f.code];
  const cls = (f.severity || def?.severity) === 'block' ? 'chip-rejected'
    : (f.severity || def?.severity) === 'review' ? 'chip-pending' : '';
  return `<span class="chip ${cls}" title="${esc(def?.description || '')}">${esc(def?.label || f.code)}</span>`;
}

// ── Workspace (§7.3) ──────────────────────────────────────────────────
async function mountWorkspace(container, ctx, role) {
  const attemptId = ctx.param;
  container.innerHTML = `<section class="view"><div class="muted">Loading attempt…</div></section>`;

  const [attempt, children, session] = await Promise.all([
    data.getAttempt(attemptId),
    data.getAttemptChildren(attemptId),
    ctx.supabase.auth.getSession().then((r) => r.data.session),
  ]);
  const myId = session?.user?.id;
  if (!attempt || !children) {
    container.innerHTML = `<section class="view"><div class="card empty-state"><h3>Not found</h3><p class="muted">Attempt unavailable.</p></div></section>`;
    return () => {};
  }

  const { segments, repEvents, videos, tracks } = children;
  let reviews = children.reviews;
  const flags = Array.isArray(attempt.flags) ? attempt.flags : [];
  // Same inputs, same module, same list the server derives on decide.
  const watchList = assembleWatchList({ attemptId, segments, repEvents, flags });
  const tracker = new WatchTracker();
  const judgments = {};              // rep event idx → 'confirmed' | 'overturned'
  const timers = [];
  let currentPart = null;
  let decided = false;

  const parts = videos.filter((v) => v.status !== 'deleted');
  const flaggedReps = repEvents.filter((e) => !e.accepted);

  container.innerHTML = `
    <section class="view review-workspace">
      <button class="btn btn-ghost" id="rwBack" type="button">← Queue</button>
      <div class="row-between mt-4">
        <h1 class="view-title" style="margin:0">${esc(attempt.display_name_snapshot || 'Anonymous')}
          <span class="mono" style="font-size:var(--text-xl);margin-left:var(--space-2)">${esc(formatDuration(attempt.total_time_seconds))}</span></h1>
        <div id="rwClaim"></div>
      </div>
      <div class="lb-chips">${attempt.tier === 'rejected' ? '<span class="chip chip-rejected">Appeal</span>' : ''}${flags.map(flagChip).join(' ')}</div>
      ${attempt.needs_info_response ? `<div class="card mt-4"><h3>Athlete reply</h3><p>${esc(attempt.needs_info_response)}</p></div>` : ''}

      <div class="review-grid mt-4">
        <div class="review-main">
          <div class="card review-player-card">
            ${parts.length ? `
              <video id="rwVideo" class="review-video" controls playsinline preload="metadata"></video>
              <div class="review-player-bar">
                <div id="rwParts" class="lb-chips">${parts.map((v, i) => `<button class="chip review-part-btn" data-part="${v.part_index}" type="button">Part ${i + 1}</button>`).join('')}</div>
                <div class="review-speed">
                  ${[1, 2, 4, 8].map((r) => `<button class="chip review-rate-btn" data-rate="${r}" type="button">${r}×</button>`).join('')}
                  <button class="chip" id="rwStepBack" type="button" title="Frame back">⏮︎</button>
                  <button class="chip" id="rwStepFwd" type="button" title="Frame forward">⏭︎</button>
                </div>
              </div>
              <div class="review-chapters" id="rwChapters" title="Segments"></div>
            ` : '<div class="empty-state"><h3>No video</h3><p class="muted">No playable parts for this attempt.</p></div>'}
          </div>

          <div class="card">
            <div class="row-between"><h3 style="margin:0">Watch protocol</h3><span class="muted" id="rwCoverage"></span></div>
            <p class="field-hint">Every window must be watched before you can decide. Spot-checks are seeded per attempt — they can't be skipped. (§7.3)</p>
            <div id="rwChecklist"></div>
          </div>

          <div class="card" id="rwDecisionCard">
            <h3>Decision</h3>
            <div class="cta-row">
              <button class="btn btn-primary" id="rwVerifyBtn" type="button" disabled>Verify</button>
              <button class="btn btn-danger" id="rwRejectBtn" type="button" disabled>Reject</button>
              <button class="btn btn-ghost" id="rwInfoBtn" type="button" disabled>Needs info</button>
            </div>
            <div id="rwDecisionPanel"></div>
          </div>
        </div>

        <div class="review-side">
          <div class="card">
            <h3>Counts</h3>
            ${['pullups', 'pushups', 'squats'].map((ex) => `
              <div class="row-between"><span class="muted">${ex}</span>
                <span class="mono">${attempt[`claimed_${ex}`] ?? '—'} claimed · ${attempt[`ai_${ex}`] ?? '—'} AI</span></div>`).join('')}
          </div>
          <div class="card">
            <h3>Runs</h3>
            <div class="row-between"><span class="muted">Run 1</span><span class="mono">${esc(formatDuration(attempt.mile1_time_seconds))}${trackMeta(tracks, 1)}</span></div>
            <div class="row-between"><span class="muted">Run 2</span><span class="mono">${esc(formatDuration(attempt.mile2_time_seconds))}${trackMeta(tracks, 2)}</span></div>
            <div class="row-between"><span class="muted">Source</span><span class="mono">${esc(attempt.run_source)}</span></div>
            <canvas id="rwMap" width="280" height="150" class="review-map"></canvas>
          </div>
          <div class="card">
            <div class="row-between"><h3 style="margin:0">Rep ledger</h3><span class="muted">${flaggedReps.length} flagged</span></div>
            <p class="field-hint">Confirm or overturn each AI no-rep — this feeds the labeled-data flywheel. (§7.5)</p>
            <div id="rwLedger" class="review-ledger"></div>
          </div>
        </div>
      </div>
    </section>`;

  const $ = (sel) => container.querySelector(sel);
  const video = $('#rwVideo');

  // ── Claim banner ────────────────────────────────────────────────────
  function renderClaim() {
    const nowMs = Date.now();
    const holder = activeClaim(reviews, nowMs);
    const el = $('#rwClaim');
    if (decided) { el.innerHTML = '<span class="chip chip-verified">Decided</span>'; return; }
    if (holder && holder.reviewer_id === myId) {
      const left = CLAIM_EXPIRY_MS - (nowMs - new Date(holder.claimed_at).getTime());
      el.innerHTML = `<span class="chip ${left < 5 * 60_000 ? 'chip-pending' : 'chip-verified'}">Claim · ${fmtMs(left)} left</span>`;
    } else if (holder) {
      el.innerHTML = '<span class="chip">🔒 Claimed by another judge</span>';
    } else {
      el.innerHTML = `<button class="btn btn-primary" id="rwClaimBtn" type="button">Claim review</button>`;
      $('#rwClaimBtn').addEventListener('click', doClaim);
    }
    updateDecisionGate();
  }
  async function doClaim() {
    try {
      await data.reviewAction({ action: 'claim', attempt_id: attemptId });
      reviews = (await data.getAttemptChildren(attemptId)).reviews;
      ctx.toast('Claimed — 30 minutes on the clock.', 'success');
    } catch (err) {
      ctx.toast(claimError(err), 'error');
    }
    renderClaim();
  }
  timers.push(setInterval(renderClaim, 15_000));

  // ── Player ──────────────────────────────────────────────────────────
  const urlCache = new Map();  // part → {url, fetchedAt}
  async function loadPart(part, seekMs = null) {
    if (!video) return;
    tracker.break_();
    let entry = urlCache.get(part);
    // Signed URLs live 1 h; refresh at 50 min.
    if (!entry || Date.now() - entry.fetchedAt > 50 * 60_000) {
      try {
        const res = await data.getVideoUrl(attemptId, part);
        entry = { url: res.url, fetchedAt: Date.now() };
        urlCache.set(part, entry);
      } catch (err) {
        ctx.toast(`Video unavailable: ${err.message}`, 'error');
        return;
      }
    }
    const changed = currentPart !== part;
    currentPart = part;
    container.querySelectorAll('.review-part-btn').forEach((b) => b.classList.toggle('active', Number(b.dataset.part) === part));
    if (changed || video.src !== entry.url) {
      video.src = entry.url;
      await new Promise((res) => { video.addEventListener('loadedmetadata', res, { once: true }); });
      renderChapters();
    }
    if (seekMs != null) video.currentTime = seekMs / 1000;
  }
  function renderChapters() {
    const bar = $('#rwChapters');
    if (!bar || !video?.duration) return;
    const durMs = video.duration * 1000;
    const spans = segments
      .filter((s) => (s.video_part ?? 0) === currentPart && s.video_offset_start_ms != null)
      .map((s) => {
        const end = s.video_offset_end_ms ?? durMs;
        return `<div class="review-chapter ex-${esc(s.exercise)}" title="${esc(s.exercise)} #${s.seq}"
          style="left:${(s.video_offset_start_ms / durMs) * 100}%;width:${Math.max(0.5, ((end - s.video_offset_start_ms) / durMs) * 100)}%"></div>`;
      }).join('');
    bar.innerHTML = spans;
    bar.onclick = (e) => {
      const rect = bar.getBoundingClientRect();
      video.currentTime = ((e.clientX - rect.left) / rect.width) * video.duration;
    };
  }
  if (video) {
    video.addEventListener('timeupdate', () => {
      if (currentPart == null || video.paused || video.seeking) return;
      tracker.tick(currentPart, video.currentTime * 1000, Date.now(), video.playbackRate);
      throttledCoverage();
    });
    video.addEventListener('pause', () => tracker.break_());
    video.addEventListener('seeking', () => tracker.break_());
    container.querySelectorAll('.review-part-btn').forEach((b) => b.addEventListener('click', () => loadPart(Number(b.dataset.part))));
    container.querySelectorAll('.review-rate-btn').forEach((b) => b.addEventListener('click', () => {
      video.playbackRate = Number(b.dataset.rate);
      container.querySelectorAll('.review-rate-btn').forEach((x) => x.classList.toggle('active', x === b));
    }));
    $('#rwStepBack').addEventListener('click', () => { video.pause(); video.currentTime = Math.max(0, video.currentTime - 1 / 30); });
    $('#rwStepFwd').addEventListener('click', () => { video.pause(); video.currentTime += 1 / 30; });
    if (parts.length) loadPart(parts[0].part_index);
  }

  // ── Watch checklist ─────────────────────────────────────────────────
  let lastCoverageAt = 0;
  function throttledCoverage() {
    if (Date.now() - lastCoverageAt < 1000) return;
    lastCoverageAt = Date.now();
    renderChecklist();
  }
  function renderChecklist() {
    const { missing } = validateCoverage(watchList, tracker.intervals());
    const missingSet = new Set(missing);
    $('#rwChecklist').innerHTML = watchList.map((w) => {
      const done = !missingSet.has(w.id);
      return `
        <div class="review-check ${done ? 'done' : ''}">
          <span class="review-check-mark">${done ? '✓' : '○'}</span>
          <span class="chip">${esc(KIND_LABELS[w.kind] || w.kind)}</span>
          <span class="review-check-label">${esc(w.label)}</span>
          <span class="mono muted">${fmtMs(w.start_ms)}–${fmtMs(w.end_ms)}${parts.length > 1 ? ` · P${w.part + 1}` : ''}</span>
          <button class="btn btn-ghost review-jump" data-part="${w.part}" data-ms="${w.start_ms}" type="button">▶</button>
        </div>`;
    }).join('');
    $('#rwCoverage').textContent = `${watchList.length - missing.length}/${watchList.length} watched`;
    container.querySelectorAll('.review-jump').forEach((b) => b.addEventListener('click', async () => {
      await loadPart(Number(b.dataset.part), Number(b.dataset.ms));
      video?.play().catch(() => {});
    }));
    updateDecisionGate();
  }
  renderChecklist();

  // ── Rep ledger (§7.5) ───────────────────────────────────────────────
  function renderLedger() {
    const rows = flaggedReps.length ? flaggedReps : [];
    $('#rwLedger').innerHTML = rows.length ? rows.map((e) => {
      const j = judgments[e.idx];
      return `
        <div class="review-rep ${j ? 'judged' : ''}">
          <span class="chip chip-pending">${esc(e.exercise)}</span>
          <span class="review-check-label">${esc(e.norep_reason || 'no-rep')}</span>
          <button class="btn btn-ghost review-jump-rep" data-idx="${e.idx}" type="button" ${e.video_offset_ms == null ? 'disabled' : ''}>▶</button>
          <button class="btn ${j === 'confirmed' ? 'btn-primary' : 'btn-ghost'}" data-judge="confirmed" data-idx="${e.idx}" type="button">No-rep</button>
          <button class="btn ${j === 'overturned' ? 'btn-primary' : 'btn-ghost'}" data-judge="overturned" data-idx="${e.idx}" type="button">Counts</button>
        </div>`;
    }).join('') : '<p class="muted">No AI-flagged reps.</p>';
    container.querySelectorAll('[data-judge]').forEach((b) => b.addEventListener('click', () => {
      judgments[Number(b.dataset.idx)] = b.dataset.judge;
      renderLedger();
    }));
    container.querySelectorAll('.review-jump-rep').forEach((b) => b.addEventListener('click', () => {
      const e = repEvents.find((x) => x.idx === Number(b.dataset.idx));
      if (e && e.video_offset_ms != null) {
        loadPart(e.video_part ?? 0, Math.max(0, e.video_offset_ms - 3000)).then(() => video?.play().catch(() => {}));
      }
    }));
  }
  renderLedger();

  // ── Map (reviewers always see it, §7.3) ─────────────────────────────
  drawMap($('#rwMap'), attemptId);

  // ── Decisions ───────────────────────────────────────────────────────
  function coverageComplete() {
    return validateCoverage(watchList, tracker.intervals()).complete;
  }
  function holdsClaim() {
    const holder = activeClaim(reviews, Date.now());
    return !!holder && holder.reviewer_id === myId;
  }
  function updateDecisionGate() {
    const ok = !decided && holdsClaim() && coverageComplete();
    ['#rwVerifyBtn', '#rwRejectBtn', '#rwInfoBtn'].forEach((s) => { const b = $(s); if (b) b.disabled = !ok; });
    const card = $('#rwDecisionCard');
    if (card) {
      let hint = card.querySelector('.review-gate-hint');
      if (!ok && !decided) {
        const why = !holdsClaim() ? 'Claim the review to decide.' : 'Complete the watch protocol to unlock decisions.';
        if (!hint) { hint = document.createElement('p'); hint.className = 'field-hint review-gate-hint'; card.querySelector('.cta-row').after(hint); }
        hint.textContent = why;
      } else if (hint) hint.remove();
    }
  }

  $('#rwVerifyBtn').addEventListener('click', () => renderDecisionPanel('verify'));
  $('#rwRejectBtn').addEventListener('click', () => renderDecisionPanel('reject'));
  $('#rwInfoBtn').addEventListener('click', () => renderDecisionPanel('needs_info'));

  function renderDecisionPanel(kind) {
    const panel = $('#rwDecisionPanel');
    if (kind === 'verify') {
      panel.innerHTML = `
        <div class="mt-4">
          <div class="field-row">
            ${['pullups', 'pushups', 'squats'].map((ex) => `
              <div class="field"><label class="field-label">${ex} (claimed ${attempt[`claimed_${ex}`] ?? '—'}, AI ${attempt[`ai_${ex}`] ?? '—'})</label>
                <input class="field-input" type="number" min="0" max="999" id="rwV_${ex}" value="${attempt[`claimed_${ex}`] ?? attempt[`ai_${ex}`] ?? ''}"></div>`).join('')}
          </div>
          <div class="field-row">
            <div class="checkbox-field"><input type="checkbox" id="rwV_vest" ${attempt.division_vest ? 'checked' : ''}><label for="rwV_vest">Vest</label></div>
            <div class="field"><label class="field-label">Vest lb</label><input class="field-input" type="number" min="0" max="60" id="rwV_vestlb" value="${attempt.vest_weight_lb ?? ''}"></div>
            <div class="field"><label class="field-label">Partition</label>
              <select class="field-input" id="rwV_part">
                <option value="partitioned" ${attempt.division_partition === 'partitioned' ? 'selected' : ''}>Partitioned</option>
                <option value="unbroken" ${attempt.division_partition === 'unbroken' ? 'selected' : ''}>Unbroken</option>
              </select></div>
          </div>
          <div class="field"><label class="field-label">Note (required when adjusting)</label>
            <textarea class="field-input" id="rwNote" rows="2"></textarea></div>
          <div class="field-error" id="rwDecErr" hidden></div>
          <button class="btn btn-primary btn-block" id="rwSubmit" type="button">Submit verification</button>
        </div>`;
      $('#rwSubmit').addEventListener('click', () => submitDecision('verified'));
    } else if (kind === 'reject') {
      panel.innerHTML = `
        <div class="mt-4">
          <div class="field"><label class="field-label">Reason</label>
            <select class="field-input" id="rwReason">${REJECT_TAXONOMY.map((r) => `<option value="${r}">${esc(REJECT_LABELS[r] || r)}</option>`).join('')}</select></div>
          <div class="field"><label class="field-label">Details for the athlete</label>
            <textarea class="field-input" id="rwNote" rows="3"></textarea></div>
          <div class="field-error" id="rwDecErr" hidden></div>
          <button class="btn btn-danger btn-block" id="rwSubmit" type="button">Submit rejection</button>
        </div>`;
      $('#rwSubmit').addEventListener('click', () => submitDecision('rejected'));
    } else {
      panel.innerHTML = `
        <div class="mt-4">
          <div class="field"><label class="field-label">What do you need from the athlete?</label>
            <textarea class="field-input" id="rwNote" rows="3"></textarea></div>
          <div class="field-error" id="rwDecErr" hidden></div>
          <button class="btn btn-primary btn-block" id="rwSubmit" type="button">Request info</button>
        </div>`;
      $('#rwSubmit').addEventListener('click', () => submitDecision('needs_info'));
    }
  }

  async function submitDecision(decision) {
    const errEl = $('#rwDecErr');
    const note = ($('#rwNote')?.value || '').trim();
    const fail = (msg) => { errEl.textContent = msg; errEl.hidden = false; };
    errEl.hidden = true;

    const payload = {
      action: 'decide', attempt_id: attemptId, decision,
      watched: tracker.intervals(), notes: note,
      rep_judgments: Object.keys(judgments).length ? judgmentsArray(judgments) : null,
    };

    if (decision === 'verified') {
      const inputs = {
        verified_pullups: numOrNull($('#rwV_pullups')?.value),
        verified_pushups: numOrNull($('#rwV_pushups')?.value),
        verified_squats: numOrNull($('#rwV_squats')?.value),
        division_vest: $('#rwV_vest')?.checked,
        vest_weight_lb: numOrNull($('#rwV_vestlb')?.value),
        division_partition: $('#rwV_part')?.value,
      };
      const { adjusted, noteRequired } = buildAdjusted(attempt, inputs);
      if (noteRequired && !note) return fail('Adjustments require a note.');
      const shortfall = repShortfallPct({
        pullups: inputs.verified_pullups ?? attempt.claimed_pullups,
        pushups: inputs.verified_pushups ?? attempt.claimed_pushups,
        squats: inputs.verified_squats ?? attempt.claimed_squats,
      });
      if (shortfall > 2) return fail(`Counts are ${shortfall.toFixed(1)}% short of ${MURPH_TARGETS.pullups}/${MURPH_TARGETS.pushups}/${MURPH_TARGETS.squats} — use Reject → Missing work instead.`);
      payload.adjusted = adjusted;
    }
    if (decision === 'rejected') {
      payload.reject_reason = $('#rwReason')?.value;
      if (payload.reject_reason === 'integrity' && !note) return fail('Integrity rejections need a note — they add a strike.');
    }
    if (decision === 'needs_info' && !note) return fail('Tell the athlete what you need.');

    const btn = $('#rwSubmit');
    btn.disabled = true;
    try {
      await data.reviewAction(payload);
      decided = true;
      tracker.break_();
      ctx.toast(`Decision recorded: ${decision.replace('_', ' ')}.`, 'success');
      ctx.navigate('review');
    } catch (err) {
      btn.disabled = false;
      fail(decideError(err));
    }
  }

  $('#rwBack').addEventListener('click', () => ctx.navigate('review'));
  renderClaim();

  return () => {
    tracker.break_();
    timers.forEach(clearInterval);
    if (video) { video.pause(); video.removeAttribute('src'); }
  };
}

// ── Misc ──────────────────────────────────────────────────────────────
function trackMeta(tracks, leg) {
  const t = (tracks || []).find((x) => x.leg === leg);
  if (!t || t.distance_m == null) return '';
  return ` <span class="muted">(${(t.distance_m / 1609.344).toFixed(2)} mi)</span>`;
}

async function drawMap(canvas, attemptId) {
  if (!canvas) return;
  const colors = ['#C8FF00', '#7FB3FF'];
  const ctx2 = canvas.getContext('2d');
  let drew = false;
  for (const leg of [1, 2]) {
    const samples = await data.getAttemptMap(attemptId, leg);
    if (!samples || !samples.length) continue;
    drew = true;
    const lats = samples.map((s) => s[1]); const lngs = samples.map((s) => s[2]);
    const minLat = Math.min(...lats), maxLat = Math.max(...lats), minLng = Math.min(...lngs), maxLng = Math.max(...lngs);
    const pad = 10, w = canvas.width - pad * 2, h = canvas.height - pad * 2;
    const sx = (lng) => pad + (maxLng === minLng ? w / 2 : ((lng - minLng) / (maxLng - minLng)) * w);
    const sy = (lat) => pad + (maxLat === minLat ? h / 2 : (1 - (lat - minLat) / (maxLat - minLat)) * h);
    ctx2.strokeStyle = colors[leg - 1]; ctx2.lineWidth = 2; ctx2.beginPath();
    samples.forEach((s, i) => { const x = sx(s[2]), y = sy(s[1]); i ? ctx2.lineTo(x, y) : ctx2.moveTo(x, y); });
    ctx2.stroke();
  }
  if (!drew) canvas.style.display = 'none';
}

function claimError(err) {
  const m = String(err?.message || err);
  if (m.includes('own_attempt')) return 'You can’t review your own attempt.';
  if (m.includes('claimed_by_other')) return 'Another judge holds this claim.';
  if (m.includes('appeal_requires_different_reviewer')) return 'Appeals go to a different judge than the original decision.';
  if (m.includes('not_reviewable')) return 'This attempt isn’t in the queue anymore.';
  return 'Claim failed — refresh and try again.';
}

function decideError(err) {
  const m = String(err?.message || err);
  if (m.includes('watch_protocol_incomplete')) return 'The server says some mandatory windows aren’t fully watched — replay the unchecked ones.';
  if (m.includes('no_active_claim') || m.includes('not_claim_holder')) return 'Your claim expired — reclaim to decide.';
  if (m.includes('adjustments_require_note')) return 'Adjustments require a note.';
  if (m.includes('shortfall_requires_missing_work_reject')) return 'Counts too far short — reject with Missing work.';
  return `Decision failed: ${m}`;
}

function numOrNull(v) {
  if (v == null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function esc(s) { const d = document.createElement('div'); d.textContent = s == null ? '' : String(s); return d.innerHTML; }
