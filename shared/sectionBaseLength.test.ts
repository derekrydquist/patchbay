// PUT /api/songs/:songId/sections/base-length's body rules (parseSectionBaseLengthBody).
import { describe, expect, it } from 'vitest';
import {
  MAX_SECTION_BASE_BEATS, isValidBaseLength, parseSectionBaseLengthBody,
  sectionEndRange, nearestSectionEndStop, baseLengthForEnd, formatBarsAndBeats, sectionEndReadout, sectionEndRelease,
  addsVisibleSpace, canFitToContent, shouldSendBaseLength,
  tailsAfterSectionEnd, sectionEndPreview, visibleContentBeats, sectionVisibleEndBeat,
  type SectionEndClip,
} from './sectionBaseLength';
import { layoutTimeline } from './timelineLayout';

describe('parseSectionBaseLengthBody', () => {
  it('accepts null and whole beats from 1 to 4096', () => {
    expect(MAX_SECTION_BASE_BEATS).toBe(4096);
    for (const baseLength of [null, 1, 16, 4096]) {
      expect(parseSectionBaseLengthBody({ section: 'Verse', baseLength })).toEqual({ ok: true, value: { section: 'Verse', baseLength } });
    }
  });

  it.each([0, -1, -16, 1.5, 4097, NaN, Infinity, -Infinity, '8', true, {}, undefined])('rejects baseLength %s', (baseLength) => {
    expect(parseSectionBaseLengthBody({ section: 'Verse', baseLength }).ok).toBe(false);
    if (baseLength !== undefined) expect(isValidBaseLength(baseLength)).toBe(false);
  });

  it.each([undefined, '', 7, null])('rejects a missing or bad section name (%s)', (section) => {
    expect(parseSectionBaseLengthBody({ section, baseLength: 8 }).ok).toBe(false);
  });

  it('rejects a missing body', () => {
    expect(parseSectionBaseLengthBody(undefined).ok).toBe(false);
    expect(parseSectionBaseLengthBody(null).ok).toBe(false);
  });
});

