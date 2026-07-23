// ════════════════════════════════════════════════════════════════════
// uploadManager.js — resumable video upload pipeline (Spec §6.4).
//
// Flow: assemble each part's 10-s chunks into one Blob (≤500 MB by the
// force-roll invariant) → chunked SHA-256 → TUS resumable upload to the
// PRIVATE murph-videos bucket (6 MB chunks, retry backoff, cursor persisted
// to the journal so it survives a tab close, 24 h window) → keypoints JSONL
// (only when training-consented, bucket murph-derived) → finalize-submission.
//
// Hashing (Spec §6.4 step 3): hash each chunk, hash the concatenation of the
// chunk digests → the PART hash (hash_scheme 'chunked-sha256-v1'); the combined
// attempt hash (murph_attempts.video_sha256) hashes the concatenation of the
// per-part digests. Streaming-friendly: never digests a whole 1 GB buffer.
//
// Pure helpers (hashing + cursor/progress math) are exported and unit-tested.
// ════════════════════════════════════════════════════════════════════

export const HASH_SCHEME = 'chunked-sha256-v1';
export const TUS_CHUNK_SIZE = 6 * 1024 * 1024;          // 6 MB
export const TUS_RETRY_DELAYS = [0, 3000, 10000, 30000, 60000];
export const UPLOAD_WINDOW_MS = 24 * 60 * 60 * 1000;     // 24 h TUS URL validity

function subtle() {
  const c = (typeof globalThis !== 'undefined' && globalThis.crypto) || null;
  if (!c || !c.subtle) throw new Error('WebCrypto unavailable');
  return c.subtle;
}

export function bytesToHex(bytes) {
  let s = '';
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  for (let i = 0; i < view.length; i++) s += view[i].toString(16).padStart(2, '0');
  return s;
}

// Raw SHA-256 digest of an ArrayBuffer/TypedArray → Uint8Array.
export async function sha256Bytes(data) {
  const buf = await subtle().digest('SHA-256', data);
  return new Uint8Array(buf);
}

function concatBytes(arrays) {
  const total = arrays.reduce((n, a) => n + a.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const a of arrays) { out.set(a, off); off += a.length; }
  return out;
}

// Chunked hash over an array of ArrayBuffers (one per 10-s chunk):
// digest each chunk, concat the digests, digest that. Returns {hash, digest, scheme}.
export async function chunkedSha256(chunkBuffers) {
  const digests = [];
  for (const c of chunkBuffers) digests.push(await sha256Bytes(c));
  const combined = await sha256Bytes(concatBytes(digests));
  return { hash: bytesToHex(combined), digest: combined, scheme: HASH_SCHEME };
}

// Combine per-part digests into the attempt-level video_sha256.
export async function combinePartDigests(partDigests) {
  const combined = await sha256Bytes(concatBytes(partDigests));
  return { hash: bytesToHex(combined), scheme: HASH_SCHEME };
}

// ── Cursor / progress math (Spec §6.4) ───────────────────────────────
// A TUS cursor is { uploadUrl, offset, size }. Resume continues from offset.
export function partProgress(cursor) {
  if (!cursor || !cursor.size) return 0;
  return Math.min(1, cursor.offset / cursor.size);
}

export function overallProgress(parts) {
  // parts: [{ size, uploaded }]
  const total = parts.reduce((n, p) => n + (p.size || 0), 0);
  const uploaded = parts.reduce((n, p) => n + Math.min(p.uploaded || 0, p.size || 0), 0);
  return { uploadedBytes: uploaded, totalBytes: total, pct: total ? (uploaded / total) * 100 : 0 };
}

// Bytes still to send for a part given its persisted cursor.
export function remainingBytes(cursor) {
  if (!cursor || !cursor.size) return 0;
  return Math.max(0, cursor.size - (cursor.offset || 0));
}

// Is the 24 h TUS window still valid for a cursor created at `createdAtMs`?
export function windowRemainingMs(createdAtMs, nowMs) {
  if (createdAtMs == null) return UPLOAD_WINDOW_MS;
  return Math.max(0, UPLOAD_WINDOW_MS - (nowMs - createdAtMs));
}

// Storage object path for a part (Spec §6.4).
export function partStoragePath(attemptId, part, ext) {
  return `attempts/${attemptId}/part-${part}.${ext}`;
}

