// ════════════════════════════════════════════════════════════════════
// journal.js — append-only IndexedDB journal for a recording session.
// Source of truth until `finalize-submission` succeeds (Spec §5.7).
//
// DB `murph-session`, object stores:
//   attempt       header (id, server/client start ts, division, phase, status)
//   events        every tap + system event (monotonic + wall clock)
//   gps           per-leg accepted samples
//   segments      segment ledger (upsertable: started/ended/counts/quality)
//   repEvents     per-rep AI events (accepted/no-rep, confidence)
//   chunks        video blobs {part, seq, blob, bytes}
//   uploadCursor  resumable upload cursor (per attempt+part)
//
// All recovery flows derive from this journal. Reads return ordered arrays;
// writes are append-only except `attempt` (header patch) and `segments`/
// `uploadCursor` (upsert). Cleared only after confirmed finalize or explicit
// discard (Spec §5.7, §6.4).
// ════════════════════════════════════════════════════════════════════

export const DB_NAME = 'murph-session';
const DB_VERSION = 1;

const STORES = {
  attempt: { keyPath: 'attemptId' },
  events: { keyPath: 'id', autoIncrement: true, index: 'attemptId' },
  gps: { keyPath: 'id', autoIncrement: true, index: 'attemptId' },
  segments: { keyPath: ['attemptId', 'seq'], index: 'attemptId' },
  repEvents: { keyPath: 'id', autoIncrement: true, index: 'attemptId' },
  chunks: { keyPath: ['attemptId', 'part', 'seq'], index: 'attemptId' },
  uploadCursor: { keyPath: ['attemptId', 'part'], index: 'attemptId' },
};

// Statuses that mean an attempt is no longer resumable.
const TERMINAL = new Set(['finalized', 'abandoned', 'discarded']);

function idb() {
  const f = (typeof globalThis !== 'undefined' && globalThis.indexedDB) || null;
  if (!f) throw new Error('IndexedDB is unavailable in this environment');
  return f;
}

function reqPromise(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function txDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('transaction aborted'));
  });
}

export class Journal {
  constructor(dbName = DB_NAME) {
    this.dbName = dbName;
    this._db = null;
  }