// The section-end handle's steps (nearestSectionEndStop). 4/4 unless stated.
describe('nearestSectionEndStop', () => {
  it('a section on a downbeat, Bar steps: minEnd, then every bar line', () => {
    // Bar 3 (beat 8), content needs 6 beats → minEnd 14 (bar 4 beat 3).
    const range = sectionEndRange(8, 6);
    expect(range).toEqual({ startBeat: 8, minEndBeat: 14, maxEndBeat: 8 + 4096 });
    expect(nearestSectionEndStop(range, 10, true, 4)).toBe(14); // below the minimum
    expect(nearestSectionEndStop(range, 14.9, true, 4)).toBe(14);
    expect(nearestSectionEndStop(range, 15.1, true, 4)).toBe(16); // halfway is 15; 15.1 → bar line 16
    expect(nearestSectionEndStop(range, 15, true, 4)).toBe(16); // exactly halfway → the later stop
    expect(nearestSectionEndStop(range, 17.9, true, 4)).toBe(16);
    expect(nearestSectionEndStop(range, 18.1, true, 4)).toBe(20);
    expect(nearestSectionEndStop(range, 41, true, 4)).toBe(40);
  });

  it('a section on a downbeat, beat steps: every whole beat from minEnd', () => {
    const range = sectionEndRange(8, 6);
    expect(nearestSectionEndStop(range, 13, false, 4)).toBe(14);
    expect(nearestSectionEndStop(range, 14.4, false, 4)).toBe(14);
    expect(nearestSectionEndStop(range, 14.6, false, 4)).toBe(15);
    expect(nearestSectionEndStop(range, 17.2, false, 4)).toBe(17);
  });

  it('a section starting mid-bar (beat 4 of a bar), Bar steps: minEnd first, then bar lines', () => {
    // Starts on beat 4 of bar 2 (beat index 7), content needs 4 beats → minEnd 11
    // (beat 4 of bar 3). The next stops are the bar lines 12, 16, 20…, so the next
    // section lands on beat 1.
    const range = sectionEndRange(7, 4);
    expect(range.minEndBeat).toBe(11);
    expect(nearestSectionEndStop(range, 11.4, true, 4)).toBe(11);
    expect(nearestSectionEndStop(range, 11.6, true, 4)).toBe(12);
    expect(nearestSectionEndStop(range, 13.9, true, 4)).toBe(12);
    expect(nearestSectionEndStop(range, 14.1, true, 4)).toBe(16);
    // Every stop past minEnd is a bar line.
    for (let p = 11.6; p < 60; p += 0.37) expect(nearestSectionEndStop(range, p, true, 4) % 4).toBe(0);
  });

  it('a mid-bar start in 3/4 still lands on bar lines', () => {
    const range = sectionEndRange(5, 2); // minEnd 7; bar lines 9, 12, 15…
    expect(nearestSectionEndStop(range, 7.9, true, 3)).toBe(7);
    expect(nearestSectionEndStop(range, 8.1, true, 3)).toBe(9);
    expect(nearestSectionEndStop(range, 12.4, true, 3)).toBe(12);
  });

  it('clamps to the minimum and the 4096-beat maximum', () => {
    const range = sectionEndRange(8, 6);
    expect(nearestSectionEndStop(range, -50, true, 4)).toBe(14);
    expect(nearestSectionEndStop(range, -50, false, 4)).toBe(14);
    expect(nearestSectionEndStop(range, NaN, false, 4)).toBe(14);
    expect(nearestSectionEndStop(range, 1e9, false, 4)).toBe(8 + 4096);
    expect(nearestSectionEndStop(range, 1e9, true, 4)).toBe(8 + 4096); // 4104 is a bar line
    // A mid-bar start: the maximum isn't a bar line, so Bar steps stop at the last bar
    // line at or before it.
    const mid = sectionEndRange(7, 4);
    expect(mid.maxEndBeat).toBe(7 + 4096);
    expect(nearestSectionEndStop(mid, 1e9, true, 4)).toBe(4100);
    expect(nearestSectionEndStop(mid, 1e9, false, 4)).toBe(4103);
  });

  it('content longer than the maximum: the only stop is minEnd', () => {
    const range = sectionEndRange(0, 5000);
    expect(range.maxEndBeat).toBe(5000);
    expect(nearestSectionEndStop(range, 6000, true, 4)).toBe(5000);
    expect(nearestSectionEndStop(range, 6000, false, 4)).toBe(5000);
  });

  it('Shift (beat steps) reaches beats Bar steps skip', () => {
    const range = sectionEndRange(8, 6);
    expect(nearestSectionEndStop(range, 17, true, 4)).toBe(16);  // Bar
    expect(nearestSectionEndStop(range, 17, false, 4)).toBe(17); // Shift held → beats
  });
});

describe('baseLengthForEnd / readout', () => {
  it('null at the minimum, whole beats from the section start above it', () => {
    const range = sectionEndRange(8, 6);
    expect(baseLengthForEnd(range, 14)).toBeNull();
    expect(baseLengthForEnd(range, 16)).toBe(8);
    expect(baseLengthForEnd(range, 8 + 4096)).toBe(4096);
  });

  it('formats bars and beats', () => {
    expect(formatBarsAndBeats(40, 4)).toBe('10 bars');
    expect(formatBarsAndBeats(35, 4)).toBe('8 bars 3 beats');
    expect(formatBarsAndBeats(5, 4)).toBe('1 bar 1 beat');
    expect(formatBarsAndBeats(3, 4)).toBe('3 beats');
    expect(formatBarsAndBeats(1, 4)).toBe('1 beat');
    expect(formatBarsAndBeats(7, 6)).toBe('1 bar 1 beat');
  });

  it('reads "fit" at the minimum, else length and empty space', () => {
    const range = sectionEndRange(8, 6);
    expect(sectionEndReadout('Chorus 1', range, 14, 4)).toBe('Chorus 1 · fit');
    expect(sectionEndReadout('Chorus 1', range, 16, 4)).toBe('Chorus 1 · 2 bars (+2 beats empty)');
    expect(sectionEndReadout('Chorus 1', range, 48, 4)).toBe('Chorus 1 · 10 bars (+8 bars 2 beats empty)');
  });
});