// ════════════════════════════════════════════════════════════════════
// UploadManager — orchestration. tus-js-client (global `tus`, loaded via
// libLoader) is injected for testability.
// ════════════════════════════════════════════════════════════════════
export class UploadManager {
  constructor({ journal, attemptId, ext = 'mp4', tus = null, endpoint, headers = {}, bucket = 'murph-videos', onProgress = null, onState = null, callFinalize = null } = {}) {
    this.journal = journal;
    this.attemptId = attemptId;
    this.ext = ext;
    this.tus = tus || (typeof globalThis !== 'undefined' ? globalThis.tus : null);
    this.endpoint = endpoint;        // Supabase storage resumable endpoint
    this.headers = headers;          // { Authorization, apikey, ... }
    this.bucket = bucket;
    this.onProgress = onProgress;
    this.onState = onState;
    this.callFinalize = callFinalize; // () => fetch finalize-submission
    this._paused = false;
    this._uploads = new Map();        // part → tus.Upload
    this._partMeta = [];              // [{part, size, digest}]
  }

  // Assemble a part's chunks (ordered) into a single Blob. ≤500 MB by invariant.
  async assemblePart(part) {
    const chunks = await this.journal.getChunks(this.attemptId, part);
    const blobs = chunks.map((c) => c.blob);
    const mime = chunks[0]?.mime || (this.ext === 'mp4' ? 'video/mp4' : 'video/webm');
    return new Blob(blobs, { type: mime });
  }

  // Hash a part with the chunked scheme; returns {hash, digest, scheme}.
  async hashPart(part) {
    const chunks = await this.journal.getChunks(this.attemptId, part);
    const buffers = [];
    for (const c of chunks) buffers.push(await c.blob.arrayBuffer());
    return chunkedSha256(buffers);
  }

  setPaused(p) { this._paused = p; for (const u of this._uploads.values()) p ? u.abort() : u.start(); if (this.onState) this.onState(p ? 'paused' : 'uploading'); }

  // Upload one part via TUS, resuming from any persisted cursor.
  uploadPart(part, blob, sha256) {
    return new Promise((resolve, reject) => {
      if (!this.tus) return reject(new Error('tus-js-client not loaded'));
      const path = partStoragePath(this.attemptId, part, this.ext);
      const upload = new this.tus.Upload(blob, {
        endpoint: this.endpoint,
        chunkSize: TUS_CHUNK_SIZE,
        retryDelays: TUS_RETRY_DELAYS,
        removeFingerprintOnSuccess: true,
        headers: this.headers,
        metadata: { bucketName: this.bucket, objectName: path, contentType: blob.type, sha256 },
        onError: reject,
        onProgress: async (uploaded, total) => {
          await this.journal.setUploadCursor(this.attemptId, part, { uploadUrl: upload.url, offset: uploaded, size: total, wall: isoNow() });
          if (this.onProgress) this.onProgress({ part, uploaded, total });
        },
        onSuccess: () => resolve({ part, url: upload.url, path }),
      });
      // Resume if a previous URL was persisted.
      this.journal.getUploadCursor(this.attemptId, part).then((cursor) => {
        if (cursor && cursor.uploadUrl) upload.resumeFromPreviousUpload?.(cursor.uploadUrl);
        this._uploads.set(part, upload);
        if (!this._paused) upload.start();
      });
    });
  }

  // Full run: assemble+hash+upload every part, persist video rows, finalize.
  async run({ partCount }) {
    if (this.onState) this.onState('uploading');
    const partDigests = [];
    for (let part = 0; part < partCount; part++) {
      const blob = await this.assemblePart(part);
      if (!blob.size) continue;
      const { hash, digest } = await this.hashPart(part);
      partDigests.push(digest);
      this._partMeta.push({ part, size: blob.size, hash });
      await this.uploadPart(part, blob, hash);
    }
    const combined = await combinePartDigests(partDigests);
    if (this.onState) this.onState('finalizing');
    if (this.callFinalize) {
      await this.callFinalize({ attemptId: this.attemptId, videoSha256: combined.hash, hashScheme: combined.scheme, parts: this._partMeta });
    }
    if (this.onState) this.onState('done');
    return { videoSha256: combined.hash, hashScheme: combined.scheme, parts: this._partMeta };
  }
}

function isoNow() { return Date.now ? Date.now() : 0; }
