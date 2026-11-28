// The section-end handle's write: song_sections.base_length, in whole beats (null =
// fit to content). PUT /api/songs/:songId/sections/base-length validates its body here,
// and the client's handle uses the same limit. Pure — no React, DOM or Node APIs.

import { effectiveLength, storedTailSeconds, contentNeedBeats, endsPastSection, type LayoutClipInput } from './timelineLayout';
import { secondsPerBeat } from './musicalTime';

// The longest base length the handle may set, in beats (1024 bars of 4/4).
export const MAX_SECTION_BASE_BEATS = 4096;

// Whether `value` is a base length the route accepts: null, or a whole number of beats
// from 1 to MAX_SECTION_BASE_BEATS. Rejects fractions, NaN, Infinity, 0, negatives,
// strings and anything above the maximum.
export function isValidBaseLength(value: unknown): value is number | null {
  return value === null
    || (typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= MAX_SECTION_BASE_BEATS);
}

export type SectionBaseLengthBody = { section: string; baseLength: number | null };

// The route's body, or the 400 message for it. `section` must be a non-empty string;
// `baseLength` must be present (null to fit to content) and valid (isValidBaseLength).
export function parseSectionBaseLengthBody(body: unknown): { ok: true; value: SectionBaseLengthBody } | { ok: false; message: string } {
  const { section, baseLength } = (body ?? {}) as { section?: unknown; baseLength?: unknown };
  if (typeof section !== 'string' || section.length === 0) {
    return { ok: false, message: 'section must be a section name' };
  }
  if (baseLength === undefined || !isValidBaseLength(baseLength)) {
    return { ok: false, message: `baseLength must be null or a whole number of beats from 1 to ${MAX_SECTION_BASE_BEATS}` };
  }
  return { ok: true, value: { section, baseLength } };
}

// ── The section-end handle's steps (step 4g2) ─────────────────────────────────
// Everything here is in whole beats counted from song time 0 (bar 1 = beat 0), the
// same beats the layout and the ruler use.

export interface SectionEndRange {
  startBeat: number;   // the section's start
  minEndBeat: number;  // start + content need (contentNeedBeats, at least one beat)
  maxEndBeat: number;  // the latest end the handle may set: start + MAX_SECTION_BASE_BEATS,
                       // or minEndBeat when the content already needs more than that
}

// The range a section's end can be dragged over. needBeats is contentNeedBeats for the
// section (already at least 1).
export function sectionEndRange(startBeat: number, needBeats: number): SectionEndRange {
  const minEndBeat = startBeat + Math.max(1, needBeats);
  return { startBeat, minEndBeat, maxEndBeat: Math.max(minEndBeat, startBeat + MAX_SECTION_BASE_BEATS) };
}

// The stop nearest `pointerBeat` (fractional beats from song time 0). Bar steps: the
// stops are minEndBeat, then every bar line after it (song-wide, from bar 1) up to
// maxEndBeat — so a section starting mid-bar can be stretched to end on a downbeat.
// Otherwise (snap 1/4, 1/8, 1/16, snap off or Shift held): every whole beat from
// minEndBeat to maxEndBeat. Exactly halfway between two stops picks the later one.
export function nearestSectionEndStop(
  range: SectionEndRange,
  pointerBeat: number,
  barSteps: boolean,
  beatsPerBar: number,
): number {
  const { minEndBeat, maxEndBeat } = range;
  if (!Number.isFinite(pointerBeat) || pointerBeat <= minEndBeat) return minEndBeat;
  const p = Math.min(pointerBeat, maxEndBeat);
  if (!barSteps || beatsPerBar <= 0) {
    return Math.min(maxEndBeat, Math.max(minEndBeat, Math.round(p)));
  }
  // The candidates: minEndBeat and the bar lines on either side of the pointer that
  // are past it and within the maximum.
  const below = Math.floor(p / beatsPerBar) * beatsPerBar;
  const above = below + beatsPerBar;
  const candidates = [minEndBeat];
  if (below > minEndBeat && below <= maxEndBeat) candidates.push(below);
  if (above > minEndBeat && above <= maxEndBeat) candidates.push(above);
  let best = candidates[0];
  for (const c of candidates) {
    if (Math.abs(c - p) <= Math.abs(best - p)) best = c;
  }
  return best;
}

