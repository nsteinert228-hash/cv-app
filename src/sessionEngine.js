// ════════════════════════════════════════════════════════════════════
// sessionEngine.js — the continuous Murph session conductor (Spec §5).
// Evolves MurphAttempt (src/murph.js): same event-emitter shape, but phases,
// the IndexedDB journal, server-timestamped transitions, offline queueing,
// and flag aggregation.
//
// Phases: setup → run1 → transition1 → calisthenics → transition2 → run2 →
// finish. Nothing auto-advances except run-distance completion (the UI taps
// each transition). The master timer is monotonic (performance.now) — immune
// to wall-clock changes (§5.1). Every transition is journaled AND POSTed to
// session-event for a server timestamp; offline taps queue and flag
// OFFLINE_EVENTS; |server−client| > 5 s flags CLOCK_DRIFT.
//
// Platform deps (clock, journal, edge-fn caller, GPS/video/segment factories)
// are injected so the phase machine and timing are unit-testable.
// ════════════════════════════════════════════════════════════════════

import { makeFlag } from './plausibility.js';
import { loopMismatchFlag, GpsTracker } from './gpsTracker.js';

export const PHASES = {
  SETUP: 'setup', RUN1: 'run1', TRANSITION1: 'transition1', CALISTHENICS: 'calisthenics',
  TRANSITION2: 'transition2', RUN2: 'run2', FINISH: 'finish',
};
export const CLOCK_DRIFT_MS = 5000;
export const LEGACY_KEY = 'utrain-murph-active';

export class DuplicateSessionError extends Error {
  constructor(existingAttemptId) { super('A session is already in progress'); this.name = 'DuplicateSessionError'; this.existingAttemptId = existingAttemptId; }
}

export class SessionEngine {
  constructor(deps = {}) {
    this.journal = deps.journal;
    this.data = deps.data || {};
    this.now = deps.now || (() => (typeof performance !== 'undefined' ? performance.now() : Date.now()));
    this.wallNow = deps.wallNow || (() => Date.now());
    this.postSessionEvent = deps.postSessionEvent || (this.data.sessionEvent ? this.data.sessionEvent.bind(this.data) : null);
    this.createGpsTracker = deps.createGpsTracker || ((opts) => new GpsTracker(opts));
    this.createVideoRecorder = deps.createVideoRecorder || null; // UI wires stream+journal
    this.segmentLedger = deps.segmentLedger || null;             // UI wires it after camera

    this.phase = PHASES.SETUP;
    this.attemptId = null;
    this.declaration = {};
    this.honorCapReasons = [];
    this.flags = [];
    this.transition1Seconds = null;
    this.transition2Seconds = null;
    this.legResults = { 1: null, 2: null };
    this.videoSummary = null;
    this.serverStartedAt = null;
    this.serverFinishedAt = null;
    this.totalTimeSeconds = null;

    this._t0Monotonic = null;
    this._t0Wall = null;
    this._marks = {};            // phase boundary monotonic offsets
    this._offlineQueue = [];
    this._listeners = new Set();
    this._gps = null;
  }

  // ── Event emitter (same shape as MurphAttempt) ──
  onChange(fn) { this._listeners.add(fn); return () => this._listeners.delete(fn); }
  _emit() { const s = this.getState(); for (const fn of this._listeners) fn(s); }

  getElapsedMs() { return this._t0Monotonic == null ? 0 : Math.max(0, this.now() - this._t0Monotonic); }

  getState() {
    return {
      phase: this.phase, attemptId: this.attemptId,
      elapsedMs: this.getElapsedMs(),
      transition1Seconds: this.transition1Seconds, transition2Seconds: this.transition2Seconds,
      honorCapped: this.honorCapReasons.length > 0, honorCapReasons: [...this.honorCapReasons],
      flags: [...this.flags], legResults: { ...this.legResults },
      counts: this.segmentLedger ? this.segmentLedger.counts : null,
    };
  }

  addFlag(code, detail) {
    const f = makeFlag(code, detail, this.wallNow());
    this.flags.push(f);
    if (this.attemptId && this.journal) this.journal.appendEvent(this.attemptId, { type: 'flag', code, detail, t: this.getElapsedMs(), wall: this.wallNow() }).catch(() => {});
    return f;
  }

