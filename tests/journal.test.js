import 'fake-indexeddb/auto';
import { describe, it, expect, beforeEach } from 'vitest';
import { Journal } from '../src/journal.js';

// Each test gets a fresh DB name so fake-indexeddb state never leaks across tests.
let counter = 0;
function freshJournal() {
  counter += 1;
  return new Journal(`murph-session-test-${counter}`);
}

describe('journal — basic stores', () => {
  let j;
  beforeEach(async () => { j = freshJournal(); await j.open(); });

  it('saves and reads an attempt header', async () => {
    await j.saveAttempt({ attemptId: 'a1', phase: 'setup', status: 'in_progress', clientStartedAt: 100 });
    const a = await j.getAttempt('a1');
    expect(a.phase).toBe('setup');
    expect(a.clientStartedAt).toBe(100);
  });

  it('patchAttempt merges without clobbering', async () => {
    await j.saveAttempt({ attemptId: 'a1', phase: 'setup', status: 'in_progress', clientStartedAt: 100 });
    await j.patchAttempt('a1', { phase: 'run1' });
    const a = await j.getAttempt('a1');
    expect(a.phase).toBe('run1');
    expect(a.clientStartedAt).toBe(100); // untouched
    expect(a.status).toBe('in_progress');
  });

  it('appends and reads events ordered by monotonic t', async () => {
    await j.appendEvent('a1', { type: 'start', t: 0, wall: 1000 });
    await j.appendEvent('a1', { type: 'transition', t: 500, wall: 1500 });
    await j.appendEvent('a1', { type: 'finish', t: 250, wall: 1250 });
    const ev = await j.getEvents('a1');
    expect(ev.map((e) => e.type)).toEqual(['start', 'finish', 'transition']);
  });

  it('appends gps and filters by leg', async () => {
    await j.appendGps('a1', 1, { t: 0, lat: 40, lng: -74, accuracy: 8, speed: 3 });
    await j.appendGps('a1', 1, { t: 1000, lat: 40.001, lng: -74, accuracy: 8, speed: 3 });
    await j.appendGps('a1', 2, { t: 5000, lat: 41, lng: -75, accuracy: 8, speed: 3 });
    expect(await j.getGps('a1', 1)).toHaveLength(2);
    expect(await j.getGps('a1', 2)).toHaveLength(1);
    expect(await j.getGps('a1')).toHaveLength(3);
  });

  it('appends and reads rep events', async () => {
    await j.appendRepEvent('a1', { t: 10, exercise: 'pullups', accepted: true, confidence: 0.9 });
    await j.appendRepEvent('a1', { t: 20, exercise: 'pullups', accepted: false, norep_reason: 'rom', confidence: 0.5 });
    const reps = await j.getRepEvents('a1');
    expect(reps).toHaveLength(2);
    expect(reps[1].norep_reason).toBe('rom');
  });

  it('upserts segments by seq', async () => {
    await j.putSegment('a1', { seq: 0, exercise: 'pullups', started_at: 1, ai_reps: 0 });
    await j.putSegment('a1', { seq: 0, exercise: 'pullups', started_at: 1, ended_at: 99, ai_reps: 12 });
    const segs = await j.getSegments('a1');
    expect(segs).toHaveLength(1);
    expect(segs[0].ai_reps).toBe(12);
    expect(segs[0].ended_at).toBe(99);
  });
});

describe('journal — video chunks & summary', () => {
  it('orders chunks by part then seq and summarises parts', async () => {
    const j = freshJournal(); await j.open();
    await j.appendChunk('a1', { part: 0, seq: 0, blob: { size: 100 } });
    await j.appendChunk('a1', { part: 0, seq: 1, blob: { size: 150 } });
    await j.appendChunk('a1', { part: 1, seq: 0, blob: { size: 200 } });
    const chunks = await j.getChunks('a1');
    expect(chunks.map((c) => [c.part, c.seq])).toEqual([[0, 0], [0, 1], [1, 0]]);

    const summary = await j.getChunkSummary('a1');
    expect(summary.maxPart).toBe(1);
    expect(summary.parts[0].count).toBe(2);
    expect(summary.parts[0].bytes).toBe(250);
    expect(summary.parts[0].maxSeq).toBe(1);
    expect(summary.parts[1].count).toBe(1);
  });
});

