// ════════════════════════════════════════════════════════════════════
// sessionUI.js — the Record-a-Murph flow (Spec §4.3, §5). Router entry
// `mountRecord(container, ctx)`. Drives SessionEngine through the phases and
// renders each screen: preflight → run mode (dimmed, huge timer) → calisthenics
// HUD (segment buttons, live counts, skeleton) → transitions → finish/summary
// → upload progress.
//
// Vision libs (TF/MoveNet) load lazily here (libLoader) so the board stays
// light. A dev GPS hook (window.__murphDevGps) injects synthetic samples so
// the full flow is exercisable on desktop without real GPS (gate item #3).
// ════════════════════════════════════════════════════════════════════
import { getJournal } from './journal.js';
import { SessionEngine, PHASES } from './sessionEngine.js';
import { SegmentLedger } from './segmentLedger.js';
import { VideoRecorder } from './videoRecorder.js';
import { Preflight, FramingCheck } from './preflight.js';
import { UploadManager, overallProgress } from './uploadManager.js';
import * as data from './murphData.js';
import { vestDivision, validateVestDeclaration, vestWeightToLb, formatDistance } from './divisions.js';
import { ensureVisionLibs, ensureTus } from './libLoader.js';
import { drawSkeleton, drawKeypoints, createDetector } from './pose.js';
import { createPoseClassifier, classifyPose } from './classifier.js';
import { ExerciseDetector, EXERCISES } from './exercises.js';
import { TARGETS } from './segmentLedger.js';
import { SUPABASE_URL, SUPABASE_ANON_KEY, getSupabaseClient } from './supabase.js';

const KNN_TO_SEGMENT = { squat: 'squats', pushup: 'pushups', pullup: 'pullups' };

export async function mountRecord(container, ctx) {
  if (!ctx.requireAuth()) return () => {};
  const ui = new SessionUI(container, ctx);
  await ui.start();
  return () => ui.destroy();
}

class SessionUI {
  constructor(container, ctx) {
    this.el = container;
    this.ctx = ctx;
    this.journal = getJournal();
    this.ledger = null;
    this.engine = null;
    this.stream = null;
    this.recorder = null;
    this.detector = null;
    this.classifier = null;
    this._detLoop = null;
    this._recStartMono = 0;
    this._timer = null;
    this._destroyed = false;
    this._declaration = { vest: false, vestWeightLb: null, partition: 'partitioned', treadmill: false, trainingConsent: false };
    this._preflightSummary = null;
    this._devGpsTimer = null;
  }

  async start() { await this.journal.open(); this.renderPreflight(); }

  destroy() {
    this._destroyed = true;
    this._stopDetectionLoop();
    this._stopDevGps();
    clearInterval(this._timer);
    if (this.stream) this.stream.getTracks().forEach((t) => t.stop());
  }

