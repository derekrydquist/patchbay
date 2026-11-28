// A song's tempo limits, shared by every write of songs.bpm and the band's default BPM
// (global_settings.default_bpm): the server refuses anything else with a 400, and the
// client's tempo fields (Transport, New Project, Project Settings) clamp to the same.
// Clip and loose-file metadata BPM (a recording's own tempo) is separate: 20–400.

export const SONG_BPM_MIN = 20;
export const SONG_BPM_MAX = 300;

/** A whole number from SONG_BPM_MIN to SONG_BPM_MAX. */
export function isValidSongBpm(bpm: unknown): bpm is number {
  return typeof bpm === 'number' && Number.isInteger(bpm) && bpm >= SONG_BPM_MIN && bpm <= SONG_BPM_MAX;
}

/** The server's 400 message for a bad song tempo. */
export const SONG_BPM_ERROR = `Tempo must be a whole number from ${SONG_BPM_MIN} to ${SONG_BPM_MAX} BPM.`;

/** A typed tempo as a whole number within the limits, or null when it isn't a number
 *  (empty, or text). Rounds, then clamps: "999" → 300, "10" → 20, "120.6" → 121. */
export function clampSongBpm(input: string | number | null | undefined): number | null {
  const n = typeof input === 'number' ? input : input == null || input.trim() === '' ? NaN : Number(input);
  if (!Number.isFinite(n)) return null;
  return Math.min(SONG_BPM_MAX, Math.max(SONG_BPM_MIN, Math.round(n)));
}
