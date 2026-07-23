// profileView.js — Profile (Spec §4.6, §9.1, §9.2). Display name (profanity-
// filtered, uniqueness NOT enforced), sex (M/F/prefer-not), DOB (18+ gate;
// locked after first submission), country, units, consent management, data
// export. Account deletion is a documented gap (no delete-account fn in Task 1).
import * as data from './murphData.js';
import { validateDisplayName, isAdult } from './divisions.js';
import { getConsentState, setConsent } from './consent.js';
import { CONSENT } from './consentCopy.js';

export async function mountProfile(container, ctx) {
  if (!ctx.requireAuth()) return () => {};
  const profile = (await data.getProfile()) || {};
  const consents = await getConsentState();

  container.innerHTML = `
    <section class="view">
      <h1 class="view-title">Profile</h1>
      <form id="profForm" class="card">
        <div class="field"><label class="field-label" for="pName">Display name</label>
          <input class="field-input" id="pName" value="${esc(profile.display_name || '')}" maxlength="40" required>
          <div class="field-hint">Shown on the board. Not unique — impersonation is handled by report/admin.</div>
        </div>
        <div class="field"><label class="field-label" for="pSex">Sex</label>
          <select class="field-select" id="pSex">
            <option value="">—</option>
            <option value="M" ${profile.sex === 'M' ? 'selected' : ''}>Male</option>
            <option value="F" ${profile.sex === 'F' ? 'selected' : ''}>Female</option>
            <option value="prefer_not" ${profile.sex === 'prefer_not' ? 'selected' : ''}>Prefer not to say</option>
          </select>
          <div class="field-hint">“Prefer not” is excluded from sex-filtered boards.</div>
        </div>
        <div class="field"><label class="field-label" for="pDob">Date of birth</label>
          <input class="field-input" type="date" id="pDob" value="${esc(profile.birthdate || '')}" ${profile.birthdate_locked ? 'disabled' : ''}>
          <div class="field-hint">${profile.birthdate_locked ? 'Locked after your first submission (edits need admin).' : 'Used for age brackets. You must be 18+. Locks on first submission.'}</div>
        </div>
        <div class="field-row">
          <div class="field"><label class="field-label" for="pCountry">Country</label><input class="field-input" id="pCountry" value="${esc(profile.country || '')}" maxlength="2" placeholder="US"></div>
          <div class="field"><label class="field-label" for="pUnits">Units</label><select class="field-select" id="pUnits"><option value="mi" ${profile.units !== 'km' ? 'selected' : ''}>Miles</option><option value="km" ${profile.units === 'km' ? 'selected' : ''}>Kilometres</option></select></div>
        </div>
        <div class="field-error" id="pError" hidden></div>
        <button class="btn btn-primary btn-block" type="submit" id="pSave">Save profile</button>
      </form>

      <div class="card">
        <h3>Consent</h3>
        <div class="checkbox-field"><input type="checkbox" checked disabled><label>${esc(CONSENT.tos.title)} — accepted at signup</label></div>
        <div class="checkbox-field"><input type="checkbox" checked disabled><label>${esc(CONSENT.video_license.title)} — accepted at signup</label></div>
        <div class="checkbox-field"><input type="checkbox" id="cTraining" ${consents.training_data ? 'checked' : ''}><label for="cTraining">${esc(CONSENT.training_data.body)}</label></div>
      </div>

      <div class="card">
        <h3>Your data</h3>
        <button class="btn btn-ghost btn-block" id="exportBtn" type="button">Export my data (JSON)</button>
        <p class="field-hint mt-4">Account deletion: contact support for MVP (full self-serve account deletion ships later).</p>
      </div>
    </section>`;

  const errEl = container.querySelector('#pError');
  container.querySelector('#profForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    errEl.hidden = true;
    const name = container.querySelector('#pName').value.trim();
    const nameCheck = validateDisplayName(name);
    if (!nameCheck.ok) { errEl.textContent = nameCheck.reason; errEl.hidden = false; return; }

    const dob = container.querySelector('#pDob').value;
    if (dob && !profile.birthdate_locked && !isAdult(dob)) { errEl.textContent = 'You must be 18 or older.'; errEl.hidden = false; return; }

    const fields = {
      display_name: name,
      sex: container.querySelector('#pSex').value || null,
      country: container.querySelector('#pCountry').value.trim().toUpperCase() || null,
      units: container.querySelector('#pUnits').value,
    };
    if (dob && !profile.birthdate_locked) fields.birthdate = dob;

    try { await data.updateProfile(fields); ctx.toast('Profile saved.', 'success'); }
    catch (err) { errEl.textContent = err.message; errEl.hidden = false; }
  });

  container.querySelector('#cTraining').addEventListener('change', async (e) => {
    try { await setConsent('training_data', e.target.checked); ctx.toast(e.target.checked ? 'Training data ON' : 'Training data OFF', 'success'); }
    catch (err) { ctx.toast('Could not update consent: ' + err.message, 'error'); e.target.checked = !e.target.checked; }
  });

  container.querySelector('#exportBtn').addEventListener('click', async () => {
    try {
      const bundle = await data.exportMyData();
      const blob = new Blob([JSON.stringify(bundle, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a'); a.href = url; a.download = 'murph-my-data.json'; a.click();
      URL.revokeObjectURL(url);
    } catch (err) { ctx.toast('Export failed: ' + err.message, 'error'); }
  });

  return () => {};
}

function esc(s) { const d = document.createElement('div'); d.textContent = s == null ? '' : String(s); return d.innerHTML; }
