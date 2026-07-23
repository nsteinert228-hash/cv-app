// ════════════════════════════════════════════════════════════════════
// videoRecorder.js — MediaRecorder lifecycle for the calisthenics phase
// (Spec §5.4, §5.6, §6.4).
//
// Records the RAW getUserMedia stream (detection samples a separate
// downscaled canvas — see murphCamera.js / segmentLedger.js, never the
// recorder). timeslice=10 s → each blob is journaled with {part, seq}.
// Parts force-roll at 500 MB so uploadManager assembly never exceeds 500 MB
// per Blob (§6.4). Recorder errors / resume start a NEW part + RECORDING_GAP.
// Storage pressure downshifts bitrate, then stops → honor-capped (§5.6).
//
// Pure decision helpers (codec pick, part-roll, storage action) are exported
// and unit-tested; the class itself is exercised on-device (Task 3).
// ════════════════════════════════════════════════════════════════════

export const TIMESLICE_MS = 10_000;
export const PART_MAX_BYTES = 500 * 1024 * 1024;        // force-roll (§6.4)
export const STORAGE_DOWNSHIFT_FREE_BYTES = 500 * 1024 * 1024; // < 500 MB → 1 Mbps
export const STORAGE_STOP_FREE_BYTES = 150 * 1024 * 1024;     // < 150 MB → stop
export const TARGET_BITRATE = 2_000_000;
export const DOWNSHIFT_BITRATE = 1_000_000;

// Capability-probed in preference order (Spec §5.4). Safari → mp4/avc1.
export const MIME_CANDIDATES = [
  { mime: 'video/mp4;codecs=avc1', ext: 'mp4' },
  { mime: 'video/webm;codecs=vp9', ext: 'webm' },
  { mime: 'video/webm;codecs=vp8', ext: 'webm' },
  { mime: 'video/webm', ext: 'webm' },
];

// Pure: choose the first supported MIME. `isSupported` defaults to
// MediaRecorder.isTypeSupported; injectable for tests.
export function pickMimeType(isSupported) {
  const probe = isSupported || ((m) =>
    typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(m));
  for (const c of MIME_CANDIDATES) {
    try { if (probe(c.mime)) return c; } catch { /* keep probing */ }
  }
  return MIME_CANDIDATES[MIME_CANDIDATES.length - 1];
}

// Pure: should the current part be force-rolled at the 500 MB cap?
export function shouldRollPart(bytesInPart, maxPartBytes = PART_MAX_BYTES) {
  return bytesInPart >= maxPartBytes;
}

// Pure: what to do given free storage (Spec §5.6 storage row).
export function storageAction(freeBytes) {
  if (freeBytes != null && freeBytes < STORAGE_STOP_FREE_BYTES) return 'stop';
  if (freeBytes != null && freeBytes < STORAGE_DOWNSHIFT_FREE_BYTES) return 'downshift';
  return 'ok';
}

export class VideoRecorder {
  constructor({ stream, journal, attemptId, startPart = 0, onFlag = null, onChunk = null, onStop = null, getFreeBytes = null } = {}) {
    this.stream = stream;
    this.journal = journal;
    this.attemptId = attemptId;
    this.onFlag = onFlag;
    this.onChunk = onChunk;
    this.onStop = onStop;
    this.getFreeBytes = getFreeBytes || defaultFreeBytes;

    this.part = startPart;
    this.seq = 0;
    this.bytesInPart = 0;
    this.totalBytes = 0;
    this.bitrate = TARGET_BITRATE;
    this.mime = null;
    this.ext = null;
    this.settings = null;
    this.honorCapped = false;
    this._recorder = null;
    this._running = false;
    this._parts = []; // [{part, bytes, seq}]
  }

  async start() {
    const chosen = pickMimeType();
    this.mime = chosen.mime; this.ext = chosen.ext;
    await this._applyConstraints();
    this._spawnRecorder();
    this._running = true;
  }

  async _applyConstraints() {
    const track = this.stream && this.stream.getVideoTracks && this.stream.getVideoTracks()[0];
    if (!track) return;
    try {
      await track.applyConstraints({
        width: { ideal: 1280 }, height: { ideal: 720 },
        frameRate: { ideal: 30, max: 30 }, // 24–30 fps (E14)
      });
    } catch { /* device may refuse — record actual settings regardless */ }
    this.settings = track.getSettings ? track.getSettings() : null;
  }

