import { describe, it, expect } from 'vitest';
import {
  kgToLb, vestWeightToLb, effectiveVestStandard, vestRxThresholdLb, vestDivision,
  validateVestDeclaration, computeAge, ageBracket, isAdult,
  formatDistance, formatPace, isProfane, validateDisplayName,
} from '../src/divisions.js';

describe('divisions — vest weight & standards (E16, E17)', () => {
  it('kg → lb conversion', () => {
    expect(kgToLb(10)).toBeCloseTo(22.046, 2);
    expect(vestWeightToLb(9, 'kg')).toBeCloseTo(19.84, 2);
    expect(vestWeightToLb(20, 'lb')).toBe(20);
    expect(vestWeightToLb('abc', 'lb')).toBeNull();
  });

  it('effective standard prefers declared sex, falls back to chosen standard', () => {
    expect(effectiveVestStandard({ sex: 'M' })).toBe('M');
    expect(effectiveVestStandard({ sex: 'prefer_not', vestStandard: 'F' })).toBe('F');
    expect(effectiveVestStandard({ sex: 'prefer_not' })).toBeNull();
  });

  it('Rx threshold is 20 lb men / 14 lb women', () => {
    expect(vestRxThresholdLb('M')).toBe(20);
    expect(vestRxThresholdLb('F')).toBe(14);
  });

  it('classifies rx / light / none', () => {
    expect(vestDivision({ vest: true, weightLb: 20, sex: 'M' })).toBe('rx');
    expect(vestDivision({ vest: true, weightLb: 14, sex: 'M' })).toBe('light'); // below men's 20
    expect(vestDivision({ vest: true, weightLb: 14, sex: 'F' })).toBe('rx');
    expect(vestDivision({ vest: true, weightLb: 13, sex: 'F' })).toBe('light');
    expect(vestDivision({ vest: false })).toBe('none');
  });

  it('E17: prefer-not must pick a standard to enter a vest division', () => {
    expect(validateVestDeclaration({ vest: true, sex: 'prefer_not' })).toBeTruthy();
    expect(validateVestDeclaration({ vest: true, sex: 'prefer_not', vestStandard: 'M' })).toBeNull();
    expect(validateVestDeclaration({ vest: false, sex: 'prefer_not' })).toBeNull();
  });
});

describe('divisions — age brackets', () => {
  const asOf = '2026-06-22';
  it('computeAge accounts for month/day', () => {
    expect(computeAge('1990-01-01', asOf)).toBe(36);
    expect(computeAge('1990-12-31', asOf)).toBe(35); // birthday not yet reached
  });

  it('buckets into the frozen brackets', () => {
    expect(ageBracket('2001-01-01', asOf)).toBe('open');   // 25
    expect(ageBracket('1990-01-01', asOf)).toBe('35-39');  // 36
    expect(ageBracket('1984-01-01', asOf)).toBe('40-44');  // 42
    expect(ageBracket('1976-01-01', asOf)).toBe('50-54');  // 50
    expect(ageBracket('1966-01-01', asOf)).toBe('55+');    // 60
  });

  it('18+ gate', () => {
    expect(isAdult('2010-01-01', asOf)).toBe(false); // 16
    expect(isAdult('2005-01-01', asOf)).toBe(true);  // 21
  });
});

describe('divisions — units (display only)', () => {
  it('formats distance in mi or km', () => {
    expect(formatDistance(1609.34, 'mi')).toBe('1.00 mi');
    expect(formatDistance(1609.34, 'km')).toBe('1.61 km');
  });
  it('formats pace per unit', () => {
    expect(formatPace(480, 'mi')).toBe('8:00/mi');
    expect(formatPace(480, 'km')).toBe('4:58/km');
  });
});

describe('divisions — profanity filter (§8.6)', () => {
  it('flags profane names incl. basic leetspeak', () => {
    expect(isProfane('Sh1tLord')).toBe(true);
    expect(isProfane('f4ggot')).toBe(true);
  });
  it('passes clean names', () => {
    expect(isProfane('IronMike')).toBe(false);
    expect(validateDisplayName('IronMike')).toEqual({ ok: true, reason: null });
  });
  it('rejects too-short / too-long / profane in validateDisplayName', () => {
    expect(validateDisplayName('x').ok).toBe(false);
    expect(validateDisplayName('a'.repeat(41)).ok).toBe(false);
    expect(validateDisplayName('totally fucked').ok).toBe(false);
  });
});