describe('journal — crash recovery (Spec §5.6)', () => {
  it('recovers a mid-run attempt with its GPS samples', async () => {
    const j = freshJournal(); await j.open();
    await j.saveAttempt({ attemptId: 'run1', phase: 'run1', status: 'in_progress', clientStartedAt: 1000 });
    await j.appendGps('run1', 1, { t: 0, lat: 40, lng: -74, accuracy: 8, speed: 3 });
    await j.appendGps('run1', 1, { t: 2000, lat: 40.002, lng: -74, accuracy: 8, speed: 3 });

    const snap = await j.recover();
    expect(snap).not.toBeNull();
    expect(snap.attemptId).toBe('run1');
    expect(snap.phase).toBe('run1');
    expect(snap.resumable).toBe(true);
    expect(snap.gpsByLeg[1]).toHaveLength(2);
  });

  it('recovers mid-recording and points the next video part at maxPart+1', async () => {
    const j = freshJournal(); await j.open();
    await j.saveAttempt({ attemptId: 'cal', phase: 'calisthenics', status: 'in_progress', clientStartedAt: 2000 });
    await j.appendChunk('cal', { part: 0, seq: 0, blob: { size: 1000 } });
    await j.appendChunk('cal', { part: 0, seq: 1, blob: { size: 1000 } });
    await j.putSegment('cal', { seq: 0, exercise: 'pullups', started_at: 1, video_part: 0 });

    const snap = await j.recover();
    expect(snap.attemptId).toBe('cal');
    expect(snap.chunkSummary.maxPart).toBe(0);
    expect(snap.nextVideoPart).toBe(1); // resume starts a NEW part → RECORDING_GAP
    expect(snap.segments).toHaveLength(1);
  });

  it('recovers a mid-upload cursor so the upload resumes from offset', async () => {
    const j = freshJournal(); await j.open();
    await j.saveAttempt({ attemptId: 'up', phase: 'finish', status: 'upload_pending', clientStartedAt: 3000 });
    await j.appendChunk('up', { part: 0, seq: 0, blob: { size: 6_000_000 } });
    await j.setUploadCursor('up', 0, { uploadUrl: 'https://tus/abc', offset: 6_000_000, size: 12_000_000 });

    const snap = await j.recover();
    expect(snap.uploadCursors).toHaveLength(1);
    expect(snap.uploadCursors[0].cursor.offset).toBe(6_000_000);
    expect(await j.getUploadCursor('up', 0)).toMatchObject({ uploadUrl: 'https://tus/abc', offset: 6_000_000 });
  });

  it('recovers the most-recent non-terminal attempt and excludes finalized ones', async () => {
    const j = freshJournal(); await j.open();
    await j.saveAttempt({ attemptId: 'old', status: 'finalized', clientStartedAt: 1000 });
    await j.saveAttempt({ attemptId: 'newer', status: 'in_progress', clientStartedAt: 5000 });
    await j.saveAttempt({ attemptId: 'middle', status: 'in_progress', clientStartedAt: 3000 });

    const snap = await j.recover();
    expect(snap.attemptId).toBe('newer');
  });

  it('returns null when there is nothing to resume', async () => {
    const j = freshJournal(); await j.open();
    await j.saveAttempt({ attemptId: 'done', status: 'finalized', clientStartedAt: 1000 });
    expect(await j.recover()).toBeNull();
  });
});

describe('journal — purge', () => {
  it('removes every record for an attempt across all stores', async () => {
    const j = freshJournal(); await j.open();
    await j.saveAttempt({ attemptId: 'p1', status: 'in_progress', clientStartedAt: 1 });
    await j.appendEvent('p1', { type: 'start', t: 0 });
    await j.appendGps('p1', 1, { t: 0, lat: 40, lng: -74, accuracy: 8, speed: 3 });
    await j.appendRepEvent('p1', { t: 0, exercise: 'squats', accepted: true });
    await j.putSegment('p1', { seq: 0, exercise: 'squats', started_at: 1 });
    await j.appendChunk('p1', { part: 0, seq: 0, blob: { size: 10 } });
    await j.setUploadCursor('p1', 0, { offset: 0 });

    // Second attempt should survive the purge.
    await j.saveAttempt({ attemptId: 'p2', status: 'in_progress', clientStartedAt: 2 });
    await j.appendEvent('p2', { type: 'start', t: 0 });

    await j.purge('p1');

    expect(await j.getAttempt('p1')).toBeNull();
    expect(await j.getEvents('p1')).toHaveLength(0);
    expect(await j.getGps('p1')).toHaveLength(0);
    expect(await j.getRepEvents('p1')).toHaveLength(0);
    expect(await j.getSegments('p1')).toHaveLength(0);
    expect(await j.getChunks('p1')).toHaveLength(0);
    expect(await j.getAllCursors('p1')).toHaveLength(0);

    // p2 intact
    expect(await j.getAttempt('p2')).not.toBeNull();
    expect(await j.getEvents('p2')).toHaveLength(1);
  });
});