  _spawnRecorder() {
    if (typeof MediaRecorder === 'undefined') return;
    const rec = new MediaRecorder(this.stream, { mimeType: this.mime, videoBitsPerSecond: this.bitrate });
    rec.ondataavailable = (e) => this._onData(e);
    rec.onerror = () => this._onRecorderError();
    rec.start(TIMESLICE_MS);
    this._recorder = rec;
  }

  async _onData(e) {
    const blob = e && e.data;
    if (!blob || !blob.size) return;
    const chunk = { part: this.part, seq: this.seq, blob, bytes: blob.size, mime: this.mime };
    try { await this.journal.appendChunk(this.attemptId, chunk); } catch (err) { console.warn('chunk journal failed', err); }
    this.seq += 1;
    this.bytesInPart += blob.size;
    this.totalBytes += blob.size;
    if (this.onChunk) this.onChunk(chunk);

    // Force-roll at 500 MB (normal, not a gap).
    if (shouldRollPart(this.bytesInPart)) await this._rollPart('size');
    // Storage pressure.
    await this._checkStorage();
  }

  async _checkStorage() {
    let free = null;
    try { free = await this.getFreeBytes(); } catch {}
    const action = storageAction(free);
    if (action === 'stop') {
      this.honorCapped = true;
      this._flag('EVICTION_RISK', { reason: 'storage_exhausted', freeBytes: free });
      await this.stop();
    } else if (action === 'downshift' && this.bitrate !== DOWNSHIFT_BITRATE) {
      this.bitrate = DOWNSHIFT_BITRATE;
      await this._rollPart('downshift'); // new part at lower bitrate
    }
  }

  _onRecorderError() {
    // Recorder died (BT mic change, codec hiccup, §5.6) → new part + gap.
    this._rollPart('error');
  }

  // Roll to a new part. `reason` ∈ size|downshift|error|resume. Only error/
  // resume mark a RECORDING_GAP (size/downshift are clean rolls).
  async _rollPart(reason) {
    this._recordPartTally();
    try { this._recorder && this._recorder.state !== 'inactive' && this._recorder.stop(); } catch {}
    this.part += 1;
    this.seq = 0;
    this.bytesInPart = 0;
    if (reason === 'error' || reason === 'resume') {
      this._flag('RECORDING_GAP', { reason, part: this.part });
    }
    if (this._running) this._spawnRecorder();
  }

  _recordPartTally() {
    if (this.bytesInPart > 0 || this.seq > 0) {
      this._parts.push({ part: this.part, bytes: this.bytesInPart, seq: this.seq });
    }
  }

  pause() { try { this._recorder && this._recorder.pause(); } catch {} }

  async resume() {
    // If the recorder survived, resume in place; else start a new part + gap.
    if (this._recorder && this._recorder.state === 'paused') {
      try { this._recorder.resume(); return; } catch {}
    }
    await this._rollPart('resume');
  }

  async stop() {
    if (!this._running) return this._summary();
    this._running = false;
    this._recordPartTally();
    try {
      if (this._recorder && this._recorder.state !== 'inactive') {
        this._recorder.requestData(); // flush final chunk
        this._recorder.stop();
      }
    } catch {}
    const summary = this._summary();
    if (this.onStop) this.onStop(summary);
    return summary;
  }

  _summary() {
    return {
      mime: this.mime, ext: this.ext, settings: this.settings,
      partCount: this.part + 1, totalBytes: this.totalBytes,
      parts: this._parts, honorCapped: this.honorCapped,
    };
  }

  _flag(code, detail) { if (this.onFlag) this.onFlag({ code, detail, at: Date.now ? Date.now() : 0 }); }
}

async function defaultFreeBytes() {
  if (typeof navigator !== 'undefined' && navigator.storage && navigator.storage.estimate) {
    const est = await navigator.storage.estimate();
    if (est && est.quota != null && est.usage != null) return est.quota - est.usage;
  }
  return null;
}