describe('sectionEndRelease (fit always clears)', () => {
  const range = sectionEndRange(8, 6); // minEnd 14

  it('a different end sends its base length (null at the minimum)', () => {
    expect(sectionEndRelease(range, 20, 12, 24)).toEqual({ baseLength: 16 });
    expect(sectionEndRelease(range, 20, 12, 14)).toEqual({ baseLength: null });
    expect(sectionEndRelease(range, 14, null, 16)).toEqual({ baseLength: 8 });
  });

  it('fit with a stored base length hidden under the content sends null, even with no drawn change', () => {
    // Stored 4 beats, but the content needs 6: drawn at the minimum end either way.
    expect(sectionEndRelease(range, 14, 4, 14)).toEqual({ baseLength: null });
  });

  it('no change with nothing stored sends nothing', () => {
    expect(sectionEndRelease(range, 14, null, 14)).toBeNull();
  });

  it('no change above the minimum sends nothing', () => {
    expect(sectionEndRelease(range, 20, 12, 20)).toBeNull();
  });
});

describe('addsVisibleSpace', () => {
  it('only when the length is more than the content need', () => {
    expect(addsVisibleSpace(12, 8)).toBe(true);
    expect(addsVisibleSpace(8, 8)).toBe(false);
    expect(addsVisibleSpace(6, 8)).toBe(false);
  });
});

describe('canFitToContent', () => {
  it('needs a stored base length that adds visible space, and interactive handles', () => {
    expect(canFitToContent(12, 12, 8, true)).toBe(true);
    expect(canFitToContent(12, 12, 8, false)).toBe(false);
    expect(canFitToContent(null, 8, 8, true)).toBe(false);
  });

  it('is off for a stored value hidden under the content', () => {
    // Stored 4 beats, content needs 8: drawn at 8, no visible space.
    expect(canFitToContent(4, 8, 8, true)).toBe(false);
    // Equal to the content need: still nothing visible.
    expect(canFitToContent(8, 8, 8, true)).toBe(false);
  });

  it('is off for an orphan (no song_sections row)', () => {
    expect(canFitToContent(undefined, 12, 8, true)).toBe(false);
  });
});

describe('shouldSendBaseLength', () => {
  it('never sends null over a stored null or a missing row', () => {
    expect(shouldSendBaseLength(null, null)).toBe(false);
    expect(shouldSendBaseLength(undefined, null)).toBe(false);
  });

  it('sends null over a stored value, and any number', () => {
    expect(shouldSendBaseLength(12, null)).toBe(true);
    expect(shouldSendBaseLength(null, 8)).toBe(true);
    expect(shouldSendBaseLength(12, 16)).toBe(true);
  });
});

// Step 4h6: a stored base length uses up only the overhangs it covers completely.
const clip = (id: string, c: Partial<SectionEndClip>): SectionEndClip => ({
  id, sectionName: 'Intro', sectionOffset: 0, duration: 6, trimStart: 0, trimEnd: null, isFullTake: false, tailSeconds: 0, ...c,
});

describe('tailsAfterSectionEnd', () => {
  const x = clip('x', { tailSeconds: 2 }); // full end 6, in-section end 4

  it('covered completely (at or past the full end) → 0', () => {
    expect(tailsAfterSectionEnd([x], 'Intro', 8, 120)).toEqual(new Map([['x', 0]]));
    expect(tailsAfterSectionEnd([x], 'Intro', 6, 120)).toEqual(new Map([['x', 0]]));
  });

  it('partly covered → the whole tail stays (never a partial reduction)', () => {
    expect(tailsAfterSectionEnd([x], 'Intro', 5, 120).size).toBe(0);
    expect(tailsAfterSectionEnd([x], 'Intro', 4, 120).size).toBe(0);
  });

  it('a few milliseconds past keeps the whole tail; float noise counts as covered', () => {
    expect(tailsAfterSectionEnd([clip('x', { duration: 6.003, tailSeconds: 2.003 })], 'Intro', 6, 120).size).toBe(0);
    expect(tailsAfterSectionEnd([clip('x', { duration: 6 + 1e-9, tailSeconds: 2 })], 'Intro', 6, 120).get('x')).toBe(0);
  });

  it('the float tolerance follows the tempo: 9 beats at 90 bpm cover a 6 s clip', () => {
    expect(tailsAfterSectionEnd([x], 'Intro', 9 * (60 / 90), 90).get('x')).toBe(0);
  });

  it('uses the trimmed length and the offset', () => {
    const t = clip('t', { sectionOffset: 1, duration: 10, trimStart: 2, trimEnd: 7, tailSeconds: 2 }); // full end 6
    expect(tailsAfterSectionEnd([t], 'Intro', 5.5, 120).size).toBe(0);
    expect(tailsAfterSectionEnd([t], 'Intro', 6, 120).get('t')).toBe(0);
  });

  it('only changed clips are returned; other sections, full takes and tail-less clips are skipped', () => {
    const changes = tailsAfterSectionEnd([
      x,
      clip('none', { duration: 3 }),
      clip('ft', { isFullTake: true, tailSeconds: 2 }),
      clip('verse', { sectionName: 'Verse', tailSeconds: 2 }),
    ], 'Intro', 10, 120);
    expect(Array.from(changes.keys())).toEqual(['x']);
  });

  it('a stale hidden tail on a clip that isn\'t last is cleared', () => {
    expect(tailsAfterSectionEnd([clip('h', { duration: 2, tailSeconds: 1 })], 'Intro', 5, 120).get('h')).toBe(0);
  });

  it('bad stored tails count as none', () => {
    expect(tailsAfterSectionEnd([clip('bad', { tailSeconds: -1 }), clip('nan', { tailSeconds: NaN })], 'Intro', 10, 120).size).toBe(0);
  });

  it('a non-finite end changes nothing', () => {
    expect(tailsAfterSectionEnd([x], 'Intro', NaN, 120).size).toBe(0);
  });
});

