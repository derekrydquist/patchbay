import { describe, expect, it } from 'vitest';
import { SONG_BPM_MAX, SONG_BPM_MIN, clampSongBpm, isValidSongBpm } from './songTempo';

describe('song tempo limits', () => {
  it('are 20–300, matching Transport', () => {
    expect(SONG_BPM_MIN).toBe(20);
    expect(SONG_BPM_MAX).toBe(300);
  });

  it('isValidSongBpm: whole numbers from 20 to 300 only', () => {
    for (const ok of [20, 120, 300]) expect(isValidSongBpm(ok)).toBe(true);
    for (const bad of [19, 301, 0, -1, 120.5, NaN, Infinity, '120', null, undefined]) expect(isValidSongBpm(bad)).toBe(false);
  });

  it('clampSongBpm: rounds, then clamps; null when not a number', () => {
    expect(clampSongBpm('999')).toBe(300);
    expect(clampSongBpm('10')).toBe(20);
    expect(clampSongBpm('120.6')).toBe(121);
    expect(clampSongBpm(140)).toBe(140);
    expect(clampSongBpm(1000)).toBe(300);
    expect(clampSongBpm('')).toBeNull();
    expect(clampSongBpm('  ')).toBeNull();
    expect(clampSongBpm('abc')).toBeNull();
    expect(clampSongBpm(null)).toBeNull();
    expect(clampSongBpm(undefined)).toBeNull();
  });
});