  honorCap(reason) { if (!this.honorCapReasons.includes(reason)) this.honorCapReasons.push(reason); }

  // ── Server-timestamped, journaled transition ──
  async _mark(type, extra = {}) {
    const t = this.getElapsedMs();
    const wall = this.wallNow();
    this._marks[type] = t;
    if (this.attemptId && this.journal) {
      await this.journal.appendEvent(this.attemptId, { type, t, wall, ...extra }).catch(() => {});
      await this.journal.patchAttempt(this.attemptId, { phase: this.phase }).catch(() => {});
    }
    let serverTime = null;
    if (this.postSessionEvent) {
      try {
        const res = await this.postSessionEvent({ attempt_id: this.attemptId, type, client_monotonic_ms: t, client_wall: wall });
        if (res && res.duplicate) throw new DuplicateSessionError(res.existing_attempt_id);
        serverTime = res && (res.server_time ?? res.serverTime ?? null);
      } catch (err) {
        if (err instanceof DuplicateSessionError) throw err;
        // Offline — queue and flag (Spec §5.1).
        this._offlineQueue.push({ type, t, wall });
        if (!this.flags.some((f) => f.code === 'OFFLINE_EVENTS')) this.addFlag('OFFLINE_EVENTS', { firstAt: type });
      }
    }
    // Clock-drift check on start/finish.
    if ((type === 'start' || type === 'finish') && serverTime != null) {
      if (Math.abs(serverTime - wall) > CLOCK_DRIFT_MS) this.addFlag('CLOCK_DRIFT', { type, deltaMs: serverTime - wall });
    }
    return serverTime;
  }

  // ── Phase transitions ───────────────────────────────────────────────
  async start(declaration = {}, { honorCapReasons = [] } = {}) {
    if (this.phase !== PHASES.SETUP) return;
    this.declaration = declaration;
    for (const r of honorCapReasons) this.honorCap(r);

    this._t0Monotonic = this.now();
    this._t0Wall = this.wallNow();

    // Create the attempt row + journal header.
    if (this.data.createAttempt) {
      try { const a = await this.data.createAttempt(new Date(this._t0Wall).toISOString()); this.attemptId = a.id; }
      catch { this.attemptId = 'local-' + this._t0Wall; }
    } else {
      this.attemptId = 'local-' + this._t0Wall;
    }
    if (this.journal) {
      await this.journal.saveAttempt({
        attemptId: this.attemptId, status: 'in_progress', phase: PHASES.RUN1,
        clientStartedAt: this._t0Wall, declaration,
      });
    }

    this.phase = PHASES.RUN1;
    this.serverStartedAt = await this._mark('start');
    this._startGps(1);
    this._emit();
  }

  _startGps(leg) {
    this._gps = this.createGpsTracker({ leg });
    this.legResults[leg] = null;
    if (this._gps.start) this._gps.start();
  }

  // Inject a GPS sample (watchPosition or the dev hook routes here).
  injectGpsSample(sample) { return this._gps ? this._gps.injectSample(sample) : null; }

  async completeRun1({ manualEnd = false } = {}) {
    if (this.phase !== PHASES.RUN1) return;
    const result = this._gps ? this._gps.finalize({ manualEnd }) : null;
    this.legResults[1] = result;
    if (this._gps && this._gps.stop) await this._gps.stop();
    if (result) await this._persistLeg(1, result);
    this.phase = PHASES.TRANSITION1;
    await this._mark('run1_complete');
    this._emit();
  }

  async beginCalisthenics() {
    if (this.phase !== PHASES.TRANSITION1) return;
    this.transition1Seconds = round((this.getElapsedMs() - (this._marks.run1_complete ?? this.getElapsedMs())) / 1000);
    this.phase = PHASES.CALISTHENICS;
    await this._mark('calisthenics_begin', { transition1Seconds: this.transition1Seconds });
    this._emit();
  }