// The handle's preview, and the readout, faint gold mark and Fit to Content measured on
// the drawn section, as Timeline does it: one test for "truly empty" (after every
// clip's full end).
describe('sectionEndPreview and the empty-space test', () => {
  // 120 bpm (0.5 s a beat). Intro alone, from beat 0. x is 6 s with a 2 s tail, so the
  // content needs 4 s = 8 beats (minimum end 8) and x's full end is beat 12.
  const x = clip('x', { tailSeconds: 2 });
  const range = sectionEndRange(0, 8);

  // The section as drawn after a handle release at endBeat (the preview's base length
  // and used-up tails), with what the timeline shows for it.
  const drawn = (clips: SectionEndClip[], endBeat: number) => {
    const p = sectionEndPreview(clips, 'Intro', range, endBeat, 120);
    const layout = layoutTimeline({
      sections: [{ name: 'Intro', sortOrder: 0, baseLength: p.baseLength }],
      clips: clips.map((c) => ({ ...c, trackId: 't1', start: 0, tailSeconds: p.tails.get(c.id) ?? c.tailSeconds })),
      bpm: 120,
      timeSignature: '4/4',
    });
    const sec = layout.sections[0];
    const visible = visibleContentBeats(sec.fullContentEnd, 120);
    return {
      p,
      lengthBeats: sec.lengthBeats,
      readout: sectionEndReadout('Intro', range, endBeat, 4, sectionVisibleEndBeat(sec, 120)),
      mark: addsVisibleSpace(sec.lengthBeats, visible),
      fit: canFitToContent(p.baseLength, sec.lengthBeats, visible, true),
    };
  };

  it('at the minimum (fit): base length null, no tail touched, no mark', () => {
    const d = drawn([x], 8);
    expect(d.p.baseLength).toBeNull();
    expect(d.p.tails.size).toBe(0);
    expect(d.readout).toBe('Intro · fit');
    expect(d.mark).toBe(false);
    expect(d.fit).toBe(false);
  });

  it('partial move (x still hangs over): tail kept, nothing empty, no mark, Fit greyed', () => {
    const d = drawn([x], 10); // 10 beats = 5 s; x ends at 6 s
    expect(d.p.baseLength).toBe(10);
    expect(d.p.tails.size).toBe(0);
    expect(d.lengthBeats).toBe(10);
    expect(d.readout).toBe('Intro · 2 bars 2 beats');
    expect(d.mark).toBe(false);
    expect(d.fit).toBe(false);
  });

  it('exactly at x\'s full end: tail 0, nothing empty, no mark', () => {
    const d = drawn([x], 12);
    expect(d.p.tails.get('x')).toBe(0);
    expect(d.readout).toBe('Intro · 3 bars');
    expect(d.mark).toBe(false);
    expect(d.fit).toBe(false);
  });

  it('space beyond the full end: tail 0, the mark shows and Fit clears it', () => {
    const d = drawn([x], 16);
    expect(d.p.tails.get('x')).toBe(0);
    expect(d.readout).toBe('Intro · 4 bars (+1 bar empty)');
    expect(d.mark).toBe(true);
    expect(d.fit).toBe(true);
  });

  it('a few milliseconds past the stop: still overhanging, nothing empty, no mark', () => {
    const d = drawn([clip('x', { duration: 6.003, tailSeconds: 2.003 })], 12);
    expect(d.p.tails.size).toBe(0);
    expect(d.readout).toBe('Intro · 3 bars');
    expect(d.mark).toBe(false);
    expect(d.fit).toBe(false);
  });

  it('two clips: empty only after the furthest full end', () => {
    // b: 7 s with a 3 s tail (full end beat 14); a 16-beat end covers both.
    const d = drawn([x, clip('b', { duration: 7, tailSeconds: 3 })], 16);
    expect(d.readout).toBe('Intro · 4 bars (+2 beats empty)');
    expect(d.mark).toBe(true);
    // b still hangs over a 13-beat end (6.5 s < 7 s): no mark, even though x is covered.
    const e = drawn([x, clip('b', { duration: 7, tailSeconds: 3 })], 13);
    expect(e.p.tails.get('x')).toBe(0);
    expect(e.p.tails.has('b')).toBe(false);
    expect(e.mark).toBe(false);
    expect(e.fit).toBe(false);
  });

  it('a section with no overhangs is unchanged: visible end = content need', () => {
    const n = clip('n', { duration: 4 }); // 8 beats
    const d = drawn([n], 12);
    expect(d.p.tails.size).toBe(0);
    expect(d.readout).toBe('Intro · 3 bars (+1 bar empty)');
    expect(d.mark).toBe(true);
    expect(d.fit).toBe(true);
    expect(drawn([n], 8).mark).toBe(false);
  });

  it('other sections and full takes are left alone', () => {
    const p = sectionEndPreview([x, clip('v', { sectionName: 'Verse', tailSeconds: 2 }), clip('ft', { isFullTake: true, duration: 30, tailSeconds: 2 })], 'Intro', range, 16, 120);
    expect(Array.from(p.tails.keys())).toEqual(['x']);
  });

  it('uses the tempo: 90 bpm (2/3 s a beat)', () => {
    // 4 s in-section = 6 beats; full end 6 s = 9 beats.
    const r = sectionEndRange(0, 6);
    expect(sectionEndPreview([x], 'Intro', r, 8, 90).tails.size).toBe(0);
    expect(sectionEndPreview([x], 'Intro', r, 9, 90).tails.get('x')).toBe(0);
    expect(visibleContentBeats(6, 90)).toBe(9);
  });
});

