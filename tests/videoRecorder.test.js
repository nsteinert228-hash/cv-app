import { describe, it, expect } from 'vitest';
import {
  pickMimeType, shouldRollPart, storageAction,
  PART_MAX_BYTES, STORAGE_DOWNSHIFT_FREE_BYTES, STORAGE_STOP_FREE_BYTES,
} from '../src/videoRecorder.js';

describe('videoRecorder — codec probe', () => {
  it('prefers mp4/avc1 (Safari) when supported', () => {
    const chosen = pickMimeType((m) => m === 'video/mp4;codecs=avc1');
    expect(chosen).toEqual({ mime: 'video/mp4;codecs=avc1', ext: 'mp4' });
  });

  it('falls back to webm/vp9 (Chrome) when mp4 is not supported', () => {
    const chosen = pickMimeType((m) => m.startsWith('video/webm;codecs=vp9'));
    expect(chosen).toEqual({ mime: 'video/webm;codecs=vp9', ext: 'webm' });
  });

  it('falls back to plain webm when nothing else matches', () => {
    const chosen = pickMimeType((m) => m === 'video/webm');
    expect(chosen.ext).toBe('webm');
  });

  it('returns a safe fallback when probing throws', () => {
    const chosen = pickMimeType(() => { throw new Error('boom'); });
    expect(chosen.mime).toBe('video/webm');
  });
});

describe('videoRecorder — part roll (force-roll at 500 MB)', () => {
  it('rolls once a part reaches the 500 MB cap', () => {
    expect(shouldRollPart(PART_MAX_BYTES - 1)).toBe(false);
    expect(shouldRollPart(PART_MAX_BYTES)).toBe(true);
    expect(shouldRollPart(PART_MAX_BYTES + 10)).toBe(true);
  });
});

describe('videoRecorder — storage pressure (Spec §5.6)', () => {
  it('stops below 150 MB, downshifts below 500 MB, otherwise ok', () => {
    expect(storageAction(STORAGE_STOP_FREE_BYTES - 1)).toBe('stop');
    expect(storageAction(STORAGE_STOP_FREE_BYTES + 1)).toBe('downshift'); // <500MB, >150MB
    expect(storageAction(STORAGE_DOWNSHIFT_FREE_BYTES - 1)).toBe('downshift');
    expect(storageAction(STORAGE_DOWNSHIFT_FREE_BYTES + 1)).toBe('ok');
    expect(storageAction(null)).toBe('ok'); // unknown → don't disrupt
  });
});