// The base length to store for a section ending at endBeat: null (fit to content) at
// the minimum, otherwise the whole length in beats.
export function baseLengthForEnd(range: SectionEndRange, endBeat: number): number | null {
  return endBeat <= range.minEndBeat ? null : endBeat - range.startBeat;
}

// A number of beats as bars and beats, e.g. "10 bars", "8 bars 3 beats", "1 bar 1 beat",
// "3 beats".
export function formatBarsAndBeats(beats: number, beatsPerBar: number): string {
  const perBar = beatsPerBar > 0 ? beatsPerBar : 4;
  const bars = Math.floor(beats / perBar);
  const rest = beats - bars * perBar;
  const barText = bars > 0 ? `${bars} bar${bars === 1 ? '' : 's'}` : '';
  const beatText = rest > 0 || bars === 0 ? `${rest} beat${rest === 1 ? '' : 's'}` : '';
  return [barText, beatText].filter(Boolean).join(' ');
}

// The handle's readout: "<Section> · fit" at the minimum, otherwise
// "<Section> · <length> (+<empty> empty)". The empty space runs from `filledEndBeat`
// (the section's visible content end — sectionVisibleEndBeat; the minimum end when
// left out) to the end; with none, "<Section> · <length>".
export function sectionEndReadout(
  name: string, range: SectionEndRange, endBeat: number, beatsPerBar: number, filledEndBeat: number = range.minEndBeat,
): string {
  if (endBeat <= range.minEndBeat) return `${name} · fit`;
  const length = formatBarsAndBeats(endBeat - range.startBeat, beatsPerBar);
  const emptyBeats = endBeat - Math.max(range.minEndBeat, filledEndBeat);
  if (emptyBeats <= 0) return `${name} · ${length}`;
  return `${name} · ${length} (+${formatBarsAndBeats(emptyBeats, beatsPerBar)} empty)`;
}

// What a handle release sends: { baseLength } to save, or null to send nothing.
// A different end sends its base length (baseLengthForEnd). A release at the minimum
// end ("fit") sends null whenever a base length is stored, even when the drawn end
// didn't change — a stored value shorter than the current content is invisible now
// but would come back as empty space if clips were removed, so fit always clears it.
// No change with nothing stored sends nothing.
export function sectionEndRelease(
  range: SectionEndRange,
  storedEndBeat: number,
  storedBaseLength: number | null,
  endBeat: number,
): { baseLength: number | null } | null {
  if (endBeat !== storedEndBeat) return { baseLength: baseLengthForEnd(range, endBeat) };
  if (endBeat <= range.minEndBeat && storedBaseLength !== null) return { baseLength: null };
  return null;
}

// ── Empty space, the faint gold mark and "Fit to Content" ─────────────────────

// Where a section's visible content ends, in whole beats from its start: the furthest
// full end of its clips (LayoutSection.fullContentEnd: offset + trimmed length, stored
// tails included — an overhanging clip fills its section right to the end), rounded up
// to a beat like the layout (contentNeedBeats), at least one beat. With no overhangs it
// is the content need. Only space after it is empty: the handle's readout, the faint
// gold mark and Fit to Content all measure from here, so they never disagree.
export function visibleContentBeats(fullContentEndSeconds: number, bpm: number | null): number {
  return contentNeedBeats(fullContentEndSeconds, bpm);
}

// The same, in whole beats from song time 0 (a layout section's startBeat added).
export function sectionVisibleEndBeat(
  section: { startBeat: number; fullContentEnd: number }, bpm: number | null,
): number {
  return section.startBeat + visibleContentBeats(section.fullContentEnd, bpm);
}

// Whether a section's drawn length adds empty space after its visible content: its
// length (beats) is more than visibleContentBeats. A section whose clip still hangs
// over has none. The faint gold added-space mark and "Fit to Content" both use this.
export function addsVisibleSpace(lengthBeats: number, visibleBeats: number): boolean {
  return lengthBeats > visibleBeats;
}