describe('visibleContentBeats / sectionVisibleEndBeat', () => {
  it('rounds the full end up to a beat, like the layout, at least one beat', () => {
    expect(visibleContentBeats(6.2, 120)).toBe(13);
    expect(visibleContentBeats(0, 120)).toBe(1);
    expect(sectionVisibleEndBeat({ startBeat: 8, fullContentEnd: 6 }, 120)).toBe(20);
  });
  it('the layout reports the full end with tails, never below the content need', () => {
    const layout = layoutTimeline({
      sections: [{ name: 'Intro', sortOrder: 0, baseLength: null }],
      clips: [
        { ...clip('x', { tailSeconds: 2 }), trackId: 't1', start: 0 },
        { ...clip('p', { sectionOffset: -1, duration: 2 }), trackId: 't2', start: 0 }, // a pickup ending at 1 s
      ],
      bpm: 120,
      timeSignature: '4/4',
    });
    expect(layout.sections[0].contentNeed).toBeCloseTo(4);
    expect(layout.sections[0].fullContentEnd).toBeCloseTo(6);
  });
});

describe('sectionEndReadout with a filled end', () => {
  const range = sectionEndRange(8, 6);
  it('left out: the minimum end, as before', () => {
    expect(sectionEndReadout('Chorus 1', range, 16, 4)).toBe('Chorus 1 · 2 bars (+2 beats empty)');
  });
  it('never counts empty space before the minimum end', () => {
    expect(sectionEndReadout('Chorus 1', range, 16, 4, 10)).toBe('Chorus 1 · 2 bars (+2 beats empty)');
  });
});