  async open() {
    if (this._db) return this;
    this._db = await new Promise((resolve, reject) => {
      const req = idb().open(this.dbName, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        for (const [name, cfg] of Object.entries(STORES)) {
          if (db.objectStoreNames.contains(name)) continue;
          const store = db.createObjectStore(name, {
            keyPath: cfg.keyPath,
            autoIncrement: !!cfg.autoIncrement,
          });
          if (cfg.index) store.createIndex('byAttempt', cfg.index, { unique: false });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    return this;
  }

  close() {
    if (this._db) { this._db.close(); this._db = null; }
  }

  async _put(storeName, value) {
    const db = await this._ready();
    const tx = db.transaction(storeName, 'readwrite');
    const key = await reqPromise(tx.objectStore(storeName).put(value));
    await txDone(tx);
    return key;
  }

  async _ready() {
    if (!this._db) await this.open();
    return this._db;
  }

  async _allByAttempt(storeName, attemptId) {
    const db = await this._ready();
    const tx = db.transaction(storeName, 'readonly');
    const idx = tx.objectStore(storeName).index('byAttempt');
    const rows = await reqPromise(idx.getAll(IDBKeyRange.only(attemptId)));
    await txDone(tx);
    return rows;
  }

  // ── attempt header ──────────────────────────────────────────────
  async saveAttempt(header) {
    if (!header || !header.attemptId) throw new Error('saveAttempt requires attemptId');
    await this._put('attempt', header);
    return header;
  }

  async patchAttempt(attemptId, patch) {
    const db = await this._ready();
    const tx = db.transaction('attempt', 'readwrite');
    const store = tx.objectStore('attempt');
    const cur = (await reqPromise(store.get(attemptId))) || { attemptId };
    const next = { ...cur, ...patch, attemptId };
    await reqPromise(store.put(next));
    await txDone(tx);
    return next;
  }

  async getAttempt(attemptId) {
    const db = await this._ready();
    const tx = db.transaction('attempt', 'readonly');
    const row = await reqPromise(tx.objectStore('attempt').get(attemptId));
    await txDone(tx);
    return row || null;
  }

  async listAttempts() {
    const db = await this._ready();
    const tx = db.transaction('attempt', 'readonly');
    const rows = await reqPromise(tx.objectStore('attempt').getAll());
    await txDone(tx);
    return rows;
  }

  // ── append-only logs ────────────────────────────────────────────
  async appendEvent(attemptId, event) {
    return this._put('events', { ...event, attemptId });
  }
  async getEvents(attemptId) {
    const rows = await this._allByAttempt('events', attemptId);
    return rows.sort((a, b) => (a.t ?? 0) - (b.t ?? 0) || a.id - b.id);
  }

  async appendGps(attemptId, leg, sample) {
    return this._put('gps', { ...sample, leg, attemptId });
  }
  async getGps(attemptId, leg = null) {
    let rows = await this._allByAttempt('gps', attemptId);
    if (leg != null) rows = rows.filter((r) => r.leg === leg);
    return rows.sort((a, b) => (a.t ?? 0) - (b.t ?? 0) || a.id - b.id);
  }

  async appendRepEvent(attemptId, repEvent) {
    return this._put('repEvents', { ...repEvent, attemptId });
  }
  async getRepEvents(attemptId) {
    const rows = await this._allByAttempt('repEvents', attemptId);
    return rows.sort((a, b) => (a.t ?? 0) - (b.t ?? 0) || a.id - b.id);
  }

  // ── segments (upsert by [attemptId, seq]) ───────────────────────
  async putSegment(attemptId, segment) {
    if (segment.seq == null) throw new Error('putSegment requires seq');
    return this._put('segments', { ...segment, attemptId });
  }
  async getSegments(attemptId) {
    const rows = await this._allByAttempt('segments', attemptId);
    return rows.sort((a, b) => a.seq - b.seq);
  }

  // ── video chunks ────────────────────────────────────────────────
  async appendChunk(attemptId, chunk) {
    if (chunk.part == null || chunk.seq == null) throw new Error('appendChunk requires part & seq');
    const bytes = chunk.bytes ?? (chunk.blob && chunk.blob.size) ?? 0;
    return this._put('chunks', { ...chunk, bytes, attemptId });
  }
  async getChunks(attemptId, part = null) {
    let rows = await this._allByAttempt('chunks', attemptId);
    if (part != null) rows = rows.filter((r) => r.part === part);
    return rows.sort((a, b) => a.part - b.part || a.seq - b.seq);
  }
  // Per-part rollup used by recovery + upload assembly.
  async getChunkSummary(attemptId) {
    const rows = await this._allByAttempt('chunks', attemptId);
    const parts = {};
    let maxPart = -1;
    for (const r of rows) {
      maxPart = Math.max(maxPart, r.part);
      const p = (parts[r.part] ||= { part: r.part, count: 0, bytes: 0, maxSeq: -1 });
      p.count += 1;
      p.bytes += r.bytes || 0;
      p.maxSeq = Math.max(p.maxSeq, r.seq);
    }
    return { maxPart, parts };
  }

  // ── upload cursor (per part) ─────────────────────────────────────
  async setUploadCursor(attemptId, part, cursor) {
    return this._put('uploadCursor', { attemptId, part, cursor, updatedAt: cursor?.wall ?? null });
  }
  async getUploadCursor(attemptId, part) {
    const db = await this._ready();
    const tx = db.transaction('uploadCursor', 'readonly');
    const row = await reqPromise(tx.objectStore('uploadCursor').get([attemptId, part]));
    await txDone(tx);
    return row ? row.cursor : null;
  }
  async getAllCursors(attemptId) {
    const rows = await this._allByAttempt('uploadCursor', attemptId);
    return rows.sort((a, b) => a.part - b.part);
  }

  // ── recovery (Spec §5.6, §5.7, §6.4) ─────────────────────────────
  // Returns a resumable snapshot for the most-recent non-terminal attempt,
  // or null if none. The engine uses this to recompute the timer from the
  // start timestamp, restore counts, and (for video) start a NEW part at
  // chunkSummary.maxPart + 1 with a RECORDING_GAP flag.
  async recover() {
    const attempts = await this.listAttempts();
    const live = attempts
      .filter((a) => !TERMINAL.has(a.status))
      .sort((a, b) => (b.clientStartedAt ?? 0) - (a.clientStartedAt ?? 0));
    if (!live.length) return null;
    return this.snapshot(live[0].attemptId);
  }

  async snapshot(attemptId) {
    const [attempt, events, segments, repEvents, chunkSummary, cursors] = await Promise.all([
      this.getAttempt(attemptId),
      this.getEvents(attemptId),
      this.getSegments(attemptId),
      this.getRepEvents(attemptId),
      this.getChunkSummary(attemptId),
      this.getAllCursors(attemptId),
    ]);
    if (!attempt) return null;
    const gpsByLeg = {
      1: await this.getGps(attemptId, 1),
      2: await this.getGps(attemptId, 2),
    };
    const nextVideoPart = chunkSummary.maxPart + 1; // resume → new part (Spec §5.6)
    return {
      attemptId,
      attempt,
      phase: attempt.phase || null,
      events,
      segments,
      repEvents,
      gpsByLeg,
      chunkSummary,
      nextVideoPart,
      uploadCursors: cursors,
      resumable: !TERMINAL.has(attempt.status),
    };
  }

  // ── purge (after finalize or discard) ───────────────────────────
  async purge(attemptId) {
    const db = await this._ready();
    const names = Object.keys(STORES);
    const tx = db.transaction(names, 'readwrite');
    // attempt: delete by primary key
    tx.objectStore('attempt').delete(attemptId);
    // others: delete every row whose byAttempt index matches
    for (const name of names) {
      if (name === 'attempt') continue;
      const idx = tx.objectStore(name).index('byAttempt');
      const keys = await reqPromise(idx.getAllKeys(IDBKeyRange.only(attemptId)));
      for (const k of keys) tx.objectStore(name).delete(k);
    }
    await txDone(tx);
  }
}

// Singleton for the app (tests construct their own with a fresh db name).
let _journal = null;
export function getJournal() {
  if (!_journal) _journal = new Journal();
  return _journal;
}