  // ── Preflight ───────────────────────────────────────────────────────
  renderPreflight() {
    this.el.innerHTML = `
      <section class="view">
        <h1 class="view-title">Record Murph</h1>
        <p class="view-sub">One continuous attempt: run 1 → calisthenics → run 2. The clock never stops.</p>
        <div class="card">
          <h3>Division</h3>
          <div class="checkbox-field"><input type="checkbox" id="declVest"><label for="declVest">Wearing a weight vest / body armor</label></div>
          <div class="field-row" id="vestWeightRow" hidden>
            <div class="field"><label class="field-label" for="declWeight">Vest weight</label><input class="field-input" type="number" id="declWeight" min="0" step="0.5"></div>
            <div class="field"><label class="field-label" for="declUnit">Unit</label><select class="field-select" id="declUnit"><option value="lb">lb</option><option value="kg">kg</option></select></div>
            <div class="field"><label class="field-label" for="declStd">Standard</label><select class="field-select" id="declStd"><option value="">—</option><option value="M">Men’s 20lb</option><option value="F">Women’s 14lb</option></select></div>
          </div>
          <div class="field"><label class="field-label" for="declPartition">Partition</label>
            <select class="field-select" id="declPartition"><option value="partitioned">Partitioned (any order within the block)</option><option value="unbroken">Unbroken (strict 100→200→300)</option></select>
          </div>
          <div class="checkbox-field"><input type="checkbox" id="declTreadmill"><label for="declTreadmill">Running on a treadmill (honor-capped — runs can’t be GPS-verified)</label></div>
          <div class="checkbox-field"><input type="checkbox" id="declTraining"><label for="declTraining">Allow my video + movement data to improve verification models (optional, off by default — §9.2)</label></div>
        </div>
        <div class="card">
          <h3>Pre-flight checklist</h3>
          <div id="preflightList" class="muted">Run the checklist to begin. We’ll request camera, mic and location.</div>
          <button class="btn btn-ghost mt-4" id="runChecklist" type="button">Run checklist</button>
        </div>
        <button class="btn btn-primary btn-block btn-lg" id="startBtn" type="button" disabled>Start Murph</button>
        <p class="field-hint text-center mt-4">Your video is private — only you and reviewers ever see it. Never public. (§9.3)</p>
      </section>`;

    const vestCb = this.el.querySelector('#declVest');
    vestCb.addEventListener('change', () => { this.el.querySelector('#vestWeightRow').hidden = !vestCb.checked; });
    this.el.querySelector('#runChecklist').addEventListener('click', () => this.runChecklist());
    this.el.querySelector('#startBtn').addEventListener('click', () => this.beginSession());
  }

  _readDeclaration() {
    const vest = this.el.querySelector('#declVest').checked;
    const weight = vestWeightToLb(this.el.querySelector('#declWeight')?.value, this.el.querySelector('#declUnit')?.value);
    const vestStandard = this.el.querySelector('#declStd')?.value || null;
    this._declaration = {
      vest,
      vestWeightLb: vest ? weight : null,
      vestStandard,
      partition: this.el.querySelector('#declPartition').value,
      treadmill: this.el.querySelector('#declTreadmill').checked,
      trainingConsent: this.el.querySelector('#declTraining').checked,
    };
    return this._declaration;
  }

  async runChecklist() {
    const decl = this._readDeclaration();
    const vestErr = validateVestDeclaration(decl);
    const listEl = this.el.querySelector('#preflightList');
    if (vestErr) { listEl.innerHTML = `<span class="field-error">${vestErr}</span>`; return; }
    listEl.textContent = 'Running checks…';

    const pf = new Preflight(this._preflightDeps(), decl);
    const summary = await pf.runAll();
    this._preflightSummary = summary;
    listEl.innerHTML = Object.values(summary.results).map((r) => {
      const dot = r.status === 'pass' ? '✓' : r.status === 'warn' ? '!' : '✕';
      const cls = r.status === 'pass' ? 'chip-verified' : r.status === 'warn' ? 'chip-pending' : 'chip-rejected';
      return `<div class="row-between" style="padding:6px 0"><span>${r.label}</span><span class="chip ${cls}">${dot} ${escapeHtml(r.message || '')}</span></div>`;
    }).join('');

    const startBtn = this.el.querySelector('#startBtn');
    startBtn.disabled = false;
    if (!summary.canStartVerified && summary.honorCapped) startBtn.textContent = 'Start (honor-capped)';
    else if (!summary.canStartVerified) { startBtn.textContent = 'Resolve blockers to record'; startBtn.disabled = true; }
    else startBtn.textContent = 'Start Murph';
  }

