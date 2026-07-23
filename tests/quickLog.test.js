import { describe, it, expect } from 'vitest';
import { parseClockToSeconds } from '../src/quickLog.js';
import { validateHonorTime } from '../src/plausibility.js';

describe('quickLog — parseClockToSeconds', () => {
  it('parses mm:ss and h:mm:ss', () => {
    expect(parseClockToSeconds('45:00')).toBe(2700);
    expect(parseClockToSeconds('1:05:30')).toBe(3930);
    expect(parseClockToSeconds('90')).toBe(90);
  });
  it('rejects garbage', () => {
    expect(parseClockToSeconds('')).toBeNull();
    expect(parseClockToSeconds('ab:cd')).toBeNull();
    expect(parseClockToSeconds('1:2:3:4')).toBeNull();
  });
  it('composes with the honor hard-validation bounds', () => {
    expect(validateHonorTime(parseClockToSeconds('45:00'))).toBeNull();   // ok
    expect(validateHonorTime(parseClockToSeconds('10:00'))).toBeTruthy(); // too fast
    expect(validateHonorTime(parseClockToSeconds('7:00:00'))).toBeTruthy(); // too slow
  });
});
