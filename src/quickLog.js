// quickLog.js — honor-tier quick log (Spec §4.4). Hard validation (15:00–
// 6:00:00, date ≤ 30 days back), writes tier='honor' straight to the board.
// Sex/bracket/country are denormalized from the profile at log time (frozen).
// 24 h edit window is enforced in My Attempts.
import * as data from './murphData.js';
import { validateHonorTime, DEFAULT_THRESHOLDS } from './plausibility.js';
import { ageBracket } from './divisions.js';
import { assignEventId } from './finalizeLogic.js';

const DAY = 86400000;

export async function mountQuickLog(container, ctx) {
  if (!ctx.requireAuth()) return () => {};
  const profile = await data.getProfile();
  const events = await data.getEvents();

  if (!profile || !profile.display_name) {
    container.innerHTML = `<section class="view"><h1 class="view-title">Log a time</h1>
      <div class="card empty-state"><h3>Set your display name first</h3>
      <p class="muted">Add a display name in your profile so your entry can appear on the board.</p>
      <button class="btn btn-primary mt-4" id="goProfile" type="button">Go to Profile</button></div></section>`;
    container.querySelector('#goProfile').addEventListener('click', () => ctx.navigate('profile'));
    return () => {};
  }

  const today = new Date().toISOString().slice(0, 10);
  const minDate = new Date(Date.now() - DEFAULT_THRESHOLDS.honor_max_days_back * DAY).toISOString().slice(0, 10);

  container.innerHTML = `
    <section class="view">
      <h1 class="view-title">Log a time</h1>
      <p class="view-sub">On the board in 60 seconds. No badge — verified attempts are recorded in-app.</p>
      <form id="logForm" class="card">
        <div class="field"><label class="field-label" for="logTime">Time (h:mm:ss or mm:ss)</label>
          <input class="field-input" id="logTime" placeholder="45:00" inputmode="numeric" required>
          <div class="field-hint">Between 15:00 and 6:00:00.</div>
        </div>
        <div class="field"><label class="field-label" for="logDate">Date</label>
          <input class="field-input" type="date" id="logDate" value="${today}" min="${minDate}" max="${today}" required>
          <div class="field-hint">Within the last 30 days.</div>
        </div>
        <div class="field"><label class="field-label" for="logNotes">Notes (optional)</label><input class="field-input" id="logNotes" maxlength="200"></div>
        <div class="field-error" id="logError" hidden></div>
        <button class="btn btn-primary btn-block btn-lg" type="submit" id="logSubmit">Add to board</button>
      </form>
    </section>`;

  const form = container.querySelector('#logForm');
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const errEl = container.querySelector('#logError');
    errEl.hidden = true;
    const submitBtn = container.querySelector('#logSubmit');

    const totalSeconds = parseClockToSeconds(container.querySelector('#logTime').value);
    const timeErr = validateHonorTime(totalSeconds);
    if (timeErr) return showErr(errEl, timeErr);

    const dateStr = container.querySelector('#logDate').value;
    const dateMs = new Date(dateStr).getTime();
    if (isNaN(dateMs)) return showErr(errEl, 'Enter a valid date.');
    if (dateMs > Date.now()) return showErr(errEl, 'Date can’t be in the future.');
    if (dateMs < Date.now() - DEFAULT_THRESHOLDS.honor_max_days_back * DAY - DAY) return showErr(errEl, 'Date must be within the last 30 days.');

    const sex = (profile.sex === 'M' || profile.sex === 'F') ? profile.sex : null;
    const finishedIso = new Date(dateStr + 'T12:00:00Z').toISOString();
    const fields = {
      started_at: finishedIso, finished_at: finishedIso,
      total_time_seconds: totalSeconds,
      sex, age_bracket: profile.birthdate ? ageBracket(profile.birthdate, new Date(dateStr)) : null,
      country: profile.country || null, display_name_snapshot: profile.display_name,
      event_id: assignEventId(finishedIso, events),
      notes: container.querySelector('#logNotes').value || null,
    };

    submitBtn.disabled = true;
    try {
      await data.createHonorAttempt(fields);
      ctx.toast('Logged! You’re on the board.', 'success');
      ctx.navigate('board');
    } catch (err) {
      showErr(errEl, err.message || 'Could not save.');
      submitBtn.disabled = false;
    }
  });

  return () => {};
}

function showErr(el, msg) { el.textContent = msg; el.hidden = false; }

// "45:00" → 2700, "1:05:30" → 3930. Returns null on garbage.
export function parseClockToSeconds(str) {
  if (!str) return null;
  const parts = String(str).trim().split(':').map((p) => p.trim());
  if (parts.some((p) => p === '' || !/^\d+$/.test(p))) return null;
  const nums = parts.map(Number);
  let s = 0;
  if (nums.length === 3) s = nums[0] * 3600 + nums[1] * 60 + nums[2];
  else if (nums.length === 2) s = nums[0] * 60 + nums[1];
  else if (nums.length === 1) s = nums[0];
  else return null;
  return s;
}
