import { describe, it, expect } from 'vitest';
import {
  chunkedSha256, combinePartDigests, sha256Bytes, bytesToHex,
  partProgress, overallProgress, remainingBytes, windowRemainingMs, partStoragePath,
  HASH_SCHEME, UPLOAD_WINDOW_MS,
} from '../src/uploadManager.js';

const enc = new TextEncoder();
const buf = (s) => enc.encode(s).buffer;

describe('uploadManager — chunked SHA-256 (Spec §6.4 step 3)', () => {
  it('is deterministic and tags the hash scheme', async () => {
    const chunks = [buf('chunk-a'), buf('chunk-b'), buf('chunk-c')];
    const a = await chunkedSha256(chunks);
    const b = await chunkedSha256(chunks);
    expect(a.hash).toBe(b.hash);
    expect(a.scheme).toBe(HASH_SCHEME);
    expect(a.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(a.digest).toHaveLength(32);
  });

  it('matches the hand-computed definition for a single chunk', async () => {
    // chunkedSha256([c]) === sha256(sha256(c))
    const c = buf('only-chunk');
    const inner = await sha256Bytes(c);
    const outer = await sha256Bytes(inner);
    const result = await chunkedSha256([c]);
    expect(result.hash).toBe(bytesToHex(outer));
  });

  it('changes when any chunk changes', async () => {
    const a = await chunkedSha256([buf('x'), buf('y')]);
    const b = await chunkedSha256([buf('x'), buf('Y')]);
    expect(a.hash).not.toBe(b.hash);
  });

  it('combinePartDigests folds per-part digests into the attempt hash', async () => {
    const p0 = (await chunkedSha256([buf('p0a'), buf('p0b')])).digest;
    const p1 = (await chunkedSha256([buf('p1a')])).digest;
    const combined = await combinePartDigests([p0, p1]);
    expect(combined.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(combined.scheme).toBe(HASH_SCHEME);
    // order-sensitive
    const swapped = await combinePartDigests([p1, p0]);
    expect(swapped.hash).not.toBe(combined.hash);
  });
});

describe('uploadManager — cursor & progress math', () => {
  it('partProgress is offset/size, clamped, 0 when unknown', () => {
    expect(partProgress({ offset: 3_000_000, size: 6_000_000 })).toBeCloseTo(0.5);
    expect(partProgress({ offset: 7_000_000, size: 6_000_000 })).toBe(1);
    expect(partProgress(null)).toBe(0);
    expect(partProgress({ offset: 5 })).toBe(0); // no size
  });

  it('remainingBytes is size − offset, never negative', () => {
    expect(remainingBytes({ offset: 4_000_000, size: 6_000_000 })).toBe(2_000_000);
    expect(remainingBytes({ offset: 9_000_000, size: 6_000_000 })).toBe(0);
    expect(remainingBytes(null)).toBe(0);
  });

  it('overallProgress sums across parts', () => {
    const r = overallProgress([
      { size: 500_000_000, uploaded: 500_000_000 }, // part 0 done
      { size: 100_000_000, uploaded: 50_000_000 },  // part 1 half
    ]);
    expect(r.totalBytes).toBe(600_000_000);
    expect(r.uploadedBytes).toBe(550_000_000);
    expect(r.pct).toBeCloseTo((550 / 600) * 100, 4);
  });

  it('overallProgress clamps per-part uploaded to its size', () => {
    const r = overallProgress([{ size: 100, uploaded: 250 }]);
    expect(r.uploadedBytes).toBe(100);
    expect(r.pct).toBe(100);
  });

  it('windowRemainingMs counts down from the 24 h TUS window', () => {
    expect(windowRemainingMs(1000, 1000)).toBe(UPLOAD_WINDOW_MS);
    expect(windowRemainingMs(0, UPLOAD_WINDOW_MS / 2)).toBe(UPLOAD_WINDOW_MS / 2);
    expect(windowRemainingMs(0, UPLOAD_WINDOW_MS + 5000)).toBe(0); // expired
    expect(windowRemainingMs(null, 12345)).toBe(UPLOAD_WINDOW_MS);
  });

  it('partStoragePath matches the spec path', () => {
    expect(partStoragePath('abc-123', 0, 'mp4')).toBe('attempts/abc-123/part-0.mp4');
    expect(partStoragePath('abc-123', 2, 'webm')).toBe('attempts/abc-123/part-2.webm');
  });
});