  async completeCalisthenics({ incompleteWork = false } = {}) {
    if (this.phase !== PHASES.CALISTHENICS) return;
    if (this.segmentLedger) await this.segmentLedger.endSegment();
    if (incompleteWork) { this.addFlag('INCOMPLETE_WORK', {}); this.honorCap('incomplete'); }
    this.phase = PHASES.TRANSITION2;
    await this._mark('calisthenics_complete');
    this._emit();
  }

  async beginRun2() {
    if (this.phase !== PHASES.TRANSITION2) return;
    this.transition2Seconds = round((this.getElapsedMs() - (this._marks.calisthenics_complete ?? this.getElapsedMs())) / 1000);
    this.phase = PHASES.RUN2;
    await this._mark('run2_begin', { transition2Seconds: this.transition2Seconds });
    this._startGps(2);
    this._emit();
  }

  async finish({ manualEnd = false } = {}) {
    if (this.phase !== PHASES.RUN2) return;
    const result = this._gps ? this._gps.finalize({ manualEnd }) : null;
    this.legResults[2] = result;
    if (this._gps && this._gps.stop) await this._gps.stop();
    if (result) await this._persistLeg(2, result);

    this.phase = PHASES.FINISH;
    this.serverFinishedAt = await this._mark('finish');

    // Canonical total: server finish − server start when both exist (§5.1).
    if (this.serverStartedAt != null && this.serverFinishedAt != null) {
      this.totalTimeSeconds = round((this.serverFinishedAt - this.serverStartedAt) / 1000);
    } else {
      this.totalTimeSeconds = round(this.getElapsedMs() / 1000);
    }

    // Cross-leg + per-leg flag aggregation.
    const mismatch = loopMismatchFlag(this.legResults[1], this.legResults[2]);
    if (mismatch) this.flags.push({ ...mismatch, severity: 'info', at: this.wallNow() });
    for (const leg of [1, 2]) for (const f of (this.legResults[leg]?.flags || [])) this.addFlag(f.code, { leg, ...f.detail });

    if (this.journal) await this.journal.patchAttempt(this.attemptId, { phase: PHASES.FINISH, status: 'draft' }).catch(() => {});
    this._emit();
    return this.summary();
  }

  async _persistLeg(leg, result) {
    if (this.journal) for (const s of (result.samples || [])) await this.journal.appendGps(this.attemptId, leg, { t: s[0], lat: s[1], lng: s[2], accuracy: s[3], speed: s[4] }).catch(() => {});
  }

  summary() {
    return {
      attemptId: this.attemptId,
      totalTimeSeconds: this.totalTimeSeconds,
      transition1Seconds: this.transition1Seconds, transition2Seconds: this.transition2Seconds,
      legResults: this.legResults,
      aiCounts: this.segmentLedger ? this.segmentLedger.aiTotals() : null,
      flags: this.flags, honorCapped: this.honorCapReasons.length > 0, honorCapReasons: this.honorCapReasons,
      declaration: this.declaration,
    };
  }

  async abandon() {
    if (this.attemptId && this.journal) await this.journal.patchAttempt(this.attemptId, { status: 'abandoned' }).catch(() => {});
    if (this.attemptId && this.data.abandonAttempt && !String(this.attemptId).startsWith('local-')) this.data.abandonAttempt(this.attemptId).catch(() => {});
    this.phase = PHASES.SETUP;
    this._emit();
  }
}

// Recovery (Spec §5.6): journal.recover() replaces the old localStorage key.
// If the legacy utrain-murph-active key exists, surface it so the UI can offer
// to abandon it (we do not resume legacy localStorage sessions).
export async function recoverSession(journal, storage = (typeof localStorage !== 'undefined' ? localStorage : null)) {
  let legacy = null;
  try { legacy = storage && storage.getItem(LEGACY_KEY); } catch {}
  const snapshot = journal ? await journal.recover() : null;
  return { snapshot, legacy: !!legacy };
}

export function clearLegacyKey(storage = (typeof localStorage !== 'undefined' ? localStorage : null)) {
  try { storage && storage.removeItem(LEGACY_KEY); } catch {}
}

function round(n) { return Math.round(n * 100) / 100; }