  _preflightDeps() {
    return {
      getBatteryLevel: async () => { try { const b = await navigator.getBattery?.(); return b ? b.level : null; } catch { return null; } },
      getFreeBytes: async () => { try { const e = await navigator.storage?.estimate?.(); return e ? e.quota - e.usage : null; } catch { return null; } },
      requestCameraMic: async () => { try { this.stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'user', width: { ideal: 1280 }, height: { ideal: 720 } }, audio: true }); return true; } catch { return false; } },
      getConsents: async () => this._fetchConsents(),
      serverReachable: async () => { try { const r = await fetch(`${SUPABASE_URL}/auth/v1/health`, { method: 'GET' }); return r.ok; } catch { return false; } },
      getFirstFix: async () => this._firstGpsFix(),
    };
  }

  async _fetchConsents() {
    try { const { getConsentState } = await import('./consent.js'); return await getConsentState(); }
    catch { return { tos: false, video_license: false }; }
  }

  _firstGpsFix() {
    if (this._declaration.treadmill) return Promise.resolve(null);
    if (window.__murphDevGps) return Promise.resolve(8); // dev hook: pretend a good fix
    return new Promise((resolve) => {
      if (!navigator.geolocation) return resolve(null);
      const id = setTimeout(() => resolve(null), 60000);
      navigator.geolocation.getCurrentPosition(
        (p) => { clearTimeout(id); resolve(p.coords.accuracy); },
        () => { clearTimeout(id); resolve(null); },
        { enableHighAccuracy: true, timeout: 60000 },
      );
    });
  }

  // ── Session start ─────────────────────────────────────────────────────
  async beginSession() {
    const decl = this._declaration;
    // Record the training-data consent toggle to the ledger (§9.2).
    try { const { setConsent } = await import('./consent.js'); await setConsent('training_data', !!decl.trainingConsent); } catch {}
    this.ledger = new SegmentLedger({ journal: this.journal, attemptId: null, getVideoOffsetMs: () => this._videoOffsetMs() });
    this.engine = new SessionEngine({ journal: this.journal, data, segmentLedger: this.ledger });
    this.engine.onChange(() => this._renderActivePhase());

    try {
      await this.engine.start(decl, { honorCapReasons: this._preflightSummary?.honorCapReasons || [] });
    } catch (err) {
      if (err.name === 'DuplicateSessionError') { this._renderDuplicate(err.existingAttemptId); return; }
      this.ctx.toast(err.message || 'Could not start session', 'error');
      return;
    }
    this.ledger.attemptId = this.engine.attemptId;
    this._startTimer();
    this._startDevGpsIfPresent();
    this.renderRun(1);
  }

  _startTimer() { clearInterval(this._timer); this._timer = setInterval(() => this._updateTimerDisplay(), 250); }
  _updateTimerDisplay() {
    const t = this.el.querySelector('#bigTimer');
    if (t && this.engine) t.textContent = fmtClock(this.engine.getElapsedMs());
  }

  _renderActivePhase() { /* phase-driven renders are triggered explicitly per transition */ }

  // ── Run mode (dimmed, huge timer/distance/pace) ───────────────────────
  renderRun(leg) {
    const isDev = !!window.__murphDevGps;
    this.el.innerHTML = `
      <section class="view run-mode" style="text-align:center">
        <div class="chip chip-pending">RUN ${leg} of 2</div>
        <div id="bigTimer" class="mono" style="font-size:var(--text-4xl);font-weight:800;margin:var(--space-4) 0">0:00</div>
        <div class="row-between" style="max-width:320px;margin:0 auto">
          <div><div class="field-label">Distance</div><div id="runDist" class="mono" style="font-size:var(--text-2xl)">0.00 mi</div></div>
          <div><div class="field-label">Pace</div><div id="runPace" class="mono" style="font-size:var(--text-2xl)">--</div></div>
        </div>
        <div id="runMsg" class="muted mt-4"></div>
        ${isDev ? `<div class="card mt-4"><h3>Dev GPS</h3><p class="field-hint">No real GPS in this build — simulate the mile.</p>
          <button class="btn btn-ghost" id="devAutorun" type="button">Auto-run the mile (8s)</button></div>` : ''}
        <button class="btn btn-primary btn-block btn-lg mt-4" id="endLeg" type="button">${leg === 1 ? 'Mile 1 done → set up camera' : 'Finish'}</button>
        <button class="btn btn-ghost btn-block mt-4" id="manualEnd" type="button">End run leg manually (GPS issue)</button>
      </section>`;
    this._updateTimerDisplay();
    this._wireRunControls(leg);
  }

  _wireRunControls(leg) {
    const devBtn = this.el.querySelector('#devAutorun');
    if (devBtn) devBtn.addEventListener('click', () => this._devAutorun());
    this.el.querySelector('#endLeg').addEventListener('click', () => this._endLeg(leg, false));
    this.el.querySelector('#manualEnd').addEventListener('click', () => this._endLeg(leg, true));
    // Live distance/pace updates from the engine's GPS processor.
    this._runUpdater = setInterval(() => this._updateRunStats(), 500);
  }

  _updateRunStats() {
    const proc = this.engine?._gps?.processor;
    if (!proc) return;
    const dist = this.el.querySelector('#runDist');
    if (dist) dist.textContent = formatDistance(proc.distanceM, this._units());
    if (proc.legComplete) { const m = this.el.querySelector('#runMsg'); if (m) m.textContent = 'Mile complete — head back!'; }
  }

  _units() { return 'mi'; }

  async _endLeg(leg, manual) {
    clearInterval(this._runUpdater);
    this._stopDevGps();
    if (leg === 1) { await this.engine.completeRun1({ manualEnd: manual }); this.renderTransition(1); }
    else { await this.engine.finish({ manualEnd: manual }); this.renderSummary(); }
  }

  // Dev hook: inject a synthetic northbound mile over ~8s (gate item #3).
  _startDevGpsIfPresent() { /* injection is manual via the Auto-run button */ }
  _devAutorun() {
    this._stopDevGps();
    let i = 0; const stepM = 20, total = 85; // ~1700 m
    const startLat = 40, startLng = -74;
    this._devGpsTimer = setInterval(() => {
      const lat = startLat + (i * stepM) / 111195;
      this.engine.injectGpsSample({ t: i * 94, lat, lng: startLng, accuracy: 8, speed: stepM / 0.094 });
      i += 1;
      if (i > total) this._stopDevGps();
    }, 94);
  }
  _stopDevGps() { if (this._devGpsTimer) { clearInterval(this._devGpsTimer); this._devGpsTimer = null; } }

  // ── Transitions ───────────────────────────────────────────────────────
  renderTransition(which) {
    if (which === 1) {
      this.el.innerHTML = `
        <section class="view" style="text-align:center">
          <div class="chip chip-pending">TRANSITION</div>
          <h2 class="view-title mt-4">Frame yourself</h2>
          <p class="view-sub">Place your phone so your whole body is in view. The clock is still running.</p>
          <div id="framePreview" style="position:relative;width:100%;max-width:480px;aspect-ratio:4/3;margin:0 auto;background:#000;border-radius:var(--radius-card);overflow:hidden"></div>
          <div id="frameMsg" class="muted mt-4">Starting camera…</div>
          <button class="btn btn-primary btn-block btn-lg mt-4" id="startCal" type="button" disabled>Start calisthenics</button>
        </section>`;
      this._beginFraming();
    } else {
      this.el.innerHTML = `
        <section class="view" style="text-align:center">
          <div class="chip chip-pending">TRANSITION</div>
          <h2 class="view-title mt-4">Grab your phone</h2>
          <p class="view-sub">Pick up your phone for run 2. The clock never stopped.</p>
          <div id="bigTimer" class="mono" style="font-size:var(--text-3xl);font-weight:800;margin:var(--space-4) 0">0:00</div>
          <button class="btn btn-primary btn-block btn-lg mt-4" id="startRun2" type="button">Start run 2</button>
        </section>`;
      this._updateTimerDisplay();
      this.el.querySelector('#startRun2').addEventListener('click', async () => { await this.engine.beginRun2(); this._startDevGpsIfPresent(); this.renderRun(2); });
    }
  }

  async _beginFraming() {
    await this._ensureVision();
    const preview = this.el.querySelector('#framePreview');
    const { video, canvas } = this._mountCamera(preview);
    const fc = new FramingCheck();
    const msg = this.el.querySelector('#frameMsg');
    const startBtn = this.el.querySelector('#startCal');
    const t0 = performance.now();
    const loop = async () => {
      if (this._destroyed) return;
      const kps = await this._estimate(video, canvas, true);
      if (kps) { const r = fc.update(kps, performance.now() - t0); msg.textContent = r.passed ? 'Framed! Ready when you are.' : r.message; if (r.passed) startBtn.disabled = false; }
      this._framingRAF = requestAnimationFrame(loop);
    };
    loop();
    startBtn.addEventListener('click', () => { cancelAnimationFrame(this._framingRAF); this._beginCalisthenics(video, canvas); });
  }

  // ── Calisthenics ──────────────────────────────────────────────────────
  async _beginCalisthenics(video, canvas) {
    await this.engine.beginCalisthenics();
    this.recorder = new VideoRecorder({ stream: this.stream, journal: this.journal, attemptId: this.engine.attemptId, onFlag: (f) => this.engine.addFlag(f.code, f.detail) });
    await this.recorder.start();
    this._recStartMono = performance.now();
    this.exerciseDetector = new ExerciseDetector();
    this.renderCalisthenics(video, canvas);
    this._startDetectionLoop(video, canvas);
  }

  renderCalisthenics(video, canvas) {
    this.el.innerHTML = `
      <section class="view">
        <div class="row-between"><div class="chip chip-pending">CALISTHENICS</div><div id="bigTimer" class="mono" style="font-size:var(--text-xl);font-weight:700">0:00</div></div>
        <div id="calStage" style="position:relative;width:100%;max-width:480px;aspect-ratio:4/3;margin:var(--space-3) auto;background:#000;border-radius:var(--radius-card);overflow:hidden"></div>
        <div id="calWarn" class="field-error text-center" hidden></div>
        <div class="row-between mt-4" style="gap:8px">
          ${['pullups', 'pushups', 'squats', 'rest'].map((ex) => `<button class="btn btn-ghost" data-seg="${ex}" style="flex:1;flex-direction:column;min-height:64px">
            <span style="font-size:var(--text-xs)">${ex.toUpperCase()}</span>
            <span class="mono" id="count-${ex}" style="font-size:var(--text-lg)">${ex === 'rest' ? '—' : '0/' + TARGETS[ex]}</span></button>`).join('')}
        </div>
        <button class="btn btn-primary btn-block btn-lg mt-4" id="calDone" type="button">Calisthenics done</button>
      </section>`;
    const stage = this.el.querySelector('#calStage');
    stage.appendChild(video); stage.appendChild(canvas);
    video.style.cssText = 'width:100%;height:100%;object-fit:cover';
    canvas.style.cssText = 'position:absolute;inset:0;width:100%;height:100%';
    this._updateTimerDisplay();
    this.el.querySelectorAll('[data-seg]').forEach((b) => b.addEventListener('click', () => this._tapSegment(b.dataset.seg)));
    this.el.querySelector('#calDone').addEventListener('click', () => this._finishCalisthenics());
  }

  async _tapSegment(ex) {
    await this.ledger.startSegment(ex, this.recorder ? this.recorder.part : 0);
    this.el.querySelectorAll('[data-seg]').forEach((b) => b.classList.toggle('active', b.dataset.seg === ex));
  }

  _videoOffsetMs() { return this._recStartMono ? performance.now() - this._recStartMono : 0; }

  async _finishCalisthenics() {
    this._stopDetectionLoop();
    const totals = this.ledger.aiTotals();
    const incomplete = totals.pullups < TARGETS.pullups || totals.pushups < TARGETS.pushups || totals.squats < TARGETS.squats;
    if (incomplete && !confirm('Targets not met — this won’t rank as a complete Murph. Continue anyway?')) return;
    if (this.recorder) { this.videoSummary = await this.recorder.stop(); }
    await this.engine.completeCalisthenics({ incompleteWork: incomplete });
    this.renderTransition(2);
  }

  // ── Detection loop (≤15 fps, downscaled offscreen canvas) ─────────────
  _startDetectionLoop(video, canvas) {
    const ctx = canvas.getContext('2d');
    const off = document.createElement('canvas'); off.width = 256; off.height = 192;
    const offCtx = off.getContext('2d');
    let last = 0; const minInterval = 1000 / 15;
    const loop = async (t) => {
      if (this._destroyed || this.engine.phase !== PHASES.CALISTHENICS) return;
      if (t - last >= minInterval && video.videoWidth) {
        last = t;
        offCtx.drawImage(video, 0, 0, off.width, off.height);
        const poses = await this.detector.estimatePoses(off);
        if (poses[0]?.keypoints?.length) {
          const kps = scaleKeypoints(poses[0].keypoints, off.width, off.height, canvas.width, canvas.height);
          ctx.clearRect(0, 0, canvas.width, canvas.height);
          drawSkeleton(ctx, kps); drawKeypoints(ctx, kps);
          let classified = null;
          try { const pred = await classifyPose(this.classifier, poses[0].keypoints); const key = this.exerciseDetector.update(pred); if (key) classified = KNN_TO_SEGMENT[key]; } catch {}
          this.ledger.onFrame(kps, this._videoOffsetMs(), classified);
          this._renderCounts();
        }
      }
      this._detLoop = requestAnimationFrame(loop);
    };
    canvas.width = canvas.clientWidth || 480; canvas.height = canvas.clientHeight || 360;
    this._detLoop = requestAnimationFrame(loop);
  }
  _stopDetectionLoop() { if (this._detLoop) cancelAnimationFrame(this._detLoop); this._detLoop = null; }

  _renderCounts() {
    const hud = this.ledger.hudState();
    for (const ex of ['pullups', 'pushups', 'squats']) {
      const el = this.el.querySelector(`#count-${ex}`);
      if (el) { el.textContent = `${this.ledger.counts[ex]}/${TARGETS[ex]}`; el.style.opacity = hud.lowConfidence && hud.currentExercise === ex ? '0.4' : '1'; }
    }
    const warn = this.el.querySelector('#calWarn');
    if (warn) { warn.hidden = !hud.lowConfidence; warn.textContent = 'Body not fully visible — reviewer will count.'; }
  }

  // ── Summary + submit ──────────────────────────────────────────────────
  renderSummary() {
    clearInterval(this._timer);
    const s = this.engine.summary();
    const ai = s.aiCounts || { pullups: 0, pushups: 0, squats: 0 };
    this.el.innerHTML = `
      <section class="view">
        <h1 class="view-title">Finished</h1>
        <div class="card"><div class="row-between"><span class="muted">Total time</span><span class="mono" style="font-size:var(--text-2xl)">${fmtClock((s.totalTimeSeconds || 0) * 1000)}</span></div>
          <div class="row-between mt-4"><span class="muted">Run 1 / Run 2</span><span class="mono">${legTime(s.legResults[1])} / ${legTime(s.legResults[2])}</span></div>
          <div class="row-between"><span class="muted">Transitions</span><span class="mono">${s.transition1Seconds ?? '–'}s / ${s.transition2Seconds ?? '–'}s</span></div>
        </div>
        <div class="card"><h3>Confirm your reps</h3><p class="field-hint">AI counts are assistive. Adjust your final claimed counts; large changes need a reason.</p>
          ${['pullups', 'pushups', 'squats'].map((ex) => `<div class="field-row" style="align-items:flex-end">
            <div class="field"><label class="field-label">${ex} (AI: ${ai[ex] || 0})</label><input class="field-input" type="number" id="claim-${ex}" min="0" max="${TARGETS[ex]}" value="${Math.min(TARGETS[ex], ai[ex] || 0)}"></div></div>`).join('')}
          <div class="field"><label class="field-label" for="claimReason">Reason (if adjusted)</label><input class="field-input" id="claimReason" placeholder="e.g. AI missed reps when I left frame"></div>
        </div>
        ${s.honorCapped ? `<div class="card"><span class="chip chip-honor">HONOR-CAPPED</span><p class="field-hint mt-4">${escapeHtml(s.honorCapReasons.join(', '))} — this attempt ranks at honor tier.</p></div>` : ''}
        ${s.flags.length ? `<div class="card"><h3>Flags</h3>${s.flags.map((f) => `<span class="chip chip-pending">${f.code}</span>`).join(' ')}</div>` : ''}
        <button class="btn btn-primary btn-block btn-lg" id="submitBtn" type="button">Submit &amp; upload</button>
      </section>`;
    this.el.querySelector('#submitBtn').addEventListener('click', () => this._submit(s, ai));
  }

  async _submit(summary, ai) {
    const claimed = {};
    for (const ex of ['pullups', 'pushups', 'squats']) claimed[ex] = Number(this.el.querySelector(`#claim-${ex}`).value) || 0;
    const reason = this.el.querySelector('#claimReason').value;
    const decl = this._declaration;
    const division = vestDivision({ vest: decl.vest, weightLb: decl.vestWeightLb, sex: null, vestStandard: decl.vestStandard });

    try {
      await data.updateAttempt(this.engine.attemptId, {
        status: 'upload_pending',
        claimed_pullups: claimed.pullups, claimed_pushups: claimed.pushups, claimed_squats: claimed.squats,
        ai_pullups: ai.pullups, ai_pushups: ai.pushups, ai_squats: ai.squats,
        division_vest: decl.vest, vest_weight_lb: decl.vestWeightLb, vest_standard: decl.vestStandard,
        division_partition: decl.partition, run_source: decl.treadmill ? 'treadmill' : 'gps',
        honor_capped: summary.honorCapped, transition1_seconds: summary.transition1Seconds, transition2_seconds: summary.transition2Seconds,
        total_time_seconds: summary.totalTimeSeconds, flags: summary.flags, notes: reason || null,
      });
      // Push the attempt children so finalize's plausibility metrics and the
      // review console have data (tracks/segments/rep-events; §6.1 owner RLS).
      const attemptId = this.engine.attemptId;
      await data.upsertGpsTracks(attemptId, summary.legResults || {});
      await data.upsertSegments(attemptId, await this.journal.getSegments(attemptId));
      await data.upsertRepEvents(attemptId, await this.journal.getRepEvents(attemptId));
    } catch (err) { this.ctx.toast('Could not save attempt: ' + err.message, 'error'); return; }
    this.renderUpload();
  }

  async renderUpload() {
    this.el.innerHTML = `
      <section class="view" style="text-align:center">
        <h1 class="view-title">Uploading</h1>
        <p class="view-sub">Keep this tab open. You can finish uploading later within 24 hours.</p>
        <div class="card"><div id="upPct" class="mono" style="font-size:var(--text-3xl)">0%</div>
          <div style="height:8px;background:var(--bg-surface-3);border-radius:99px;overflow:hidden;margin-top:12px"><div id="upBar" style="height:100%;width:0;background:var(--accent)"></div></div>
          <div id="upMsg" class="field-hint mt-4">Preparing…</div>
        </div>
        <button class="btn btn-ghost" id="upPause" type="button">Pause</button>
      </section>`;
    const summary = this.engine.summary();
    let tus;
    try { tus = await ensureTus(); } catch (e) { this.el.querySelector('#upMsg').textContent = 'Upload library failed to load: ' + e.message; return; }

    const session = await getSupabaseClient()?.auth.getSession();
    const token = session?.data?.session?.access_token;
    const mgr = new UploadManager({
      journal: this.journal, attemptId: this.engine.attemptId, ext: this.videoSummary?.ext || 'mp4', tus,
      endpoint: `${SUPABASE_URL}/storage/v1/upload/resumable`,
      headers: { authorization: `Bearer ${token}`, apikey: SUPABASE_ANON_KEY, 'x-upsert': 'true' },
      onProgress: () => this._renderUploadProgress(),
      onState: (st) => { const m = this.el.querySelector('#upMsg'); if (m) m.textContent = st; },
      callFinalize: (payload) => data.finalizeSubmission({
        attempt_id: payload.attemptId, video_sha256: payload.videoSha256,
        hash_scheme: payload.hashScheme, parts: payload.parts,
        ext: this.videoSummary?.ext || 'mp4', mime: this.videoSummary?.mime || 'video/mp4',
      }),
    });
    this._uploadMgr = mgr;
    this.el.querySelector('#upPause').addEventListener('click', (e) => { const p = e.target.textContent === 'Pause'; mgr.setPaused(p); e.target.textContent = p ? 'Resume' : 'Pause'; });

    try {
      await mgr.run({ partCount: this.videoSummary?.partCount || 1 });
      await this.journal.purge(this.engine.attemptId);
      this.el.querySelector('#upMsg').textContent = 'Submitted — pending review. It’s on the board with a “review pending” chip.';
      this.el.querySelector('#upPct').textContent = '✓';
    } catch (err) {
      this.el.querySelector('#upMsg').innerHTML = `<span class="field-error">Upload failed: ${escapeHtml(err.message)}. Resume from My Attempts.</span>`;
    }
  }

  async _renderUploadProgress() {
    const cursors = await this.journal.getAllCursors(this.engine.attemptId);
    const parts = cursors.map((c) => ({ size: c.cursor?.size || 0, uploaded: c.cursor?.offset || 0 }));
    const { pct } = overallProgress(parts);
    const bar = this.el.querySelector('#upBar'); const pctEl = this.el.querySelector('#upPct');
    if (bar) bar.style.width = `${pct.toFixed(0)}%`;
    if (pctEl) pctEl.textContent = `${pct.toFixed(0)}%`;
  }

  _renderDuplicate(existingId) {
    this.el.innerHTML = `<section class="view"><h1 class="view-title">Session in progress</h1>
      <div class="card"><p>You already have an attempt in progress. Resume it, or abandon it to start fresh.</p>
      <button class="btn btn-ghost btn-block mt-4" id="abandonExisting" type="button">Abandon &amp; start over</button></div></section>`;
    this.el.querySelector('#abandonExisting').addEventListener('click', async () => {
      try { await data.abandonAttempt(existingId); } catch {}
      this.renderPreflight();
    });
  }

  // ── Camera / vision helpers ───────────────────────────────────────────
  async _ensureVision() {
    if (this.detector) return;
    await ensureVisionLibs();
    this.detector = await createDetector();
    this.classifier = await createPoseClassifier();
  }

  _mountCamera(parent) {
    const video = document.createElement('video'); video.setAttribute('playsinline', ''); video.muted = true;
    video.style.cssText = 'width:100%;height:100%;object-fit:cover';
    const canvas = document.createElement('canvas'); canvas.style.cssText = 'position:absolute;inset:0;width:100%;height:100%';
    parent.appendChild(video); parent.appendChild(canvas);
    video.srcObject = this.stream; video.play().catch(() => {});
    return { video, canvas };
  }

  async _estimate(video, canvas, draw) {
    if (!video.videoWidth) return null;
    const off = this._off || (this._off = document.createElement('canvas'));
    off.width = 256; off.height = 192;
    off.getContext('2d').drawImage(video, 0, 0, off.width, off.height);
    const poses = await this.detector.estimatePoses(off);
    if (!poses[0]?.keypoints?.length) return null;
    const kps = scaleKeypoints(poses[0].keypoints, off.width, off.height, canvas.clientWidth || 480, canvas.clientHeight || 360);
    if (draw) { const ctx = canvas.getContext('2d'); canvas.width = canvas.clientWidth || 480; canvas.height = canvas.clientHeight || 360; ctx.clearRect(0, 0, canvas.width, canvas.height); drawSkeleton(ctx, kps); drawKeypoints(ctx, kps); }
    return kps;
  }
}

// ── small helpers ──────────────────────────────────────────────────────
function scaleKeypoints(kps, sw, sh, dw, dh) {
  const sx = dw / sw, sy = dh / sh;
  return kps.map((k) => ({ x: k.x * sx, y: k.y * sy, score: k.score }));
}
function fmtClock(ms) {
  const s = Math.floor(ms / 1000); const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), ss = s % 60;
  const pad = (n) => String(n).padStart(2, '0');
  return h ? `${h}:${pad(m)}:${pad(ss)}` : `${m}:${pad(ss)}`;
}
function legTime(r) { return r && r.durationS != null ? fmtClock(r.durationS * 1000) : '--'; }
function escapeHtml(str) { const d = document.createElement('div'); d.textContent = str == null ? '' : String(str); return d.innerHTML; }