// Whether the section header menu's "Fit to Content" is enabled: only for a section
// with a song_sections row (storedBaseLength undefined = no row, an orphan) whose stored
// base length adds empty space after its visible content (addsVisibleSpace), and only
// while the section-end handles are interactive (no other drag or trim running). A
// stored value hidden under the content (or under an overhang) is left alone: no menu
// path clears it (the handle's release at fit still does — sectionEndRelease).
export function canFitToContent(
  storedBaseLength: number | null | undefined,
  lengthBeats: number,
  visibleBeats: number,
  interactive: boolean,
): boolean {
  return interactive && storedBaseLength !== null && storedBaseLength !== undefined
    && addsVisibleSpace(lengthBeats, visibleBeats);
}

// Whether a base-length write is worth sending: never null over a stored null (or no
// row), which would change nothing and only log a section-length-changed row.
export function shouldSendBaseLength(storedBaseLength: number | null | undefined, next: number | null): boolean {
  return next !== null || (storedBaseLength !== null && storedBaseLength !== undefined);
}

// ── The handle uses up overhangs it covers completely (step 4h6) ─────────────
// A handle release that stores a base length is a deliberate choice of where the
// section ends: a clip in it that now ends at or before that end — its whole length
// inside the section — is a normal clip again (tail 0). A clip that still reaches past
// the end keeps its stored tail exactly as it was: never a partial reduction, so the
// handle only moves the section's end and dragging it back left lengthens the overhang
// again. Side effects (another track's longer clip, a tempo change, a bandmate's edit)
// never use this; they only hide an overhang. A null write (Fit to Content, fit) never
// does.

export type SectionEndClip = Pick<LayoutClipInput,
  'id' | 'sectionName' | 'sectionOffset' | 'duration' | 'trimStart' | 'trimEnd' | 'isFullTake' | 'tailSeconds'>;

// The clips of `sectionName` (non-full-take) whose tail a section end `endSeconds`
// after its start uses up: those with a stored tail whose full end (sectionOffset +
// trimmed length, from the section's start) is at or before endSeconds, within the
// layout's float tolerance (not endsPastSection) — each with its new tail, 0. Every
// other clip keeps its tail and is left out; a clip ending even a few milliseconds past
// the end keeps its whole tail. The stored tail is read as the layout reads it
// (storedTailSeconds).
export function tailsAfterSectionEnd(
  clips: SectionEndClip[], sectionName: string, endSeconds: number, bpm: number | null,
): Map<string | number, number> {
  const changes = new Map<string | number, number>();
  if (!Number.isFinite(endSeconds)) return changes;
  for (const clip of clips) {
    if (clip.isFullTake || clip.sectionName !== sectionName) continue;
    if (storedTailSeconds(clip) <= 0) continue;
    const fullEnd = (clip.sectionOffset ?? 0) + effectiveLength(clip);
    if (!endsPastSection(fullEnd, endSeconds, bpm)) changes.set(clip.id, 0);
  }
  return changes;
}

export interface SectionEndPreview {
  baseLength: number | null;            // what a release here stores (baseLengthForEnd)
  tails: Map<string | number, number>;  // clips whose tail a release here uses up (new tail 0)
}

// What a section end at `endBeat` (a handle drag's picked stop) does, as the server
// will save it: the base length (null at the minimum = fit) and the overhangs it uses
// up (tailsAfterSectionEnd at base length × seconds per beat; none for null — fit never
// touches tails). The handle's live preview and its optimistic update on release come
// from this; the readout measures empty space from the drawn section
// (sectionVisibleEndBeat), as the faint gold mark does.
export function sectionEndPreview(
  clips: SectionEndClip[], sectionName: string, range: SectionEndRange, endBeat: number, bpm: number | null,
): SectionEndPreview {
  const baseLength = baseLengthForEnd(range, endBeat);
  if (baseLength === null) return { baseLength, tails: new Map() };
  const tails = tailsAfterSectionEnd(clips, sectionName, baseLength * secondsPerBeat(bpm), bpm);
  return { baseLength, tails };
}
