// myAttempts.js — My Attempts (Spec §4.5). Lists lifecycle status + tier per
// attempt, a resume-upload button when an upload is pending, and delete (§9.4).
// Honor entries are editable for 24 h (then locked) — surfaced as a hint.
import * as data from './murphData.js';
import { formatDuration } from './murphData.js';
import { getJournal } from './journal.js';
import { UploadManager, overallProgress } from './uploadManager.js';
import { ensureTus } from './libLoader.js';
import { SUPABASE_URL, SUPABASE_ANON_KEY, getSupabaseClient } from './supabase.js';

const STATUS_LABEL = {
  in_progress: ['In progress', 'chip-pending'], draft: ['Draft', 'chip-pending'],
  upload_pending: ['Uploading', 'chip-pending'], submitted: ['Review pending', 'chip-pending'],
  in_review: ['In review', 'chip-pending'], needs_info: ['Needs info', 'chip-rejected'],
  completed: ['Logged', 'chip-honor'], abandoned: ['Abandoned', 'chip-rejected'],
};
const TIER_LABEL = {
  honor: ['Honor', 'chip-honor'], verified_pending: ['Pending ✓', 'chip-pending'],
  verified: ['✓ Verified', 'chip-verified'], rejected: ['Rejected', 'chip-rejected'],
};

export async function mountMyAttempts(container, ctx) {
  if (!ctx.requireAuth()) return () => {};
  container.innerHTML = `<section class="view"><h1 class="view-title">My Attempts</h1><div id="myList" class="muted">Loading…</div></section>`;
  const list = container.querySelector('#myList');

  async function refresh() {
    let attempts;
    try { attempts = await data.getMyAttempts(); } catch (e) { list.innerHTML = `<span class="field-error">${esc(e.message)}</span>`; return; }
    if (!attempts.length) { list.innerHTML = `<div class="empty-state"><h3>No attempts yet</h3><p class="muted">Record a Murph or log a time.</p></div>`; return; }
    list.innerHTML = attempts.map(card).join('');
    list.querySelectorAll('[data-resume]').forEach((b) => b.addEventListener('click', () => resumeUpload(b.dataset.resume, ctx, b)));
    list.querySelectorAll('[data-delete]').forEach((b) => b.addEventListener('click', () => del(b.dataset.delete, attempts.find((a) => a.id === b.dataset.delete), ctx, refresh)));
    list.querySelectorAll('[data-view]').forEach((b) => b.addEventListener('click', () => ctx.navigate(`attempt/${b.dataset.view}`)));
  }

  function card(a) {
    const [sl, sc] = STATUS_LABEL[a.status] || [a.status, 'chip'];
    const [tl, tc] = TIER_LABEL[a.tier] || [a.tier, 'chip'];
    const canResume = a.status === 'upload_pending';
    const editable = a.tier === 'honor' && a.created_at && (Date.now() - new Date(a.created_at).getTime() < 86400000);
    return `<div class="card">
      <div class="row-between"><span class="mono" style="font-size:var(--text-xl)">${esc(formatDuration(a.total_time_seconds))}</span>
        <span><span class="chip ${sc}">${sl}</span> <span class="chip ${tc}">${tl}</span></span></div>
      <div class="muted mt-4" style="font-size:var(--text-sm)">${a.finished_at ? new Date(a.finished_at).toLocaleDateString() : new Date(a.created_at).toLocaleDateString()}</div>
      <div class="row-between mt-4" style="gap:8px">
        ${a.submitted_to_leaderboard ? `<button class="btn btn-ghost" data-view="${a.id}" type="button">View on board</button>` : '<span></span>'}
        <span style="display:flex;gap:8px">
          ${canResume ? `<button class="btn btn-primary" data-resume="${a.id}" type="button">Resume upload</button>` : ''}
          <button class="btn btn-danger" data-delete="${a.id}" type="button">Delete</button>
        </span>
      </div>
      ${editable ? '<div class="field-hint mt-4">Editable for 24 h, then locked.</div>' : ''}
    </div>`;
  }

  await refresh();
  return () => {};
}

async function del(id, attempt, ctx, refresh) {
  const warn = attempt && attempt.tier === 'verified'
    ? 'This is a verified board entry — deleting removes it from the board. Continue?'
    : 'Delete this attempt? Video and GPS data are permanently removed.';
  if (!confirm(warn)) return;
  try { await data.deleteAttempt(id); ctx.toast('Deleted.', 'success'); refresh(); }
  catch (e) { ctx.toast('Delete failed: ' + e.message, 'error'); }
}

// Best-effort resume: re-run the upload from whatever the journal still holds.
async function resumeUpload(attemptId, ctx, btn) {
  btn.disabled = true; btn.textContent = 'Resuming…';
  try {
    const journal = getJournal(); await journal.open();
    const summary = await journal.getChunkSummary(attemptId);
    if (summary.maxPart < 0) { ctx.toast('Nothing left to upload locally (already sent?).', 'error'); btn.disabled = false; btn.textContent = 'Resume upload'; return; }
    // Derive the container from the journaled chunks (Safari mp4 vs Chrome webm).
    const firstChunks = await journal.getChunks(attemptId, 0);
    const mime = firstChunks[0]?.mime || 'video/mp4';
    const ext = mime.includes('webm') ? 'webm' : 'mp4';
    // Re-push attempt children (idempotent upserts) in case the original
    // submit's persistence was interrupted.
    try {
      await data.upsertSegments(attemptId, await journal.getSegments(attemptId));
      await data.upsertRepEvents(attemptId, await journal.getRepEvents(attemptId));
    } catch { /* best-effort — finalize degrades gracefully without them */ }
    const tus = await ensureTus();
    const session = await getSupabaseClient()?.auth.getSession();
    const token = session?.data?.session?.access_token;
    const mgr = new UploadManager({
      journal, attemptId, ext, tus,
      endpoint: `${SUPABASE_URL}/storage/v1/upload/resumable`,
      headers: { authorization: `Bearer ${token}`, apikey: SUPABASE_ANON_KEY, 'x-upsert': 'true' },
      onProgress: async () => { const cur = await journal.getAllCursors(attemptId); btn.textContent = `${overallProgress(cur.map((c) => ({ size: c.cursor?.size || 0, uploaded: c.cursor?.offset || 0 }))).pct.toFixed(0)}%`; },
      callFinalize: (p) => data.finalizeSubmission({ attempt_id: p.attemptId, video_sha256: p.videoSha256, hash_scheme: p.hashScheme, parts: p.parts, ext, mime }),
    });
    await mgr.run({ partCount: summary.maxPart + 1 });
    await journal.purge(attemptId);
    ctx.toast('Upload complete — pending review.', 'success');
    ctx.navigate('attempts');
  } catch (e) {
    ctx.toast('Resume failed: ' + e.message, 'error');
    btn.disabled = false; btn.textContent = 'Resume upload';
  }
}

function esc(s) { const d = document.createElement('div'); d.textContent = s == null ? '' : String(s); return d.innerHTML; }
